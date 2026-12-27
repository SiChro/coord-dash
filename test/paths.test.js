// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — path safety of the read-only file browser (src/paths.js, src/files.js).
// A throwaway folder tree with a project, files outside it, secrets, symlinks leading out, and
// a "private volume" plus name patterns on the hard deny list (as a config file would set them,
// e.g. for another app's data folder or notes with personal data). Every way out must fail.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { DenyList, globToRegExp, resolve, rootProblem } from '../src/paths.js';
import { Files } from '../src/files.js';

let tmp, proj, outside, privateVol, cfg, deny, files;
const w = (p, text = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-paths-')));
  proj = path.join(tmp, 'work', 'project');
  outside = path.join(tmp, 'work', 'outside');
  privateVol = path.join(tmp, 'private-volume');
  w(path.join(proj, 'README.md'), '# Project\nThe secret word is not here.');
  w(path.join(proj, 'docs', 'guide.md'), 'guide with SECRET word');
  w(path.join(proj, 'data', 'parts.db'), Buffer.from([0x53, 0x51, 0, 1, 2]));
  w(path.join(proj, '.env'), 'API_KEY=SECRET');
  w(path.join(proj, '.env.local'), 'SECRET');
  w(path.join(proj, 'config', 'server.key'), 'SECRET');
  w(path.join(proj, 'certs', 'site.PEM'), 'SECRET');
  w(path.join(proj, 'id_ed25519'), 'SECRET');
  w(path.join(proj, '.git', 'config'), '[remote] url = https://user:SECRET@example.com');
  w(path.join(proj, 'notes', 'Secret-Notes-2026.md'), 'SECRET notes');
  w(path.join(proj, 'secret-notes-archive', 'a.md'), 'SECRET');
  w(path.join(outside, 'loot.txt'), 'SECRET outside');
  w(path.join(privateVol, 'chat.db'), 'SECRET private');
  fs.symlinkSync(path.join(outside, 'loot.txt'), path.join(proj, 'link-out.txt'));
  fs.symlinkSync(outside, path.join(proj, 'linkdir-out'));
  fs.symlinkSync(path.join(proj, 'docs', 'guide.md'), path.join(proj, 'link-in.md'));
  fs.symlinkSync(privateVol, path.join(proj, 'volume'));
  fs.symlinkSync('/etc', path.join(proj, 'etc-link'));
  cfg = normalizeConfig({
    stateDir: path.join(tmp, 'state'), tmuxSocket: path.join(tmp, 'no-tmux.sock'),
    files: { hardDeny: { paths: [privateVol], names: ['*secret-notes*'] } },
  });
  cfg.files.roots = { project: proj };
  deny = new DenyList(cfg);
  files = new Files(cfg);
});

const ok = (rel) => resolve(proj, rel, deny);
const fails = (rel, status) => assert.throws(() => resolve(proj, rel, deny), (e) => e.status === status, `${JSON.stringify(rel)} → ${status}`);

