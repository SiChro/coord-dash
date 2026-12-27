// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — state detection: screens (test/fixtures/screens), transcripts, and both together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectState, replyQuestion, screenBackground, screenDialog, screenError, screenSessionList, screenWorking, promptBox, screenMenu, screenMode } from '../src/state.js';
import { TranscriptReader, TranscriptSummary, promptText } from '../src/transcripts.js';

const screen = (name) => fs.readFileSync(new URL(`./fixtures/screens/${name}.txt`, import.meta.url), 'utf8').replace(/\n$/, '').split('\n');
const T0 = Date.parse('2026-12-07T10:00:00Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();

// Transcript records in the shape Claude Code writes (only the fields coord-dash reads).
const R = {
  prompt: (s, text, extra = {}) => ({ type: 'user', timestamp: at(s), uuid: `u${s}`, message: { role: 'user', content: text }, ...extra }),
  text: (s, text, stop = 'end_turn', extra = {}) => ({ type: 'assistant', timestamp: at(s), uuid: `a${s}`, message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: stop, usage: { input_tokens: 10, cache_read_input_tokens: 50000, cache_creation_input_tokens: 2000, output_tokens: 300 } }, ...extra }),
  tool: (s, id, name, input = {}) => ({ type: 'assistant', timestamp: at(s), uuid: `t${s}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use' } }),
  result: (s, id, content = 'ok') => ({ type: 'user', timestamp: at(s), uuid: `r${s}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } }),
};
function summary(records, day = '2026-12-07') {
  const s = new TranscriptSummary();
  const entries = records.flatMap((r) => s.add(r, { day }));
  return { s, entries };
}
const NOW = T0 + 120e3;
const claude = { instance: { pid: 1, status: null }, how: 'process' };

test('prompt boxes remove only their outer borders', () => {
  assert.equal(promptBox(['╭────────╮', '│> | │ | │', '╰────────╯']).text, '| │ |');
  assert.equal(promptBox(['────────', '> |', '────────']).text, '|');
});

test('TranscriptReader resets summaries after atomic replacement, even for larger files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-replaced-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, JSON.stringify(R.tool(0, 'q', 'AskUserQuestion', { questions: [{ question: 'Old question?' }] })) + '\n');
  const reader = new TranscriptReader(file);
  reader.update();
  assert.ok(reader.summary.waitingTool());
  for (const pad of [500, 1000]) {
    fs.writeFileSync(`${file}.new`, JSON.stringify(R.text(1, 'Done.' + ' '.repeat(pad))) + '\n');
    fs.renameSync(`${file}.new`, file);
    reader.update();
    assert.equal(reader.summary.waitingTool(), null);
    assert.equal(reader.summary.lastReply.text.trim(), 'Done.');
    assert.equal(reader.summary.turnEnded, true);
    assert.equal(reader.caughtUp, true);
  }
});

// ---- screens

test('screens: working, dialogs, errors, background count', () => {
  assert.equal(screenWorking(screen('working')), true);
  assert.equal(screenWorking(screen('idle')), false);
  assert.equal(screenBackground(screen('working')), 2);
  assert.equal(screenBackground(screen('idle')), null);

  const p = screenDialog(screen('permission'));
  assert.equal(p.kind, 'permission');
  assert.equal(p.question, 'Do you want to proceed?');
  assert.deepEqual(p.context, ['Bash command', 'rm -rf build/ && npm run build', 'Clean and rebuild the project']);
  assert.equal(p.options.length, 3);
  assert.match(p.options[0], /^1\. Yes$/);

  const e = screenDialog(screen('permission-edit'));
  assert.equal(e.kind, 'permission');
  assert.equal(e.question, 'Do you want to make this edit to app.js?');

  const c = screenDialog(screen('choice'));
  assert.equal(c.kind, 'choice');
  assert.equal(c.question, 'Which database should the new service use?');
  assert.deepEqual(c.options, ['1. SQLite', '2. PostgreSQL', '3. Type something.']);

  const padded = (name) => [...screen(name), ...Array(25).fill('')]; // a screen that isn't full yet
  assert.equal(screenWorking(padded('working')), true, 'empty rows below the content are ignored');
  assert.equal(screenBackground(padded('working')), 2);
  assert.equal(screenDialog(padded('permission')).kind, 'permission');
  assert.equal(screenDialog(screen('idle')), null);
  assert.equal(screenDialog(screen('working')), null);
  assert.match(screenError(screen('error')), /API Error: 529/);
  assert.equal(screenError(screen('idle')), null);
});

// ---- replies that wait for you

