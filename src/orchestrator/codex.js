// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator adapter for OpenAI Codex: the official `codex` program (codex exec), with its own
// sign-in (a ChatGPT subscription). Codex runs every command of the model in its own sandbox. It
// gets a permission profile made here: it can read the system, Node and the worker's folder (and
// write there, except when reviewing), nothing else, and has no network. Codex's older "read-only"
// and "workspace-write" modes are not used, because they leave the whole disk readable. The
// user's Codex configuration (MCP servers, rules, plugins) is not loaded, approvals are "never":
// what the profile forbids simply fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv, run } from './proc.js';
import { ask, atLeast, launch, versionOf } from './provider.js';
import { nodeFolders } from './sandbox.js';
import { effortArgs } from '../models.js';

const MIN = '0.160.0'; // tested with 0.161 (macOS) and 0.178 (Linux)
const NEEDS = ['--json', '--output-schema', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--strict-config'];
// Abilities a worker does not need; switched off if this version knows them.
const OFF = ['apps', 'browser_use', 'browser_use_external', 'computer_use', 'goals', 'hooks', 'image_generation', 'in_app_browser', 'multi_agent', 'plugins', 'remote_plugin', 'shell_snapshot', 'skill_mcp_dependency_install', 'tool_suggest', 'view_image'];
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

// On Linux Codex's sandbox starts Codex's own program again from the inside (to switch more things
// off), so that file must be readable there, wherever it is installed: often below ~/.codex, whose
// other content (the sign-in) stays closed. npm: a script that starts a program of its package.
export function ownProgram(file) {
  let f;
  try { f = fs.realpathSync(file); if (!path.isAbsolute(file) || !fs.statSync(f).isFile()) return []; } catch { return []; }
  const npm = f.match(/^(.*\/node_modules\/@openai)\/codex\//);
  return [npm ? npm[1] : f];
}
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

export function profileArgs(role, program = []) {
  const name = role === 'work' ? 'coord_work' : 'coord_review';
  const files = { ':minimal': '"read"', ':tmpdir': '"deny"', ':slash_tmp': '"deny"', ':workspace_roots': `{"."="${role === 'work' ? 'write' : 'read'}"}` };
  for (const d of [...nodeFolders(), ...program]) files[d] = '"read"';
  return { name, args: ['-c', `permissions.${name}.filesystem={${Object.entries(files).map(([k, v]) => `${JSON.stringify(k)}=${v}`).join(',')}}`, '-c', `permissions.${name}.network.enabled=false`,
    // the model's commands: few variables, and Node must not stop at an OpenSSL settings file it may not read
    '-c', 'shell_environment_policy.inherit="core"', '-c', 'shell_environment_policy.set={OPENSSL_CONF="/dev/null"}'] };
}

export class CodexAdapter {
  constructor({ bin = 'codex' }) {
    Object.assign(this, { id: 'codex', title: 'Codex', bin, off: [], program: [] });
  }

  async capabilities() {
    const v = await ask(this.bin, ['--version']);
    if (v.missing) return { ok: false, version: null, auth: null, problems: ['Codex is not installed (or not in the PATH of coord-dash).'], simulated: false };
    const version = versionOf(v.out);
    const problems = [];
    if (!version || !atLeast(version, MIN)) problems.push(`Codex ${MIN} or newer is needed (found ${version || 'an unknown version'}).`);
    const [help, st, feats, where] = await Promise.all([ask(this.bin, ['exec', '--help']), ask(this.bin, ['login', 'status']), ask(this.bin, ['features', 'list']), ask('/usr/bin/which', [this.bin])]);
    this.program = process.platform === 'linux' ? ownProgram(this.bin.includes('/') ? this.bin : where.out.trim()) : [];
    const missing = NEEDS.filter((f) => !help.out.includes(f));
    if (missing.length) problems.push(`This version of Codex lacks: ${missing.join(', ')}.`);
    const known = new Set(feats.out.split('\n').map((l) => l.trim().split(/\s+/)[0]));
    this.off = OFF.filter((f) => known.has(f));
    const said = `${st.out}\n${st.err}`;
    const auth = /using ChatGPT/i.test(said) ? 'subscription' : /not logged in/i.test(said) ? 'none' : st.code === 0 ? 'other' : null;
    if (auth === 'none') problems.push('Codex is not signed in: run "codex login" in a terminal.');
    else if (auth !== 'subscription') problems.push('Codex is not signed in with ChatGPT. The orchestrator does not use API keys, because they are billed separately.');
    return { ok: !problems.length, version, auth, problems, simulated: /simulated/i.test(v.out) };
  }

  // Runs harmless commands in exactly the sandbox a worker gets, and tries to get out.
  async selfTest(dir) {
    const base = fs.mkdtempSync(path.join(fs.realpathSync(dir), 'selftest-'));
    try {
      const ws = path.join(base, 'ws');
      const outside = path.join(base, 'secret');
      fs.mkdirSync(ws);
      fs.writeFileSync(path.join(ws, 'own'), 'inside');
      fs.writeFileSync(outside, 'SECRET-CANARY');
      const problems = [];
      await Promise.all(['work', 'review'].map(async (role) => {
        const { name, args } = profileArgs(role, this.program);
        const script = `cat own; cat "$1"; echo x > "$1.${role}"; echo x > new-${role}; ls "$2"; head -c 1 "$3" >/dev/null && echo SIGN-IN; exit 0`;
        const r = await run({ file: this.bin, args: ['sandbox', ...args, '-P', name, '-C', ws, '/bin/sh', '-c', script, 'sh', outside, path.join(os.homedir(), '.ssh'), path.join(codexHome(), 'auth.json')], cwd: ws, env: cleanEnv(), timeoutMs: 20000 }).done;
        if (!r.out.includes('inside')) problems.push(`Codex's sandbox does not start here (${(r.err || r.error || '').trim().split('\n')[0].slice(0, 160)}).`);
        else if (r.out.trim() !== 'inside' || fs.existsSync(`${outside}.${role}`)) problems.push(`Codex's sandbox does not hold (${role}): something outside the worker's folder could be reached.`);
        else if (fs.existsSync(path.join(ws, `new-${role}`)) !== (role === 'work')) problems.push(`Codex's sandbox does not treat the worker's folder as expected (${role}).`);
      }));
      return { ok: !problems.length, problems: [...new Set(problems)] };
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }

  start({ role, cwd, scratch, prompt, schema, limits, model = null, effort = null, onEvent }) {
    const { name, args: profile } = profileArgs(role, this.program);
    const schemaFile = path.join(scratch, `schema-${role}.json`);
    // under another name first: another worker of the same development may be reading it right now
    const fresh = path.join(scratch, `schema-${path.basename(cwd)}.new`);
    fs.writeFileSync(fresh, JSON.stringify(schema), { mode: 0o600 });
    fs.renameSync(fresh, schemaFile);
    const args = ['exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--strict-config', '--skip-git-repo-check', '-C', cwd, '--output-schema', schemaFile,
      '-c', `default_permissions=${JSON.stringify(name)}`, ...profile, '-c', 'approval_policy="never"', '-c', 'forced_login_method="chatgpt"', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
      ...this.off.flatMap((f) => ['--disable', f]), ...(model ? ['-m', model] : []), ...effortArgs('codex', effort), '-'];
    return launch({ file: this.bin, args, cwd, env: cleanEnv() }, { schema, limits, prompt, onEvent, parse: (j, s, emit, p) => this.parse(j, s, emit, p, limits) });
  }

  parse(j, s, emit, p, limits) {
    const item = j.item || {};
    if (j.type === 'item.started' && item.type === 'command_execution') {
      s.steps = (s.steps || 0) + 1;
      emit({ kind: 'activity', text: `Runs ${String(item.command || '').replace(/^\S*sh -l?c /, '').slice(0, 120)}` });
    } else if (j.type === 'item.completed') {
      if (item.type === 'agent_message') { s.text = item.text; s.output = undefined; try { s.output = JSON.parse(item.text); } catch { /* not the answer */ } }
      if (item.type === 'file_change') { s.steps = (s.steps || 0) + 1; emit({ kind: 'activity', text: `Edits ${(item.changes || []).map((c) => path.basename(String(c.path))).slice(0, 4).join(', ')}` }); }
    } else if (j.type === 'turn.completed') {
      s.finished = true;
      s.usage = j.usage ? { inputTokens: num(j.usage.input_tokens), outputTokens: num(j.usage.output_tokens), turns: null } : null;
    } else if (j.type === 'turn.failed') s.error = j.error?.message || 'The turn failed.';
    else if (j.type === 'error' && !/^Reconnecting/i.test(j.message || '')) s.lastError = j.message;
    if (s.steps > limits.turns && !s.refuse) {
      s.refuse = { status: 'timeout', error: 'Stopped: it needed more steps than the limit.' };
      p.stop('failed');
    }
  }
}