test('Codex homes are protected as roots and files, including resolved paths', async (t) => {
  const dir = fs.mkdtempSync(path.join(tmp, 'codex-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  t.mock.method(os, 'homedir', () => home);
  const env = process.env.CODEX_HOME;
  t.after(() => { if (env === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = env; });
  const c = normalizeConfig({ stateDir: path.join(dir, 'state') });
  const f = new Files(c);
  for (const [i, link] of [path.join(home, '.codex'), path.join(dir, 'env-home'), path.join(dir, 'cfg-home')].entries()) {
    const real = path.join(dir, `real-${i}`);
    w(path.join(real, 'auth.json'), 'credential marker');
    fs.symlinkSync(real, link);
    if (i === 1) process.env.CODEX_HOME = link;
    if (i === 2) c.codexHome = link;
    for (const root of [link, real]) {
      assert.match(rootProblem(root, f.deny), /protected/);
      assert.ok(f.deny.check(path.join(root, 'auth.json'), ['auth.json']));
      assert.throws(() => resolve(dir, path.relative(dir, path.join(root, 'auth.json')), f.deny), { status: 404 });
      f.cache = { at: Date.now(), roots: [{ id: 'codex', path: root, problem: rootProblem(root, f.deny) }] };
      await assert.rejects(f.read('codex', 'auth.json'), { status: 403 });
    }
  }
});

test('globs: one path segment, not case-sensitive', () => {
  assert.equal(globToRegExp('*.key').test('Server.KEY'), true);
  assert.equal(globToRegExp('*.key').test('a/b.key'), false, 'never across a /');
  assert.equal(globToRegExp('.env.*').test('.env.local'), true);
  assert.equal(globToRegExp('id_*').test('id_ed25519'), true);
  assert.equal(globToRegExp('a+b(c)').test('a+b(c)'), true, 'regex characters are literal');
});

test('allowed: files and folders in the project, links that stay inside', () => {
  assert.equal(ok('README.md').rel, 'README.md');
  assert.equal(ok('docs/guide.md').real, path.join(proj, 'docs', 'guide.md'));
  assert.equal(ok('./docs//guide.md').rel, 'docs/guide.md');
  assert.equal(ok('link-in.md').real, path.join(proj, 'docs', 'guide.md'));
  assert.equal(ok('data/parts.db').rel, 'data/parts.db', 'data folders stay visible');
  assert.equal(ok('').rel, '', 'the project folder itself');
});

test('refused: "..", backslashes, NUL, too long', () => {
  for (const rel of ['..', '../outside/loot.txt', 'docs/../../outside/loot.txt', 'docs/..', 'a/../../..', '..\\outside', 'docs\\..\\..']) fails(rel, 400);
  fails('README.md\0.png', 400);
  fails('a/'.repeat(3000), 400);
});

test('refused: absolute paths stay inside the project (and then don\'t exist)', () => {
  fails('/etc/passwd', 404);
  fails('//etc/passwd', 404);
  fails(outside, 404);
});

test('refused: symlinks leading out of the project, to files, folders, the private volume and /etc', () => {
  fails('link-out.txt', 404);
  fails('linkdir-out', 404);
  fails('linkdir-out/loot.txt', 404);
  fails('volume', 404);
  fails('volume/chat.db', 404);
  fails('etc-link/passwd', 404);
});

test('refused: secrets and the .git folder (built-in names)', () => {
  for (const rel of ['.env', '.env.local', 'config/server.key', 'certs/site.PEM', 'id_ed25519', '.git', '.git/config']) fails(rel, 404);
});

test('hard deny list from the config file: folders and name patterns, also for folders with such a name', () => {
  fails('notes/Secret-Notes-2026.md', 404);
  fails('secret-notes-archive/a.md', 404);
  fails('secret-notes-archive', 404);
  assert.match(deny.check(path.join(privateVol, 'chat.db'), ['chat.db']), /inside the protected folder/);
});

test('the Settings deny list adds rules; it cannot remove built-in or hard ones', () => {
  cfg.files.deny = ['*.md'];
  fails('docs/guide.md', 404);
  cfg.files.deny = [];
  ok('docs/guide.md');
  // nothing on the Settings page can empty the hard list: it is not a setting there
  assert.equal(cfg.files.hardDeny.names.length, 1);
});

test('project folders: never /, your home folder or above it, a protected folder, a file or nothing', () => {
  assert.equal(rootProblem(proj, deny), null);
  assert.match(rootProblem('/', deny), /whole disk/);
  assert.match(rootProblem(os.homedir(), deny), /home folder/);
  assert.match(rootProblem(path.dirname(os.homedir()), deny), /home folder|whole disk/, 'above home (that is / when home is /root)');
  assert.match(rootProblem('/etc', deny), /protected/);
  assert.match(rootProblem(privateVol, deny), /protected/);
  assert.match(rootProblem(path.join(proj, 'README.md'), deny), /not a folder/);
  assert.match(rootProblem(path.join(tmp, 'nope'), deny), /no such folder/);
  assert.match(rootProblem('relative/path', deny), /absolute/);
});

test('listing leaves denied entries and links out of the project away, and only counts them', async () => {
  const l = await files.list('project', '');
  const names = l.entries.map((e) => e.name);
  assert.deepEqual(names.filter((n) => ['.env', '.env.local', '.git', 'id_ed25519', 'link-out.txt', 'linkdir-out', 'volume', 'etc-link', 'secret-notes-archive'].includes(n)), []);
  for (const n of ['README.md', 'docs', 'data', 'notes', 'link-in.md']) assert.ok(names.includes(n), n);
  assert.equal(l.hidden, 9);
  assert.deepEqual(names.slice(0, 2), ['certs', 'config'], 'folders first');
  assert.deepEqual((await files.list('project', 'notes')).entries, []);
  await assert.rejects(files.list('project', 'linkdir-out'), (e) => e.status === 404);
  await assert.rejects(files.list('nosuch', ''), (e) => e.status === 404);
});

test('reading: markdown, text, binary, image; long files are cut at the limit', async () => {
  assert.equal((await files.read('project', 'README.md')).kind, 'markdown');
  w(path.join(proj, 'src', 'app.js'), 'const a = 1;\n');
  assert.deepEqual([(await files.read('project', 'src/app.js')).kind, (await files.read('project', 'src/app.js')).text], ['text', 'const a = 1;\n']);
  assert.equal((await files.read('project', 'data/parts.db')).kind, 'binary');
  w(path.join(proj, 'img', 'shot.png'), 'png');
  assert.equal((await files.read('project', 'img/shot.png')).kind, 'image');
  w(path.join(proj, 'big.txt'), `${'ä'.repeat(600000)}`); // 1.2 MB, 2 bytes per character
  const big = await files.read('project', 'big.txt');
  assert.equal(big.truncated, true);
  assert.ok(Buffer.byteLength(big.text) <= 1024 * 1024 && !big.text.includes('�'), 'cut cleanly at 1 MB');
  await assert.rejects(files.read('project', '.env'), (e) => e.status === 404);
  await assert.rejects(files.read('project', 'docs'), (e) => e.status === 400);
  cfg.files.maxDownloadMB = 1;
  await assert.rejects(files.raw('project', 'big.txt'), (e) => e.status === 413);
  cfg.files.maxDownloadMB = 20;
  assert.equal((await files.raw('project', 'img/shot.png')).image, 'image/png');
});

test('search: names and contents, never inside denied files or links out of the project', async () => {
  const c = await files.search('project', 'secret', 'content');
  const where = c.hits.map((h) => h.path).sort();
  assert.deepEqual([...new Set(where)], ['README.md', 'docs/guide.md', 'link-in.md'], 'only allowed files (a link that stays inside counts)');
  assert.equal(c.hits.find((h) => h.path === 'docs/guide.md').line, 1);
  const n = await files.search('project', 'GUIDE', 'name');
  assert.deepEqual(n.hits.map((h) => h.path), ['docs/guide.md']);
  assert.deepEqual((await files.search('project', 'loot', 'name')).hits, []);
  w(path.join(proj, 'node_modules', 'lib', 'guide.md'), 'x');
  const s = await files.search('project', 'guide', 'name');
  assert.deepEqual(s.skipped, ['node_modules']);
  assert.ok(!s.hits.some((h) => h.path.startsWith('node_modules')));
});

test('pinned notes: Settings first, then STATUS / CLAUDE.md / handoffs, then the 3 newest reports; never a denied file', async () => {
  w(path.join(proj, 'orchestration', 'STATUS.md'), 's');
  w(path.join(proj, 'CLAUDE.md'), 'c');
  w(path.join(proj, 'docs', 'HANDOFF-2026-12.md'), 'h');
  for (const [i, n] of ['r1.md', 'r2.md', 'r3.md', 'r4.md'].entries()) {
    w(path.join(proj, 'docs', 'reports', n), n);
    fs.utimesSync(path.join(proj, 'docs', 'reports', n), new Date(2026, 0, i + 1), new Date(2026, 0, i + 1));
  }
  cfg.files.pins = { project: ['docs/guide.md', '.env', 'missing.md'] };
  const p = (await files.pinned('project')).pins;
  assert.deepEqual(p.map((x) => x.path), ['docs/guide.md', 'CLAUDE.md', 'orchestration/STATUS.md', 'docs/HANDOFF-2026-12.md', 'docs/reports/r4.md', 'docs/reports/r3.md', 'docs/reports/r2.md']);
  cfg.files.pinAuto = false;
  assert.deepEqual((await files.pinned('project')).pins.map((x) => x.path), ['docs/guide.md']);
  cfg.files.pinAuto = true;
});

test('a project folder set to your home folder is refused, not browsed', async () => {
  cfg.files.roots = { project: proj, home: os.homedir() };
  files.cache.at = 0;
  const r = (await files.roots()).find((x) => x.id === 'home');
  assert.match(r.problem, /home folder/);
  await assert.rejects(files.list('home', ''), (e) => e.status === 403);
  cfg.files.roots = { project: proj };
  files.cache.at = 0;
});
