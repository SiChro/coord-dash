// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — agent log logic without tmux: lining up new output, the log files (days,
// reading, search, gzip, retention, size cap), time zones, config defaults, the action log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { alignNew } from '../src/logger.js';
import { LogStore, mark, MARK_RE } from '../src/logstore.js';
import { normalizeConfig } from '../src/config.js';
import { zoned, daysBetween } from '../src/time.js';
import { ActionLog } from '../src/actions.js';

const range = (a, b, p = 'line') => Array.from({ length: b - a + 1 }, (_, i) => `${p}-${a + i}`);

test('LogStore: screen pagination resumes within and across screens, then days', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-screen-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new LogStore(normalizeConfig({ stateDir: dir }));
  store.writeScreen('one', 'match 1\nmatch 2\nmatch 3\n');
  store.writeScreen('two', 'match 4\nmatch 5\n');
  store.append('one', '2026-12-01', 'match 6\n');
  const hits = [];
  let from = null;
  do {
    const result = await store.search(['one', 'two'], 'match', { limit: 2, from });
    hits.push(...result.hits.map((h) => h.text));
    assert.equal(result.truncated, !!result.next);
    from = result.next;
  } while (from && hits.length < 10);
  assert.deepEqual(hits, ['match 3', 'match 2', 'match 1', 'match 5', 'match 4', 'match 6']);
});

// ---- alignNew

test('alignNew: nothing logged yet takes the whole history, but only once it is complete', () => {
  assert.deepEqual(alignNew([], range(1, 5), true).lines, range(1, 5));
  assert.equal(alignNew([], range(1, 5), false).lines, null);
});

test('alignNew: returns only the lines after what was logged', () => {
  assert.deepEqual(alignNew(range(1, 100), range(40, 130), false).lines, range(101, 130));
  assert.deepEqual(alignNew(range(1, 100), range(40, 100), false).lines, [], 'nothing new');
});

test('alignNew: not found in a partial peek → null (read more); in the full history → null (gap)', () => {
  assert.equal(alignNew(range(1, 100), range(400, 700), false).lines, null);
  assert.equal(alignNew(range(1, 100), range(400, 700), true).lines, null);
});

test('alignNew: the matching block may start before the peek only when the peek is the whole history', () => {
  // history was trimmed by tmux: only 10 of the logged lines are still there
  assert.deepEqual(alignNew(range(1, 100), range(91, 120), true).lines, range(101, 120));
  assert.equal(alignNew(range(1, 100), range(91, 120), false).lines, null, 'partial peek: read further back first');
  // 3 overlapping lines are too few to be sure
  assert.equal(alignNew(range(1, 100), range(98, 120), true).lines, null);
});

test('alignNew: repeated output: the place that fits how much is new; if that is unknown the earliest, so nothing is lost', () => {
  const block = range(1, 60, 'same');
  const tail = ['before', ...block];
  const peek = ['x', ...block, 'new-1', ...block, 'new-2'];
  // the tail's last lines match both copies of the block equally well
  const unknown = alignNew(tail, peek, true);
  assert.deepEqual(unknown.lines, ['new-1', ...block, 'new-2']);
  assert.equal(unknown.unsure, true);
  assert.deepEqual(alignNew(tail, peek, true, 62).lines, ['new-1', ...block, 'new-2']);
  assert.deepEqual(alignNew(tail, peek, true, 1).lines, ['new-2']);
  // more lines before it decide, when they differ
  assert.deepEqual(alignNew(['new-1', ...block], peek, true).lines, ['new-2']);
  // nothing but blank lines, and nothing new: not logged again and again
  const blanks = Array(400).fill('');
  assert.deepEqual(alignNew(blanks.slice(200), blanks, true, 0).lines, []);
});

test('alignNew: blank lines and spinner-like repeats do not confuse a 50-line window', () => {
  const tail = [...range(1, 30), '', '', '', ...range(31, 60)];
  const peek = [...tail.slice(-70), '', '', 'answer'];
  assert.deepEqual(alignNew(tail, peek, false).lines, ['', '', 'answer']);
});

test('alignNew: a short tail is only trusted against the whole history, and the earliest match wins', () => {
  const peek = ['$ run', 'IMPORTANT 1', 'IMPORTANT 2', '$ run', 'end'];
  assert.equal(alignNew(['$ run'], peek, false).lines, null, 'part of the history: read all of it first');
  assert.deepEqual(alignNew(['$ run'], peek, true).lines, ['IMPORTANT 1', 'IMPORTANT 2', '$ run', 'end']);
});

