// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — which Claude Code (and transcript) belongs to which tmux session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeInstances, isBelow, matchSessions, projectDirName } from '../src/claude.js';

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-claude-'));
  fs.mkdirSync(path.join(h, 'sessions'));
  fs.mkdirSync(path.join(h, 'projects', projectDirName('/srv/shared')), { recursive: true });
  return h;
}
const ID_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

test('projectDirName: like Claude Code names its project folders', () => {
  assert.equal(projectDirName('/home/me/my.app'), '-home-me-my-app');
  assert.equal(projectDirName('/Users/me/Local Drive/x_y'), '-Users-me-Local-Drive-x-y');
});

test('two tmux sessions in one folder: each gets its own Claude and transcript through the process tree', () => {
  const h = home();
  const proj = path.join(h, 'projects', projectDirName('/srv/shared'));
  for (const id of [ID_A, ID_B]) fs.writeFileSync(path.join(proj, `${id}.jsonl`), '');
  fs.writeFileSync(path.join(h, 'sessions', '200.json'), JSON.stringify({ pid: 200, sessionId: ID_A, cwd: '/srv/shared', status: 'busy' }));
  fs.writeFileSync(path.join(h, 'sessions', '300.json'), JSON.stringify({ pid: 300, sessionId: ID_B, cwd: '/srv/shared', status: 'idle' }));
  fs.writeFileSync(path.join(h, 'sessions', '300.abcdef.key'), 'never read');
  fs.writeFileSync(path.join(h, 'sessions', 'junk.json'), '{');
  // pane shells 100 and 110; their Claudes 200 and 300 (300 below a wrapper 301 → no: 300 → 110)
  const parent = new Map([[100, 1], [110, 1], [200, 100], [300, 111], [111, 110]]);
  const m = matchSessions(h, [{ name: 'one', panePid: 100, cwd: '/srv/shared' }, { name: 'two', panePid: 110, cwd: '/srv/shared' }], parent);
  assert.equal(m.get('one').instance.sessionId, ID_A);
  assert.equal(m.get('one').transcript, path.join(proj, `${ID_A}.jsonl`));
  assert.equal(m.get('two').instance.sessionId, ID_B);
  assert.equal(m.get('two').instance.status, 'idle');
  assert.equal(m.get('two').how, 'process');
  assert.deepEqual(claudeInstances(h).map((i) => i.pid).sort(), [200, 300], 'only <pid>.json files, broken ones skipped');
});

test('a Claude started as the pane itself (tmux new-session claude) is found too', () => {
  const h = home();
  fs.writeFileSync(path.join(h, 'sessions', '500.json'), JSON.stringify({ pid: 500, sessionId: ID_A, cwd: '/srv/shared' }));
  const m = matchSessions(h, [{ name: 'solo', panePid: 500, cwd: '/srv/shared' }], new Map([[500, 1]]));
  assert.equal(m.get('solo').how, 'process');
});

test('older Claude Code without status files: newest transcript of the folder, unless two sessions share it', () => {
  const h = home();
  fs.rmSync(path.join(h, 'sessions'), { recursive: true });
  const proj = path.join(h, 'projects', projectDirName('/srv/shared'));
  fs.writeFileSync(path.join(proj, `${ID_A}.jsonl`), '{"cwd":"/srv/shared"}\n');
  fs.writeFileSync(path.join(proj, `${ID_B}.jsonl`), '{"cwd":"/srv/shared"}\n');
  fs.utimesSync(path.join(proj, `${ID_A}.jsonl`), new Date(T(1)), new Date(T(1)));
  fs.utimesSync(path.join(proj, `${ID_B}.jsonl`), new Date(T(2)), new Date(T(2)));
  let m = matchSessions(h, [{ name: 'one', panePid: 100, cwd: '/srv/shared' }], new Map());
  assert.equal(m.get('one').how, 'folder');
  assert.equal(path.basename(m.get('one').transcript), `${ID_B}.jsonl`);
  m = matchSessions(h, [{ name: 'one', panePid: 100, cwd: '/srv/shared' }, { name: 'two', panePid: 110, cwd: '/srv/shared' }], new Map());
  assert.equal(m.get('one').how, 'shared-folder');
  assert.equal(m.get('one').transcript, null, 'no guessing between two sessions');
});

test('isBelow walks up the process tree, and stops on loops', () => {
  const parent = new Map([[3, 2], [2, 1], [1, 0], [7, 8], [8, 7]]);
  assert.equal(isBelow(parent, 3, 1), true);
  assert.equal(isBelow(parent, 3, 3), true);
  assert.equal(isBelow(parent, 1, 3), false);
  assert.equal(isBelow(parent, 7, 1), false);
});

function T(d) { return Date.parse('2026-12-01T00:00:00Z') + d * 86400e3; }

test('folder fallback checks recorded folders and refuses encoded collisions', (t) => {
  const h = home();
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  const dir = path.join(h, 'projects', projectDirName('/project/a.b'));
  fs.mkdirSync(dir);
  const file = path.join(dir, `${ID_A}.jsonl`);
  const one = { name: 'one', panePid: 1, cwd: '/project/a.b' };
  const two = { name: 'two', panePid: 2, cwd: '/project/a-b' };
  const other = path.join(dir, 'other.jsonl');
  fs.writeFileSync(other, '{"cwd":"/project/a-b"}\n');
  assert.equal(matchSessions(h, [one], new Map()).get('one').transcript, null);
  fs.writeFileSync(file, '{"type":"x"}\n{"cwd":"/project/a.b"}\n{"cwd":"/project/a.b/src"}\n'); // it went into a folder below
  fs.utimesSync(file, 1, 1);
  assert.equal(matchSessions(h, [one], new Map()).get('one').transcript, file, 'the newer one belongs to the other folder');
  const both = matchSessions(h, [one, two], new Map());
  assert.equal(both.get('one').transcript, null);
  assert.equal(both.get('two').transcript, null);
  fs.rmSync(file);
  fs.writeFileSync(path.join(dir, 'new.jsonl'), '{}\n');
  assert.equal(matchSessions(h, [one], new Map()).get('one').transcript, null);
});