test('replyQuestion: a "Waiting on you" section, or a last paragraph that asks', () => {
  const w = replyQuestion('Done with the importer.\n\n## Waiting on you\n- Approve the schema change\n- Send the API key\n\n## Next\nI will continue with exports.');
  assert.equal(w, 'Waiting on you\n- Approve the schema change\n- Send the API key');
  assert.match(replyQuestion('Tests pass.\n\nShould I also update the README?'), /^Should I also update the README\?$/);
  assert.match(replyQuestion('Two options:\n\n**Which one do you prefer?**'), /prefer/);
  assert.equal(replyQuestion('All tests pass. I committed the fix.'), null);
  assert.equal(replyQuestion('Why did it fail? Because of the date format. Fixed now.'), null, 'a question in the middle is not one for you');
  assert.match(replyQuestion('**Questions for you**\n1. Keep the old API?\n2. Ship today?'), /Keep the old API/);
});

// ---- transcripts

test('promptText: what you typed, without reminders the client added; not tool results or command output', () => {
  assert.equal(promptText('Fix the build'), 'Fix the build');
  assert.equal(promptText('<system-reminder>context</system-reminder>\nFix the build'), 'Fix the build');
  assert.equal(promptText([{ type: 'text', text: 'Look at this' }, { type: 'image' }]), 'Look at this');
  assert.equal(promptText([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }]), null);
  assert.equal(promptText('<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>'), '/compact');
  assert.equal(promptText('<local-command-stdout>done</local-command-stdout>'), null);
  assert.equal(promptText(''), null);
});

test('TranscriptSummary: a turn from prompt to answer, tasks, tokens, reply entries', () => {
  const { s, entries } = summary([
    R.prompt(0, 'Make the tests pass'),
    R.tool(5, 'todo1', 'TodoWrite', { todos: [{ content: 'Run tests', status: 'completed' }, { content: 'Fix parser', activeForm: 'Fixing the parser', status: 'in_progress' }] }),
    R.result(6, 'todo1'),
    R.tool(10, 'b1', 'Bash', { command: 'npm test' }),
  ]);
  assert.equal(s.turnEnded, false);
  assert.deepEqual([...s.pending.keys()], ['b1']);
  assert.deepEqual(s.currentTask(), { from: 'tasks', text: 'Fixing the parser' });
  s.add(R.result(20, 'b1', '48 passed'));
  s.add(R.text(30, 'All 48 tests pass.'), { day: '2026-12-07' });
  assert.equal(s.turnEnded, true);
  assert.equal(s.pending.size, 0);
  assert.equal(s.lastReply.text, 'All 48 tests pass.');
  assert.equal(s.context, 52010);
  assert.equal(s.outputToday.tokens, 300);
  assert.deepEqual(entries.map((e) => [e.role, e.text]), [['you', 'Make the tests pass']]);
});

test('TranscriptSummary: TaskCreate/TaskUpdate, interrupts, API errors, questions and plans', () => {
  let { s } = summary([R.prompt(0, 'Go'), R.tool(1, 'c1', 'TaskCreate', { subject: 'Write the importer' }), R.result(2, 'c1', 'Task #3 created'),
    R.tool(3, 'u1', 'TaskUpdate', { taskId: '3', status: 'in_progress' }), R.result(4, 'u1')]);
  assert.deepEqual(s.currentTask(), { from: 'tasks', text: 'Write the importer' });

  ({ s } = summary([R.prompt(0, 'Go'), R.tool(1, 'b', 'Bash'), R.prompt(9, '[Request interrupted by user for tool use]')]));
  assert.equal(s.turnEnded, true);
  assert.equal(s.interrupted, true);
  assert.equal(s.lastPrompt.text, 'Go');

  ({ s } = summary([R.prompt(0, 'Go'), R.text(5, 'API Error: 500 Internal server error', 'stop_sequence', { isApiErrorMessage: true })]));
  assert.equal(s.turnEnded, true);
  assert.match(s.error.text, /API Error: 500/);

  ({ s } = summary([R.prompt(0, 'Go'), R.tool(5, 'q', 'AskUserQuestion', { questions: [{ question: 'Which database?' }] })]));
  assert.deepEqual(s.waitingTool().kind, 'question');
  assert.equal(s.waitingTool().text, 'Which database?');
  assert.deepEqual(s.asked().map((q) => q.question), ['Which database?']);
  ({ s } = summary([R.prompt(0, 'Plan it'), R.tool(5, 'p', 'ExitPlanMode', { plan: '1. …' })]));
  assert.equal(s.waitingTool().kind, 'plan');

  ({ s } = summary([R.prompt(0, 'sub'), R.text(1, 'from a subagent', 'end_turn', { isSidechain: true })]));
  assert.equal(s.lastReply, null, 'subagent records are left out');
});

