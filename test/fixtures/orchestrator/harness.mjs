// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// For the orchestrator's tests and demo: a temporary project repository, simulated `claude` and
// `codex` programs, and an orchestrator that uses them.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../../src/config.js';
import { DenyList } from '../../../src/paths.js';
import { ClaudeAdapter } from '../../../src/orchestrator/claude.js';
import { CodexAdapter } from '../../../src/orchestrator/codex.js';
import { LocalAdapter } from '../../../src/orchestrator/local.js';
import { Orchestrator } from '../../../src/orchestrator/engine.js';
import { Sandbox } from '../../../src/orchestrator/sandbox.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const git = (dir, ...a) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-C', dir, ...a], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/nonexistent' } });

export function makeProject(dir, extra = {}) {
  fs.cpSync(path.join(HERE, 'project'), dir, { recursive: true });
  for (const [f, text] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A', '-f');
  git(dir, 'commit', '-q', '-m', 'Start of price-labels');
  return dir;
}

// Everything about a folder that must not change: names, contents, modes, times (with .git).
export function fingerprint(dir) {
  const h = crypto.createHash('sha256');
  for (const f of fs.readdirSync(dir, { recursive: true }).sort()) {
    const p = path.join(dir, f);
    const s = fs.lstatSync(p);
    h.update(`${f}|${s.mode}|${s.mtimeMs}|${s.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') : ''}\n`);
  }
  return h.digest('hex');
}

// No isolation: only for the simulated programs, which must be able to read their own script.
// It exists only here; the application has no switch for this.
export class NoSandbox {
  kind = 'none (test)';
  check({ ws, argv, env = {} }) { return { file: argv[0], args: argv.slice(1), cwd: ws, env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: ws, ...env } }; }
  program({ ws, file, args, env }) { return { file, args, cwd: ws, env }; }
  async selfTest() { return { ok: true, problems: [] }; }
}
// The simulated programs run plainly, the project's checks in the real sandbox.
export class RealChecks extends NoSandbox {
  real = new Sandbox();
  kind = this.real.kind;
  check(o) { return this.real.check(o); }
  selfTest(dir) { return this.real.selfTest(dir); }
}

export const CHECKS = [{ id: 'tests', argv: ['node', '--test'], tests: true, timeoutSec: 60 }];

// scenario: path of a .cjs file, or the source of its function
export function setup({ scenario = path.join(HERE, 'demo.cjs'), project = {}, limits = {}, files = {}, sandbox = new NoSandbox(), tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-orch-'))), raw = {}, memory = () => null, group = () => null, orchestrator = {}, llm = null, load = () => 0, plan, now } = {}) {
  const dir = path.join(tmp, 'price-labels');
  if (!fs.existsSync(dir)) makeProject(dir, files);
  const file = path.join(tmp, 'scenario.cjs');
  fs.writeFileSync(file, scenario.endsWith('.cjs') ? fs.readFileSync(scenario) : `module.exports = ${scenario};`);
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const p of ['claude', 'codex']) fs.writeFileSync(path.join(bin, p), `#!/bin/sh\nexec '${process.execPath}' '${path.join(HERE, 'agent.cjs')}' ${p} '${file}' "$@"\n`, { mode: 0o755 });
  const cfg = normalizeConfig({
    stateDir: path.join(tmp, 'state'), ...raw,
    orchestrator: { enabled: true, limits, ...orchestrator, projects: { 'price-labels': { path: dir, providers: ['claude', 'codex'], checks: CHECKS, ...project } } },
  });
  cfg.stateDir = path.join(tmp, 'state'); // also when COORD_DASH_STATE is set
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  const adapters = { claude: new ClaudeAdapter({ bin: path.join(bin, 'claude'), sandbox }), codex: new CodexAdapter({ bin: path.join(bin, 'codex') }) };
  if (llm) adapters.local = new LocalAdapter({ cfg, llm: llm(cfg) });
  adapters.codex.selfTest = async () => ({ ok: true, problems: [] });
  const notes = [];
  const make = () => new Orchestrator(cfg, { deny: new DenyList(cfg), sandbox, adapters, memory, group, load, plan, ...(now ? { now } : {}), notify: (run, kind) => notes.push(`${kind}:${run.state}`) });
  const seen = (provider, role, n = 1) => JSON.parse(fs.readFileSync(`${file}.${provider}.${role}.${n}.json`, 'utf8'));
  const prompt = (provider, role, n = 1) => fs.readFileSync(`${file}.${provider}.${role}.${n}.prompt`, 'utf8');
  return { tmp, dir, cfg, adapters, notes, make, seen, prompt, scenarioFile: file };
}

export const request = (o = {}) => ({ key: crypto.randomUUID(), project: 'price-labels', goal: 'Amounts below ten cents are shown wrongly: 5 cents must be "0.05 €".', criteria: '- 5 → "0.05 €"\n- 1234 → "12.34 €" as before\n- negative amounts keep their sign', implementer: 'claude', reviewer: 'codex', ...o });

// Like Promise.all(items.map(fn)), but only a few at a time: each run starts many programs.
export async function few(items, fn, limit = 3) {
  const queue = [...items];
  await Promise.all(Array.from({ length: limit }, async () => { while (queue.length) await fn(queue.shift()); }));
}

export async function until(orch, id, states, ms = 90000) {
  const want = [].concat(states);
  for (const end = Date.now() + ms; Date.now() < end;) {
    const r = orch.store.run(id);
    if (want.includes(r.state) && !(want.length === 1 && orch.jobs.has(id) && !['implementing', 'validating', 'reviewing', 'repairing'].includes(r.state))) return r;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  const r = orch.store.run(id);
  throw new Error(`run is "${r.state}" (${r.reason || r.activity}), not ${want.join('/')}: ${orch.store.all('events', id).map((e) => e.text).join(' | ')}`);
}
