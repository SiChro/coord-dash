// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — copying transcripts into the Replies and the history (src/import.js, through
// the status monitor): every record once and none lost, also across restarts, failures and
// rewritten files. No tmux needed: a fake `tmux` and `ps` in a temp folder come first in PATH.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeConfig } from '../src/config.js';
import { LogStore } from '../src/logstore.js';
import { StatusMonitor } from '../src/monitor.js';
import { History } from '../src/history.js';
import { readRecords } from '../src/transcripts.js';
import { TranscriptImport } from '../src/import.js';

let tmp;
const PATH = process.env.PATH;
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-import-')));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\ncat "$FAKE/ps"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
case "$1" in
  list-sessions) cat "$FAKE/sessions";;
  display-message) printf '100|:|node|:|/proj|:|0|:|0\\n@@coord-dash-split@@\\n'; echo hello;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH}`;
});
after(() => {
  process.env.PATH = PATH;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
let n = 0;
const T0 = Date.now() - 60e3;
// one record (a prompt or a reply), as a line
const rec = (text, { type = 'assistant', time = T0 + ++n * 10, uuid = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` } = {}) => `${JSON.stringify({
  type, uuid: uuid.replace(/^00000000/, String(n).padStart(8, '0')), timestamp: new Date(time).toISOString(),
  message: type === 'user' ? { role: 'user', content: text } : { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
})}\n`;
const recs = (from, to, name = 'msg') => Array.from({ length: to - from + 1 }, (_, i) => rec(`<${name}-${from + i}>`));

