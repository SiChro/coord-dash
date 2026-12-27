// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — the Settings page's store and the notifier (fake clock, fake ntfy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { Settings, FIELDS, validate } from '../src/settings.js';
import { Notifier, buildMessage, inQuietHours } from '../src/notify.js';

const field = (key) => FIELDS.find((f) => f.key === key);
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-settings-')), 'settings.json');

test('notification retries respect changed settings and quiet hours', async () => {
  for (const change of [
    (c) => { c.notify.enabled = false; },
    (c) => { c.notify.events.finished = false; },
    (c) => { c.notify.sessions.agent = { finished: false }; },
    (c) => { Object.assign(c.quiet, { enabled: true, from: '00:00', to: '23:59' }); },
  ]) {
    const w = rig({ replies: [503] });
    const card = { name: 'agent', state: 'idle', since: 1 };
    w.n.monitor.cards.set('agent', card);
    const sending = w.n.fire('agent', card, 'finished', 60e3);
    await new Promise((r) => setImmediate(r));
    change(w.cfg);
    await w.advance(10);
    await sending;
    assert.equal(w.sent.length, 1);
    assert.equal(w.n.history[0].status, 'skipped');
  }
});

test('notification responses release their bodies for success and failure', async () => {
  for (const status of [200, 403, 503]) {
    let cancelled = false;
    const n = new Notifier(normalizeConfig({}), { fetchFn: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status }) });
    const result = await n.post({ title: 'Test' });
    assert.equal(result.ok, status === 200);
    assert.equal(cancelled, true);
  }
});

// ---- settings

test('validate: each kind of setting, with plain messages', () => {
  assert.equal(validate(field('notify.enabled'), true), true);
  assert.throws(() => validate(field('notify.enabled'), 'yes'), /on or off/);
  assert.equal(validate(field('notify.delaySec'), '45'), 45);
  assert.throws(() => validate(field('notify.delaySec'), 601), /from 0 to 600/);
  assert.throws(() => validate(field('notify.delaySec'), 1.5), /whole number/);
  assert.equal(validate(field('notify.server'), ' https://ntfy.example.ts.net/ '), 'https://ntfy.example.ts.net');
  assert.equal(validate(field('notify.server'), ''), '');
  for (const bad of ['ntfy.example', 'ftp://x', 'javascript:alert(1)', 'https://u:p@x', 'https://x/?a=1']) assert.throws(() => validate(field('notify.server'), bad), undefined, bad);
  assert.equal(validate(field('notify.topic'), 'agents_42'), 'agents_42');
  assert.throws(() => validate(field('notify.topic'), 'my topic'), /letters, digits/);
  assert.equal(validate(field('quiet.from'), '07:30'), '07:30');
  assert.throws(() => validate(field('quiet.from'), '24:00'), /07:00/);
  assert.equal(validate(field('timeZone'), 'America/New_York'), 'America/New_York');
  assert.throws(() => validate(field('timeZone'), 'Mars/Base'), /Unknown time zone/);
  assert.deepEqual(validate(field('sessions'), 'a, b,a'), ['a', 'b']);
  assert.throws(() => validate(field('sessions'), 'a, ../b'), /not a tmux session name/);
  assert.deepEqual(validate(field('notify.sessions'), { agent: { finished: false } }), { agent: { finished: false } });
  assert.throws(() => validate(field('notify.sessions'), { agent: { deploy: true } }), /Unknown event/);
  assert.throws(() => validate(field('notify.token'), 'abc\ndef'), /control characters/);
});

