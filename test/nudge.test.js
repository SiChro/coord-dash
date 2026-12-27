// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Nudges, NUDGE_TEXT } from '../src/nudge.js';

function setup(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nudge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = { now: 1e6, input: 0, reply: null, card: { state: 'idle', since: 0 }, locked: false, waiting: false, clock: '12:00', logs: [] };
  const cfg = { stateDir: dir, timeZone: 'UTC', status: { intervalSec: 5 } };
  const opts = { now: () => data.now, cardOf: () => data.card, lastInput: () => data.input, lastReply: () => data.reply, isLocked: () => data.locked, waiting: () => data.waiting, clock: () => data.clock, log: (x) => data.logs.push(x), send: async (s, text, begin) => { if (begin()) data.input = data.now; return null; }, ...overrides };
  return { data, cfg, opts, n: new Nudges(cfg, opts) };
}

test('validates settings atomically and cleans text', (t) => {
  const { n } = setup(t);
  assert.equal(n.get('a').text, NUDGE_TEXT);
  assert.throws(() => n.set('a', { on: true, minutes: 0 }), { status: 400 });
  assert.equal(n.get('a').on, false);
  assert.throws(() => n.set('a', { from: '12:00' }), { status: 400 });
  assert.equal(n.set('a', { text: 'a\r\nb\u0000' }).text, 'a\nb');
});

test('waits for idle, fresh status, input, queue, read-only and hours', async (t) => {
  const { n, data } = setup(t);
  n.set('a', { on: true, minutes: 1, from: '22:00', to: '03:00' });
  assert.match(n.get('a').why, /hours/);
  data.clock = '23:00'; data.locked = true;
  assert.match(n.get('a').why, /read-only/);
  data.locked = false; data.waiting = true;
  assert.match(n.get('a').why, /first/);
  data.waiting = false;
  for (const state of ['question', 'permission', 'error', 'menu', 'working', 'no-claude', 'missing']) {
    data.card.state = state; assert.ok(n.get('a').why, state); assert.equal(await n.tick(), 0);
  }
  data.card = { state: 'idle', since: data.now - 1000 };
  assert.ok(n.get('a').why);
  data.card = { state: 'idle', since: 0, checkedAt: data.now - 20000 };
  assert.match(n.get('a').why, /current/);
  data.card.checkedAt = data.now; data.input = data.now;
  assert.ok(n.get('a').why);
  data.input = 0;
  assert.equal(await n.tick(), 1);
  assert.equal(await n.tick(), 0);
  assert.deepEqual(data.logs, [{ action: 'nudge', session: 'a', n: 1 }]);
});

test('done and limit reset on a person’s input or a setting change', async (t) => {
  const { n, data } = setup(t);
  n.set('a', { on: true, minutes: 1, max: 1 });
  await n.tick();
  assert.equal(n.get('a').state, 'limit');
  data.reply = { time: data.now + 1, text: ' **"ALL DONE".** ' };
  assert.equal(n.get('a').state, 'done');
  data.input = data.now + 2; data.now += 3;
  assert.equal(n.get('a').sent, 0);
  assert.equal(n.get('a').state, 'waiting');
  n.set('a', { max: 0 });
  assert.equal(n.get('a').state, 'waiting');
});

test('records before typing, recovers interrupted sends, and isolates errors', async (t) => {
  let n, cfg;
  const x = setup(t, { send: async (s, text, begin) => {
    assert.equal(begin(), true);
    const disk = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'nudges.json')));
    assert.equal(disk.find(([name]) => name === s)[1].state, 'sending');
    if (s === 'a') throw new Error('broken');
    return null;
  } });
  ({ n, cfg } = x);
  n.set('a', { on: true, minutes: 1 }); n.set('b', { on: true, minutes: 1 });
  assert.equal(await n.tick(), 1);
  assert.equal(n.get('a').state, 'failed');
  assert.equal(fs.statSync(path.join(cfg.stateDir, 'nudges.json')).mode & 0o777, 0o600);
  const loaded = new Nudges(cfg, x.opts);
  assert.equal(loaded.get('a').state, 'failed');
  assert.equal(loaded.set('a', { on: true }).state, 'waiting');
  fs.writeFileSync(path.join(cfg.stateDir, 'nudges.json'), '{');
  assert.deepEqual(new Nudges(cfg, x.opts).list(), []);
});

test('overlapping ticks do not type twice and interrupted sends stay failed', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const x = setup(t, { send: async (s, text, begin) => { assert.equal(begin(), true); await gate; return null; } });
  x.n.set('a', { on: true, minutes: 1 });
  const first = x.n.tick();
  assert.equal(await x.n.tick(), 0);
  assert.equal(new Nudges(x.cfg, x.opts).get('a').state, 'failed');
  release();
  assert.equal(await first, 1);
});

test('settings from another browser cannot reset the limit, including after restart', async (t) => {
  const x = setup(t);
  x.n.set('a', { on: true, minutes: 1, max: 1 });
  await x.n.tick();
  x.n.set('a', { on: true, text: 'Again' });
  x.data.now += 120000;
  assert.equal(await x.n.tick(), 0);
  assert.equal(new Nudges(x.cfg, x.opts).get('a').state, 'limit');
});

test('remembers ALL DONE even if a later reply appears', async (t) => {
  const x = setup(t);
  x.n.set('a', { on: true, minutes: 1 });
  await x.n.tick();
  x.data.reply = { time: x.data.now + 1, text: 'ALL DONE' };
  assert.equal(x.n.get('a').state, 'done');
  x.data.reply = { time: x.data.now + 2, text: 'Another reply' };
  assert.equal(new Nudges(x.cfg, x.opts).get('a').state, 'done');
  assert.equal(x.n.set('a', { on: true, again: true }).state, 'waiting', 'switching it on again begins anew');
});

test('does not send to a replacement session or an unseen session', async (t) => {
  let key = 123, look = 123;
  const x = setup(t, { sessionKey: () => key, send: async (s, text, begin) => begin({ pid: look }) ? null : 'no longer wanted' });
  x.n.set('a', { on: true, minutes: 1 });
  look = 456;
  assert.equal(await x.n.tick(), 0);
  key = 456;
  assert.match(x.n.get('a').why, /changed/);
  assert.equal(await x.n.tick(), 0);
});

test('a chat that has only just started: the timer belongs to it as soon as it is seen', async (t) => {
  let key = null;
  const x = setup(t, { sessionKey: () => key, send: async (s, text, begin) => (begin({ pid: 7 }) ? null : 'no longer wanted') });
  x.n.set('a', { on: true, minutes: 1 });
  key = 7;
  assert.equal(await x.n.tick(), 1);
  key = 8;
  x.data.now += 3600e3;
  assert.match(x.n.get('a').why, /changed/);
});

test('waits while somebody writes a message in a browser', async (t) => {
  const x = setup(t);
  x.n.set('a', { on: true, minutes: 1 });
  x.n.writing('a');
  assert.match(x.n.get('a').why, /writing/);
  assert.equal(await x.n.tick(), 0);
  x.data.now += 121e3;
  assert.equal(await x.n.tick(), 1);
});