// One machine with one tmux session "ag" in /proj.
function world(name) {
  const d = path.join(tmp, name);
  const dir = path.join(d, 'home', 'projects', '-proj');
  fs.mkdirSync(path.join(d, 'home', 'sessions'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  process.env.FAKE = d;
  fs.writeFileSync(path.join(d, 'sessions'), 'ag\n');
  fs.writeFileSync(path.join(d, 'ps'), '100 1 Ss\n');
  const cfg = normalizeConfig({ stateDir: path.join(d, 'state'), claudeHome: path.join(d, 'home'), timeZone: 'UTC' });
  const status = path.join(d, 'home', 'sessions', '200.json');
  const w = {
    d, dir, cfg, mon: null, history: null,
    file: (id) => path.join(dir, `${id}.jsonl`),
    write: (id, lines) => fs.appendFileSync(w.file(id), lines.join('')),
    claude(id) { // which conversation Claude Code has open in the session (null: it was closed)
      fs.writeFileSync(path.join(d, 'ps'), `100 1 Ss\n${id ? '200 100 S+\n' : ''}`);
      if (id) fs.writeFileSync(status, JSON.stringify({ pid: 200, sessionId: id, cwd: '/proj', status: 'idle' }));
      else fs.rmSync(status, { force: true });
    },
    async start({ history = true } = {}) { // coord-dash starts (the one before just stops, as if killed)
      w.history?.close();
      w.history = history ? await new History(cfg).open() : null;
      w.mon = new StatusMonitor(cfg, new LogStore(cfg, { kind: 'replies', keep: { keepDays: 0, maxMB: 0 } }), w.history);
    },
    async ticks(k = 1) { for (let i = 0; i < k; i++) { w.mon.import.lastScan = 0; await w.mon.tick(); } },
    replies() {
      const s = new LogStore(cfg, { kind: 'replies' });
      return s.sessions().flatMap((x) => s.days(x).reverse().map((y) => s.readDay(x, y.date))).join('').match(/<[a-z]+-\d+>/g) || [];
    },
    events: () => w.history.db.prepare("SELECT title FROM events WHERE kind IN ('reply', 'prompt') ORDER BY id").all().map((r) => r.title),
  };
  return w;
}
const names = (from, to, name = 'msg') => Array.from({ length: to - from + 1 }, (_, i) => `<${name}-${from + i}>`);
const both = (w, want, why) => {
  assert.deepEqual(w.replies(), want, `replies: ${why}`);
  assert.deepEqual(w.events(), want, `history: ${why}`);
};

const codexRec = (text, modern, id, extra = {}) => `${JSON.stringify({ type: 'event_msg', timestamp: new Date(T0 + id * 100).toISOString(),
  payload: modern ? { type: 'item_completed', item: { type: 'UserMessage', id: `codex-${id}`, content: [{ type: 'text', text }] } } : { type: 'user_message', message: text }, ...extra,
})}\n`;

test('Codex representations in separate polls are copied once, also after a failed write', async (t) => {
  for (const modern of [false, true]) {
    const w = world(`codex-${modern}`);
    await w.start();
    t.after(() => w.history.close());
    const file = path.join(w.dir, 'rollout-test.jsonl');
    const im = new TranscriptImport(w.cfg, new LogStore(w.cfg, { kind: 'replies' }), w.history);
    const live = new Map([[file, 'ag']]);
    fs.writeFileSync(file, codexRec('<msg-1>', modern, 1));
    await im.step(live);
    both(w, ['<msg-1>'], 'first representation');
    const write = im.replies.write.bind(im.replies);
    im.replies.write = () => { throw new Error('test write failure'); };
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'log', () => {});
    fs.appendFileSync(file, codexRec('<msg-1>', !modern, 2) + codexRec('<msg-2>', modern, 3));
    await im.step(live);
    im.replies.write = write;
    im.replies.pausedUntil = 0;
    await im.step(live);
    both(w, ['<msg-1>', '<msg-2>'], 'the duplicate stays out and the failed write is retried');
    fs.appendFileSync(file, codexRec('<msg-2>', !modern, 4));
    await im.step(live);
    both(w, ['<msg-1>', '<msg-2>'], 'next poll');
  }
});

test('Codex deduplication resets when a transcript is replaced or rewound', async (t) => {
  for (const replace of [false, true]) {
    const w = world(`codex-reset-${replace}`);
    await w.start();
    t.after(() => w.history.close());
    const file = path.join(w.dir, 'rollout-test.jsonl');
    const im = new TranscriptImport(w.cfg, new LogStore(w.cfg, { kind: 'replies' }), w.history);
    const live = new Map([[file, 'ag']]);
    fs.writeFileSync(file, codexRec('<msg-1>', false, 1, { padding: 'x'.repeat(1000) }));
    await im.step(live);
    const next = replace ? `${file}.new` : file;
    fs.writeFileSync(next, codexRec('<msg-1>', true, 2));
    if (replace) fs.renameSync(next, file);
    await im.step(live);
    both(w, ['<msg-1>', '<msg-1>'], replace ? 'replaced' : 'rewound');
  }
});

test('the last messages of a conversation are kept when you switch to another, quit Claude or close the session', async () => {
  const w = world('switch');
  w.write(A, recs(1, 2));
  w.claude(A);
  await w.start();
  await w.ticks();
  w.write(A, recs(3, 5)); // written just before the switch
  w.write(B, recs(6, 7));
  w.claude(B);
  await w.mon.tick(); // no look at all known transcripts due yet
  both(w, names(1, 7), 'after a switch');
  w.write(B, recs(8, 9));
  w.claude(null);
  await w.mon.tick();
  both(w, names(1, 9), 'after quitting');
  w.claude(B);
  await w.mon.tick();
  w.write(B, recs(10, 11));
  fs.writeFileSync(path.join(w.d, 'sessions'), '');
  await w.mon.tick();
  both(w, names(1, 11), 'after the tmux session closed');
  w.write(A, recs(12, 12)); // a conversation that goes on in the background
  await w.ticks();
  both(w, names(1, 12), 'grown later');
});

test('what was written while coord-dash was off is copied: in a known conversation and in a whole new one', async () => {
  const w = world('downtime');
  w.write(A, recs(1, 3));
  fs.writeFileSync(w.file(C), rec('<elsewhere-1>', { time: Date.now() - 3600e3 })); // not in tmux, seen running before
  w.claude(A);
  await w.start();
  await w.ticks();
  // off: A goes on and ends, B is held and closed; now a third is open
  const now = Date.now();
  w.write(A, recs(4, 6));
  w.write(B, [7, 8].map((i) => rec(`<msg-${i}>`, { time: now + i })));
  w.write(C, [rec('<elsewhere-2>', { time: now + 9 })]);
  const late = w.mon.import.replies.lastRun ?? JSON.parse(fs.readFileSync(w.mon.import.replies.file, 'utf8')).lastRun.time;
  fs.utimesSync(w.file(B), new Date(late - 8), new Date(late - 8)); // the clock of the file system lags a little
  w.claude(null);
  // (some Claude Code runs, so this is a version that tells which conversation is where)
  fs.writeFileSync(path.join(w.d, 'home', 'sessions', '300.json'), JSON.stringify({ pid: 300, sessionId: 'dddddddd-0000-4000-8000-000000000004', cwd: '/else' }));
  await w.start();
  await w.ticks(2);
  both(w, names(1, 8), 'all but the conversation outside tmux');
  await w.start();
  await w.ticks(2);
  both(w, names(1, 8), 'once');
});

test('a full disk or a locked database: nothing is skipped, and one does not hold up the other', async (t) => {
  const w = world('full');
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  w.write(A, recs(1, 3));
  w.claude(A);
  await w.start();
  w.mon.import.retryMs = 0;
  await w.ticks();
  // the Replies can't be written
  const real = fs.appendFileSync;
  const m = t.mock.method(fs, 'appendFileSync', (f, data, o) => {
    if (!String(f).includes('/replies/')) return real(f, data, o);
    real(f, data.slice(0, 5), o);
    throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
  });
  w.mon.import.retryMs = 60e3;
  w.write(A, recs(4, 6));
  await w.ticks();
  assert.deepEqual(w.replies(), names(1, 3));
  assert.deepEqual(w.events(), names(1, 6), 'the history went on');
  m.mock.restore();
  w.mon.import.replies.pausedUntil = 0;
  w.write(A, recs(7, 7));
  await w.ticks();
  both(w, names(1, 7), 'when there is room again');

  // another program locks the database
  const other = new DatabaseSync(w.history.file);
  other.exec('BEGIN IMMEDIATE');
  w.write(A, recs(8, 40));
  const start = Date.now();
  await w.ticks(2);
  assert.ok(Date.now() - start < 8000, `a look took ${Date.now() - start} ms`);
  assert.deepEqual(w.replies(), names(1, 40), 'the Replies went on');
  assert.deepEqual(w.events(), names(1, 7));
  other.exec('COMMIT');
  other.close();
  // coord-dash is restarted before the history caught up
  await w.start();
  await w.ticks();
  both(w, names(1, 40), 'when the database is free again');
});

test('a record that can not be stored is left out and the ones after it are not', async (t) => {
  const w = world('odd');
  t.mock.method(console, 'warn', () => {});
  w.write(A, [rec('<msg-1>'), '{"type":"assistant","message":{"content":[null,{"type":"text"}]},"timestamp":5}\n', '{"type":"user","uuid":{"a":1},"timestamp":"2026-12-01T10:00:00Z","message":{"content":"odd id"}}\n', 'no json\n', rec('<msg-2>')]);
  w.claude(A);
  await w.start();
  await w.ticks();
  assert.deepEqual(w.replies(), names(1, 2));
  assert.deepEqual(w.events().filter((x) => x.startsWith('<')), names(1, 2));
});

test('history.db deleted while open: filled again from the transcripts, the Replies stay as they are', async () => {
  const w = world('rebuild');
  w.write(A, recs(1, 5));
  w.write(B, recs(6, 8));
  w.claude(A);
  await w.start();
  await w.ticks();
  w.claude(B);
  await w.ticks();
  fs.unlinkSync(w.history.file);
  await w.ticks(2);
  assert.deepEqual(w.replies(), names(1, 8));
  assert.deepEqual(w.events().sort(), names(1, 8), 'the closed conversation too');
});

test('a rewritten, copied, resumed or moved transcript: new messages are copied, old ones not again', async () => {
  const w = world('rewritten');
  const lines = recs(1, 50);
  w.write(A, lines);
  w.claude(A);
  await w.start();
  await w.ticks();
  // the same conversation under a new id (resumed), then in another folder
  w.write(B, [...lines, ...recs(51, 52)]);
  w.claude(B);
  await w.ticks();
  both(w, names(1, 52), 'a copy');
  const moved = path.join(w.d, 'home', 'projects', '-elsewhere');
  fs.mkdirSync(moved);
  fs.renameSync(w.file(B), path.join(moved, `${B}.jsonl`));
  await w.ticks();
  both(w, names(1, 52), 'a moved folder');
  fs.appendFileSync(path.join(moved, `${B}.jsonl`), recs(53, 53).join(''));
  await w.ticks();
  both(w, names(1, 53), 'and it goes on there');
  // shortened while coord-dash runs
  fs.writeFileSync(w.file(A), [...lines.slice(0, 20), ...recs(54, 55)].join(''));
  w.claude(A);
  await w.ticks();
  both(w, names(1, 55), 'shortened');
  // and while it does not
  fs.writeFileSync(w.file(A), [...lines.slice(0, 5), ...recs(56, 58)].join(''));
  await w.start();
  await w.ticks();
  both(w, names(1, 58), 'shortened while off');
});

test('the first start after the update: the old .offsets.json and history.db are taken over, nothing twice', async () => {
  const w = world('update');
  const a = recs(1, 6);
  w.write(A, a);
  w.claude(A);
  await w.start();
  await w.ticks();
  w.history.db.exec("DROP TABLE transcripts; DELETE FROM meta WHERE k = 'positions'; DELETE FROM events WHERE title = '<msg-2>'");
  // as the version before left it
  fs.rmSync(path.join(w.cfg.stateDir, 'replies', 'ag', '.ids'));
  const offsets = path.join(w.cfg.stateDir, 'replies', '.offsets.json');
  fs.writeFileSync(offsets, JSON.stringify({ [w.file(A)]: { offset: Buffer.byteLength(a.join('')), session: 'ag' } }));
  w.write(A, recs(7, 8));
  w.write(B, [...a, ...recs(9, 9)]); // a resumed copy
  w.claude(B);
  await w.start();
  await w.ticks(2);
  assert.deepEqual(w.replies(), names(1, 9));
  assert.deepEqual(w.events().filter((x) => x !== '<msg-2>'), names(1, 9).filter((x) => x !== '<msg-2>'));
  assert.equal(w.events().length, new Set(w.events()).size, 'nothing twice');
});

test('more than 4 MB written while off: the first of the new records is not lost', async () => {
  const w = world('gap');
  w.write(A, recs(1, 2));
  w.claude(A);
  await w.start();
  await w.ticks();
  w.write(A, [rec('<msg-3>'), ...Array.from({ length: 50 }, () => `${JSON.stringify({ type: 'progress', x: 'y'.repeat(100e3) })}\n`), rec('<msg-4>')]);
  await w.start();
  for (let i = 0; i < 20 && w.replies().length < 4; i++) await w.ticks();
  both(w, names(1, 4), 'all');
});

test('a big transcript is copied in short steps, and a kill in the middle repeats nothing', async () => {
  const w = world('big');
  const big = 'word '.repeat(2000);
  const lines = Array.from({ length: 1500 }, (_, i) => rec(`<msg-${i + 1}>\n${big}`)); // about 15 MB
  w.write(A, lines);
  w.claude(A);
  await w.start();
  let longest = 0;
  // in CPU time, so a busy machine doesn't matter
  const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
  let last = cpu();
  const timer = setInterval(() => { const t = cpu(); longest = Math.max(longest, t - last); last = t; }, 1).unref();
  await w.mon.import.step(new Map([[w.file(A), 'ag']]), { budgetMs: 60 });
  const some = w.replies().length;
  assert.ok(some > 0 && some < 1500, `${some} after the first step`);
  await w.start(); // killed and started again
  for (let i = 0; i < 100 && w.replies().length < 1500; i++) await w.ticks();
  clearInterval(timer);
  longest = Math.max(longest, cpu() - last);
  both(w, names(1, 1500), 'complete and once');
  assert.ok(longest < 500, `everything else waited ${Math.round(longest)} ms`);
});

test('readRecords: whole lines only, any piece size, a huge line is skipped', () => {
  const f = path.join(tmp, 'r.jsonl');
  const huge = `{"type":"x","y":"${'z'.repeat(9 * 1024 * 1024)}"}\n`;
  fs.writeFileSync(f, `{"n":1}\n{"n":2,"t":"${'ü'.repeat(500)}"}\n${huge}{"n":3}\n{"n":4}`);
  const got = [];
  let at = 0;
  for (;;) {
    const { records, next } = readRecords(f, at, 100);
    got.push(...records.map((x) => x.r.n));
    if (next === at) break;
    at = next;
  }
  assert.deepEqual(got, [1, 2, 3]);
  fs.appendFileSync(f, '\n');
  assert.deepEqual(readRecords(f, at).records.map((x) => x.r.n), [4]);
  assert.deepEqual(readRecords(f, 3).records.map((x) => x.r.n), [2], 'from the middle of a line: the next one');
});

test('a restart while an agent works: "Finished" is still noted', async () => {
  const w = world('finish');
  w.write(A, [rec('<msg-1>', { type: 'user' })]);
  w.claude(A);
  await w.start();
  const card = (state, since) => ({ name: 'ag', state, since });
  w.history.attention(card('working', T0 - 10 * 60e3), 'idle');
  await w.start();
  w.history.resume({ ...card('idle', Date.now()), lastRecord: T0 - 5 * 60e3 });
  const got = () => w.history.db.prepare("SELECT title FROM events WHERE kind = 'attention'").all().map((r) => r.title);
  assert.deepEqual(got(), ['Finished (worked 5 min)']);
  await w.start();
  w.history.resume(card('idle', Date.now()));
  assert.equal(got().length, 1);
});
