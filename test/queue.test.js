// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — "send when idle" (src/queue.js) with a fake clock, fake agents and a fake send.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { Queue } from '../src/queue.js';

function rig({ locked = () => false, fail = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-queue-'));
  const cfg = normalizeConfig({ stateDir: dir, controls: { idleSec: 10 } });
  let clock = Date.parse('2026-12-09T10:00:00Z');
  const cards = new Map();
  const sent = [];
  const logged = [];
  const state = { why: null, input: 0 };
  const make = () => new Queue(cfg, {
    send: async (s, text, begin) => {
      if (fail === 'before') throw new Error('no such session');
      if (state.why) return state.why;
      if (!begin()) return 'no longer wanted';
      if (fail) throw new Error('Enter was not pressed');
      sent.push([s, text]);
      return null;
    },
    lastInput: () => state.input,
    isLocked: locked, cardOf: (s) => cards.get(s), log: (e) => logged.push(e), now: () => clock,
  });
  return { cfg, dir, state, cards, sent, logged, make, q: make(), tick: (sec) => { clock += sec * 1000; }, at: () => clock };
}

test('a waiting message is sent once the agent has been idle long enough, the oldest first, one per idle moment', async () => {
  const r = rig();
  const a = r.q.add('agent', 'first');
  r.q.add('agent', 'second');
  r.q.add('other', 'for other');
  r.cards.set('agent', { state: 'working', since: r.at() });
  r.cards.set('other', { state: 'question', since: r.at() });
  assert.equal(await r.q.tick(), 0, 'working: wait');
  r.tick(5);
  r.cards.set('agent', { state: 'idle', since: r.at() });
  r.tick(9);
  assert.equal(await r.q.tick(), 0, 'idle 9 s: not yet');
  r.tick(1);
  assert.equal(await r.q.tick(), 1);
  assert.deepEqual(r.sent, [['agent', 'first']]);
  assert.equal(r.q.list('agent').find((i) => i.id === a.id).status, 'sent');
  r.tick(5);
  assert.equal(await r.q.tick(), 0, 'still the same idle moment: the agent hasn\'t picked the first one up yet');
  r.cards.set('agent', { state: 'working', since: r.at() });
  r.tick(30);
  r.cards.set('agent', { state: 'idle', since: r.at() });
  r.tick(10);
  assert.equal(await r.q.tick(), 1);
  assert.deepEqual(r.sent.map((x) => x[1]), ['first', 'second']);
  assert.deepEqual(r.logged.map((e) => [e.action, e.session, e.chars]), [['queue-sent', 'agent', 5], ['queue-sent', 'agent', 6]]);
  assert.equal(r.q.list('other')[0].status, 'waiting', 'an agent asking a question is not idle');
});

test('change and cancel only waiting messages; kept across a restart, privately', async () => {
  const r = rig();
  const a = r.q.add('agent', 'draft');
  const b = r.q.add('agent', 'never mind');
  assert.equal(r.q.change(a.id, 'final text').text, 'final text');
  assert.equal(r.q.cancel(b.id).status, 'cancelled');
  assert.equal(r.q.cancel(b.id), null, 'already cancelled');
  assert.equal(r.q.change('nope', 'x'), null);
  assert.equal(fs.statSync(path.join(r.dir, 'queue.json')).mode & 0o777, 0o600);
  const again = r.make();
  assert.deepEqual(again.list().map((i) => [i.text, i.status]), [['final text', 'waiting'], ['never mind', 'cancelled']]);
});

test('read-only agents get nothing; a failed send is marked, not retried; no reaction for 2 minutes: the next one goes', async () => {
  let ro = true;
  const r = rig({ locked: () => ro });
  r.q.add('agent', 'one');
  r.q.add('agent', 'two');
  r.cards.set('agent', { state: 'idle', since: r.at() });
  r.tick(60);
  assert.equal(await r.q.tick(), 0, 'read-only');
  ro = false;
  assert.equal(await r.q.tick(), 0, 'held: read-only mode was on, so it needs an OK');
  for (const i of r.q.list()) { assert.equal(i.held, true); r.q.release(i.id); }
  assert.equal(await r.q.tick(), 1);
  r.tick(121);
  assert.equal(await r.q.tick(), 1, 'the agent never looked busy: after 2 minutes the next one');
  const f = rig({ fail: true });
  f.q.add('gone', 'x');
  f.cards.set('gone', { state: 'idle', since: f.at() });
  f.tick(20);
  await f.q.tick();
  assert.deepEqual([f.q.list()[0].status, f.q.list()[0].error], ['failed', 'Enter was not pressed']);
  f.tick(200);
  assert.equal(await f.q.tick(), 0, 'a failed message is never typed again by itself');
  assert.equal(f.q.release(f.q.list()[0].id).status, 'waiting', 'but on request');
});

test('the look at the screen decides: a message waits while it is refused, after your own input, and on an old card', async () => {
  const r = rig();
  r.q.add('agent', 'one');
  r.cards.set('agent', { state: 'idle', since: r.at(), checkedAt: r.at() });
  r.tick(60);
  assert.equal(await r.q.tick(), 0, 'a card from a minute ago proves nothing');
  r.cards.get('agent').checkedAt = r.at();
  r.state.input = r.at();
  assert.equal(await r.q.tick(), 0, 'something was just typed');
  r.tick(11);
  r.state.why = 'it is showing a question';
  assert.equal(await r.q.tick(), 0);
  assert.deepEqual([r.q.list()[0].status, r.q.list()[0].why], ['waiting', 'it is showing a question']);
  r.state.why = null;
  assert.equal(await r.q.tick(), 1);
  const g = rig({ fail: 'before' });
  g.q.add('gone', 'x');
  g.cards.set('gone', { state: 'idle', since: g.at() - 60e3 });
  await g.q.tick();
  assert.equal(g.q.list()[0].status, 'waiting', 'nothing was typed, so nothing failed');
});

test('stopped while typing: marked, never typed twice', () => {
  const r = rig();
  r.q.add('agent', 'deploy');
  r.q.items[0].status = 'sending';
  r.q.save();
  const again = r.make();
  assert.equal(again.list()[0].status, 'failed');
  assert.match(again.list()[0].error, /stopped while typing/);
});

test('rechecks readiness before typing and remembers sends after restart', async () => {
  const r = rig();
  r.q.add('agent', 'one');
  r.q.add('agent', 'two');
  r.cards.set('agent', { state: 'idle', since: r.at() - 60000 });
  r.q.send = async (s, text, begin) => {
    r.cards.get(s).state = 'question';
    assert.equal(begin(), false);
    return 'no longer wanted';
  };
  assert.equal(await r.q.tick(), 0);
  r.cards.get('agent').state = 'idle';
  const q = r.make();
  assert.equal(await q.tick(), 1);
  assert.equal(await r.make().tick(), 0);
});

test('saved queue identity rejects a replacement and checks the final look', async (t) => {
  const r = rig();
  t.after(() => fs.rmSync(r.dir, { recursive: true, force: true }));
  let key = 123;
  r.q.sessionKey = () => key;
  r.cards.set('agent', { state: 'working', since: r.at() });
  r.q.add('agent', 'for the original');
  const q = r.make();
  q.sessionKey = () => key;
  q.send = async (s, text, begin) => begin({ pid: key }) ? null : 'session changed';
  r.cards.delete('agent');
  assert.equal(await q.tick(), 0);
  key = 456;
  r.cards.set('agent', { state: 'idle', since: r.at() - 60000 });
  assert.equal(await q.tick(), 0);
  assert.deepEqual([q.list()[0].status, /started anew/.test(q.list()[0].error)], ['failed', true], 'said, not waiting for ever');
  key = 123;
  assert.ok(q.release(q.list()[0].id), 'you can still send it');
  q.send = async (s, text, begin) => begin({ pid: 456 }) ? null : 'session changed';
  assert.equal(await q.tick(), 0, 'replacement during screen check');
  q.send = async (s, text, begin) => begin({ pid: key }) ? null : 'session changed';
  assert.equal(await q.tick(), 1, 'original still accepts its own message');
});
