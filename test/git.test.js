// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — git visibility (src/git.js, src/changes.js) against throwaway repositories:
// a remote, commits ahead and behind, worktrees inside and outside the project, a committed
// secret and a file on the hard deny list, staged / unstaged / new files.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { checkGitArgs } from '../src/git.js';
import { Changes, parseStatus, splitDiff } from '../src/changes.js';
import { Files } from '../src/files.js';
import { LogStore, mark } from '../src/logstore.js';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'Agent', GIT_AUTHOR_EMAIL: 'agent@example.com', GIT_COMMITTER_NAME: 'Agent', GIT_COMMITTER_EMAIL: 'agent@example.com', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() };
const g = (cwd, ...a) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const w = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };

let tmp, proj, cfg, files, changes, replies;
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-git-')));
  const origin = path.join(tmp, 'origin.git');
  proj = path.join(tmp, 'proj');
  g(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  g(tmp, 'clone', '-q', origin, proj);
  g(proj, 'checkout', '-q', '-b', 'main');
  w(path.join(proj, 'README.md'), '# Project\n');
  w(path.join(proj, 'src', 'a.js'), 'const a = 1;\nconst b = 2;\n');
  w(path.join(proj, '.env'), 'TOKEN=old-secret\n');
  w(path.join(proj, 'notes', 'secret-notes.md'), 'private\n');
  g(proj, 'add', '-A');
  g(proj, 'commit', '-q', '-m', 'First commit\n\nWith a longer message.');
  g(proj, 'push', '-q', '-u', 'origin', 'main');
  // someone else pushes one commit (→ behind 1 after fetch); we commit one more (→ ahead 1)
  const other = path.join(tmp, 'other');
  g(tmp, 'clone', '-q', origin, other);
  w(path.join(other, 'OTHER.md'), 'from elsewhere\n');
  g(other, 'add', '-A');
  g(other, 'commit', '-q', '-m', 'Elsewhere');
  g(other, 'push', '-q');
  g(proj, 'fetch', '-q');
  w(path.join(proj, 'README.md'), '# Project\n\nMore text.\n');
  w(path.join(proj, '.env'), 'TOKEN=new-secret\n');
  g(proj, 'commit', '-q', '-am', 'Update readme and secret');
  // worktrees: one inside the project (like .claude/worktrees), one next to it
  g(proj, 'worktree', 'add', '-q', '-b', 'feature-in', path.join(proj, '.claude', 'worktrees', 'in'));
  g(proj, 'worktree', 'add', '-q', '-b', 'feature-out', path.join(tmp, 'proj-out'));
  w(path.join(tmp, 'proj-out', 'NEW.md'), 'x');
  // uncommitted: unstaged change, staged new file, changed secret, a new untracked file
  w(path.join(proj, 'src', 'a.js'), 'const a = 1;\nconst b = 3;\nconst c = 4;\n');
  w(path.join(proj, 'docs', 'new.md'), '# New\n');
  g(proj, 'add', 'docs/new.md');
  w(path.join(proj, '.env'), 'TOKEN=uncommitted-secret\n');
  w(path.join(proj, 'notes', 'secret-notes.md'), 'changed private\n');
  w(path.join(proj, 'scratch.txt'), 'x');

  cfg = normalizeConfig({ stateDir: path.join(tmp, 'state'), tmuxSocket: path.join(tmp, 'none.sock'), timeZone: 'UTC', files: { hardDeny: { names: ['*secret-notes*'] } } });
  cfg.files.roots = { proj };
  files = new Files(cfg);
  replies = new LogStore(cfg, { kind: 'replies', keep: { keepDays: 0, maxMB: 0 } });
  changes = new Changes(cfg, files, replies);
});

test('checkGitArgs: reading commands only; nothing that writes, fetches, runs programs or redirects', () => {
  for (const a of [['status', '--porcelain=v2'], ['log', '-n', '5'], ['show', 'abc1234', '--', '--output=x'], ['diff', 'HEAD'], ['worktree', 'list', '--porcelain'], ['rev-parse', 'HEAD']]) {
    assert.doesNotThrow(() => checkGitArgs(a), JSON.stringify(a));
  }
  for (const a of [['push'], ['fetch'], ['pull'], ['commit', '-m', 'x'], ['checkout', 'main'], ['reset', '--hard'], ['gc'], ['config', 'user.name', 'x'],
    ['worktree', 'add', 'x'], ['worktree', 'remove', 'x'], ['worktree', 'prune'], ['clean', '-fd'], ['stash'], ['branch', '-D', 'x'], ['tag', 'v1'],
    ['diff', '--output=/tmp/x'], ['log', '--output', 'x'], ['diff', '--ext-diff'], ['diff', '--textconv'], ['log', '-c', 'core.pager=x'], ['status', '--git-dir=/etc'], [], null]) {
    assert.throws(() => checkGitArgs(a), undefined, JSON.stringify(a));
  }
});

