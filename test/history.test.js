// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — the history database (src/history.js, Node's built-in SQLite).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { History, isTestCommand, testFailed } from '../src/history.js';
import { DenyList } from '../src/paths.js';
import { Files } from '../src/files.js';
import { Changes } from '../src/changes.js';
import { TranscriptSummary } from '../src/transcripts.js';
import { page, deferred, response } from './fixtures/page.mjs';

test('History keeps the latest day or search when older requests finish or fail', async () => {
  for (const firstSearch of [false, true]) for (const nextSearch of [false, true]) for (const fail of [false, true]) {
    const p = page('history');
    const old = deferred();
    p.ctx.fetch = () => old.promise;
    p.$('hq').value = 'old';
    const first = p.run(firstSearch ? 'search()' : "openDay('2026-12-01')");
    p.ctx.fetch = async () => response(nextSearch ? { hits: [] } : { events: [], snapshots: [] });
    p.$('hq').value = 'new';
    await p.run(nextSearch ? 'search()' : "openDay('2026-12-02')");
    const text = p.$('hsum').textContent;
    const timeline = p.$('timeline').textContent;
    if (fail) old.reject(new Error('old error')); else old.resolve(response(firstSearch ? { hits: [] } : { events: [], snapshots: [] }));
    await first;
    assert.equal(p.$('hsum').textContent, text);
    assert.equal(p.$('timeline').textContent, timeline);
  }
});

test('History invalidates the old agent while its new day list is loading', async () => {
  const p = page('history');
  const old = deferred(), days = deferred();
  p.$('who').value = 'alpha';
  p.ctx.fetch = () => old.promise;
  const first = p.run("openDay('2026-12-01')");
  p.$('who').value = 'beta';
  p.ctx.fetch = () => days.promise;
  const change = p.$('who').fire('change');
  old.resolve(response({ events: [], snapshots: [] }));
  await first;
  assert.equal(p.$('hsum').textContent, '');
  days.reject(new Error('day list unavailable'));
  await change;
  assert.equal(p.$('timeline').textContent, 'day list unavailable');
});

test('History initialises and filters with denied, malformed or invalid storage', async () => {
  for (const saved of ['{', '{}', 'null', '["screens"]', null]) {
    let reads = 0;
    const p = page('history', { localStorage: { getItem() { reads++; if (saved === null) throw new Error('SecurityError'); return saved; }, setItem() { throw new Error('SecurityError'); } } });
    assert.equal(reads, 1);
    assert.ok(p.$('date').listeners.change.length);
    assert.equal(p.$('filters').children.length, 8);
    const box = p.$('filters').children[0].children[0];
    box.checked = false;
    await box.fire('change');
    assert.equal(p.run("shown.has('messages')"), false);
    assert.equal(p.run("shown.has('screens')"), saved === '["screens"]');
    p.ctx.fetch = async () => response({ events: [], snapshots: [] });
    await p.run("openDay('2026-12-02')");
    assert.match(p.$('timeline').textContent, /Nothing recorded/);
  }
});

let tmp, cfg;
const T0 = Date.parse('2026-12-08T09:00:00Z');
const at = (min) => T0 + min * 60e3;
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-history-')));
  cfg = normalizeConfig({ stateDir: path.join(tmp, 'state'), timeZone: 'UTC', tmuxSocket: path.join(tmp, 'none.sock'), files: { hardDeny: { names: ['*private-notes*'] } } });
});
const fresh = async (over = {}) => {
  const c = { ...cfg, history: { ...cfg.history, ...over } };
  return new History(c, { file: path.join(tmp, `h-${Math.random().toString(36).slice(2)}.db`), deny: new DenyList(c) }).open();
};
// events as the transcript reader emits them
const tr = (records) => {
  const s = new TranscriptSummary();
  const out = [];
  for (const r of records) { s.add(r); out.push(...s.events.splice(0)); }
  return out;
};
const ts = (min) => new Date(at(min)).toISOString();

