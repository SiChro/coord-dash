// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — coord-dash must never start, stop, kill or attach to anything in tmux.
// 1. src/tmux.js refuses every tmux command outside its allow-list.
// 2. No other file runs tmux, and no source file even mentions a dangerous tmux command
//    (scripts/start-sessions.sh, the optional boot-time starter, is the one exception).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { checkTmuxArgs, keyArgs, resizeArgs } from '../src/tmux.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('a closed paste pipe rejects without an unhandled stdin error', async (t) => {
  const { tmux } = await import('../src/tmux.js');
  t.mock.method(childProcess, 'execFile', () => {
    const stdin = new EventEmitter();
    stdin.end = () => queueMicrotask(() => stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' })));
    return { stdin };
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(tmux({}, ['load-buffer', '-b', 'coord-dash-test', '-'], 'paste'), { code: 'EPIPE' });
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('allowed: reading, typing on request, Fit', () => {
  for (const args of [
    ['list-sessions', '-F', '#{session_name}'],
    ['display-message', '-p', '-t', '=a:', '#{pane_id}', ';', 'capture-pane', '-p', '-J', '-S', '-300', '-E', '-1', '-t', '=a:'],
    keyArgs('C-c', '=a:'),
    ['send-keys', '-t', '=a:', '-l', '--', 'hello'],
    ['load-buffer', '-b', 'coord-dash-1a', '-'], ['paste-buffer', '-p', '-d', '-b', 'coord-dash-1a', '-t', '=a:'],
    ['send-keys', '-t', '=a:', '-l', '--', 'select 1\\;'],
    ['send-keys', '-X', '-t', '=a:', 'cancel'],
    resizeArgs('=a:', 100, 30),
  ]) assert.doesNotThrow(() => checkTmuxArgs(args), JSON.stringify(args));
});

test('refused: anything that creates, kills, attaches, runs or reconfigures', () => {
  for (const args of [
    ['new-session', '-d', '-s', 'x'], ['start-server'], ['kill-server'], ['kill-session', '-t', 'a'],
    ['kill-window'], ['kill-pane'], ['attach-session', '-t', 'a'], ['run-shell', 'rm -rf ~'], ['pipe-pane', '-o', 'cat'],
    ['respawn-pane', '-k'], ['source-file', 'x'], ['new-window'], ['split-window'], ['rename-session', 'x'],
    ['set-option', '-g', 'history-limit', '1'], ['set-option', '-w', '-t', '=a:', 'remain-on-exit', 'on'],
    ['display-message', 'hello'], ['capture-pane', '-b', 'buf'],
    ['capture-pane', '-p', ';', 'kill-server'], ['list-sessions', ';', 'new-session'],
    // tmux ends a command at any argument ending in ";", and runs programs from "#(…)"
    ['send-keys', '-t', '=a:', '-l', '--', 'a;', 'kill-server'], ['send-keys', '-t', '=a:', '-l', '--', 'a;'],
    ['display-message', '-p', '-t', '=a:', '#(touch /tmp/x)'], ['list-sessions', '-F', '#(touch /tmp/x)'],
    ['send-keys', '-X', '-t', '=a:', 'copy-pipe', 'sh'], ['send-keys', '-t', '=a:', 'C-z'], ['send-keys', '-t', 'a', 'Enter'],
    ['load-buffer', '-b', 'coord-dash-1', '/etc/passwd'], ['paste-buffer', '-t', '=a:'],
    ['resize-window', '-t', '=a:', '-A'], ['capture-pane', '-p'], ['toString'],
    [], null,
  ]) assert.throws(() => checkTmuxArgs(args), undefined, JSON.stringify(args));
});

// Developer tools that build their own throwaway tmux server on a private socket: allowed to
// create and kill sessions there, as long as every call goes to that socket.
const OWN_SOCKET = [path.join('scripts', 'screenshots.mjs')];
const usesOwnSocket = (src) => /const tmux = \(\.\.\.a\) => execFileSync\('tmux', \['-S', sock, \.\.\.a\]/.test(src) &&
  (src.match(/'tmux'/g) || []).length === 1;

// Every source file that runs as part of coord-dash (server, its modules, browser code, setup).
function sources() {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
      const rel = path.join(d, e.name);
      if (e.isDirectory()) { if (!['node_modules', 'vendor', 'test', 'docs', '.git', '.claude'].includes(e.name)) walk(rel); }
      else if (/\.(m?js|cjs)$/.test(e.name) && !OWN_SOCKET.includes(path.normalize(rel))) out.push(rel);
    }
  };
  walk('.');
  return out.map((f) => path.normalize(f));
}

test('developer tools only use a tmux server of their own', () => {
  for (const f of OWN_SOCKET) assert.ok(usesOwnSocket(fs.readFileSync(path.join(ROOT, f), 'utf8')), `${f}: tmux only via -S <own socket>`);
});

test('only src/tmux.js runs tmux', () => {
  for (const f of sources()) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    if (!/\b(execFile|execFileSync|spawn|spawnSync|exec|execSync)\s*\(\s*['"`]tmux/.test(src)) continue;
    if (f === path.join('src', 'tmux.js')) continue;
    assert.fail(`${f} runs tmux itself: go through src/tmux.js`);
  }
});

// The setup is run by a person, and tmux may be started then (scripts/start-sessions.sh), never stopped.
test('the setup only asks tmux for its version and its sessions', () => {
  const src = fs.readdirSync(path.join(ROOT, 'src', 'setup')).map((f) => fs.readFileSync(path.join(ROOT, 'src', 'setup', f), 'utf8')).join('\n');
  const calls = src.split('\n').filter((l) => /sys\.(run|live)\((tmux|f),/.test(l));
  assert.ok(calls.length >= 4);
  for (const c of calls) assert.match(c, /list-sessions|'-V'|--ro-bind/, c);
});

test('no source file mentions a tmux command that could stop or start anything', () => {
  // (bubblewrap has an option --new-session, which has nothing to do with tmux)
  const bad = /\b((?<!'--)new-session|start-server|kill-server|kill-session|kill-window|kill-pane|attach-session|respawn-(pane|window)|pipe-pane|run-shell|source-file)\b/;
  for (const f of sources()) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
      // the guard's own refusal list and comments explaining it are fine
      .split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
    if (f === path.join('src', 'tmux.js')) continue;
    assert.doesNotMatch(src, bad, `${f} mentions a dangerous tmux command`);
  }
});

test('sessions: tmux not answering is not the same as nothing running', async () => {
  const { listSessions } = await import('../src/tmux.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-fake-tmux-'));
  const PATH = process.env.PATH;
  const fake = (out) => fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh\necho "${out}" >&2\nexit 1\n`, { mode: 0o755 });
  try {
    process.env.PATH = `${dir}:${PATH}`;
    fake('no server running on /tmp/x');
    assert.deepEqual(await listSessions({}, { strict: true }), []);
    fake('lost server');
    await assert.rejects(listSessions({}, { strict: true }), /lost server/);
    assert.deepEqual(await listSessions({}), []);
  } finally {
    process.env.PATH = PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
