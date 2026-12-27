// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — the summary of a period (src/summary.js), counted from a real history database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { History } from '../src/history.js';
import { DatabaseSync } from 'node:sqlite';
import { Notifier } from '../src/notify.js';
import { periodOf, span, summarize, summaryMessage, SummaryTimer } from '../src/summary.js';
import { addDays, instantOf } from '../src/time.js';

let tmp;
let n = 0;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-summary-')); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const TZ = 'Europe/Berlin';
const config = (over = {}) => normalizeConfig({ stateDir: path.join(tmp, `s${++n}`), timeZone: TZ, ...over });
const at = (s) => Date.parse(`2026-12-08T${s}:00Z`); // Berlin is an hour ahead
const eve = (s) => Date.parse(`2026-12-07T${s}:00Z`);

test('time: a wall clock time in a time zone, also around the change to and from summer time', () => {
  assert.equal(new Date(instantOf('2026-12-07', '20:00', TZ)).toISOString(), '2026-12-07T19:00:00.000Z');
  assert.equal(new Date(instantOf('2026-07-07', '20:00', TZ)).toISOString(), '2026-07-07T18:00:00.000Z');
  assert.equal(new Date(instantOf('2026-03-29', '00:00', TZ)).toISOString(), '2026-03-28T23:00:00.000Z');
  assert.equal(new Date(instantOf('2026-03-29', '04:00', TZ)).toISOString(), '2026-03-29T02:00:00.000Z');
  assert.equal(new Date(instantOf('2026-03-29', '02:30', TZ)).toISOString(), '2026-03-29T01:30:00.000Z', 'skipped: 3:30');
  assert.equal(new Date(instantOf('2026-10-25', '02:30', TZ)).toISOString(), '2026-10-25T00:30:00.000Z', 'twice: the first');
  assert.equal(new Date(instantOf('2026-10-25', '20:00', TZ)).toISOString(), '2026-10-25T19:00:00.000Z');
  assert.equal(new Date(instantOf('2026-12-07', '20:00', 'America/New_York')).toISOString(), '2026-12-08T01:00:00.000Z');
  assert.equal(new Date(instantOf('2026-12-07', '08:00', 'Asia/Kolkata')).toISOString(), '2026-12-07T02:30:00.000Z');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('periods: the night begins the evening before, yesterday is a calendar day', () => {
  const cfg = config();
  const iso = (p, now) => Object.values(periodOf(p, cfg, now)).map((x) => new Date(x).toISOString().slice(0, 16));
  assert.deepEqual(iso('night', at('06:30')), ['2026-12-07T19:00', '2026-12-08T06:30']);
  assert.deepEqual(iso('night', at('20:30')), ['2026-12-08T19:00', '2026-12-08T20:30'], 'after eight: this evening');
  assert.deepEqual(iso('yesterday', at('06:30')), ['2026-12-06T23:00', '2026-12-07T23:00']);
  assert.deepEqual(iso('day', at('06:30')), ['2026-12-07T06:30', '2026-12-08T06:30']);
  assert.deepEqual(iso('week', at('06:30')), ['2026-12-01T06:30', '2026-12-08T06:30']);
});

async function night() {
  const cfg = config();
  const h = await new History(cfg).open();
  const card = (name, state, since, extra = {}) => ({ name, state, since, ...extra });
  const step = (name, states) => { let prev = 'idle'; for (const [state, t, extra] of states) { h.attention(card(name, state, t, extra), prev); prev = state; } };
  // builder: worked from before the evening; 30 min of it waiting for permission; then again, still at it
  step('builder', [['working', eve('18:00')], ['permission', eve('20:00'), { permission: { question: 'Proceed?' } }], ['working', eve('20:30')], ['idle', eve('22:00')], ['working', at('06:00')]]);
  const add = (session, time, kind, title, more = {}) => h.add(session, { uid: `${session}${time}${title}`, time, kind, title, ...more });
  add('builder', eve('17:00'), 'commit', 'Too early', { ref: 'a'.repeat(40) });
  add('builder', eve('21:00'), 'commit', 'Add the cart', { ref: 'b'.repeat(40) });
  add('builder', eve('21:10'), 'edit', 'Edited ~/shop/cart.js');
  add('builder', eve('21:11'), 'edit', 'Wrote ~/shop/cart.js');
  add('builder', eve('21:12'), 'edit', 'Edited ~/shop/no.js', { status: 'not run' });
  add('builder', eve('21:20'), 'test', 'npm test', { status: 'failed' });
  add('builder', eve('21:30'), 'test', 'npm test', { status: 'ok' });
  add('builder', eve('21:40'), 'reply', 'All done', { detail: 'All done.\n\nThe cart works.' });
  // writer: asked something and waits since; tester: a failed test run and an error
  step('writer', [['working', eve('23:00')], ['question', eve('23:10'), { question: 'Which title?' }]]);
  step('tester', [['working', at('01:00')], ['error', at('01:20'), { error: 'API Error: 529' }]]);
  add('tester', at('01:10'), 'test', 'pytest', { status: 'failed' });
  add('tester', at('01:20'), 'error', 'API Error: 529');
  h.usageSample([{ id: 'five_hour', used: 10, resetsAt: eve('18:00') }, { id: 'seven_day', used: 90, resetsAt: at('01:00') }], eve('15:00'));
  h.usageSample([{ id: 'five_hour', used: 20, resetsAt: eve('23:00') }, { id: 'seven_day', used: 95, resetsAt: at('01:00') }], eve('22:00'));
  h.usageSample([{ id: 'five_hour', used: 1, resetsAt: at('07:00') }, { id: 'seven_day', used: 2, resetsAt: at('01:00') + 7 * 86400e3 }], at('02:00'));
  const cards = [
    { name: 'builder', state: 'working', label: 'Working', since: at('06:00'), needsYou: false, tasks: [{ status: 'completed' }, { status: 'pending' }] },
    { name: 'tester', state: 'error', label: 'Stopped with an error', since: at('01:20'), needsYou: true, error: 'API Error: 529' },
    { name: 'writer', state: 'question', label: 'Waiting for your answer', since: eve('23:10'), needsYou: true, question: 'Which title?' },
    { name: 'idler', state: 'idle', label: 'Idle', since: eve('10:00'), needsYou: false },
  ];
  const health = { last: { items: [{ label: 'Disk', value: '95%', level: 'bad', note: '3 GB free' }, { label: 'Load', value: '1', level: 'ok' }] } };
  return { cfg, h, parts: { history: h, monitor: { snapshot: () => ({ cards }) }, health } };
}

test('summary of a night: work without waiting, only this period, who needs you first', async () => {
  const { cfg, h, parts } = await night();
  const now = at('06:30');
  const s = summarize(parts, { ...periodOf('night', cfg, now), now });
  const ask = { monitor: { snapshot: () => ({ cards: [{ name: 'x', state: 'permission', needsYou: true, permission: { context: ['Bash command', 'rm -r build'], question: 'Proceed?' } }] }) } };
  assert.equal(summarize({ ...parts, ...ask }, { from: now - 1, to: now, now }).agents.find((a) => a.name === 'x').now.question, 'Bash command\nrm -r build\nProceed?');
  assert.deepEqual(s.agents.map((a) => a.name), ['tester', 'writer', 'builder']);
  assert.deepEqual(s.quiet, ['idler']);
  const b = s.agents[2];
  // 19:00 (the evening in Berlin) to 22:00 without half an hour of waiting, and 6:00 to 6:30
  assert.equal(span(b.workedMs), '3 h');
  assert.deepEqual([b.commitCount, b.commits.map((c) => c.title), b.files, b.tests, b.testsFailed, b.lastTest.ok, b.asked], [1, ['Add the cart'], 1, 2, 1, true, 1]);
  assert.equal(b.lastReply.text, 'All done.\n\nThe cart works.');
  assert.deepEqual(b.tasks, { done: 1, total: 2 });
  assert.equal(span(s.agents[1].workedMs), '10 min');
  assert.equal(s.agents[1].now.question, 'Which title?');
  assert.deepEqual([s.agents[0].errors, s.agents[0].lastTest.ok, span(s.agents[0].workedMs)], [1, false, '20 min']);
  assert.deepEqual(s.usage, { start: 90, end: 2, used: 7, reset: true });
  assert.deepEqual(s.server, [{ label: 'Disk', value: '95%', level: 'bad', note: '3 GB free' }]);
  // a period that is over: nothing about now
  const y = summarize(parts, { ...periodOf('yesterday', cfg, now), now });
  assert.equal(y.current, false);
  // the writer worked from midnight (in Berlin) on; the builder from 19:00 to 23:00 without the half hour
  assert.deepEqual([y.server, y.agents.map((a) => [a.name, span(a.workedMs)])], [[], [['builder', '3 h 30 min']]]);
  // in the middle of a piece of work: only the part inside counts, also of the waiting
  const part = summarize(parts, { from: eve('20:15'), to: eve('21:00'), now });
  assert.deepEqual(part.agents.map((a) => [a.name, span(a.workedMs)]), [['builder', '30 min']]);
  h.close();
});

test('the notification: names and counts only, never what an agent wrote', async () => {
  const { cfg, h, parts } = await night();
  const now = at('06:30');
  const m = summaryMessage(summarize(parts, { ...periodOf('night', cfg, now), now }), { link: 'https://dash.example' });
  assert.equal(m.body, 'Need you: tester, writer\nWorked: builder (3 h), tester (20 min), writer (10 min)\n1 commit, 1 file changed, 1 error\nLast test run failed: tester\nServer: Disk 95%');
  assert.deepEqual([m.click, m.priority], ['https://dash.example/summary', 4]);
  h.close();
  const none = summaryMessage({ agents: [], server: [], totals: { commits: 0, files: 0, errors: 0 } });
  assert.deepEqual([none.body, none.priority, none.click], ['Nobody is waiting for you.\nNo agent worked.', 3, null]);
});

test('sent once a day at the time set, also in quiet hours; not when switched on later that day; late after a restart', async () => {
  const cfg = config();
  Object.assign(cfg.notify, { enabled: true, server: 'http://ntfy', topic: 't' });
  Object.assign(cfg.quiet, { enabled: true, from: '00:00', to: '23:59' });
  Object.assign(cfg.summary, { notify: true, time: '07:30' });
  const h = await new History(cfg).open();
  const sent = [];
  const notifier = new Notifier(cfg, { fetchFn: async (url, o) => { sent.push(o.headers.Title); return { ok: true }; } });
  const make = () => ({ agents: [], server: [], totals: { commits: 0, files: 0, errors: 0 } });
  const timer = () => new SummaryTimer(cfg, { notifier, make });
  let t = timer();
  await t.tick(at('06:29')); // 7:29 in Berlin
  assert.equal(sent.length, 0);
  await t.tick(at('06:30'));
  await t.tick(at('06:31'));
  assert.deepEqual(sent, ['Morning summary']);
  t = timer(); // restarted: already sent
  await t.tick(at('06:40'));
  assert.equal(sent.length, 1);
  const day = 86400e3;
  await timer().tick(at('08:00') + day); // was off at 7:30: half an hour later is fine…
  assert.equal(sent.length, 2);
  await timer().tick(at('12:00') + 2 * day); // …five hours later is not
  assert.equal(sent.length, 2);
  cfg.summary.notify = false;
  t = timer();
  await t.tick(at('07:00') + 3 * day);
  cfg.summary.notify = true; // switched on at eight: from tomorrow
  await t.tick(at('07:01') + 3 * day);
  assert.equal(sent.length, 2);
  await t.tick(at('06:30') + 4 * day);
  assert.equal(sent.length, 3);
  h.close();
});

test('sent: an error is tried again; a new, later time on the same day counts; one that has passed does not', async () => {
  const cfg = config();
  Object.assign(cfg.notify, { enabled: true, server: 'http://ntfy', topic: 't' });
  const sent = [];
  let broken = false;
  const t = new SummaryTimer(cfg, { notifier: { deliver: async (_a, _b, m) => sent.push(m.title) }, make: () => { if (broken) throw new Error('database is locked'); return { agents: [], server: [], totals: {} }; } });
  await t.tick(at('06:30')); // not wanted
  Object.assign(cfg.summary, { notify: true, time: '20:05' }); // in the evening, to try it
  await t.tick(at('19:00'));
  assert.equal(sent.length, 0);
  broken = true;
  await assert.rejects(t.tick(at('19:05')), /locked/);
  broken = false;
  await t.tick(at('19:06'));
  await t.tick(at('19:07'));
  assert.equal(sent.length, 1);
  cfg.summary.time = '20:30'; // once a day is enough
  await t.tick(at('19:31'));
  assert.equal(sent.length, 1);
  const day = 86400e3;
  await t.tick(at('19:00') + day);
  cfg.summary.time = '19:30'; // half an hour ago
  await t.tick(at('19:00') + day);
  await t.tick(at('19:01') + day);
  assert.equal(sent.length, 1);
});

test('nothing could be counted: the message and the page say so instead of "nobody worked"', async () => {
  const cfg = config({ history: { enabled: false } });
  const h = await new History(cfg).open();
  const s = summarize({ history: h }, { from: 0, to: 1000, now: 1000 });
  assert.equal(s.counted, false);
  assert.match(summaryMessage(s).body, /was not counted: the history is switched off/);
  assert.doesNotMatch(summaryMessage(s).body, /No agent worked/);
  h.close?.();
});

const MIN = 60e3;
const worked = (h, name, from = 0, to = at('23:00'), now = to) => {
  const list = h.workBetween(from, to, now).get(name) || [];
  return Math.round(list.reduce((ms, w) => ms + w.to - w.from - w.pauses.reduce((p, [a, b]) => p + b - a, 0), 0) / MIN);
};

test('work: unknown keeps it open, any other state ends it, and a session that is gone ended when last seen', async () => {
  const h = await new History(config()).open();
  const c = (state, t, x = {}) => ({ name: 'a', state, since: at(t), ...x });
  h.attention(c('working', '01:00'), 'idle');
  h.attention(c('unknown', '02:00'), 'working');
  h.attention(c('working', '02:01'), 'unknown');
  assert.equal(worked(h, 'a', 0, at('02:30'), at('02:30')), 90);
  h.attention(c('unknown', '02:30'), 'working');
  assert.equal(worked(h, 'a', 0, at('09:00'), at('09:00')), 90, 'nobody knows: not counted meanwhile');
  h.attention(c('idle', '04:00', { lastRecord: at('03:00') }), 'unknown');
  assert.equal(worked(h, 'a'), 120, 'until its last record');
  for (const [i, end] of ['no-claude', 'menu', 'sessions', 'other', 'question', 'error', 'missing'].entries()) {
    const n = `x${i}`;
    h.attention({ ...c('working', '05:00'), name: n }, 'idle');
    h.attention({ ...c(end, '06:00'), name: n }, 'working');
    assert.equal(worked(h, n), 60, end);
  }
  // permission, a failed look, permission: one pause, noted once
  h.attention({ ...c('permission', '01:00'), name: 'p' }, 'idle');
  h.attention({ ...c('unknown', '02:00'), name: 'p' }, 'permission');
  h.attention({ ...c('permission', '02:01'), name: 'p' }, 'unknown');
  h.attention({ ...c('working', '03:00'), name: 'p' }, 'permission');
  h.attention({ ...c('idle', '03:10'), name: 'p' }, 'working');
  assert.equal(worked(h, 'p'), 10);
  assert.equal(h.day('p', '2026-12-08').events.filter((e) => e.title === 'Needed permission').length, 1);
  // closed while working
  h.attention({ ...c('working', '01:00'), name: 'gone' }, 'idle');
  h.lookedAt(['gone'], new Set(['gone']), at('01:30'));
  h.lookedAt([], new Set(), at('01:31'));
  assert.equal(worked(h, 'gone', 0, at('22:00')), 30);
  assert.equal(h.work.size, 0);
  h.close();
});

test('work across a restart: waiting stays waiting, time the computer was off does not count, old entries do', async () => {
  const cfg = config();
  const open = async (boot = 0) => { const h = await new History(cfg).open(); h.bootedAt = () => boot; return h; };
  let h = await open();
  const c = (name, state, t, x = {}) => ({ name, state, since: at(t), ...x });
  h.attention(c('w', 'working', '01:00'), 'idle');
  h.attention(c('w', 'permission', '01:10'), 'working');
  h.attention(c('off', 'working', '01:00'), 'idle');
  h.attention(c('on', 'working', '01:00'), 'idle');
  h.lookedAt(['w', 'off', 'on'], new Set(['w', 'off', 'on']), at('02:00'));
  h.close();
  h = await open(); // only coord-dash restarted
  h.resume(c('w', 'permission', '09:00'));
  h.resume(c('on', 'working', '02:10'));
  assert.equal(worked(h, 'w', 0, at('10:00'), at('10:00')), 10);
  h.attention(c('w', 'idle', '10:00'), 'permission');
  assert.equal(worked(h, 'w'), 10);
  h.close();
  h = await open(at('11:00')); // the computer was off from two to eleven
  h.resume(c('off', 'missing', '11:01'));
  h.resume(c('on', 'working', '11:01'));
  assert.equal(worked(h, 'off'), 60);
  assert.equal(worked(h, 'on', 0, at('11:31'), at('11:31')), 70 + 30);
  // an entry of an earlier version, and its way to keep the current work
  h.add('old', { time: at('05:00'), kind: 'attention', title: 'Finished (worked 2 h 10 min)' });
  assert.equal(worked(h, 'old'), 130);
  h.meta('work:prev', at('01:00'));
  h.close();
  h = await open();
  h.resume(c('prev', 'working', '03:00'));
  assert.equal(worked(h, 'prev', 0, at('03:30'), at('03:30')), 150);
  h.close();
  const db = new DatabaseSync(h.file);
  assert.equal(Number(db.prepare("SELECT v FROM meta WHERE k = 'work:prev'").get().v), at('01:00'), 'still readable for an earlier version');
  db.close();
});

test('weekly allowance over a period: by the end of the week, not by smaller numbers', async () => {
  const day = 86400e3;
  const run = async (rows, from = at('00:00'), to = at('20:00')) => {
    const h = await new History(config()).open();
    for (const [t, used, ends] of rows) h.usageSample([{ id: 'seven_day', used, resetsAt: ends }], at(t));
    const u = h.usageBetween(from, to);
    h.close();
    return u;
  };
  const later = at('00:00') + 3 * day;
  assert.deepEqual(await run([['01:00', 60, later], ['02:00', 61, later], ['03:00', 60, later], ['04:00', 62, later]]), { start: 60, end: 62, used: 2, reset: false });
  assert.deepEqual(await run([['01:00', 5, at('02:00')], ['03:00', 40, later]]), { start: 5, end: 40, used: 40, reset: true });
  assert.deepEqual(await run([['01:00', 5, at('02:00')]]), { start: 5, end: null, used: 0, reset: true });
  assert.equal(await run([]), null);
});

test('work: found by the second review', async () => {
  // waiting, then unknown: what was worked before doesn't shrink while time goes on
  let h = await new History(config()).open();
  const c = (state, t, x = {}) => ({ name: 'a', state, since: at(t), ...x });
  h.attention(c('working', '01:00'), 'idle');
  h.attention(c('permission', '06:00'), 'working');
  h.attention(c('unknown', '06:10'), 'permission');
  for (const t of ['07:00', '12:00', '20:00']) assert.equal(worked(h, 'a', 0, at(t), at(t)), 300, t);
  // unknown for hours, then a new prompt: a new piece of work; without a new prompt it went on
  const b = (state, t, x) => ({ ...c(state, t, x), name: 'b' });
  h.attention(b('working', '01:00'), 'idle');
  h.attention(b('unknown', '02:00', { promptAt: at('01:00') }), 'working');
  h.attention(b('working', '10:00', { promptAt: at('10:00') }), 'unknown');
  h.attention(b('idle', '10:05', { promptAt: at('10:00') }), 'working');
  assert.equal(worked(h, 'b'), 65);
  h.close();
  // the database can only be opened after the first look at the sessions
  const cfg = config();
  h = await new History(cfg).open();
  h.attention(c('working', '01:00'), 'idle');
  h.attention({ ...c('working', '01:00'), name: 'on' }, 'idle');
  h.lookedAt(['a', 'on'], new Set(['a', 'on']), at('03:00'));
  h.close();
  h = new History(cfg);
  h.bootedAt = () => 0;
  const real = h.openFile;
  h.openFile = () => { throw new Error('locked'); };
  h.warned = true;
  await h.open();
  h.resume(c('idle', '03:01'));
  h.resume({ ...c('working', '03:01'), name: 'on' });
  h.lookedAt(['on'], new Set(['a', 'on']), at('03:02'));
  h.openFile = real;
  h.nextTry = 0;
  assert.equal(h.on, true);
  h.flush();
  assert.equal(worked(h, 'a', 0, at('13:00'), at('13:00')), 120);
  assert.equal(worked(h, 'on', 0, at('03:31'), at('03:31')), 120 + 30);
  h.attention(c('working', '20:00'), 'idle');
  h.attention(c('idle', '20:05'), 'working');
  assert.equal(worked(h, 'a'), 125);
  h.close();
});

test('sent: a time shortly before midnight, coord-dash back shortly after it', async () => {
  const cfg = config();
  Object.assign(cfg.notify, { enabled: true, server: 'http://ntfy', topic: 't' });
  Object.assign(cfg.summary, { notify: true, time: '23:30' });
  let sent = 0;
  const timer = () => new SummaryTimer(cfg, { notifier: { deliver: async () => { sent++; } }, make: () => ({ agents: [], server: [], totals: {} }) });
  await timer().tick(eve('23:10')); // ten past midnight in Berlin
  await timer().tick(eve('23:20'));
  assert.equal(sent, 1);
  await timer().tick(at('22:29'));
  assert.equal(sent, 1);
  await timer().tick(at('22:30'));
  await timer().tick(at('23:10'));
  assert.equal(sent, 2);
});