test('a live history reopens deleted or replaced files with fresh import positions', async () => {
  for (const replace of [false, true]) {
    const h = await fresh();
    try {
      h.importTranscript('agent', '/transcript', [], 123, 1);
      const old = h.db;
      if (replace) {
        const db = new DatabaseSync(`${h.file}.new`);
        db.close();
        fs.renameSync(`${h.file}.new`, h.file);
      } else fs.unlinkSync(h.file);
      assert.equal(h.on, true);
      assert.notEqual(h.db, old);
      assert.equal(h.transcriptPosition('/transcript'), null);
      assert.equal(h.add('agent', { time: at(1), kind: 'reply', title: 'After replacement' }), true);
      h.close();
      await h.open();
      assert.equal(h.search('replacement').hits.length, 1);
    } finally { h.close(); }
  }
});

test('existing history databases migrate to incremental vacuum', async () => {
  const file = path.join(tmp, 'old-vacuum.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE padding (text); INSERT INTO padding VALUES (zeroblob(100000)); DROP TABLE padding');
  assert.equal(db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 0);
  db.close();
  const h = await new History(cfg, { file }).open();
  try { assert.equal(h.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2); }
  finally { h.close(); }
});

test('history clean-up stops when incremental vacuum makes no progress', async (t) => {
  const h = await fresh({ maxMB: 0.001 });
  const exec = h.db.exec.bind(h.db);
  h.db.exec('CREATE TABLE padding (text); INSERT INTO padding VALUES (zeroblob(100000)); DROP TABLE padding');
  assert.ok(h.db.prepare('PRAGMA freelist_count').get().freelist_count > 0);
  let calls = 0;
  t.mock.method(h.db, 'exec', (sql) => {
    if (sql === 'PRAGMA incremental_vacuum(500)') {
      if (++calls > 3) throw new Error('vacuum did not stop');
      return;
    }
    return exec(sql);
  });
  try { await h.maintain(); assert.equal(calls, 1); }
  finally { h.close(); }
});

test('commit imports finish every page before saving branch tips', async (t) => {
  const proj = path.join(tmp, 'many-commits');
  fs.mkdirSync(proj);
  t.after(() => fs.rmSync(proj, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const g = (...args) => execFileSync('git', args, { cwd: proj, env, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  const now = Date.now(), at = Math.floor(now / 1000);
  const batch = (start, count) => {
    const input = Array.from({ length: count }, (_, n) => {
      const title = `Commit ${start + n}`;
      return `commit refs/heads/main\ncommitter Agent <a@x> ${at} +0000\ndata ${Buffer.byteLength(title)}\n${title}\n${start && !n ? 'from refs/heads/main^0\n' : ''}\n`;
    }).join('');
    execFileSync('git', ['fast-import', '--quiet'], { cwd: proj, env, input, stdio: ['pipe', 'ignore', 'pipe'] });
  };
  batch(0, 501);
  const files = { roots: async () => [{ id: 'proj', path: proj, kind: 'project', session: 'agent' }] };
  const changes = { repo: async () => ({ path: proj }), hidden: () => false };
  const h = await fresh();
  try {
    assert.equal(await h.importCommits(files, changes, now), 501);
    assert.equal(await h.importCommits(files, changes, now), 0);
    batch(501, 501);
    assert.equal(await h.importCommits(files, changes, now), 501, 'pages also cover commits since saved tips');
    assert.equal(await h.importCommits(files, changes, now), 0);
    assert.equal(h.stats().events, 1002);
  } finally { h.close(); }
});

test('isTestCommand: common test runners, not other commands', () => {
  for (const c of ['npm test', 'npm run test -- --watch=false', 'pnpm test', 'node --test test/', 'node --no-warnings --test x', 'pytest -q', 'uv run pytest', 'python -m unittest', 'go test ./...', 'cargo test', 'npx vitest run', 'npx playwright test', 'make check', 'test/docker-test.sh unit'])
    assert.equal(isTestCommand(c), true, c);
  for (const c of ['npm install', 'git status', 'ls tests/', 'cat test.txt', 'npm run build']) assert.equal(isTestCommand(c), false, c);
});

test('transcript events: prompts, replies, commands and tests with their result, edits, sub-agents, errors', async () => {
  const h = await fresh();
  assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
  const evs = tr([
    { type: 'user', timestamp: ts(0), uuid: 'u1', message: { content: 'Fix the importer and run the tests' } },
    { type: 'assistant', timestamp: ts(1), uuid: 'a1', message: { content: [{ type: 'text', text: 'Looking at the importer.' }], stop_reason: 'tool_use' } },
    { type: 'assistant', timestamp: ts(2), uuid: 'a2', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }], stop_reason: 'tool_use' } },
    { type: 'user', timestamp: ts(3), uuid: 'r1', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', is_error: true, content: 'tests 12\n# fail 2\n10 passed, 2 failed' }] } },
    { type: 'assistant', timestamp: ts(4), uuid: 'a3', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/home/me/proj/src/importer.js' } }, { type: 'tool_use', id: 'e2', name: 'Write', input: { file_path: '/home/me/proj/notes/private-notes.md' } }], stop_reason: 'tool_use' } },
    { type: 'assistant', timestamp: ts(5), uuid: 'a4', message: { content: [{ type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'git status' } }], stop_reason: 'tool_use' } },
    { type: 'user', timestamp: ts(6), uuid: 'r2', message: { content: [{ type: 'tool_result', tool_use_id: 'b2', content: 'clean' }] } },
    { type: 'assistant', timestamp: ts(7), uuid: 'a5', message: { content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'Review the importer', prompt: 'Please review…' } }], stop_reason: 'tool_use' } },
    { type: 'assistant', timestamp: ts(8), uuid: 'a6', isApiErrorMessage: true, message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 529 overloaded' }], stop_reason: 'stop_sequence' } },
  ]);
  for (const e of evs) h.fromTranscript('agent', e);
  for (const e of evs) h.fromTranscript('agent', e); // read twice (restart): stored once
  const d = h.day('agent', '2026-12-08').events;
  assert.deepEqual(d.map((e) => [e.kind, e.title, e.status]), [
    ['prompt', 'Fix the importer and run the tests', null],
    ['reply', 'Looking at the importer.', null],
    ['test', 'Run the tests', 'failed'],
    ['edit', 'Edited ~/proj/src/importer.js', null],
    ['edit', 'Wrote a protected file', null],
    ['command', 'git status', 'ok'],
    ['agent', 'Sub-agent: Review the importer', 'running'],
    ['error', 'API Error: 529 overloaded', null],
  ]);
  assert.match(d[2].detail, /^\$ npm test\n10 passed, 2 failed$/);
  assert.doesNotMatch(JSON.stringify(d), /private-notes/, 'a protected file name is not stored');
});

