// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: starts a program in its own process group, with limits on time and output, and
// stops exactly that group. Programs get a small, fixed environment: no API keys, no SSH agent,
// nothing else from coord-dash's own environment.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PASS = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];

export function cleanEnv(extra = {}) {
  const env = {};
  for (const k of PASS) if (process.env[k]) env[k] = process.env[k];
  env.HOME ||= os.homedir();
  return { ...env, NO_COLOR: '1', TERM: 'dumb', ...extra };
}

const OVER = /^Z|E/; // ended (waiting to be cleared away), or on macOS: exiting; neither runs any more
// What the system says about a pid → { start: ms (whole seconds), group } or null = no such process
// (or one that has ended). Throws when there is no answer, e.g. on an overloaded computer:
// "I don't know" must never be taken for "it is gone".
const ps = (pid, timeout) => new Promise((resolve, reject) => {
  execFile('ps', ['-o', 'pgid=,stat=,lstart=', '-p', String(pid)], { env: { PATH: process.env.PATH, LC_ALL: 'C' }, timeout }, (err, out) => {
    const m = out.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
    if (m) resolve(OVER.test(m[2]) ? null : { group: Number(m[1]), start: Date.parse(m[3]) });
    else if (err?.code === 1 && !err.killed) resolve(null);
    else reject(new Error('the system does not say which programs are running'));
  });
});
export async function processInfo(pid) {
  for (let i = 0; ; i++) try { return await ps(pid, 10000); } catch (e) { if (i === 2) throw e; }
}

// Is `rec` = { pid, spawned_from, spawned_to } (as recorded when we started it) still that program?
// A pid alone is reused by the system: it must also lead its own group and have started then.
export async function stillOurs(rec) {
  const p = await processInfo(rec.pid);
  return !!p && p.group === rec.pid && p.start >= rec.spawned_from - 2000 && p.start <= rec.spawned_to + 2000;
}

const signal = (pid, sig) => { try { process.kill(-pid, sig); return true; } catch { return false; } };
// Is anything of the group still running? Programs that have ended but were not cleared away yet
// (state Z; in a container without an init process they stay) do not count. No answer = yes.
export const groupAlive = (pid) => new Promise((resolve) => {
  if (!signal(pid, 0)) { resolve(false); return; }
  execFile('ps', ['-A', '-o', 'pgid=,stat='], { env: { PATH: process.env.PATH, LC_ALL: 'C' }, timeout: 10000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
    resolve(!!err || out.split('\n').some((l) => { const [g, st] = l.trim().split(/\s+/); return Number(g) === pid && !OVER.test(st); }));
  });
});
const gone = async (pid, ms) => {
  const end = Date.now() + ms;
  for (let i = 1; Date.now() < end; i++) {
    if (i % 10 ? !signal(pid, 0) : !(await groupAlive(pid))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !(await groupAlive(pid));
};
// Ask the whole group to stop, insist after `graceMs`. → true when no process of it is left.
export async function stopGroup(pid, graceMs = 3000) {
  if (!Number.isInteger(pid) || pid <= 1) return true;
  if (!signal(pid, 'SIGTERM') || await gone(pid, graceMs)) return true;
  signal(pid, 'SIGKILL');
  return gone(pid, 5000);
}

// Everything else on this computer comes first: low priority for the processor, and if the memory
// runs out, Linux ends this program instead of another one. What it starts inherits both.
function modest(pid) {
  try { os.setPriority(pid, 10); } catch { /* it has ended already */ }
  if (process.platform === 'linux') try { fs.writeFileSync(`/proc/${pid}/oom_score_adj`, '1000'); } catch { /* not possible here */ }
}

// What a systemd service (or a container) allows coord-dash and everything it starts, together:
// { limit, free } in bytes, the tightest of the groups it is in; null = no limit known.
export function groupMemory({ root = '/sys/fs/cgroup', self = '/proc/self/cgroup' } = {}) {
  const read = (...p) => { try { return fs.readFileSync(path.join(root, ...p), 'utf8').trim(); } catch { return ''; } };
  let own;
  try { own = fs.readFileSync(self, 'utf8').match(/^0::(\/.*)$/m)?.[1]; } catch { /* not Linux */ }
  if (!own || own.split('/').includes('..')) return null;
  let best = null;
  for (let dir = own; ; dir = path.dirname(dir)) {
    const [limit, used] = [read(dir, 'memory.max'), read(dir, 'memory.current')].map((x) => (/^\d+$/.test(x) ? Number(x) : null));
    if (limit !== null && used !== null) {
      const cache = Number(read(dir, 'memory.stat').match(/^inactive_file (\d+)$/m)?.[1] || 0); // given back when needed
      const free = Math.max(0, limit - used + cache);
      if (!best || free < best.free) best = { limit, free };
    }
    if (dir === '/') return best;
  }
}

// → { pid, spawned, done, stop(why) }. done never rejects:
// { code, signal, out, err, ms, stopped: null | 'cancelled' | 'timeout' | 'output', error }
export function run({ file, args, cwd, env, stdin = '', timeoutMs, maxBytes = 1024 * 1024, onLine = null }) {
  const t0 = Date.now();
  let stopped = null;
  let child;
  const spawned = { spawned_from: t0, spawned_to: t0 };
  const out = [];
  const err = [];
  let size = 0;
  let errSize = 0;
  let line = []; // the pieces of a line that has not ended yet
  const stop = (why = 'cancelled') => {
    stopped ||= why;
    if (child?.pid) stopGroup(child.pid);
  };
  const done = new Promise((resolve) => {
    const finish = async (r) => {
      clearTimeout(timer);
      if (child?.pid) await stopGroup(child.pid).catch(() => {}); // whatever it left running in its group: "done" means all of it
      resolve({ code: null, signal: null, error: null, ...r, stopped, ms: Date.now() - t0, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') });
    };
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    try {
      child = spawn(file, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      spawned.spawned_to = Date.now();
      if (child.pid) modest(child.pid);
    } catch (e) { finish({ error: e.code || e.message }); return; }
    child.on('error', (e) => finish({ error: e.code || e.message }));
    if (!child.pid) return; // not started, e.g. too many open files: 'error' says why; there may be no pipes
    child.stdin.on('error', () => {}); // it may stop reading early
    child.stdin.end(stdin);
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size > maxBytes) { stop('output'); return; }
      out.push(d);
      if (!onLine) return;
      const parts = d.toString('latin1').split('\n'); // bytes: a character may be split between two chunks
      line.push(parts[0]);
      if (parts.length === 1) return;
      parts[0] = line.join('');
      line = [parts.pop()];
      for (const l of parts) if (l.trim()) onLine(Buffer.from(l, 'latin1').toString('utf8'));
    });
    // of a long error output the end counts: there is the reason, or a summary
    child.stderr.on('data', (d) => { err.push(d); errSize += d.length; while (errSize - err[0].length > 512 * 1024) errSize -= err.shift().length; });
    // 'exit', then a moment for the rest of the output: something left behind can keep the pipe open
    let ended = false;
    const end = (code, sig) => {
      if (ended) return;
      ended = true;
      const rest = line.join('');
      if (onLine && rest.trim()) onLine(Buffer.from(rest, 'latin1').toString('utf8'));
      finish({ code, signal: sig });
    };
    child.on('close', end);
    child.on('exit', (code, sig) => setTimeout(end, 1500, code, sig));
  });
  return { get pid() { return child?.pid ?? null; }, spawned, done, stop };
}