test('alignNew: the window grew and took lines back from the history: they are not logged again', () => {
  const all = range(1, 180);
  assert.deepEqual(alignNew(all, all.slice(0, 160), true).lines, [], '20 lines went back onto the screen');
  // the window shrinks again: the screen had been redrawn meanwhile
  const r = alignNew(all, [...all.slice(0, 160), 'line-161', 'redrawn', 'more'], true);
  assert.deepEqual(r.lines, ['redrawn', 'more']);
  const tail = [...all.slice(0, r.keep), ...r.lines];
  assert.deepEqual(alignNew(tail, [...tail, 'next'], true).lines, ['next'], 'and the next look lines up');
});

// ---- time zones

test('zoned: date and time in the configured zone, not the server clock', () => {
  const t = new Date('2026-12-07T23:30:00Z');
  assert.deepEqual(zoned(t, 'UTC'), { date: '2026-12-07', time: '23:30' });
  assert.deepEqual(zoned(t, 'Europe/Berlin'), { date: '2026-12-08', time: '00:30' }, 'after midnight in Berlin');
  assert.equal(daysBetween('2026-12-30', '2027-01-02'), 3);
});

// ---- config

test('normalizeConfig: agent log defaults and limits', () => {
  const c = normalizeConfig({ stateDir: '/tmp/x' });
  assert.deepEqual(c.log, { enabled: true, intervalSec: 60, keepDays: 365, maxMB: 2048, sessions: [] });
  const d = normalizeConfig({ log: { enabled: false, intervalSec: 1, keepDays: -3, maxMB: 'x', sessions: ['ok', 'bad name', '../x'] } });
  assert.deepEqual(d.log, { enabled: false, intervalSec: 2, keepDays: 0, maxMB: 2048, sessions: ['ok'] });
  assert.equal(normalizeConfig({ timeZone: 'Europe/Berlin' }).timeZone, 'Europe/Berlin');
  assert.deepEqual(c.status, { intervalSec: 5 });
  assert.deepEqual(c.replies, { enabled: true, keepDays: 0 }, 'replies are kept forever by default');
  assert.equal(c.claudeHome, null);
  assert.deepEqual(normalizeConfig({ status: { intervalSec: 0 }, replies: { enabled: false, keepDays: 30 } }).status, { intervalSec: 1 });
  assert.notEqual(normalizeConfig({ timeZone: 'Mars/Base' }).timeZone, 'Mars/Base');
});

// ---- log files

function store(log = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-logstore-'));
  return new LogStore(normalizeConfig({ stateDir: dir, timeZone: 'UTC', log }));
}

test('LogStore: files and folders are private (700 / 600)', { skip: process.platform === 'win32' }, () => {
  const s = store();
  s.append('agent', '2026-12-07', 'hello\n');
  s.writeScreen('agent', 'screen\n');
  const mode = (p) => fs.statSync(p).mode & 0o777;
  assert.equal(mode(s.cfg.stateDir), 0o700);
  assert.equal(mode(path.join(s.root, 'agent')), 0o700);
  assert.equal(mode(path.join(s.root, 'agent', '2026-12-07.log')), 0o600);
  assert.equal(mode(path.join(s.root, 'agent', 'screen.txt')), 0o600);
});

test('LogStore: days newest first, read a day, the tail without time stamps', () => {
  const s = store();
  s.append('agent', '2026-12-06', `${mark('2026-12-06', '10:00')}\none\ntwo\n`);
  s.append('agent', '2026-12-07', `${mark('2026-12-07', '09:00')}\nthree\n${mark('2026-12-07', '09:01')}\nfour\n`);
  assert.deepEqual(s.days('agent').map((d) => d.date), ['2026-12-07', '2026-12-06']);
  assert.match(s.readDay('agent', '2026-12-06'), /one\ntwo/);
  assert.equal(s.readDay('agent', '2026-12-01'), null);
  assert.deepEqual(s.tail('agent'), ['one', 'two', 'three', 'four'], 'also from the days before');
  assert.deepEqual(s.tail('agent', 3), ['two', 'three', 'four']);
  assert.deepEqual(s.tail('nobody'), []);
  assert.throws(() => s.readDay('agent', '../../etc/passwd'), /bad date/);
  assert.throws(() => s.days('../x'), /bad session name/);
  assert.ok(MARK_RE.test(mark('2026-12-07', '09:00', 'a note')));
  assert.ok(!MARK_RE.test(' === coord-dash · 2026-12-07 09:00 ==='), 'an indented copy is agent text');
});

