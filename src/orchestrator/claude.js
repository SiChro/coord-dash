// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator adapter for Claude Code: the official `claude` program in print mode, with its own
// sign-in (a Claude subscription). Protection, in layers:
//   - only file tools: no shell, no web, no MCP servers, no sub-agents, no plugins, no hooks;
//   - --restricted keeps those tools inside the worker's folder; the operating system's sandbox
//     (sandbox.js) enforces the same around the whole program;
//   - anything it would ask permission for is refused; the run is stopped if it starts with a tool
//     that was not allowed, or if it would use paid extra usage.
// Reviewers get no tool that writes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv } from './proc.js';
import { ask, atLeast, launch, versionOf } from './provider.js';
import { effortArgs } from '../models.js';

const MIN = '2.1.259'; // --restricted and --permission-prompts
const NEEDS = ['--restricted', '--permission-prompts', '--json-schema', '--strict-mcp-config', '--tools', '--no-session-persistence'];
const LOOK = ['Read', 'Glob', 'Grep'];
const TOOLS = { work: [...LOOK, 'Edit', 'Write'], review: LOOK, lead: LOOK };
const QUIET = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
};
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

export class ClaudeAdapter {
  constructor({ bin = 'claude', sandbox }) {
    Object.assign(this, { id: 'claude', title: 'Claude Code', bin, sandbox });
  }

  async capabilities() {
    const v = await ask(this.bin, ['--version']);
    if (v.missing) return { ok: false, version: null, auth: null, problems: ['Claude Code is not installed (or not in the PATH of coord-dash).'], simulated: false };
    const version = versionOf(v.out);
    const simulated = /simulated/i.test(v.out);
    const problems = [];
    if (!version || !atLeast(version, MIN)) problems.push(`Claude Code ${MIN} or newer is needed (found ${version || 'an unknown version'}).`);
    const [help, st, where] = await Promise.all([ask(this.bin, ['--help']), ask(this.bin, ['auth', 'status']), ask('/usr/bin/which', [this.bin])]);
    const missing = NEEDS.filter((f) => !help.out.includes(f));
    if (missing.length) problems.push(`This version of Claude Code lacks: ${missing.join(', ')}.`);
    let auth = null;
    try { const j = JSON.parse(st.out); auth = j.loggedIn ? (j.authMethod === 'claude.ai' ? 'subscription' : 'other') : 'none'; } catch { /* unknown */ }
    if (auth === 'none') problems.push('Claude Code is not signed in: run "claude" in a terminal and sign in.');
    else if (auth !== 'subscription') problems.push('Claude Code is not signed in with a Claude subscription. The orchestrator does not use API keys, because they are billed separately.');
    this.file = this.bin.includes('/') ? this.bin : where.out.trim();
    return { ok: !problems.length, version, auth, problems, simulated };
  }

  // Which tools a worker really has is checked at the start of every session (init, below); the
  // folder limits are those of the sandbox, which tests itself.
  async selfTest() { return { ok: true, problems: [] }; }

