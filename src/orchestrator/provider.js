// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: the contract between the workflow and an AI program. The workflow knows nothing
// about Claude Code or Codex beyond this:
//
//   id, title
//   capabilities()  → { ok, version, auth, problems: [text], simulated }   never uses the model
//   selfTest(dir)   → { ok, problems }   proves the worker's isolation holds here, without the model
//   start({ role: 'work' | 'review' | 'lead' (like review: reads only), cwd, scratch, prompt, schema, limits, model, onEvent })
//                   → { pid, spawned, done: Promise<Result>, stop(why) }
//   Result: { status, output, usage, limits, denials, error }
//     status: done        `output` has the asked-for form and the program ended without an error
//             rate_limited | auth | billing | model (it does not offer the chosen one) | permission | malformed | timeout | output | cancelled | failed
//     usage:  { inputTokens, outputTokens, turns } as reported by the provider, null = not reported
//     limits: [{ name, status, usedPercent, resetsAt }] as reported, null = not reported
//   events: { kind: 'activity' | 'permission' | 'limits', text, limits }
//
// "Done" comes only from the program's own final message together with its exit status. Silence,
// an idle screen or elapsed time never mean done. Nobody can answer a permission question of such
// a worker: it is refused, recorded and shown.
import { execFile } from 'node:child_process';
import { cleanEnv, run } from './proc.js';
import { schemaProblem } from './prompts.js';
import { clean } from './secrets.js';

// Run a short command of a CLI (version, sign-in status) → { code, out }
export function ask(file, args, env = {}) {
  return new Promise((resolve) => {
    const p = execFile(file, args, { env: cleanEnv(env), timeout: 20000, maxBuffer: 1024 * 1024 }, (err, out, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, missing: err?.code === 'ENOENT', out: String(out), err: String(stderr) }));
    p.stdin?.end();
  });
}

export const versionOf = (text) => text.match(/\d+\.\d+\.\d+/)?.[0] || null;
export const atLeast = (v, min) => {
  const [a, b] = [v, min].map((x) => x.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

const LIMIT_RE = /usage limit|rate.?limit|too many requests|\b429\b|hit your limit|limit reached|quota/i;
const AUTH_RE = /not logged in|please run \/login|log ?in again|authentication|unauthori[sz]ed|\b401\b|invalid api key|token (?:has )?expired/i;
// "There's an issue with the selected model (x). It may not exist or …"; "The 'x' model is not supported when …"
const MODEL_RE = /issue with the selected model|\b(?:unknown|invalid|unsupported) model\b|\bmodel\b.{0,120}?\b(?:not (?:supported|found|exist|available)|does(?:n't| not) exist|requires a newer version)/i;
const BUSY_RE = /temporar|capacity|overload/i;
export const failureKind = (text) => (LIMIT_RE.test(text) ? 'rate_limited' : MODEL_RE.test(text) && !BUSY_RE.test(text) ? 'model' : AUTH_RE.test(text) ? 'auth' : 'failed');

// Common part of start(): run the program, feed each JSON line to parse(), build the Result.
// state: filled by parse: { output, text, usage, limits, denials, error, kind, finished }
export function launch(cmd, { schema, limits, prompt, onEvent, parse }) {
  const state = { denials: [], limits: null, usage: null, finished: false, bad: 0 };
  const emit = (e) => onEvent?.({ ...e, text: clean(e.text || '', 500) });
  const p = run({
    ...cmd, stdin: prompt, timeoutMs: limits.stepMinutes * 60e3, maxBytes: limits.outputMB * 1024 * 1024,
    onLine(l) {
      let j;
      try { j = JSON.parse(l); } catch { state.bad++; return; }
      // a message of an unexpected form must not end coord-dash
      if (j && typeof j === 'object') try { parse(j, state, emit, p); } catch { state.bad++; }
    },
  });
  const done = p.done.then((r) => {
    const res = (status, error = null) => ({ status, output: status === 'done' ? state.output : null, usage: state.usage, limits: state.limits, denials: state.denials, error: error ? clean(error, 2000) : null });
    if (state.refuse) return res(state.refuse.status, state.refuse.error);
    if (r.stopped) return res(r.stopped, { timeout: `Stopped after ${limits.stepMinutes} minutes.`, output: 'Stopped: it printed more than the limit.', cancelled: 'Cancelled.' }[r.stopped]);
    if (r.error) return res('failed', `The program could not be started (${r.error}).`);
    const message = state.error || (r.code !== 0 ? state.lastError || r.err.trim().slice(-1500) || `It ended with exit code ${r.code}.` : '');
    if (state.kind) return res(state.kind, message);
    if (state.error || r.code !== 0) return res(failureKind(message), message);
    if (!state.finished) return res('malformed', 'The program ended without its final message.');
    if (state.output === undefined) return res(state.denials.length ? 'permission' : 'malformed', state.denials.length ? 'It needed a permission that workers do not get.' : 'The answer is not in the required form.');
    const wrong = schemaProblem(state.output, schema);
    return wrong ? res('malformed', `The answer is not in the required form: ${wrong}.`) : res('done');
  });
  return { get pid() { return p.pid; }, spawned: p.spawned, done, stop: p.stop };
}