test('TranscriptReader: reads appended lines only, waits for an unfinished line, survives odd lines and multi-byte text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-transcript-'));
  const file = path.join(dir, 't.jsonl');
  const line = (r) => `${JSON.stringify(r)}\n`;
  fs.writeFileSync(file, line(R.prompt(0, 'Schöne Grüße 👋')) + 'not json\n' + `${'{"type":"api-request-blob","x":"'}${'y'.repeat(100)}"}\n`);
  const got = [];
  const r = new TranscriptReader(file, { onEntry: (e, end) => got.push([e.role, e.text, end]) });
  r.update();
  assert.deepEqual(got.map((g) => g[1]), ['Schöne Grüße 👋']);
  assert.equal(r.caughtUp, true);
  const half = line(R.text(5, 'Hallo zurück ✓'));
  fs.appendFileSync(file, half.slice(0, 20));
  r.update();
  assert.equal(got.length, 1, 'an unfinished line waits');
  fs.appendFileSync(file, half.slice(20));
  r.update();
  assert.deepEqual(got.map((g) => g[1]), ['Schöne Grüße 👋', 'Hallo zurück ✓']);
  assert.equal(got[1][2], fs.statSync(file).size, 'entry offset = end of its line');
  // starting in the middle (resume): the cut first line is skipped
  const later = [];
  new TranscriptReader(file, { from: 5, onEntry: (e) => later.push(e.text) }).update();
  assert.deepEqual(later, ['Hallo zurück ✓']);
});

test('slash commands keep their arguments; a compaction summary is not a prompt; tokens count once per message', () => {
  assert.equal(promptText('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>check login\nand <b>logout</b></command-args>'), '/review check login\nand <b>logout</b>');
  assert.equal(promptText('<command-args>x y</command-args><command-name>/fix</command-name>'), '/fix x y');
  assert.equal(promptText('<command-name>/compact</command-name>\n<command-args></command-args>'), '/compact');
  const { s, entries } = summary([R.prompt(0, 'Go'), R.text(5, 'Done.'), R.prompt(9, 'This session is being continued from…', { isCompactSummary: true })]);
  assert.deepEqual(entries.map((e) => e.text), ['Go', 'Done.']);
  assert.equal(s.lastPrompt.text, 'Go');
  assert.equal(s.turnEnded, true, 'and the agent is not working because of it');
  const part = (t, tokens) => { const r = R.text(t, 'x'); r.message.id = 'm1'; r.message.usage.output_tokens = tokens; return r; };
  assert.equal(summary([part(0, 100), part(1, 100), part(2, 150), R.text(3, 'y')]).s.outputToday.tokens, 450);
});

// ---- screen + transcript together

test('detectState: each signal and the order they are trusted in', () => {
  const working = summary([R.prompt(0, 'Go'), R.tool(5, 'b', 'Bash')]).s;
  const done = summary([R.prompt(0, 'Go'), R.text(60, 'Done. Tests pass.')]).s;
  const asks = summary([R.prompt(0, 'Go'), R.text(60, 'Done.\n\nShall I deploy it?')]).s;
  const failed = summary([R.prompt(0, 'Go'), R.text(60, 'API Error: 529 overloaded', 'stop_sequence', { isApiErrorMessage: true })]).s;
  const d = (o) => detectState({ running: true, pane: { command: 'claude' }, claude, now: NOW, ...o });

  assert.equal(detectState({ running: false }).state, 'missing');
  assert.equal(d({ pane: { command: 'bash' }, claude: null, screen: screen('shell') }).state, 'no-claude');
  assert.equal(d({ pane: { command: 'htop' }, claude: null }).state, 'other');
  assert.equal(d({ pane: { command: '2.1.40' }, claude: null, screen: screen('idle') }).state, 'idle', 'a version number is Claude Code');

  // the screen comes first: a dialog wins over everything
  const perm = d({ screen: screen('permission'), summary: working });
  assert.equal(perm.state, 'permission');
  assert.equal(perm.reason, 'screen: permission dialog');
  assert.equal(d({ screen: screen('choice'), summary: working }).state, 'question');
  assert.equal(d({ screen: screen('working'), summary: done }).state, 'working', 'screen says working even if the transcript lags');

  // then the transcript
  assert.equal(d({ screen: screen('idle'), summary: working }).state, 'working');
  assert.equal(d({ screen: screen('idle'), summary: done }).state, 'idle');
  const q = d({ screen: screen('idle'), summary: asks });
  assert.equal(q.state, 'question');
  assert.equal(q.question, 'Shall I deploy it?');
  const e = d({ screen: screen('error'), summary: failed });
  assert.equal(e.state, 'error');
  assert.match(e.error, /529/);
  assert.equal(d({ screen: screen('error'), summary: done }).state, 'idle', 'an old error line on screen is ignored when the transcript says all is fine');
  assert.equal(d({ screen: screen('error'), summary: null }).state, 'error', 'without a transcript the screen decides');
  const qtool = summary([R.prompt(0, 'Go'), R.tool(5, 'q', 'AskUserQuestion', { questions: [{ question: 'Ship today?' }] })]).s;
  assert.equal(d({ screen: screen('idle'), summary: qtool }).state, 'question');

  // Claude Code's own status
  assert.equal(d({ screen: screen('idle'), summary: null, claude: { instance: { pid: 1, status: 'busy' }, how: 'process' } }).state, 'working');
  assert.equal(d({ screen: screen('idle'), summary: null, claude: { instance: { pid: 1, status: 'idle' }, how: 'process' } }).state, 'idle');

  // a turn that never finished and nothing for a long time: unknown, not "working"
  assert.equal(d({ screen: screen('idle'), summary: working, now: T0 + 3600e3 }).state, 'unknown');
  // interrupted: idle, even if the last reply asked something
  const intr = summary([R.prompt(0, 'Go'), R.text(5, 'Shall I?'), R.prompt(9, '[Request interrupted by user]')]).s;
  assert.equal(d({ screen: screen('idle'), summary: intr }).state, 'idle');
});

