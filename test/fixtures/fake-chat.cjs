// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// A pretend `claude` / `codex` for the demo and the tests of the Chat page: lists its models, and as an
// interactive program answers what is typed, keeping its conversation file like the real one.
// node fake-chat.cjs claude|codex [arguments of the real program]
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [kind, ...args] = process.argv.slice(2);
const after = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const COMMANDS = [['compact', 'Free up room by summing up the conversation so far', '<what to keep>', true], ['context', 'Show how full the context is', '', true], ['review', 'Review a pull request', '', true], ['tidy', 'Clean up the code you have just written'], ['boards:find', 'Find a published board that uses a part', '<part>'], ['boards:check', 'Check a board before you order it']]
  .map(([name, description, argumentHint = '', builtin]) => ({ name, description, argumentHint, ...(builtin ? { builtin } : {}) }));
if (args[0] === 'plugin') {
  console.log(JSON.stringify([{ id: 'boards@demo', enabled: true, displayName: 'Boards', summary: 'Find and check circuit boards' }, { id: 'spell@demo', enabled: false, displayName: 'Spelling', summary: 'Corrects spelling' }]));
  process.exit(0);
}
if (args[0] === 'app-server') {
  process.stdin.setEncoding('utf8').on('data', (d) => { for (const l of d.split('\n')) { let j; try { j = JSON.parse(l); } catch { continue; }
    if (j.method === 'skills/list') console.log(JSON.stringify({ id: j.id, result: { data: [{ skills: [{ name: 'imagegen', description: 'Make or change pictures', enabled: true }, { name: 'plan', description: 'Plan a larger piece of work', enabled: true }] }] } }));
    if (j.method === 'plugin/installed') console.log(JSON.stringify({ id: j.id, result: { marketplaces: [{ plugins: [{ name: 'documents', installed: true, enabled: true, interface: { displayName: 'Documents', shortDescription: 'Make and edit documents' } }] }] } })); } });
  setTimeout(() => process.exit(0), 5000);
  return;
}
if (args.includes('--input-format')) {
  const m = (value, displayName, description, more = {}) => ({ value, resolvedModel: value, displayName, description, supportedEffortLevels: ['low', 'medium', 'high', 'max'], ...more });
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'a1', response: { commands: COMMANDS, models: [
    m('default', 'Default (recommended)', 'Large 3 · For everyday tasks'), m('large', 'Large', 'Large 3 · For everyday tasks'), m('huge', 'Huge', 'Huge 2 · For hard problems · Requires usage credits'), m('large-2', 'Large 2', 'Large 2', { overflow: true })] } } }));
  process.exit(0);
}
if (args[0] === 'debug') {
  console.log(JSON.stringify({ models: [{ slug: 'g-two', display_name: 'G Two', description: 'Newest', visibility: 'list', priority: 1, default_reasoning_level: 'medium', supported_reasoning_levels: ['low', 'medium', 'high'].map((effort) => ({ effort })) }, { slug: 'g-one', display_name: 'G One', description: 'Older', visibility: 'list', priority: 2 }, { slug: 'g-hidden', display_name: 'Hidden', visibility: 'hide', priority: 0 }] }));
  process.exit(0);
}
if (args.includes('--version') || args.includes('--help') || !process.stdout.isTTY) { console.log('0.0.1'); process.exit(0); }