test('Settings: saved to their own private file, applied at once, reset to the config file\'s value', () => {
  const cfg = normalizeConfig({ stateDir: '/tmp/x', timeZone: 'Europe/Berlin', log: { keepDays: 90 } });
  const file = tmpFile();
  const s = new Settings(cfg, file);
  let r = s.update({ 'notify.server': 'https://ntfy.example', 'notify.topic': 'agents', 'notify.enabled': true, 'log.keepDays': 30, 'notify.token': 'tk_secret' });
  assert.deepEqual(r.saved.sort(), ['log.keepDays', 'notify.enabled', 'notify.server', 'notify.token', 'notify.topic']);
  assert.equal(cfg.notify.server, 'https://ntfy.example');
  assert.equal(cfg.log.keepDays, 30, 'live');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const d = s.describe().flatMap((g) => g.fields);
  const tok = d.find((f) => f.key === 'notify.token');
  assert.deepEqual([tok.isSet, tok.value, tok.default], [true, undefined, null], 'a token is never sent back');
  assert.equal(JSON.stringify(s.describe()).includes('tk_secret'), false);
  assert.equal(d.find((f) => f.key === 'log.keepDays').default, 90, 'default = what config.json says');

  // all or nothing
  r = s.update({ 'notify.topic': 'other', 'notify.delaySec': -1, passwordHash: 'x', 'notify.sessions': { 'a b': {} } });
  assert.deepEqual(Object.keys(r.errors).sort(), ['notify.delaySec', 'notify.sessions', 'passwordHash']);
  assert.match(r.errors.passwordHash, /cannot be changed here/);
  assert.equal(cfg.notify.topic, 'agents', 'nothing applied');

  // reset
  s.update({ 'log.keepDays': null });
  assert.equal(cfg.log.keepDays, 90);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))['log.keepDays'], undefined);

  // a restart reads the file back; broken or unknown entries are skipped
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), 'notify.delaySec': 'soon', cookieSecret: 'x' }));
  const cfg2 = normalizeConfig({ stateDir: '/tmp/x', timeZone: 'Europe/Berlin' });
  new Settings(cfg2, file).load();
  assert.equal(cfg2.notify.topic, 'agents');
  assert.equal(cfg2.notify.token, 'tk_secret');
  assert.equal(cfg2.notify.delaySec, 30, 'invalid value ignored');
  assert.equal(cfg2.cookieSecret, undefined, 'unknown keys never reach the config');
});

// ---- notifier

test('inQuietHours: same-day and past-midnight ranges, in the configured time zone', () => {
  const at = (iso) => new Date(iso);
  const night = { from: '22:00', to: '07:00' };
  assert.equal(inQuietHours(at('2026-12-07T21:30:00Z'), night, 'Europe/Berlin'), true, '22:30 in Berlin');
  assert.equal(inQuietHours(at('2026-12-07T05:59:00Z'), night, 'Europe/Berlin'), true, '06:59 in Berlin');
  assert.equal(inQuietHours(at('2026-12-07T06:30:00Z'), night, 'Europe/Berlin'), false, '07:30 in Berlin');
  assert.equal(inQuietHours(at('2026-12-07T06:30:00Z'), night, 'UTC'), true, '06:30 in UTC: the zone matters');
});

test('inQuietHours: boundaries', () => {
  const q = (t, r) => inQuietHours(new Date(`2026-12-07T${t}:00Z`), r, 'UTC');
  const night = { from: '22:00', to: '07:00' };
  assert.deepEqual(['21:59', '22:00', '03:00', '06:59', '07:00', '12:00'].map((t) => q(t, night)), [false, true, true, true, false, false]);
  const lunch = { from: '12:00', to: '13:30' };
  assert.deepEqual(['11:59', '12:00', '13:29', '13:30'].map((t) => q(t, lunch)), [false, true, true, false]);
  assert.equal(q('12:00', { from: '08:00', to: '08:00' }), false, 'from = to: no quiet hours');
});

