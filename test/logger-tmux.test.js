// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test (skipped without tmux; test/docker-test.sh runs it on Linux).
// The agent log against a real tmux server of its own (a private socket in a temp folder):
// a session runs `tail -f` on a file the test writes to, so its output is exactly known.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { LogStore, MARK_RE } from '../src/logstore.js';
import { AgentLogger } from '../src/logger.js';

let hasTmux = true;
try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); } catch { hasTmux = false; }
const skip = hasTmux ? false : 'tmux is not installed (run test/docker-test.sh)';

let tmp, sock, cfg, feeds;
const tmux = (...a) => execFileSync('tmux', ['-S', sock, ...a], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A session showing everything appended to its feed file, `rows` lines high.
function session(name, { cols = 80, rows = 10 } = {}) {
  const feed = path.join(tmp, `${name}.feed`);
  fs.writeFileSync(feed, '');
  feeds[name] = feed;
  tmux('new-session', '-d', '-s', name, '-x', String(cols), '-y', String(rows), `tail -n +1 -f '${feed}'`);
}
async function write(name, lines) {
  fs.appendFileSync(feeds[name], `${lines.join('\n')}\n`);
  const last = lines[lines.length - 1];
  for (let i = 0; i < 100; i++) {
    if (tmux('capture-pane', '-p', '-J', '-t', `=${name}:`).includes(last)) return;
    await sleep(50);
  }
  throw new Error(`${name} never showed ${last}`);
}
const range = (a, b, p = 'line') => Array.from({ length: b - a + 1 }, (_, i) => `${p}-${a + i}`);

function logged(store, name) {
  return store.days(name).reverse().flatMap((d) => store.readDay(name, d.date).replace(/\n$/, '').split('\n'));
}
const content = (lines) => lines.filter((l) => !MARK_RE.test(l));

before(() => {
  if (!hasTmux) return;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-logger-'));
  sock = path.join(tmp, 'tmux.sock');
  feeds = {};
  // a first session keeps the server alive (an empty server exits), then the small history
  // limit applies to every session made after it
  tmux('new-session', '-d', '-s', 'keep', 'sleep 100000', ';', 'set-option', '-g', 'history-limit', '500');
  cfg = normalizeConfig({ tmuxSocket: sock, stateDir: path.join(tmp, 'state'), timeZone: 'UTC' });
});
after(() => {
  if (!hasTmux) return;
  try { tmux('kill-server'); } catch { /* gone */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('logs what scrolls off, once, in order, across looks and a restart', { skip }, async () => {
  session('plain');
  const store = new LogStore(cfg);
  let log = new AgentLogger(cfg, store);
  await write('plain', range(1, 40));
  await log.tick();
  let got = content(logged(store, 'plain'));
  // 40 lines in a 10-row window: about 31 in the history, the last one held back
  assert.deepEqual(got, range(1, got.length), 'first look: the history so far');
  assert.ok(got.length >= 28, `first look logged ${got.length} lines`);
  assert.match(logged(store, 'plain')[0], /log started/);

  await log.tick();
  assert.deepEqual(content(logged(store, 'plain')), got, 'nothing new: nothing appended');

  await write('plain', range(41, 200));
  await log.tick();
  got = content(logged(store, 'plain'));
  assert.deepEqual(got, range(1, got.length), 'second look: continues without gaps or repeats');
  assert.ok(got.length >= 188);

  log = new AgentLogger(cfg, store); // coord-dash restarted: lines up with the file
  await write('plain', range(201, 260));
  await log.tick();
  got = content(logged(store, 'plain'));
  assert.deepEqual(got, range(1, got.length), 'after a restart: no repeats');
  assert.ok(got.length >= 248);
  assert.equal(logged(store, 'plain').filter((l) => /could not line up|log started/.test(l)).length, 1);

  const screen = store.readScreen('plain');
  assert.match(screen, /visible screen of plain/);
  assert.match(screen, /line-260/, 'screen.txt has the visible screen');
});

test('more output than one quick look reads: reads further back', { skip }, async () => {
  session('busy');
  const store = new LogStore(cfg);
  const log = new AgentLogger(cfg, store);
  await write('busy', range(1, 20));
  await log.tick();
  await write('busy', range(21, 420)); // 400 new lines: more than the first 300-line look
  await log.tick();
  const got = content(logged(store, 'busy'));
  assert.deepEqual(got, range(1, got.length));
  assert.ok(got.length >= 408, `${got.length} lines`);
});

test('more output than tmux keeps between looks: a note says lines are missing', { skip }, async () => {
  session('flood');
  const store = new LogStore(cfg);
  const log = new AgentLogger(cfg, store);
  await write('flood', range(1, 30));
  await log.tick();
  await write('flood', range(31, 1500)); // history-limit is 500: most of these are gone
  await log.tick();
  const all = logged(store, 'flood');
  assert.equal(all.filter((l) => /could not line up/.test(l)).length, 1, 'one gap note');
  const got = content(all);
  assert.ok(got.includes('line-1400'), 'the newest lines are there');
  assert.ok(!got.includes('line-600'), 'lines tmux dropped are not');
});

test('a long line that wraps in a narrow window is logged as one line', { skip }, async () => {
  session('narrow', { cols: 30, rows: 6 });
  const store = new LogStore(cfg);
  const log = new AgentLogger(cfg, store);
  const long = `long-${'abcdefghij'.repeat(9)}-end`;
  await write('narrow', [...range(1, 5), long, ...range(6, 30)]);
  await log.tick();
  await write('narrow', range(31, 40));
  await log.tick();
  const got = content(logged(store, 'narrow'));
  assert.equal(got.filter((l) => l === long).length, 1, 'the wrapped line, joined, once');
  assert.ok(!got.some((l) => l !== long && l.startsWith('long-')), 'no partial copy of it');
  assert.deepEqual(got.filter((l) => l.startsWith('line-')), range(1, got.filter((l) => l.startsWith('line-')).length));
});

test('only the sessions in log.sessions are logged when that list is set; a missing tmux server is fine', { skip }, async () => {
  const only = normalizeConfig({ ...cfg, log: { sessions: ['plain'] } });
  const store = new LogStore({ ...only, stateDir: path.join(tmp, 'only') });
  const log = new AgentLogger({ ...only, stateDir: store.cfg.stateDir }, store);
  await log.tick();
  assert.deepEqual(store.sessions(), ['plain'], 'not keep, flood, …');
  const none = new AgentLogger({ ...cfg, tmuxSocket: path.join(tmp, 'no-such.sock') }, new LogStore({ ...cfg, stateDir: path.join(tmp, 'none') }));
  await none.tick(); // must not throw, and must not start a server
  assert.equal(fs.existsSync(path.join(tmp, 'no-such.sock')), false, 'no tmux server was started');
});

test('the last screen of a window that was replaced is kept in the log, also when coord-dash restarted meanwhile', { skip }, async () => {
  for (const restart of [false, true]) {
    const name = restart ? 'again2' : 'again1';
    session(name);
    const store = new LogStore(cfg);
    let log = new AgentLogger(cfg, store);
    await write(name, range(1, 40));
    await log.tick();
    if (restart) log = new AgentLogger(cfg, store);
    tmux('kill-session', '-t', `=${name}`);
    session(name);
    await write(name, range(1, 30, 'fresh'));
    await log.tick();
    const all = logged(store, name);
    const got = content(all).filter((l) => l);
    const old = got.filter((l) => l.startsWith('line-'));
    assert.deepEqual(old, range(1, 40), `the old window is complete, once (restart: ${restart})`);
    assert.equal(all.filter((l) => /the last screen of the window before/.test(l)).length, 1);
    const fresh = got.filter((l) => l.startsWith('fresh-'));
    assert.deepEqual(fresh, range(1, fresh.length, 'fresh'));
    await log.tick();
    assert.equal(content(logged(store, name)).filter((l) => l).length, got.length, 'not again at the next look');
  }
});

test('making the window taller and smaller again repeats nothing in the log', { skip }, async () => {
  session('tall', { rows: 10 });
  const store = new LogStore(cfg);
  const log = new AgentLogger(cfg, store);
  await write('tall', range(1, 120));
  await log.tick();
  tmux('resize-window', '-t', '=tall:', '-x', '80', '-y', '40');
  await sleep(200);
  await log.tick();
  tmux('resize-window', '-t', '=tall:', '-x', '80', '-y', '10');
  await sleep(200);
  await write('tall', range(121, 140));
  await log.tick();
  const got = content(logged(store, 'tall'));
  assert.deepEqual(got, range(1, got.length));
  assert.ok(got.length >= 125, `${got.length} lines`);
});
