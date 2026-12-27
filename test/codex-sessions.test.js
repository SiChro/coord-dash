// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { matchCodexSessions } from '../src/codex-sessions.js';
import { CodexSummary } from '../src/codex-transcripts.js';
import { TranscriptImport } from '../src/import.js';
import { Input } from '../src/input.js';
import { detectState, promptBox } from '../src/state.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const time = Date.now() - 1000;
const stamp = new Date(time).toISOString();
const record = (payload) => ({ timestamp: stamp, type: 'event_msg', payload });
const modern = (type, text, id) => record({ type: 'item_completed', item: { type, id, content: [{ type: 'text', text }] } });
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const d = new Date(time);
  const dir = path.join(root, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const file = (id, message, extra = {}) => {
    const f = path.join(dir, `rollout-test-${id}.jsonl`);
    fs.writeFileSync(f, [JSON.stringify({ type: 'session_meta', timestamp: stamp, payload: { id, timestamp: stamp, cwd: '/project', thread_source: 'user', ...extra } }), JSON.stringify(modern('UserMessage', message, id))].join('\n') + '\n');
    return f;
  };
  return { root, file };
}
const parent = new Map([[10, 1], [20, 10]]);
parent.command = new Map([[20, 'codex']]); parent.stat = new Map([[20, 'S+']]);
const pane = { name: 'one', panePid: 10, cwd: '/project', screen: [] };
let n = 0; // every look is another program: what was found for one is kept
const details = async () => ({ start: time - 100 - ++n, args: 'codex' });

test('matches only a clearly identified foreground conversation', async (t) => {
  const f = fixture(t); const a = f.file(A, 'first'); f.file(B, 'second');
  const match = (p = pane, opts = {}) => matchCodexSessions(f.root, [p], parent, { details, ...opts });
  assert.equal((await match()).get('one').transcript, null);
  assert.equal((await match({ ...pane, screen: ['first'] })).get('one').transcript, a);
  assert.equal((await match(pane, { hint: () => ({ provider: 'codex', id: A }) })).get('one').transcript, a);
  assert.equal((await match(pane, { details: async () => ({ start: time, args: `codex resume ${A}` }) })).get('one').transcript, a);
  const C = 'cccccccc-0000-4000-8000-000000000003';
  f.file(C, 'helper', { parent_thread_id: B });
  assert.equal((await match(pane, { hint: () => ({ provider: 'codex', id: C }) })).get('one').transcript, null);
  const one = async () => ({ start: time - 50, args: 'codex' });
  assert.equal((await match({ ...pane, screen: ['first'] }, { details: one })).get('one').transcript, a);
  assert.equal((await match(pane, { details: one })).get('one').transcript, a, 'kept when its message has scrolled away');
  parent.stat.set(20, 'T'); assert.equal((await match()).size, 0); parent.stat.set(20, 'S+');
});

test('does not attribute an unseen conversation merely because it is the only one in the folder', async (t) => {
  const f = fixture(t);
  const a = f.file(A, 'a separate conversation');
  const opts = { details: async () => ({ start: time - 100, args: 'codex' }) };
  assert.equal((await matchCodexSessions(f.root, [pane], parent, opts)).get('one').transcript, null);
  assert.equal((await matchCodexSessions(f.root, [{ ...pane, screen: ['a separate conversation'] }], parent, opts)).get('one').transcript, a);
});

test('summarises messages, commands, turns and limits', () => {
  const s = new CodexSummary();
  assert.equal(s.add(record({ type: 'user_message', message: 'Hello' })).length, 1);
  assert.equal(s.add(modern('UserMessage', 'Hello', 'item-1')).length, 0);
  s.add(record({ type: 'item_completed', item: { type: 'CommandExecution', id: 'cmd', command: ['/bin/bash', '-lc', 'npm test'], aggregated_output: 'ok', exit_code: 0 } }));
  assert.equal(s.events.find((x) => x.kind === 'tool').input.command, 'npm test');
  assert.equal(s.events.find((x) => x.kind === 'result').text, 'ok');
  s.add(record({ type: 'token_count', info: { last_token_usage: { input_tokens: 123 } }, rate_limits: { primary: { used_percent: 5 } } }));
  s.add(record({ type: 'task_complete' }));
  assert.equal(s.context, 123); assert.equal(s.rateLimits.primary.used_percent, 5); assert.equal(s.turnEnded, true);
});

test('duplicate message memory expires and stays bounded without timestamps advancing', () => {
  const s = new CodexSummary();
  for (let i = 0; i < 10000; i++) {
    s.add(record({ type: 'agent_message', message: `Reply ${i}` }));
    s.events.length = 0;
  }
  assert.ok(s.recent.size <= 1000);
  s.add({ type: 'event_msg', timestamp: '2099-01-01T00:00:00Z', payload: { type: 'task_complete' } });
  assert.equal(s.recent.size, 0);
});

test('imports once across updates and restart', async (t) => {
  const f = fixture(t); const file = f.file(A, 'first');
  const output = []; const root = path.join(f.root, 'replies');
  const store = { root, dir: (s) => path.join(root, s), appendAll: (s, days, extras) => { fs.mkdirSync(path.join(root, s), { recursive: true }); for (const [name, text] of extras) fs.appendFileSync(path.join(root, s, name), text); for (const [, text] of days) output.push(text); } };
  const cfg = { timeZone: 'UTC', status: { intervalSec: 5 } };
  let importer = new TranscriptImport(cfg, store);
  fs.appendFileSync(file, JSON.stringify(record({ type: 'user_message', message: 'first' })) + '\n'); // older versions write both
  await importer.step(new Map([[file, 'one']]));
  importer = new TranscriptImport(cfg, store);
  await importer.step(new Map([[file, 'one']]));
  assert.equal(output.join('').match(/first/g).length, 1);
});

test('Codex screens are guarded and answers stay in the terminal', async () => {
  const screen = ['Would you like to run the following command?', '› 1. Yes, proceed (y)', '  2. No'];
  assert.equal(detectState({ running: true, pane: { command: 'bash' }, claude: { instance: { foreground: true } }, screen }).state, 'permission');
  assert.equal(detectState({ running: true, pane: { command: 'codex' }, claude: { instance: { foreground: true } }, screen: ['• Working (12s • esc to interrupt)'] }).state, 'working');
  assert.equal(promptBox(['────────', '› \u001b[2mAsk Codex to do anything\u001b[0m', '────────']).text, '');
  const input = new Input({}); input.look = async () => ({ codex: true, screen, dialog: {} });
  await assert.rejects(input.answer('one', 'id', 1), { code: 'open' });
});