test('LogStore: maintain gzips days from two days ago on, keeps today and yesterday plain', async () => {
  const s = store();
  for (const d of ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07']) s.append('agent', d, `${d} text\n`);
  await s.maintain(new Date('2026-12-07T12:00:00Z'));
  const files = fs.readdirSync(path.join(s.root, 'agent')).sort();
  assert.deepEqual(files, ['2026-12-04.log.gz', '2026-12-05.log.gz', '2026-12-06.log', '2026-12-07.log']);
  assert.equal(zlib.gunzipSync(fs.readFileSync(path.join(s.root, 'agent', '2026-12-04.log.gz'))).toString(), '2026-12-04 text\n');
  assert.equal(s.readDay('agent', '2026-12-05'), '2026-12-05 text\n', 'gzipped days read like plain ones');
  assert.deepEqual(s.tail('agent', 3), ['2026-12-05 text', '2026-12-06 text', '2026-12-07 text']);
});

test('LogStore: days past keepDays are deleted; keepDays 0 keeps everything', async () => {
  const s = store({ keepDays: 30 });
  for (const d of ['2026-11-01', '2026-11-07', '2026-11-08', '2026-12-07']) s.append('agent', d, 'x\n');
  await s.maintain(new Date('2026-12-07T12:00:00Z'));
  assert.deepEqual(s.days('agent').map((d) => d.date), ['2026-12-07', '2026-11-08']);
  const f = store({ keepDays: 0 });
  f.append('agent', '2020-01-01', 'old\n');
  await f.maintain(new Date('2026-12-07T12:00:00Z'));
  assert.deepEqual(f.days('agent').map((d) => d.date), ['2020-01-01']);
});

test('LogStore: over the size cap, the oldest days go first (across sessions), never today', async () => {
  const s = store({ maxMB: 1 });
  // random text: gzip can't shrink it below the cap
  const rnd = () => `${Buffer.from(Array.from({ length: 300 * 1024 }, () => Math.floor(Math.random() * 256))).toString('base64')}\n`;
  s.append('a', '2026-12-01', rnd());
  s.append('b', '2026-12-02', rnd());
  s.append('a', '2026-12-03', rnd());
  s.append('b', '2026-12-07', rnd() + rnd() + rnd()); // today: over the cap on its own, still kept
  await s.maintain(new Date('2026-12-07T12:00:00Z'));
  assert.deepEqual(s.days('a').map((d) => d.date), []);
  assert.deepEqual(s.days('b').map((d) => d.date), ['2026-12-07']);
});

test('LogStore: search finds text in plain and gzipped days and the screen, newest first, with time and context', async () => {
  const s = store();
  s.append('a', '2026-12-01', `${mark('2026-12-01', '08:00')}\nalpha\nThe Answer is 42\nomega\n`);
  s.append('b', '2026-12-07', `${mark('2026-12-07', '14:05')}\nfirst\nsecond: the answer again\nthird\n`);
  s.writeScreen('a', `${mark('2026-12-07', '15:00', 'visible screen of a')}\nanswer on screen\n`);
  await s.maintain(new Date('2026-12-07T12:00:00Z')); // gzips 2026-12-01
  const r = await s.search(['a', 'b'], 'answer');
  assert.deepEqual(r.hits.map((h) => [h.session, h.date, h.time]), [
    ['a', 'screen', '15:00'], ['b', '2026-12-07', '14:05'], ['a', '2026-12-01', '08:00'],
  ]);
  const h = r.hits[2];
  assert.equal(h.text, 'The Answer is 42');
  assert.deepEqual(h.before, ['alpha'], 'time stamps are left out of the context');
  assert.deepEqual(h.after, ['omega']);
  assert.equal(h.line, 3);
  assert.equal((await s.search(['a'], 'answer')).hits.length, 2, 'one session only');
  const capped = await s.search(['a', 'b'], 'a', { limit: 2 });
  assert.equal(capped.hits.length, 2);
  assert.equal(capped.truncated, true);
  assert.equal((await s.search(['a'], '.*')).hits.length, 0, 'no patterns, plain text only');
  s.append('c', '2026-12-07', 'answer one\nanswer two\n');
  assert.deepEqual((await s.search(['c'], 'answer')).hits.map((x) => x.text), ['answer two', 'answer one'], 'newest first within a day too');
});

test('LogStore: a search that stops early says where to go on; going on finds everything once', async () => {
  const s = store();
  for (let d = 1; d <= 6; d++) for (const who of ['a', 'b']) s.append(who, `2026-12-0${d}`, `${mark(`2026-12-0${d}`, '08:00')}\n${range(1, 5, `needle ${who}${d}`).join('\n')}\n`);
  await s.maintain(new Date('2026-12-06T12:00:00Z'));
  const everything = (await s.search(['a', 'b'], 'needle')).hits.map((h) => h.text);
  assert.equal(everything.length, 60);
  for (const opts of [{ budgetMs: -1 }, { limit: 7 }, { limit: 5 }]) {
    const got = [];
    let from = null;
    let calls = 0;
    do {
      const r = await s.search(['b', 'a'], 'needle', { ...opts, from });
      assert.equal(r.truncated, !!r.next);
      got.push(...r.hits.map((h) => h.text));
      from = r.next;
    } while (from && ++calls < 50);
    assert.ok(calls > 3, 'it did stop early');
    assert.deepEqual(got, everything, JSON.stringify(opts));
  }
});

test('LogStore: search reads a big day in pieces: hits, line numbers and context fit across them', async () => {
  const s = store();
  const lines = range(1, 60000, 'a line with ümlauts to fill the file');
  lines[41999] = 'the needle';
  s.append('a', '2026-12-01', `${lines.join('\n')}\n`); // about 2.5 MB
  for (const packed of [false, true]) {
    if (packed) await s.maintain(new Date('2026-12-07T12:00:00Z'));
    const { hits } = await s.search(['a'], 'NEEDLE');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 42000);
    assert.deepEqual(hits[0].before, lines.slice(41997, 41999));
    assert.deepEqual(hits[0].after, lines.slice(42000, 42002));
  }
});