  start({ role, cwd, scratch, prompt, schema, limits, model = null, effort = null, onEvent }) {
    const tools = TOOLS[role];
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome', '--no-session-persistence',
      '--permission-prompts', 'none', '--permission-mode', role === 'work' ? 'acceptEdits' : 'dontAsk', '--tools', tools.join(','),
      '--max-turns', String(limits.turns), '--max-budget-usd', String(limits.budgetUsd), '--json-schema', JSON.stringify(schema),
      '--settings', JSON.stringify({ disableAllHooks: true, permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true } }),
      ...(model ? ['--model', model] : []), ...effortArgs('claude', effort)];
    const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    // its temporary files: a private folder of this run instead of the shared /tmp
    const tmp = path.join(scratch, 'tmp');
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const cmd = this.sandbox.program({
      ws: cwd, file: this.file || this.bin, args, env: cleanEnv({ ...QUIET, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp }),
      write: [tmp, home, path.join(os.homedir(), '.claude.json'), path.join(os.homedir(), 'Library', 'Keychains')], // its sign-in and settings
      hide: ['projects', 'history.jsonl', 'sessions', 'file-history', 'paste-cache', 'shell-snapshots', 'todos', 'tasks', 'plans', 'CLAUDE.md'].map((n) => path.join(home, n)), // other work
    });
    return launch(cmd, { schema, limits, prompt, onEvent, parse: (j, s, emit, p) => this.parse(j, s, emit, p, tools) });
  }

  parse(j, s, emit, p, tools) {
    if (j.type === 'system' && j.subtype === 'init') {
      const extra = (j.tools || []).filter((t) => !tools.includes(t) && t !== 'StructuredOutput');
      const mcp = (j.mcp_servers || []).filter((m) => m.status !== 'disabled');
      if (extra.length || mcp.length || j.apiKeySource && j.apiKeySource !== 'none') {
        s.refuse = { status: 'failed', error: `Stopped before it began: ${extra.length || mcp.length ? `it has tools that were not allowed (${[...extra, ...mcp.map((m) => m.name)].slice(0, 8).join(', ')})` : 'it would use an API key instead of the subscription'}.` };
        p.stop('failed');
      }
    } else if (j.type === 'assistant') {
      for (const b of j.message?.content || []) {
        if (b.type === 'tool_use' && b.name !== 'StructuredOutput') emit({ kind: 'activity', text: `${b.name} ${path.basename(String(b.input?.file_path || b.input?.path || '')) || b.input?.pattern || ''}`.trim() });
      }
    } else if (j.type === 'rate_limit_event' && j.rate_limit_info) {
      const i = j.rate_limit_info;
      const reset = num(i.resetsAt);
      const l = { name: String(i.rateLimitType || 'limit'), status: String(i.status || 'unknown'), usedPercent: num(i.utilization) === null ? null : Math.round(i.utilization <= 1 ? i.utilization * 100 : i.utilization), resetsAt: reset === null ? null : reset < 1e12 ? reset * 1000 : reset };
      if (i.isUsingOverage === true || i.overageInUse === true) l.over = true;
      s.limits = [...(s.limits || []).filter((x) => x.name !== l.name), l];
      emit({ kind: 'limits', limits: s.limits });
      if (i.isUsingOverage === true || i.overageInUse === true) {
        s.refuse = { status: 'billing', error: 'Stopped: the subscription limit is used up and Claude Code would continue with paid extra usage.' };
        p.stop('failed');
      }
    } else if (j.type === 'result') {
      s.finished = true;
      s.usage = j.usage ? { inputTokens: (num(j.usage.input_tokens) || 0) + (num(j.usage.cache_read_input_tokens) || 0) + (num(j.usage.cache_creation_input_tokens) || 0), outputTokens: num(j.usage.output_tokens), turns: num(j.num_turns) } : null;
      s.denials = (j.permission_denials || []).slice(0, 20).map((d) => `${d.tool_name}${d.tool_input?.file_path ? ` ${d.tool_input.file_path}` : ''}`);
      for (const d of s.denials) emit({ kind: 'permission', text: d });
      if (j.structured_output !== undefined) s.output = j.structured_output;
      if (j.is_error || (j.subtype && j.subtype !== 'success')) {
        s.error = [].concat(j.errors || []).join('\n') || j.result || j.subtype;
        if (j.subtype === 'error_max_turns') { s.kind = 'timeout'; s.error = 'Stopped: it needed more steps than the limit.'; }
        if (j.subtype === 'error_max_budget_usd') { s.kind = 'timeout'; s.error = 'Stopped: it reached the usage limit set for one step.'; }
        if (j.subtype === 'error_max_structured_output_retries') s.kind = 'malformed';
        if (j.api_error_status === 429) s.kind = 'rate_limited';
      }
    }
  }
}