test('buildMessage: short by default, the agent\'s text only with details on, ASCII titles', () => {
  const card = { name: 'agent-1', state: 'question', question: 'Should I deploy to production now?' };
  let m = buildMessage('needsYou', card, { link: 'https://dash.example:8443' });
  assert.deepEqual([m.title, m.body, m.priority, m.click], ['agent-1 is waiting for your answer', 'Open coord-dash to answer.', 4, 'https://dash.example:8443/overview?focus=agent-1']);
  m = buildMessage('needsYou', card, { details: true });
  assert.equal(m.body, 'Should I deploy to production now?');
  assert.equal(m.click, null);
  m = buildMessage('needsYou', { name: 'b', state: 'permission', permission: { question: 'Do you want to proceed?', context: ['Bash command', 'npm test'] } }, { details: true });
  assert.equal(m.title, 'b needs permission');
  assert.equal(m.body, 'Bash command\nnpm test\nDo you want to proceed?');
  m = buildMessage('finished', { name: 'c', state: 'idle' }, { workedMs: 75 * 60e3 });
  assert.deepEqual([m.title, m.body, m.priority], ['c finished', 'Worked for 1 h 15 min, idle now.', 3]);
  assert.equal(buildMessage('error', { name: 'd', state: 'error', error: 'API Error: 529' }).body, 'Open coord-dash to see what happened.');
  for (const k of ['needsYou', 'error', 'finished', 'test']) assert.match(buildMessage(k, { name: 'x_y-1', state: 'idle' }).title, /^[\x20-\x7e]+$/);
});