test('test runs: failures behind a pipe, background runs, and tool calls you declined', async () => {
  for (const t of ['# tests 40\n# pass 37\n# fail 3\n', 'ℹ fail 1', '===== 3 failed, 40 passed in 2.1s =====', '40 passed, 3 failed', 'Tests:       1 failed, 5 passed, 6 total',
    ' Tests  2 failed | 40 passed (42)', '  2 failing', 'test result: FAILED. 3 passed; 1 failed;', '--- FAIL: TestX (0.00s)', 'FAILED (failures=1)', 'FAIL src/a.test.js', '1 error in 0.10s'])
    assert.equal(testFailed(t), true, t);
  for (const t of ['# pass 40\n# fail 0', '43 passed in 2.1s', 'Tests: 6 passed, 6 total', '0 failed, 3 passed', '✔ handles 2 failed logins (1ms)\n# fail 0', 'ok 3 - retries after 1 failed call', 'test result: ok. 3 passed; 0 failed', ''])
    assert.equal(testFailed(t), false, t);
  const h = await fresh();
  const run = (id, input, content, is_error = false, name = 'Bash') => tr([
    { type: 'assistant', timestamp: ts(0), uuid: `a-${id}`, message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', timestamp: ts(1), uuid: `r-${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] } },
  ]).forEach((e) => h.fromTranscript('a', e));
  const NO = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
  run('1', { command: 'npm test | tail -5' }, '# pass 9\n# fail 3');
  run('2', { command: 'npm test', run_in_background: true }, 'Command running in background with ID: b1. Output is being written to: /tmp/x');
  run('3', { command: 'npm test' }, NO, true);
  run('4', { file_path: '/p/a.js' }, NO, true, 'Edit');
  run('5', { file_path: '/p/b.js' }, 'updated', false, 'Edit');
  run('6', { command: 'cat results.txt' }, '3 failed, 40 passed');
  assert.deepEqual(h.day('a', '2026-12-08').events.map((e) => [e.kind, e.status]), [['test', 'failed'], ['test', 'started'], ['test', 'not run'], ['edit', 'not run'], ['edit', null], ['command', 'ok']]);
});

test('attention: needed permission, waited for an answer, finished after work, errors', async () => {
  const h = await fresh();
  const card = (state, min, extra = {}) => ({ name: 'agent', state, since: at(min), ...extra });
  h.attention(card('working', 0), 'idle');
  h.attention(card('permission', 5, { permission: { question: 'Do you want to proceed?', context: ['Bash command', 'npm publish'] } }), 'working');
  h.attention(card('working', 6), 'permission');
  h.attention(card('idle', 75), 'working');
  h.attention(card('question', 80, { question: 'Ship it?' }), 'idle');
  h.attention(card('error', 90, { error: 'API Error' }), 'question');
  assert.deepEqual(h.day('agent', '2026-12-08').events.map((e) => [e.title, e.detail]), [
    ['Needed permission', 'Bash command\nnpm publish\nDo you want to proceed?'],
    ['Finished (worked 1 h 14 min)', null], // without the minute it waited for your permission
    ['Waited for your answer', 'Ship it?'],
    ['Stopped with an error', 'API Error'],
  ]);
});

test('screen snapshots: at most every N minutes, only when the screen changed; 0 = off', async () => {
  const h = await fresh({ snapshotMinutes: 10 });
  assert.equal(h.snapshot('agent', ['a', 'b'], at(0)), true);
  assert.equal(h.snapshot('agent', ['a', 'c'], at(5)), false, 'too soon');
  assert.equal(h.snapshot('agent', ['a', 'b'], at(11)), false, 'unchanged');
  assert.equal(h.snapshot('agent', ['x'], at(12)), true);
  assert.equal(h.snapshot('agent', ['', ''], at(30)), false, 'empty screen');
  const s = h.day('agent', '2026-12-08').snapshots;
  assert.equal(s.length, 2);
  assert.equal(h.snapshotText(s[1].id).text, 'x');
  const off = await fresh({ snapshotMinutes: 0 });
  assert.equal(off.snapshot('agent', ['a'], at(0)), false);
});

test('days, a day for all agents, and search (words in any order, accents ignored), with and without full-text search', async () => {
  const h = await fresh();
  h.add('a', { uid: '1', time: at(0), kind: 'reply', title: 'Die Grüße sind angekommen', detail: 'Alles klar beim Café crème' });
  h.add('b', { uid: '2', time: at(60 * 24), kind: 'command', title: 'npm run build', detail: '$ npm run build' });
  h.add('a', { uid: '3', time: at(60 * 25), kind: 'reply', title: 'Build fixed', detail: 'the importer now builds' });
  h.snapshot('b', ['importer builds on screen'], at(60 * 26));
  assert.deepEqual(h.days().map((d) => [d.day, d.events, d.snapshots]), [['2026-12-09', 2, 1], ['2026-12-08', 1, 0]]);
  assert.deepEqual(h.days('a').map((d) => d.day), ['2026-12-09', '2026-12-08']);
  assert.equal(h.day(null, '2026-12-09').events.length, 2);
  assert.equal(h.fts, true);
  let r = h.search('creme gruse');
  assert.deepEqual(r.hits.map((x) => x.title), [], 'whole words: "gruse" is not a word');
  r = h.search('creme grusse');
  assert.deepEqual(r.hits.map((x) => x.title), []);
  r = h.search('crème');
  assert.deepEqual(r.hits.map((x) => x.title), ['Die Grüße sind angekommen']);
  assert.deepEqual(h.search('CREME').hits.length, 1, 'accents and case ignored');
  r = h.search('importer builds');
  assert.deepEqual(r.hits.map((x) => [x.type, x.session]), [['snapshot', 'b'], ['event', 'a']], 'events and screens, newest first');
  assert.equal(h.search('importer', 'a').hits.length, 1, 'one agent only');
  assert.equal(h.search('"); DROP TABLE events; --').hits.length, 0, 'odd input is just text');
  assert.deepEqual(h.search('import').hits.length, 2, 'the beginning of a word is enough');
  assert.equal(h.search('build\0fixed').hits.length, 1, 'a zero byte does no harm');
  h.fts = false; // plain search
  assert.deepEqual(h.search('IMPORTER builds').hits.map((x) => x.type), ['snapshot', 'event']);
  assert.equal(h.search('100%').hits.length, 0);
});

test('clean-up: days past keepDays, then the oldest days (screens first) above the size cap; never today', async () => {
  const h = await fresh({ keepDays: 30, maxMB: 0 });
  h.add('a', { uid: 'old', time: at(-40 * 1440), kind: 'reply', title: 'old' });
  h.add('a', { uid: 'mid', time: at(-10 * 1440), kind: 'reply', title: 'mid' });
  h.add('a', { uid: 'now', time: at(0), kind: 'reply', title: 'now' });
  await h.maintain(at(0));
  assert.deepEqual(h.days().map((d) => d.day), ['2026-12-08', '2026-11-28']);
  const big = await fresh({ keepDays: 0, maxMB: 1, snapshotMinutes: 1 });
  const blob = (n) => Array.from({ length: 3000 }, (_, i) => `${n}-${i}-${Math.random().toString(36)}`.repeat(4));
  for (let d = 5; d >= 1; d--) big.snapshot('a', blob(d), at(-d * 1440));
  big.snapshot('a', ['today, small'], at(0));
  big.add('a', { uid: 'keep', time: at(-6 * 1440), kind: 'reply', title: 'an old event' });
  assert.ok(big.stats().bytes > 1024 * 1024);
  await big.maintain(at(0));
  assert.ok(big.stats().bytes <= 1024 * 1024, `${big.stats().bytes} bytes`);
  assert.ok(big.day('a', '2026-12-08').snapshots.length === 1, 'today kept');
  assert.equal(big.days().find((d) => d.day === '2026-12-02')?.events, 1, 'events outlive screens');
});

test('clean-up above the size cap: many days, in short steps', async () => {
  const h = await fresh({ keepDays: 0, maxMB: 4, snapshotMinutes: 1 });
  const word = () => Math.random().toString(36).slice(2, 8);
  h.db.exec('BEGIN');
  for (let d = 40; d >= 0; d--) {
    for (let i = 0; i < 40; i++) h.add('a', { uid: `${d}-${i}`, time: at(-d * 1440), kind: 'reply', title: `day ${d}`, detail: Array.from({ length: 800 }, word).join(' ') });
  }
  h.db.exec('COMMIT');
  assert.ok(h.stats().bytes > 15 * 1024 * 1024);
  let longest = 0;
  // in CPU time, so a busy machine doesn't matter
  const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
  let last = cpu();
  const timer = setInterval(() => { const t = cpu(); longest = Math.max(longest, t - last); last = t; }, 1).unref();
  await h.maintain(at(0));
  clearInterval(timer);
  longest = Math.max(longest, cpu() - last);
  const { bytes } = h.stats();
  assert.ok(bytes <= 4 * 1024 * 1024 && bytes > 2.5 * 1024 * 1024, `${bytes} bytes`);
  assert.ok(longest < 400, `everything else waited ${Math.round(longest)} ms`);
  const wal = fs.existsSync(`${h.file}-wal`) ? fs.statSync(`${h.file}-wal`).size : 0;
  assert.ok(wal < 34 * 1024 * 1024, `write-ahead file: ${wal} bytes`);
  const days = h.days().map((x) => x.day);
  assert.equal(days[0], '2026-12-08');
  assert.equal(h.search('day').hits.length, h.stats().events > 200 ? 200 : h.stats().events, 'the index still fits');
});

test('a damaged database is set aside and a new one started, at the start and while running; a locked one is waited for', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const dir = fs.mkdtempSync(path.join(tmp, 'damaged-'));
  const file = path.join(dir, 'history.db');
  fs.writeFileSync(file, 'this is not a database, '.repeat(400));
  const h = await new History(cfg, { file }).open();
  assert.equal(h.on, true);
  assert.equal(fs.readdirSync(dir).filter((x) => /damaged-\d+$/.test(x)).length, 1, 'kept under another name');
  h.importTranscript('a', '/t.jsonl', [{ kind: 'reply', uid: '1', time: at(0), text: 'one' }], 10);
  assert.equal(h.transcriptPosition('/t.jsonl').pos, 10);
  h.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  h.close();

  // damaged in the middle: found when it is used
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, Buffer.alloc(size - 4096 * 2, 0xff), 0, size - 4096 * 2, 4096 * 2);
  fs.closeSync(fd);
  for (const x of fs.readdirSync(dir)) if (x.includes('damaged')) fs.rmSync(path.join(dir, x));
  const again = await new History(cfg, { file }).open();
  for (let i = 0; i < 3; i++) { try { again.importTranscript('a', '/t.jsonl', [{ kind: 'reply', uid: '2', time: at(0), text: 'two' }], 20); } catch { /* the next try is on a new one */ } }
  assert.equal(again.search('two').hits.length, 1);
  assert.ok(fs.readdirSync(dir).some((x) => x.includes('damaged')));
  again.close();

  const lock = new DatabaseSync(file);
  lock.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
  const waiting = await new History(cfg, { file }).open(); // does not throw
  assert.equal(waiting.on, false);
  waiting.attention({ name: 'a', state: 'question', question: 'Now?', since: at(5) }, 'idle');
  lock.close();
  waiting.nextTry = 0;
  assert.equal(waiting.on, true, 'opened as soon as it is free');
  waiting.flush();
  assert.equal(waiting.search('Now').hits.length, 1, 'what happened meanwhile was not lost');
});

