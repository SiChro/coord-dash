// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator settings: the "orchestrator" part of config.json. Only from that file, never from
// the web page: it names the commands that run as checks, and the projects whose files may be
// sent to which AI provider. A mistake switches the orchestrator off with an explanation; the
// rest of coord-dash is not affected.
import os from 'node:os';
import path from 'node:path';
import { TEST_FILES } from './workspace.js';

export const PROVIDERS = ['claude', 'codex'];
const PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;
const CHECK_RE = /^[A-Za-z0-9_-]{1,40}$/;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const home = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

// limit → [least, most, default]
export const LIMITS = {
  stepMinutes: [1, 120, 20], // one worker, one step
  turns: [5, 500, 80], // steps of a worker (tool uses)
  budgetUsd: [0.1, 100, 5], // Claude Code's own estimate, per step
  repairs: [0, 5, 1], // automatic repair rounds
  maxRepairs: [0, 10, 4], // including the ones you ask for
  runs: [1, 4, 2], // at the same time
  patchKB: [10, 2000, 200],
  files: [1, 500, 40], // changed by one patch
  outputMB: [1, 200, 30], // printed by a worker
  // developments (dev.js), which go on by themselves:
  stepsPerDay: [1, 2000, 100], // steps of Claude Code and Codex, per development
  reservePct: [0, 90, 20], // of each provider's allowance: kept for your other agents
  loadPerCpu: [0.1, 100, 1.5], // nothing new starts while the computer is busier than this
};

// the local model → [least, most, default]
export const LOCAL = { stepMinutes: [1, 240, 45], turns: [5, 300, 60], contextTokens: [8192, 262144, 25600] };
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MODEL_RE = /^(llama\.cpp:)?[^\s\x00-\x1f]{1,400}$/;