// A notifier with a fake clock, fake timers, a fake monitor and a fake ntfy.
function rig(over = {}) {
  const cfg = normalizeConfig({ stateDir: '/tmp/x', timeZone: 'UTC' });
  Object.assign(cfg.notify, { enabled: true, server: 'http://ntfy.test', topic: 'agents', link: 'https://dash.test', delaySec: 30 }, over.notify);
  Object.assign(cfg.quiet, over.quiet);
  let clock = Date.parse('2026-12-07T12:00:00Z');
  const timers = [];
  const cards = new Map();
  const sent = [];
  let replies = over.replies || [];
  const fetchFn = async (url, init) => {
    sent.push({ url, ...init });
    const status = replies.length ? replies.shift() : 200;
    if (status === 'down') throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return { ok: status < 300, status };
  };
  const listeners = [];
  const monitor = { cards, onChange: (fn) => listeners.push(fn) };
  const n = new Notifier(cfg, {
    monitor, fetchFn, now: () => clock,
    setTimer: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  const r = {
    cfg, n, sent, cards,
    // the monitor reports a state change at the current time
    set(name, state, extra = {}) {
      const prev = cards.get(name)?.state;
      const card = { name, state, since: clock, ...extra };
      cards.set(name, card);
      if (prev !== undefined && prev !== state) listeners.forEach((fn) => fn(card, prev));
    },
    // move the clock and run the timers that are due (and those they start)
    async advance(sec) {
      clock += sec * 1000;
      for (;;) {
        const due = timers.filter((t) => t.at <= clock).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        await due.fn();
        await new Promise((res) => setImmediate(res));
      }
    },
  };
  return r;
}

test('Notifier: needs-you after the delay; nothing if it was answered before; nothing for the start-up state', async () => {
  const r = rig();
  r.set('a', 'question', { question: 'Ship it?' }); // first sight: no change, no message
  await r.advance(60);
  assert.equal(r.sent.length, 0);
  r.set('a', 'working');
  r.set('a', 'question', { question: 'Ship it?' });
  await r.advance(29);
  assert.equal(r.sent.length, 0, 'not before the delay');
  await r.advance(1);
  assert.equal(r.sent.length, 1);
  const m = r.sent[0];
  assert.equal(m.url, 'http://ntfy.test/agents');
  assert.equal(m.method, 'POST');
  assert.deepEqual([m.headers.Title, m.headers.Priority, m.headers.Tags, m.headers.Click], ['a is waiting for your answer', '4', 'question', 'https://dash.test/overview?focus=a']);
  assert.equal(m.body, 'Open coord-dash to answer.');
  assert.equal(m.headers.Authorization, undefined);
  // answered within the delay: nothing
  r.set('a', 'working');
  r.set('a', 'permission');
  await r.advance(10);
  r.set('a', 'working');
  await r.advance(60);
  assert.equal(r.sent.length, 1);
  assert.equal(r.n.history[0].status, 'sent');
});

test('Notifier: "finished" only after enough work, and not when the work ends with a question', async () => {
  const r = rig({ notify: { delaySec: 0, finishedMinutes: 3 } });
  r.set('b', 'idle');
  r.set('b', 'working');
  await r.advance(60);
  r.set('b', 'idle'); // 1 minute: too short
  await r.advance(1);
  assert.equal(r.sent.length, 0);
  r.set('b', 'working');
  await r.advance(120);
  r.set('b', 'permission'); // still the same piece of work
  await r.advance(0);
  r.set('b', 'working');
  await r.advance(120);
  r.set('b', 'idle');
  await r.advance(1);
  assert.deepEqual(r.sent.map((m) => m.headers.Title), ['b needs permission', 'b finished']);
  assert.equal(r.sent[1].body, 'Worked for 4 min, idle now.');
  r.set('b', 'working');
  await r.advance(600);
  r.set('b', 'question', { question: 'Which one?' });
  await r.advance(1);
  assert.equal(r.sent[2].headers.Title, 'b is waiting for your answer', 'a question, not "finished"');
  assert.equal(r.sent.length, 3);
});

test('Notifier: switched-off events and agents, quiet hours (with exceptions), notifications off', async () => {
  const r = rig({ notify: { delaySec: 0, events: { needsYou: true, error: false, finished: true }, sessions: { muted: { needsYou: false } } } });
  r.set('x', 'idle'); r.set('x', 'error', { error: 'boom' });
  r.set('muted', 'idle'); r.set('muted', 'question');
  await r.advance(1);
  assert.equal(r.sent.length, 0);
  assert.deepEqual(r.n.history.map((h) => h.note).sort(), ['switched off for this agent', 'this event is switched off']);

  r.cfg.quiet = { enabled: true, from: '11:00', to: '13:00', allowNeedsYou: true, allowError: false };
  r.cfg.notify.events.error = true;
  r.set('x', 'working'); r.set('x', 'error', { error: 'boom' });
  r.set('y', 'idle'); r.set('y', 'question');
  await r.advance(1);
  assert.deepEqual(r.sent.map((m) => m.headers.Title), ['y is waiting for your answer'], 'needs-you allowed in quiet hours, errors not');
  assert.equal(r.n.history.find((h) => h.session === 'x').note, 'quiet hours');

  r.cfg.notify.enabled = false;
  r.set('y', 'working'); r.set('y', 'question');
  await r.advance(1);
  assert.equal(r.sent.length, 1);
  assert.equal(r.n.history[0].note, 'notifications are off');
});

test('Notifier: retries when ntfy is down or busy; gives up on a wrong token; sends the token and details', async () => {
  const r = rig({ notify: { delaySec: 0, token: 'tk_123', details: true }, replies: ['down', 503, 200] });
  r.set('c', 'idle'); r.set('c', 'question', { question: 'Merge?' });
  await r.advance(0);
  assert.equal(r.sent.length, 1);
  await r.advance(10);
  await r.advance(30);
  assert.equal(r.sent.length, 3);
  assert.equal(r.sent[2].headers.Authorization, 'Bearer tk_123');
  assert.equal(r.sent[2].body, 'Merge?');
  assert.deepEqual([r.n.history[0].status, r.n.history[0].note], ['sent', 'after 2 retries']);

  const w = rig({ notify: { delaySec: 0 }, replies: [403] });
  w.set('d', 'idle'); w.set('d', 'question');
  await w.advance(200);
  assert.equal(w.sent.length, 1, 'no retry on 403');
  assert.match(w.n.history[0].note, /403 \(the server wants an access token/);
});

test('Notifier.test(): sends at once, explains what is missing', async () => {
  const r = rig({ replies: [200] });
  assert.deepEqual(await r.n.test(), { ok: true });
  assert.deepEqual([r.sent[0].headers.Title, r.sent[0].headers.Click], ['coord-dash test', 'https://dash.test/overview']);
  r.cfg.notify.server = '';
  assert.match((await r.n.test()).error, /Set the ntfy server and topic first/);
});