test('LogStore: unpacking a gzipped day that fails half-way leaves the packed day as it was', async (t) => {
  const s = store();
  s.append('a', '2026-12-01', 'precious\n');
  await s.maintain(new Date('2026-12-07T12:00:00Z'));
  const real = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (f, data, o) => { real(f, String(data).slice(0, 3), o); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  assert.throws(() => s.append('a', '2026-12-01', 'more\n'), /disk full/);
  t.mock.restoreAll();
  assert.equal(s.readDay('a', '2026-12-01'), 'precious\n');
  s.append('a', '2026-12-01', 'more\n');
  assert.equal(s.readDay('a', '2026-12-01'), 'precious\nmore\n');
});

test('LogStore: appendAll is all or nothing', (t) => {
  const s = store();
  s.append('a', '2026-12-01', 'one\n');
  const real = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (f, data, o) => {
    if (!f.endsWith('2026-12-02.log')) return real(f, data, o);
    real(f, data.slice(0, 2), o); // a full disk can take a part of it
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  assert.throws(() => s.appendAll('a', [['2026-12-01', 'two\n'], ['2026-12-02', 'three\n']]), /disk full/);
  t.mock.restoreAll();
  assert.equal(s.readDay('a', '2026-12-01'), 'one\n');
  assert.ok(!s.readDay('a', '2026-12-02'));
});

test('LogStore: a full disk: old days are deleted all the same, and one bad file does not stop the rest', async (t) => {
  const s = store({ keepDays: 30 });
  for (const d of ['2026-10-01', '2026-12-01', '2026-12-02', '2026-12-07']) s.append('a', d, `${d}\n`);
  fs.mkdirSync(path.join(s.root, 'a', '2026-12-01.log.gz.tmp')); // packing this day can't work
  const warn = t.mock.method(console, 'warn', () => {});
  assert.deepEqual(await s.maintain(new Date('2026-12-07T12:00:00Z')), ['a/2026-10-01']);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(s.days('a').map((d) => [d.date, d.gz]), [['2026-12-07', false], ['2026-12-02', true], ['2026-12-01', false]]);
  // no room to pack anything: the size cap makes room first
  const f = store({ maxMB: 1 });
  for (const d of ['2026-12-01', '2026-12-02', '2026-12-03']) f.append('a', d, 'x'.repeat(700 * 1024));
  f.gzipDay = async () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
  assert.deepEqual(await f.maintain(new Date('2026-12-07T12:00:00Z')), ['a/2026-12-01', 'a/2026-12-02']);
});

// ---- action log

test('ActionLog: one JSON line per action, private file, message text never stored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-actions-'));
  const log = new ActionLog(dir);
  log.write({ headers: { 'tailscale-user-login': 'me@example.com' } }, { action: 'send', session: 'agent', chars: 12, enter: true });
  log.write({ headers: {} }, { action: 'fit', session: 'agent', cols: 120, rows: 40 });
  const lines = fs.readFileSync(path.join(dir, 'actions.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].who, 'me@example.com');
  assert.deepEqual([lines[0].action, lines[0].chars, lines[1].action, lines[1].who], ['send', 12, 'fit', null]);
  assert.ok(!Number.isNaN(Date.parse(lines[0].time)));
  assert.equal(fs.statSync(path.join(dir, 'actions.log')).mode & 0o777, 0o600);
});
