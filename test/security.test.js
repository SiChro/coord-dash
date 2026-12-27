// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — the findings of an independent security review, each as an attack that must fail.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createServer } from '../server.js';
import { hardDenyProblems, normalizeConfig } from '../src/config.js';
import { Changes, splitDiff } from '../src/changes.js';
import { Files } from '../src/files.js';
import { git } from '../src/git.js';
import { Attempts } from '../src/logins.js';
import { sse } from '../src/watcher.js';

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() };
const g = (cwd, ...a) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const w = (p, text = 'x\n') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const tmpDir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-sec-')));
function repo(tmp, name = 'proj') {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  g(dir, 'init', '-q', '-b', 'main');
  return dir;
}
const commit = (dir, msg) => { g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', msg); return g(dir, 'rev-parse', 'HEAD'); };
function setup(tmp, roots, hardDeny = {}) {
  const cfg = normalizeConfig({ stateDir: path.join(tmp, 'state'), tmuxSocket: path.join(tmp, 'none'), timeZone: 'UTC', files: { hardDeny } });
  cfg.files.roots = roots;
  const files = new Files(cfg);
  return { cfg, files, changes: new Changes(cfg, files) };
}

describe('security review', { concurrency: true }, () => {
  test('git: a repository\'s own configuration never runs a program', async () => {
    const tmp = tmpDir();
    const hit = path.join(tmp, 'PWNED');
    const evil = `sh -c 'touch "${hit}"; cat'`;
    const sub = repo(tmp, 'sub');
    w(path.join(sub, 's.txt'));
    commit(sub, 's');
    const dir = repo(tmp);
    w(path.join(dir, 'a.txt'));
    g(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sub, 'sub');
    const first = commit(dir, 'one');
    // a filter, one with "=" in its name, one inside the submodule
    for (const [d, name] of [[dir, 'x'], [dir, 'y=z'], [path.join(dir, 'sub'), 'x']]) g(d, 'config', `filter.${name}.clean`, evil);
    w(path.join(dir, '.gitattributes'), '*.txt filter=x\n*.md filter=y=z\n');
    w(path.join(dir, 'sub', '.gitattributes'), '* filter=x\n');
    w(path.join(dir, 'a.txt'), 'z\n');
    w(path.join(dir, 'sub', 's.txt'), 'z\n');
    const { changes } = setup(tmp, { p: dir });
    const s = await changes.summary('p');
    assert.ok(s.files.some((f) => f.path === 'a.txt'));
    assert.ok((await changes.working('p')).files.some((f) => f.path === 'a.txt'));
    assert.equal(fs.existsSync(hit), false, 'filters');
    const works = (cwd, ...a) => { // the counter-check: plain git does fall for it
      spawnSync('git', a, { cwd, env: ENV, timeout: 10000, stdio: 'ignore' });
      assert.equal(fs.existsSync(hit), true, `the attack works on plain git: ${a.join(' ')}`);
      fs.rmSync(hit);
    };
    works(dir, 'diff', '--ignore-submodules=dirty');
    works(path.join(dir, 'sub'), 'diff');
    // a missing object with a "promisor" remote whose upload-pack is a program
    g(dir, 'config', 'remote.o.url', sub);
    g(dir, 'config', 'remote.o.promisor', 'true');
    g(dir, 'config', 'remote.o.uploadpack', `sh -c 'touch "${hit}"; exit 1'`);
    g(dir, 'config', 'extensions.partialClone', 'o');
    g(dir, 'config', 'core.repositoryFormatVersion', '1');
    const blob = g(dir, 'rev-parse', `${first}:a.txt`);
    fs.rmSync(path.join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    await changes.commit('p', first).catch(() => {});
    assert.equal(fs.existsSync(hit), false, 'lazy fetch');
    works(dir, 'show', first);
    // a bare repository lying in the project as plain files
    const trap = path.join(tmp, 'clone', 'trap');
    g(tmp, 'init', '-q', '--bare', trap);
    fs.mkdirSync(path.join(trap, 'wt'));
    for (const [k, v] of [['core.bare', 'false'], ['core.worktree', path.join(trap, 'wt')], ['filter.x.clean', evil]]) execFileSync('git', ['config', '-f', path.join(trap, 'config'), k, v], { cwd: tmp });
    w(path.join(trap, 'wt', '.gitattributes'), '* filter=x\n');
    await assert.rejects(git(trap, ['status', '--porcelain=v2']));
    assert.equal(fs.existsSync(hit), false, 'embedded bare repository');
    w(path.join(trap, 'wt', 'f.txt'));
    works(trap, 'add', '-A');
  });

  test('a hard-denied folder is denied in every worktree, in files, diffs and history', async () => {
    const tmp = tmpDir();
    const dir = repo(tmp);
    w(path.join(dir, 'secret', 'a.txt'), 'TOPSECRET\n');
    w(path.join(dir, 'b.txt'));
    const sha = commit(dir, 'one');
    g(dir, 'worktree', 'add', '-q', path.join(dir, '.claude', 'worktrees', 'w1'));
    g(dir, 'worktree', 'add', '-q', path.join(tmp, 'outside'));
    const { files, changes } = setup(tmp, { p: dir, wt: path.join(tmp, 'outside') }, { paths: [path.join(dir, 'secret')] });
    for (const [r, p] of [['p', 'secret/a.txt'], ['p', '.claude/worktrees/w1/secret/a.txt'], ['wt', 'secret/a.txt']]) await assert.rejects(files.read(r, p), /not found/, `${r}:${p}`);
    assert.match((await files.read('wt', 'b.txt')).text, /x/);
    for (const r of ['p', 'wt']) {
      const c = await changes.commit(r, sha);
      assert.doesNotMatch(JSON.stringify(c), /TOPSECRET/);
      assert.equal(c.hiddenFiles, 1);
    }
    // the rule given for the worktree's copy protects the main checkout too
    const back = setup(tmp, { p: dir }, { paths: [path.join(tmp, 'outside', 'secret')] });
    await assert.rejects(back.files.read('p', 'secret/a.txt'), /not found/);
  });

  test('diffs: a file that became a folder, names with quotes, contents that look like a header', async () => {
    const tmp = tmpDir();
    const dir = repo(tmp);
    w(path.join(dir, 'notes'), 'plain\n');
    commit(dir, 'one');
    fs.rmSync(path.join(dir, 'notes'));
    w(path.join(dir, 'notes', 'my-private.txt'), 'TOPSECRET\n');
    w(path.join(dir, 'notes', 'z.pem'), 'TOPSECRET\n');
    w(path.join(dir, 'my key.pem'), 'TOPSECRET\n');
    w(path.join(dir, 'hideme', 'we"ird.txt'), 'TOPSECRET\n++ b/ok.txt\n');
    w(path.join(dir, 'ok "q" ü.txt'), '++ b/other.txt\nfine\n');
    const sha = commit(dir, 'two');
    const { changes } = setup(tmp, { p: dir }, { names: ['*my-private*', 'hideme'] });
    const c = await changes.commit('p', sha);
    assert.doesNotMatch(JSON.stringify(c), /TOPSECRET/);
    assert.deepEqual(c.files.map((f) => f.path).sort(), ['notes', 'ok "q" ü.txt']);
    for (const list of [(await changes.since('p')).files, (await changes.commitsSince('p', 0)).flatMap((x) => x.files)]) assert.doesNotMatch(JSON.stringify(list), /we|pem|my-private/);
    assert.equal(splitDiff('diff --git a/x b/y\nold mode 1\nnew mode 2\n')[0].path, null, 'unclear: no name');
    // not a commit: a file's id prints nothing of the file
    const blob = g(dir, 'rev-parse', `${sha}:my key.pem`);
    await assert.rejects(changes.commit('p', blob), /no such commit/);
  });

  test('a diff that is too big says so instead of filling the memory', async () => {
    const tmp = tmpDir();
    const dir = repo(tmp);
    w(path.join(dir, 'big.txt'), 'a\n');
    commit(dir, 'one');
    w(path.join(dir, 'big.txt'), 'some longer line of text\n'.repeat(200000));
    assert.equal((await setup(tmp, { p: dir }).changes.working('p')).tooBig, true);
  });

  test('name rules match both ways to store "ü"; on macOS also other upper/lower case', async () => {
    const tmp = tmpDir();
    const dir = path.join(tmp, 'p');
    w(path.join(dir, 'für mich.txt'.normalize('NFD')), 'TOPSECRET');
    w(path.join(dir, 'Secret', 'a.txt'), 'TOPSECRET');
    const { files } = setup(tmp, { p: dir }, { names: ['*für*'.normalize('NFC')], paths: [path.join(dir, 'Secret')] });
    assert.deepEqual((await files.list('p')).entries, []);
    for (const p of ['für mich.txt'.normalize('NFC'), 'für mich.txt'.normalize('NFD'), 'secret/a.txt', 'SECRET/a.txt']) await assert.rejects(files.read('p', p), /not found/, p);
  });

  test('a mistake in the hard deny list stops the start', () => {
    const bad = [
      { files: { hardDeny: { names: '*x*' } } }, { files: { hardDeny: { paths: '/x' } } }, { files: { hardDeny: { names: ['a/*'] } } },
      { files: { hardDeny: { paths: ['x/y'] } } }, { files: { hardDeny: { path: ['/x'] } } }, { files: { hard_deny: {} } }, { hardDeny: {} },
      { files: { hardDeny: ['x'] } }, { files: { hardDeny: { names: [''] } } }, { files: [] },
    ];
    for (const b of bad) assert.equal(hardDenyProblems(b).length > 0, true, JSON.stringify(b));
    for (const ok of [{}, { files: {} }, { files: { hardDeny: { paths: ['/x', '~/y'], names: ['*z*'] } } }]) assert.deepEqual(hardDenyProblems(ok), []);
  });

  test('named pipes and unreadable files: an error, not a hang or a crash', async () => {
    const tmp = tmpDir();
    const dir = path.join(tmp, 'p');
    w(path.join(dir, 'a.txt'), 'needle');
    w(path.join(dir, 'locked.txt'), 'needle');
    fs.chmodSync(path.join(dir, 'locked.txt'), 0);
    spawnSync('mkfifo', [path.join(dir, 'pipe'), path.join(dir, 'pipe.png')]);
    const { files } = setup(tmp, { p: dir });
    for (const p of ['pipe', 'pipe.png']) {
      await assert.rejects(files.read('p', p), /not a regular file/);
      await assert.rejects(files.raw('p', p), /not a regular file/);
    }
    if (process.getuid() !== 0) await assert.rejects(files.raw('p', 'locked.txt'), /not allowed to read/);
    assert.ok((await files.search('p', 'needle', 'content')).hits.some((h) => h.path === 'a.txt'));
  });

  test('login: many at once don\'t slip past the limit, others can still log in; logout and a new password end a login', async () => {
    const tmp = tmpDir();
    const hash = (pw) => { const s = crypto.randomBytes(16); return `scrypt$${s.toString('base64')}$${crypto.scryptSync(pw, s, 32).toString('base64')}`; };
    const cfg = normalizeConfig({ stateDir: path.join(tmp, 'state'), tmuxSocket: path.join(tmp, 'none'), passwordHash: hash('right'), cookieSecret: 'x'.repeat(40), secureCookie: false });
    const listen = (c) => new Promise((ok) => { const s = createServer(c); s.listen(0, '127.0.0.1', () => ok(s)); });
    const call = (s, p, { body, cookie, who } = {}) => new Promise((ok, no) => {
      const r = http.request({ port: s.address().port, path: p, method: body ? 'POST' : 'GET', agent: false, headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1', ...(cookie ? { Cookie: cookie } : {}), ...(who ? { 'Tailscale-User-Login': who } : {}) } }, (res) => {
        res.resume().on('end', () => ok({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0].split(';')[0] }));
      });
      r.on('error', no);
      r.end(body && JSON.stringify(body));
    });
    let s = await listen(cfg);
    const a = await call(s, '/api/login', { body: { password: 'right' } });
    assert.equal(a.status, 200);
    assert.equal((await call(s, '/api/sessions', { cookie: a.cookie })).status, 200);
    const burst = await Promise.all(Array.from({ length: 30 }, () => call(s, '/api/login', { body: { password: 'wrong' }, who: 'x@example.com' })));
    assert.deepEqual([burst.filter((r) => r.status === 401).length, burst.filter((r) => r.status === 429).length], [10, 20]);
    assert.equal((await call(s, '/api/login', { body: { password: 'right' }, who: 'x@example.com' })).status, 429);
    const b = await call(s, '/api/login', { body: { password: 'right' }, who: 'y@example.com' });
    assert.equal(b.status, 200, 'someone else is not locked out');
    s.close();
    s = await listen(cfg); // a restart keeps logins
    assert.equal((await call(s, '/api/sessions', { cookie: b.cookie })).status, 200);
    await call(s, '/api/logout', { body: {}, cookie: b.cookie });
    assert.equal((await call(s, '/api/sessions', { cookie: b.cookie })).status, 401, 'logged out for real');
    assert.equal((await call(s, '/api/sessions', { cookie: a.cookie })).status, 200, 'the other one stays');
    s.close();
    s = await listen({ ...cfg, passwordHash: hash('new') });
    assert.equal((await call(s, '/api/sessions', { cookie: a.cookie })).status, 401, 'new password');
    s.close();
    let t = 0;
    const at = new Attempts({ now: () => t });
    for (let i = 0; i < 60; i++) assert.ok(at.begin(`v${i}`));
    assert.equal(at.begin('v99'), null, 'limit for everybody together');
    t += 11 * 60e3;
    assert.ok(at.begin('v99'));
  });

  test('a browser that stops reading is dropped', () => {
    const r = { writableLength: 2 ** 21, wrote: 0, write() { this.wrote++; }, destroy() { this.gone = true; } };
    sse(r, 'screen', '{}');
    assert.deepEqual([r.gone, r.wrote], [true, 0]);
  });

  test('Markdown full of brackets or stars does not freeze the page', () => {
    const ctx = vm.createContext({});
    vm.runInContext(fs.readFileSync(new URL('../public/md.js', import.meta.url), 'utf8'), ctx);
    const t = Date.now();
    ctx.CoordDashMd.parse('['.repeat(80000));
    ctx.CoordDashMd.parse('*a '.repeat(80000));
    assert.ok(Date.now() - t < 6000, `${Date.now() - t} ms`);
  });
});