// → { enabled, projects: { name → project }, limits, models, problems: [text] }
export function orchestratorConfig(raw) {
  const problems = [];
  const out = { enabled: false, projects: {}, limits: {}, models: {}, quiet: [], local: null, problems };
  if (raw === undefined) raw = {};
  if (!isObj(raw)) { problems.push('"orchestrator" must be { … }'); raw = {}; }
  const unknown = (o, known, at) => { for (const k of Object.keys(o)) if (!known.includes(k)) problems.push(`${at}: "${k}" is unknown`); };
  const texts = (v, at) => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim() || x.includes('\0'))) { problems.push(`${at} must be a list of texts`); return []; }
    return v;
  };
  unknown(raw, ['enabled', 'projects', 'limits', 'models', 'quiet', 'local'], 'orchestrator');
  const limits = isObj(raw.limits) ? raw.limits : {};
  unknown(limits, Object.keys(LIMITS), 'orchestrator.limits');
  for (const [k, [lo, hi, def]] of Object.entries(LIMITS)) {
    const v = limits[k] ?? def;
    if (typeof v !== 'number' || !(v >= lo && v <= hi)) { problems.push(`orchestrator.limits.${k} must be a number from ${lo} to ${hi}`); out.limits[k] = def; } else out.limits[k] = ['budgetUsd', 'loadPerCpu'].includes(k) ? v : Math.round(v);
  }
  // times of day in which developments start nothing, e.g. while the backups run
  if (raw.quiet !== undefined && !Array.isArray(raw.quiet)) problems.push('orchestrator.quiet must be a list: [{ "from": "01:30", "to": "05:00" }]');
  for (const [i, x] of (Array.isArray(raw.quiet) ? raw.quiet : []).entries()) {
    if (isObj(x) && TIME_RE.test(x.from) && TIME_RE.test(x.to) && x.from !== x.to && Object.keys(x).length === 2) out.quiet.push({ from: x.from, to: x.to });
    else problems.push(`orchestrator.quiet[${i}] must be { "from": "HH:MM", "to": "HH:MM" }`);
  }
  // a language model on this machine as a worker for simple tasks (its address: "ask" in this file)
  if (raw.local !== undefined) {
    if (!isObj(raw.local)) problems.push('orchestrator.local must be { "model": "…" }');
    else {
      unknown(raw.local, ['model', ...Object.keys(LOCAL)], 'orchestrator.local');
      if (typeof raw.local.model !== 'string' || !MODEL_RE.test(raw.local.model)) problems.push('orchestrator.local.model: the name of the model, "llama.cpp:NAME" or as Ollama lists it');
      else {
        out.local = { model: raw.local.model };
        for (const [k, [lo, hi, def]] of Object.entries(LOCAL)) {
          const v = raw.local[k] ?? def;
          if (typeof v !== 'number' || !(v >= lo && v <= hi)) problems.push(`orchestrator.local.${k} must be a number from ${lo} to ${hi}`);
          else out.local[k] = Math.round(v);
        }
      }
    }
  }
  const models = isObj(raw.models) ? raw.models : {};
  unknown(models, PROVIDERS, 'orchestrator.models');
  for (const p of PROVIDERS) if (typeof models[p] === 'string' && /^[A-Za-z0-9._\[\]-]{1,80}$/.test(models[p])) out.models[p] = models[p];
  for (const [name, p] of Object.entries(isObj(raw.projects) ? raw.projects : {})) {
    const at = `orchestrator.projects["${name}"]`;
    if (!PROJECT_RE.test(name) || !isObj(p)) { problems.push(`${at}: bad name or not { … }`); continue; }
    unknown(p, ['path', 'providers', 'checks', 'leaveOut', 'protect', 'scope', 'testFiles', 'requireTests'], at);
    if (typeof p.path !== 'string' || !path.isAbsolute(home(p.path))) { problems.push(`${at}.path must be a full path`); continue; }
    const providers = texts(p.providers, `${at}.providers`);
    for (const x of providers) if (!PROVIDERS.includes(x)) problems.push(`${at}.providers: "${x}" is unknown (${PROVIDERS.join(', ')})`);
    const checks = [];
    for (const [i, c] of (Array.isArray(p.checks) ? p.checks : []).entries()) {
      const cat = `${at}.checks[${i}]`;
      if (!isObj(c) || !CHECK_RE.test(c.id || '') || checks.some((x) => x.id === c.id)) { problems.push(`${cat}: needs its own "id" (letters, digits, - and _)`); continue; }
      unknown(c, ['id', 'argv', 'required', 'tests', 'timeoutSec', 'read', 'env'], cat);
      const argv = texts(c.argv, `${cat}.argv`);
      if (!argv.length) { problems.push(`${cat}.argv: the command as a list, e.g. ["node", "--test"]`); continue; }
      const read = texts(c.read, `${cat}.read`).map(home);
      if (read.some((x) => !path.isAbsolute(x))) problems.push(`${cat}.read: full paths only`);
      const env = isObj(c.env) ? c.env : {};
      if (Object.entries(env).some(([k, v]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== 'string')) { problems.push(`${cat}.env must be names with texts`); continue; }
      const t = c.timeoutSec ?? 300;
      if (typeof t !== 'number' || t < 1 || t > 3600) { problems.push(`${cat}.timeoutSec must be from 1 to 3600`); continue; }
      checks.push({ id: c.id, argv, required: c.required !== false, tests: c.tests === true, timeoutSec: t, read, env });
    }
    out.projects[name] = {
      name, path: path.resolve(home(p.path)), providers: providers.filter((x) => PROVIDERS.includes(x)), checks,
      leaveOut: texts(p.leaveOut, `${at}.leaveOut`), protect: texts(p.protect, `${at}.protect`), scope: texts(p.scope, `${at}.scope`),
      testFiles: p.testFiles === undefined ? TEST_FILES : texts(p.testFiles, `${at}.testFiles`), requireTests: p.requireTests !== false,
    };
  }
  out.enabled = raw.enabled === true && !problems.length;
  out.wanted = raw.enabled === true;
  return out;
}
