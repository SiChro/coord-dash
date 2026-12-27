// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Chats } from '../src/chats.js';
import { Nudges } from '../src/nudge.js';
import { Developments } from '../src/orchestrator/dev.js';
import { workPrompt } from '../src/orchestrator/prompts.js';

test('cleanup keeps damaged dates, pinned and busy chats, and ignores invalid settings', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const day = 86400000, now = 20000 * day;
  const cfg = { stateDir: dir, local: { keepDays: '1' } };
  const chats = new Chats(cfg, { now: () => now, pinned: (id) => id.startsWith('4') });
  const id = (n) => String(n).repeat(36);
  for (const [n, updated, temp] of [[1, null, true], [2, '1', true], [3, 1, false], [4, 1, true], [5, 1, true], [6, now + 1, true], [7, 1, 'true']]) chats.save({ id: id(n), title: 'Chat', updated, temp, messages: [] });
  chats.busy.add(id(5));
  chats.tidy();
  assert.equal(chats.list().length, 7);
  cfg.local.keepDays = 1;
  chats.tidy();
  assert.deepEqual(new Set(chats.list().map((c) => c.id)), new Set([1, 2, 4, 5, 6].map(id)));
});

test('a title written during naming or before naming is kept', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const chats = new Chats({ stateDir: dir }, { llm: { async *chat() { await gate; yield 'New title'; } } });
  const id = 'a'.repeat(36);
  chats.save({ id, title: 'Mine', messages: [] });
  const naming = chats.nameIt(id, {});
  chats.rename(id, 'Mine');
  release();
  await naming;
  await chats.nameIt(id, {});
  assert.equal(chats.get(id).title, 'Mine');
});

test('a timer waits for the session identity and for writing before it was enabled', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let key = null, now = 1e6;
  const n = new Nudges({ stateDir: dir }, { now: () => now, sessionKey: () => key, cardOf: () => ({ state: 'idle', since: 0 }), send: async (s, text, begin) => begin({ pid: key }) ? null : 'stopped' });
  n.set('a', { on: false, minutes: 1 });
  n.writing('a');
  n.set('a', { on: true });
  assert.equal(await n.tick(), 0);
  key = 7;
  assert.match(n.get('a').why, /writing/);
  now += 121e3;
  assert.equal(await n.tick(), 1);
});

test('automatic teams ignore unused unavailable workers', async () => {
  const d = new Developments({ adapters: {} });
  assert.deepEqual(await d.parse({ mode: 'auto', workers: [{ provider: 'local', model: 'gone' }], rules: {} }, 'codex'), { mode: 'auto', workers: [], rules: {} });
});

test('the whole owner request reaches the worker', () => {
  const wish = 'a'.repeat(5000) + 'END OF REQUEST';
  const run = { goal: 'Part', criteria: 'Correct', profile: { wish } };
  const prompt = workPrompt(run, { baseline: [], project: { protect: [], scope: [], checks: [] } });
  assert.ok(prompt.includes(wish));
  assert.match(prompt, /written by the lead/);
});
