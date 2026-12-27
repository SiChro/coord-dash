// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Stands in for the real `claude` and `codex` programs in tests and in the demo: no AI, no
// network, no account. It prints the same kinds of messages in the same formats, so the real
// adapters, process handling and workflow are what is being tested.
//   node agent.cjs claude|codex SCENARIO.cjs …the real program's arguments
// SCENARIO exports a function ({ provider, role, n, cwd, prompt, write, sleep }) → what to do:
//   { answer, raw, exit, error, limits, denials, tools, hang, stderr } (see below)
const fs = require('node:fs');
const path = require('node:path');

const [provider, scenario, ...args] = process.argv.slice(2);
const out = (o) => process.stdout.write(`${typeof o === 'string' ? o : JSON.stringify(o)}\n`);
const has = (...w) => w.every((x, i) => args[i] === x);
if (has('--version')) { out(provider === 'claude' ? '9.9.9 (simulated Claude Code)' : 'codex-cli 9.9.9 (simulated)'); process.exit(); }
if (provider === 'claude' && has('--help')) { out('--restricted --permission-prompts --json-schema --strict-mcp-config --tools --no-session-persistence'); process.exit(); }
if (provider === 'claude' && has('auth', 'status')) { out({ loggedIn: true, authMethod: 'claude.ai' }); process.exit(); }
if (provider === 'codex' && has('exec', '--help')) { out('--json --output-schema --ephemeral --ignore-user-config --ignore-rules --strict-config'); process.exit(); }
if (provider === 'codex' && has('login', 'status')) { out('Logged in using ChatGPT'); process.exit(); }
if (provider === 'codex' && has('features', 'list')) { out('hooks stable true\nshell_tool stable true'); process.exit(); }

const all = args.join(' ');
let role = provider === 'claude' ? (all.includes('Edit') ? 'work' : 'review') : all.includes('default_permissions="coord_work"') ? 'work' : 'review';

(async () => {
  let prompt = '';
  for await (const d of process.stdin) prompt += d;
  if (role === 'review' && prompt.startsWith('You lead a software development')) role = 'lead';
  const countFile = `${scenario}.${provider}.${role}.count`;
  const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0) + 1;
  fs.writeFileSync(countFile, String(n));
  fs.writeFileSync(`${scenario}.${provider}.${role}.${n}.prompt`, prompt);
  fs.writeFileSync(`${scenario}.${provider}.${role}.${n}.json`, JSON.stringify({ args, env: Object.keys(process.env).sort(), files: fs.readdirSync('.', { recursive: true }).sort(), pid: process.pid }));
  if (provider === 'claude') out({ type: 'system', subtype: 'init', apiKeySource: 'none', mcp_servers: [], tools: role === 'work' ? ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'StructuredOutput'] : ['Read', 'Glob', 'Grep', 'StructuredOutput'] });
  else out({ type: 'thread.started', thread_id: 't' });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    if (provider === 'claude') out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path.resolve(file) } }] } });
    else out({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: path.resolve(file) }] } });
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const s = await require(scenario)({ provider, role, n, cwd: process.cwd(), prompt, write, sleep });
  if (s.limits && provider === 'claude') out({ type: 'rate_limit_event', rate_limit_info: s.limits });
  if (s.tools) out({ type: 'system', subtype: 'init', tools: s.tools });
  if (s.raw) out(s.raw);
  if (s.hang) { process.on('SIGTERM', () => s.stubborn || process.exit(143)); await sleep(600000); }
  if (s.stderr) process.stderr.write(s.stderr);
  if (provider === 'claude') {
    if (!s.silent) out({ type: 'result', subtype: s.subtype || 'success', is_error: !!s.error, result: s.error || '', num_turns: 3, usage: { input_tokens: 1200, output_tokens: 340 }, permission_denials: s.denials || [], ...(s.answer ? { structured_output: s.answer } : {}) });
  } else if (s.error) out({ type: 'turn.failed', error: { message: s.error } });
  else {
    if (s.answer) out({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(s.answer) } });
    if (!s.silent) out({ type: 'turn.completed', usage: { input_tokens: 1500, output_tokens: 410 } });
  }
  process.exitCode = s.exit ?? (s.error ? 1 : 0);
})();