// …and src/orchestrator/workspace.js, which has its own, even shorter list (tested in orchestrator-space.test.js).
// (environments.js: only in a folder it has just made; apply.js: only on your click, only there)
test('only src/git.js runs git', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const srcs = ['server.js', 'setup.js', ...fs.readdirSync(path.join(root, 'src'), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => `src/${f}`), ...fs.readdirSync(path.join(root, 'public')).filter((f) => f.endsWith('.js')).map((f) => `public/${f}`)];
  for (const f of srcs) {
    const s = fs.readFileSync(path.join(root, f), 'utf8');
    if (/\b(execFile|execFileSync|spawn|spawnSync|exec|execSync)\s*\(\s*['"`]git['"`]/.test(s)) assert.ok(['src/git.js', 'src/orchestrator/workspace.js', 'src/environments.js', 'src/orchestrator/apply.js'].includes(f), `${f} runs git itself`);
  }
});

test('parseStatus and splitDiff', () => {
  const st = parseStatus('# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0'
    + '1 .M N... 100644 100644 100644 a a src/a b.js\0' + '2 R. N... 100644 100644 100644 a a R100 new.md\0old.md\0' + '? x.txt\0' + 'u UU N... 1 1 1 1 a a a conf.js\0');
  assert.deepEqual(st.branch, { head: 'main', oid: 'abc', upstream: 'origin/main', ahead: 2, behind: 1 });
  assert.deepEqual(st.files.map((f) => [f.path, f.kind, f.staged, f.unstaged, f.orig || null]), [
    ['src/a b.js', 'modified', false, true, null], ['new.md', 'renamed', true, false, 'old.md'], ['x.txt', 'new, not in git yet', false, true, null], ['conf.js', 'conflict', true, true, null]]);
  const d = splitDiff('diff --git a/x.js b/x.js\nindex 1..2 100644\n--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n+d\ndiff --git a/p.png b/p.png\nBinary files a/p.png and b/p.png differ\n');
  assert.deepEqual(d.map((f) => [f.path, f.additions, f.deletions, f.binary]), [['x.js', 2, 1, false], ['p.png', 0, 0, true]]);
});

test('summary: branch, ahead/behind from the last fetch, uncommitted files without secrets, commits, worktrees', async () => {
  const s = await changes.summary('proj');
  assert.equal(s.branch.head, 'main');
  assert.equal(s.branch.upstream, 'origin/main');
  assert.deepEqual([s.branch.ahead, s.branch.behind], [1, 1]);
  assert.ok(s.lastFetch > 0);
  const f = Object.fromEntries(s.files.map((x) => [x.path, x]));
  // the worktree inside the project is a new folder to git (real projects usually ignore it)
  assert.deepEqual(Object.keys(f).sort(), ['.claude/', 'docs/new.md', 'scratch.txt', 'src/a.js']);
  assert.deepEqual([f['src/a.js'].kind, f['src/a.js'].staged], ['modified', false]);
  assert.deepEqual([f['docs/new.md'].kind, f['docs/new.md'].staged], ['added', true]);
  assert.equal(f['scratch.txt'].untracked, true);
  assert.equal(s.hiddenFiles, 2, '.env and the hard-denied note');
  assert.deepEqual(s.commits.map((c) => c.subject), ['Update readme and secret', 'First commit']);
  assert.ok(s.commits[0].refs.some((r) => r.includes('main')));
  const wts = Object.fromEntries(s.worktrees.map((x) => [path.basename(x.path), x]));
  assert.equal(wts.proj.here, true);
  assert.deepEqual([wts.in.branch, wts.in.changed], ['feature-in', 0]);
  assert.deepEqual([wts['proj-out'].branch, wts['proj-out'].changed], ['feature-out', 1]);
});

test('reading never writes: the index stays untouched even when git would like to refresh it', async () => {
  const index = path.join(proj, '.git', 'index');
  const t = new Date(Date.now() - 3600e3);
  fs.utimesSync(path.join(proj, 'README.md'), t, t); // stat info no longer matches the index
  const before = fs.statSync(index).mtimeMs;
  const bytes = fs.readFileSync(index);
  await changes.summary('proj');
  await changes.working('proj');
  assert.equal(fs.statSync(index).mtimeMs, before);
  assert.deepEqual(fs.readFileSync(index), bytes);
  assert.equal(fs.existsSync(`${index}.lock`), false);
});

test('working diff: staged and unstaged changes against the last commit; secrets and protected names left out', async () => {
  const d = await changes.working('proj');
  const byPath = Object.fromEntries(d.files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(byPath).sort(), ['docs/new.md', 'src/a.js']);
  assert.deepEqual([byPath['src/a.js'].additions, byPath['src/a.js'].deletions], [2, 1]);
  assert.match(byPath['src/a.js'].text, /^\+const c = 4;$/m);
  assert.deepEqual(d.untracked, ['.claude/', 'scratch.txt']);
  assert.equal(d.hiddenFiles, 2);
  assert.doesNotMatch(JSON.stringify(d), /secret/);
});

test('commit diff: message, author, files without the secret; bad and unknown commits refused', async () => {
  const sha = g(proj, 'rev-parse', 'HEAD').trim();
  const c = await changes.commit('proj', sha.slice(0, 10));
  assert.equal(c.sha, sha);
  assert.equal(c.message, 'Update readme and secret');
  assert.equal(c.author, 'Agent');
  assert.deepEqual(c.files.map((f) => f.path), ['README.md']);
  assert.equal(c.hiddenFiles, 1);
  assert.doesNotMatch(JSON.stringify(c), /new-secret/);
  const first = await changes.commit('proj', g(proj, 'rev-parse', 'HEAD~1').trim());
  assert.deepEqual(first.files.map((f) => f.path).sort(), ['README.md', 'src/a.js']);
  assert.equal(first.hiddenFiles, 2);
  await assert.rejects(changes.commit('proj', '--output=/tmp/x'), (e) => e.status === 400);
  await assert.rejects(changes.commit('proj', 'HEAD'), (e) => e.status === 400, 'only commit ids');
  await assert.rejects(changes.commit('proj', 'deadbeefdeadbeef'), (e) => e.status === 404);
});

test('SHA-256 commits open by full or abbreviated id, but other objects do not', async (t) => {
  const dir = path.join(tmp, 'sha256');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  g(tmp, 'init', '-q', '--object-format=sha256', dir);
  w(path.join(dir, 'note.txt'), 'hello\n');
  g(dir, 'add', '.');
  g(dir, 'commit', '-q', '-m', 'SHA-256 commit');
  const sha = g(dir, 'rev-parse', 'HEAD').trim();
  assert.equal(sha.length, 64);
  const c = new Changes(cfg, { root: async () => ({ path: dir }), deny: files.deny });
  for (const id of [sha, sha.slice(0, 48)]) {
    const commit = await c.commit('sha256', id);
    assert.equal(commit.sha, sha);
    assert.equal(commit.message, 'SHA-256 commit');
    assert.deepEqual(commit.files.map((f) => f.path), ['note.txt']);
  }
  await assert.rejects(c.commit('sha256', g(dir, 'rev-parse', 'HEAD:note.txt').trim()), { status: 404 });
  await assert.rejects(c.commit('sha256', 'f'.repeat(64)), { status: 404 });
  await assert.rejects(c.commit('sha256', 'f'.repeat(65)), { status: 400 });
});

test('since I last looked: commits and files, then nothing after "mark as seen", then the next commit', async () => {
  const s0 = await changes.since('proj');
  assert.equal(s0.marked, false);
  assert.deepEqual(s0.commits.map((c) => c.subject), ['Update readme and secret', 'First commit']);
  assert.ok(s0.files.includes('README.md') && s0.files.includes('src/a.js'));
  assert.ok(!s0.files.includes('.env'));
  assert.ok(s0.hiddenFiles >= 1);
  changes.markSeen('proj', Date.now() + 1000);
  assert.equal(fs.statSync(path.join(cfg.stateDir, 'seen.json')).mode & 0o777, 0o600);
  const s1 = await changes.since('proj');
  assert.deepEqual([s1.marked, s1.commits.length, s1.files.length], [true, 0, 0]);
  // a commit two minutes from now, on another branch (a worktree), after "seen" one minute from now
  changes.markSeen('proj', Date.now() + 60e3);
  g(path.join(tmp, 'proj-out'), 'add', '-A');
  const at = new Date(Date.now() + 120e3).toISOString();
  execFileSync('git', ['commit', '-q', '-m', 'Worktree work'], { cwd: path.join(tmp, 'proj-out'), env: { ...ENV, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } });
  const s2 = await changes.since('proj');
  assert.deepEqual(s2.commits.map((c) => c.subject), ['Worktree work'], 'commits on other branches count too');
});

test('since I last looked: the agent\'s replies after that moment', () => {
  replies.append('proj', '2026-12-07', `${mark('2026-12-07', '09:00', 'you')}\nOld question\n\n${mark('2026-12-07', '09:05', 'proj')}\nOld answer\n\n`);
  replies.append('proj', '2026-12-08', `${mark('2026-12-08', '10:00', 'you')}\nNew question\n\n${mark('2026-12-08', '10:02', 'proj')}\nNew answer\nsecond line\n\n`);
  const r = changes.repliesSince('proj', Date.parse('2026-12-07T09:03:00Z'));
  assert.deepEqual(r.map((x) => [x.who, x.time, x.text]), [['agent', '09:05', 'Old answer'], ['you', '10:00', 'New question'], ['agent', '10:02', 'New answer\nsecond line']]);
});

test('a project folder inside a repository: only its own files are listed', async () => {
  cfg.files.roots = { proj, sub: path.join(proj, 'src') };
  files.cache.at = 0;
  const s = await changes.summary('sub');
  assert.deepEqual(s.files.map((f) => f.path), ['src/a.js']);
  cfg.files.roots = { proj };
  files.cache.at = 0;
  await assert.rejects(changes.summary('nosuch'), (e) => e.status === 404);
});