test('commits of the project folders, once, with protected files left out', async () => {
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Agent', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'Agent', GIT_COMMITTER_EMAIL: 'a@x', HOME: tmp };
  const g = (...a) => execFileSync('git', a, { cwd: proj, env, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(proj, 'src', 'a.js'), '1');
  fs.writeFileSync(path.join(proj, '.env'), 'secret');
  g('add', '-A');
  g('commit', '-q', '-m', 'Add the importer');
  const c = { ...cfg };
  c.files = { ...cfg.files, roots: { proj, twin: proj } }; // two agents, one folder
  const files = new Files(c);
  const changes = new Changes(c, files);
  const h = await new History(c, { file: path.join(tmp, 'commits.db') }).open();
  assert.equal(await h.importCommits(files, changes), 1);
  assert.equal(await h.importCommits(files, changes), 0, 'not twice');
  assert.deepEqual(h.days('twin'), [], 'a shared folder\'s commits are stored once');
  const day = h.days('proj')[0].day;
  const [e] = h.day('proj', day).events;
  assert.equal(e.kind, 'commit');
  assert.equal(e.title, 'Add the importer');
  assert.match(e.detail, /by Agent\nsrc\/a\.js\n\(1 protected file not listed\)/);
});

test('commits: pulled ones that are older than the last look are found; a git that fails is tried again', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const proj = path.join(tmp, 'pulled');
  fs.mkdirSync(proj);
  const g = (date, ...a) => execFileSync('git', a, { cwd: proj, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@x', GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date, HOME: tmp } });
  const now = Date.now();
  const ago = (h) => new Date(now - h * 3600e3).toISOString();
  g(ago(50), 'init', '-q', '-b', 'main');
  g(ago(50), 'commit', '-q', '--allow-empty', '-m', 'first');
  const c = { ...cfg, files: { ...cfg.files, roots: { proj } } };
  const files = new Files(c);
  const changes = new Changes(c, files);
  const h = await new History(c, { file: path.join(tmp, 'pulled.db') }).open();
  assert.equal(await h.importCommits(files, changes, now), 1);
  // someone else's commit from two days ago arrives now
  g(ago(48), 'commit', '-q', '--allow-empty', '-m', 'pulled');
  const lock = path.join(proj, '.git', 'packed-refs');
  fs.writeFileSync(lock, 'broken\n');
  assert.equal(await h.importCommits(files, changes, now + 60e3), 0, 'git fails');
  fs.rmSync(lock);
  assert.equal(await h.importCommits(files, changes, now + 300e3), 1);
  assert.equal(await h.importCommits(files, changes, now + 600e3), 0);
  assert.deepEqual(h.search('pulled').hits.map((x) => x.title), ['pulled']);
  // history rewritten: the remembered commit is gone
  g(ago(1), 'commit', '-q', '--amend', '--allow-empty', '-m', 'amended');
  g(ago(1), 'reflog', 'expire', '--expire=now', '--all');
  g(ago(1), 'gc', '-q', '--prune=now');
  assert.equal(await h.importCommits(files, changes, now + 900e3), 1);
});