const id = after('--session-id') || after('--resume') || (args[0] === 'resume' ? args[1] : null) || crypto.randomUUID();
const cwd = process.cwd();
const now = () => new Date().toISOString();
let file;
let write;
if (kind === 'claude') {
  const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  file = path.join(home, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
  const status = path.join(home, 'sessions', `${process.pid}.json`);
  fs.mkdirSync(path.dirname(status), { recursive: true });
  fs.writeFileSync(status, JSON.stringify({ pid: process.pid, sessionId: id, cwd, version: '9.9.9' }));
  process.on('exit', () => fs.rmSync(status, { force: true }));
  write = (role, text) => fs.appendFileSync(file, `${JSON.stringify({ type: role === 'user' ? 'user' : 'assistant', uuid: crypto.randomUUID(), sessionId: id, cwd, timestamp: now(), message: role === 'user' ? { role, content: text } : { role, content: [{ type: 'text', text }], stop_reason: 'end_turn' } })}\n`);
} else {
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  file = args[0] === 'resume' ? fs.readdirSync(root, { recursive: true }).map((f) => path.join(root, f)).find((f) => f.endsWith(`-${id}.jsonl`))
    : path.join(root, String(d.getFullYear()), two(d.getMonth() + 1), two(d.getDate()), `rollout-${now().slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (type, payload) => fs.appendFileSync(file, `${JSON.stringify({ timestamp: now(), type, payload })}\n`);
  if (!fs.existsSync(file)) line('session_meta', { id, timestamp: now(), cwd, thread_source: 'user', source: 'cli' });
  write = (role, text) => {
    if (role === 'user') line('event_msg', { type: 'task_started' });
    line('event_msg', { type: 'item_completed', completed_at_ms: Date.now(), item: role === 'user' ? { type: 'UserMessage', id: crypto.randomUUID(), content: [{ type: 'text', text }] } : { type: 'AgentMessage', id: crypto.randomUUID(), content: [{ type: 'Text', text }], phase: 'final_answer' } });
    if (role !== 'user') line('event_msg', { type: 'task_complete', last_agent_message: text });
  };
}
fs.mkdirSync(path.dirname(file), { recursive: true });

const log = [];
let typed = '';
let busy = false;
let trust = kind === 'claude' && !fs.existsSync(path.join(cwd, '.git')) ? 0 : -1; // a folder without git: asks like the real one
const MODES = ['manual', 'acceptEdits', 'plan', 'auto'];
const LINES = ['  ? for shortcuts', '  ⏵⏵ accept edits on (shift+tab to cycle)', '  ⏸ plan mode on (shift+tab to cycle)', '  ⏵⏵ auto mode on (shift+tab to cycle)'];
let pm = Math.max(0, MODES.indexOf(after('--permission-mode')));
const mark = kind === 'claude' ? '❯' : '›';
function draw() {
  const w = process.stdout.columns || 80;
  const rule = '─'.repeat(w);
  if (trust >= 0) {
    process.stdout.write(`\x1b[2J\x1b[H${[rule, ' Trust this folder?', '', ` ${cwd}`, '', ' Files here can run code without asking. Learn more', '', ` ${trust ? ' ' : '❯'} No, exit`, ` ${trust ? '❯' : ' '} Yes, I trust this folder`, '', ' enter to confirm · esc to cancel'].join('\r\n')}`);
    return;
  }
  const hint = typed ? typed : `\x1b[2m${kind === 'claude' ? 'Try "fix the tests"' : 'Ask Codex to do anything'}\x1b[0m`;
  process.stdout.write(`\x1b[2J\x1b[H${[`Pretend ${kind} (${after('--model') || 'default model'})`, '', ...log.slice(-(process.stdout.rows || 24) + 9), '', busy ? (kind === 'claude' ? '✻ Thinking… (esc to interrupt)' : '• Working (1s • esc to interrupt)') : '', rule, `${mark} ${hint}`, rule, ...(kind === 'claude' ? [LINES[pm]] : [])].join('\r\n')}`);
}
function ask(text) {
  write('user', text);
  log.push(`${mark} ${text.split('\n')[0]}`, '');
  busy = true;
  draw();
  setTimeout(() => {
    const answer = `**Done.** You wrote: ${text.split('\n')[0]}\n\n- This is a pretend ${kind === 'claude' ? 'Claude Code' : 'Codex'}: nothing was changed.\n- It runs in \`${path.basename(cwd)}\`, in a tmux session of its own.`;
    write('assistant', answer);
    log.push(...answer.split('\n').map((l) => `  ${l}`), '');
    busy = false;
    draw();
  }, 2500);
}
const first = args.includes('--') ? args[args.indexOf('--') + 1] : null;
let quit = 0;
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  if (d.includes('\x03')) { if (Date.now() - quit < 1500 || d.split('\x03').length > 2) { process.stdout.write('\x1b[2J\x1b[H'); process.exit(0); } quit = Date.now(); return; }
  if (trust >= 0) {
    if (d === '\x1b[B' || d === '\x1bOB') trust = 1;
    else if (d === '\r') { if (!trust) process.exit(1); trust = -1; if (first) ask(first); }
    draw();
    return;
  }
  if (d === '\x1b[Z') { pm = (pm + 1) % 4; draw(); return; }
  for (const c of d.replace(/\x1b\[20[01]~/g, '').split(/(\r)/)) {
    if (c === '\r') { if (typed.trim()) { const t = typed; typed = ''; ask(t); } } else typed += c;
  }
  draw();
});
process.stdout.on('resize', draw);
draw();
if (first && trust < 0) ask(first);