test('Claude Code\'s list of conversations is its own state: never idle, so nothing queued is typed there', () => {
  assert.deepEqual(screenSessionList(screen('session-list')), { needInput: 2, completed: 2 });
  for (const n of ['idle', 'working', 'permission', 'choice', 'error', 'shell']) assert.equal(screenSessionList(screen(n)), null, n);
  const done = summary([R.prompt(0, 'Go'), R.text(60, 'Done. Tests pass.')]).s;
  const d = detectState({ running: true, pane: { command: 'claude' }, claude, screen: [...screen('session-list'), '', ''], summary: done, now: NOW });
  assert.equal(d.state, 'sessions');
  assert.match(d.reason, /2 waiting for input/);
});

test('the input box: typed text counts, hints and suggestions (dim) do not; none visible = null', () => {
  const box = (inside) => ['● Done.', '', '─'.repeat(40), ...inside, '─'.repeat(40), '  ⏵⏵ auto mode on'];
  assert.deepEqual(promptBox(box(['❯ '])), { text: '' });
  assert.deepEqual(promptBox(box(['❯ \x1b[7mT\x1b[27m\x1b[2mry "fix the tests"\x1b[22m'])), { text: '' });
  assert.deepEqual(promptBox(box(['❯ \x1b[2mcommit this\x1b[0m'])), { text: '' });
  assert.deepEqual(promptBox(box(['❯ do not', '  send this\x1b[7m \x1b[0m'])), { text: 'do not\n  send this' });
  assert.equal(promptBox(['$ ls', 'a b', '$ ']), null);
});

test('menus, wrapped questions and quoted words', () => {
  assert.equal(screenMenu(['Resume a conversation', '❯ fix the bug', '  add tests', '', 'Enter to select · Esc to cancel']), true);
  assert.equal(screenMenu(['─'.repeat(40), '❯ ', '─'.repeat(40), '  esc to cancel']), false, 'an input box: no menu');
  const d = screenDialog([' Edit file', ' Do you want to make this edit to', ' a-very-long-name.test.js?', ' ❯ 1. Yes', '   2. No']);
  assert.equal(d.question, 'Do you want to make this edit to a-very-long-name.test.js?');
  assert.deepEqual(d.options.length, 2);
  assert.equal(screenWorking(['● Press esc to interrupt it whenever you like.']), false);
  assert.equal(screenWorking(['✻ Thinking… (esc to interrupt · 12s)']), true);
});

test('the permission mode of Claude Code, from its last lines only', () => {
  const box = ['● ready', '────────', '❯ ', '────────'];
  assert.equal(screenMode([...box, '  ⏵⏵ auto mode on (shift+tab to cycle)']), 'auto');
  assert.equal(screenMode([...box, '  ⏵⏵ accept edits on (shift+tab to cycle) · ← 2 agents', '']), 'acceptEdits');
  assert.equal(screenMode([...box, '  ⏸ plan mode on (shift+tab to cycle)']), 'plan');
  assert.equal(screenMode([...box, '  ? for shortcuts']), 'manual');
  assert.equal(screenMode(['the text says: auto mode on', ...Array(9).fill('x'), ...box]), null);
});
