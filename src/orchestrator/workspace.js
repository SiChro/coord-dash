// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: disposable copies of a project, and the exact difference a worker made.
// This is the only part of coord-dash that writes project files, and it writes only below its
// own folder, <stateDir>/orchestrator/runs/<run id>/. The project itself is only read:
//   - files come out of one commit with `git ls-tree` and `git cat-file` (no filters, no hooks,
//     no checkout, nothing shared with the original repository, no history, no remotes);
//   - secrets, protected names, submodules and links that lead out of the project stay out.
// The run's Git data lives next to the worker's folder, never inside it, so a worker can neither
// see nor change what its result is compared with.
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { globToRegExp } from '../paths.js';
import { hasSecret, visible } from './secrets.js';

const ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const BATCH = 32 * 1024 * 1024; // bytes read from git at once
// Files that steer the AI programs, Git or automatic builds: a worker must not change them.
export const ALWAYS_PROTECTED = ['.git*', '.claude', '.claude.json', '.codex', '.mcp.json', 'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md', '.gemini',
  '.cursor', '.cursorrules', '.windsurfrules', '.clinerules', '.husky', '.gitlab-ci.yml', '.circleci', '.travis.yml', 'Jenkinsfile', 'azure-pipelines*.yml', 'bitbucket-pipelines.yml', '.woodpecker*', '.drone.yml'];
export const TEST_FILES = ['test/**', 'tests/**', '**/test/**', '**/tests/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*', '**/test_*.py', '**/*_test.*'];
const SKIPPED_TEST = /\b(?:it|test|describe|suite|context)\s*\.\s*(?:skip|only|todo)\b|\bx(?:it|describe|test)\s*\(|[{,]\s*(?:skip|only|todo)\s*:|\bt\.(?:skip|todo|Skip|SkipNow)\s*\(|@(?:pytest\.mark\.(?:skip|xfail)|unittest\.skip|Disabled|Ignore)\b|#\[ignore/;

export class WorkspaceError extends Error {}

// Between many small pieces of work: let the rest of coord-dash go on after every 20 ms.
const breather = () => {
  let t = performance.now();
  return () => (performance.now() - t < 20 ? undefined : new Promise((ok) => setImmediate(() => { t = performance.now(); ok(); })));
};

// "src/**/*.ts" → a regular expression for a whole path. A pattern without "/" also matches a
// file or folder of that name anywhere, with everything in it.
export function pathGlob(glob) {
  if (!glob.includes('/')) { const re = globToRegExp(glob); return (p) => p.split('/').some((s) => re.test(s)); }
  const body = glob.replace(/^\/+/, '').split('/').map((s) => (s === '**' ? '\0' : globToRegExp(s).source.slice(1, -1))).join('/')
    .replace(/\0\//g, '(?:[^/]+/)*').replace(/\/\0$/, '/.+').replace(/^\0$/, '.+');
  const re = new RegExp(`^${body}(?:/.*)?$`, 'iu');
  return (p) => re.test(p);
}
export const matcher = (globs) => { const fns = globs.map(pathGlob); return (p) => fns.some((f) => f(p)); };

// ---- git, limited to these commands. "source": reads the project's repository. "own": works
// on the run's private one.
const SOURCE = new Set(['ls-tree', 'cat-file']);
const OWN = new Set(['init', 'add', 'write-tree', 'ls-tree', 'cat-file', 'diff-tree', 'read-tree', 'update-ref', 'prune', 'ls-files', 'merge-file', 'hash-object', 'update-index']);
const ENV = () => ({
  PATH: process.env.PATH, HOME: '/nonexistent', LC_ALL: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_PAGER: 'cat', GIT_LITERAL_PATHSPECS: '1',
});
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', '-c', 'core.excludesFile=/dev/null', '-c', 'core.attributesFile=/dev/null', '-c', 'safe.directory=*'];

function gitRun(allowed, pre, args, { input = '', max = 64 * 1024 * 1024, index = null } = {}) {
  if (!allowed.has(args[0])) return Promise.reject(new WorkspaceError(`git: command not allowed: ${args[0]}`));
  return new Promise((resolve, reject) => {
    const p = spawn('git', [...SAFE, ...pre, ...args], { env: { ...ENV(), ...(index ? { GIT_INDEX_FILE: index } : {}) }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 120e3 });
    const out = [];
    let size = 0;
    let err = '';
    p.on('error', reject);
    p.stdin.on('error', () => {});
    p.stdin.end(input);
    p.stdout.on('data', (d) => { size += d.length; if (size > max) p.kill(); else out.push(d); });
    p.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
    p.on('close', (code) => {
      if (size > max) reject(Object.assign(new WorkspaceError('too much data'), { big: true }));
      else if (code !== 0) reject(Object.assign(new WorkspaceError(`git ${args[0]}: ${err.trim().split('\n')[0] || `exit ${code}`}`), { exit: code }));
      else resolve(Buffer.concat(out));
    });
  });
}
const source = (dir, args, o) => gitRun(SOURCE, ['--no-optional-locks', '-C', dir], args, o);

// [{ mode, type, oid, size, path }] of a tree
async function listTree(git, ref) {
  const out = (await git(['ls-tree', '-r', '-l', '-z', '--full-tree', ref])).toString('utf8');
  return out.split('\0').filter(Boolean).map((r) => {
    const tab = r.indexOf('\t');
    const [mode, type, oid, size] = r.slice(0, tab).split(/ +/);
    return { mode, type, oid, size: Number(size) || 0, path: r.slice(tab + 1) };
  });
}

// The contents of blobs, a few at a time: calls each(entry, Buffer) and waits for it.
async function readBlobs(git, entries, each) {
  const breathe = breather();
  for (let i = 0; i < entries.length;) {
    const part = [];
    for (let bytes = 0; i < entries.length && (!part.length || bytes + entries[i].size < BATCH); i++) { part.push(entries[i]); bytes += entries[i].size; }
    const out = await git(['cat-file', '--batch'], { input: part.map((e) => `${e.oid}\n`).join(''), max: Infinity });
    let at = 0;
    for (const e of part) {
      const nl = out.indexOf(10, at);
      const [oid, type, size] = out.subarray(at, nl).toString('latin1').split(' ');
      if (oid !== e.oid || type !== 'blob') throw new WorkspaceError(`the content of ${visible(e.path)} is missing in the repository`);
      await each(e, out.subarray(nl + 1, nl + 1 + Number(size)));
      await breathe();
      at = nl + 1 + Number(size) + 1;
    }
  }
}

const goodPath = (p) => p && !p.startsWith('/') && !/[\\"\ufffd]/.test(p) && !/[\x00-\x1f\x7f]/.test(p) && p.split('/').every((s) => s && s !== '.' && s !== '..');
// Does a link at `p` stay inside the project?
function linkInside(p, content) {
  if (content.length > 4096) return false; // no system can use such a link
  const to = content.toString('utf8');
  if (path.posix.isAbsolute(to) || to.includes('\0')) return false;
  // ".." only at the start: after a name it could go up from wherever another link leads
  const parts = to.split('/');
  const name = parts.findIndex((s) => s && s !== '.' && s !== '..');
  if (name >= 0 && parts.includes('..', name)) return false;
  const end = path.posix.normalize(path.posix.join(path.posix.dirname(p), to));
  return end !== '..' && !end.startsWith('../');
}

// The lines of one file's diff that are content (below the first "@@"): a changed line can look
// exactly like a header, e.g. "++ i" added is "+++ i".
const content = (part) => { const l = part.split('\n'); const i = l.findIndex((x) => x.startsWith('@@')); return i < 0 ? [] : l.slice(i); };

// Remove a folder (a link itself, never what it points to), also when something in it was made
// read-only or locked.
async function wipe(folder) {
  const open = async (p) => {
    if (!(await fsp.lstat(p)).isDirectory()) return;
    await fsp.chmod(p, 0o700);
    for (const d of await fsp.readdir(p, { withFileTypes: true })) if (d.isDirectory()) await open(path.join(p, d.name));
  };
  for (let round = 0; ; round++) { // each round may only get one level deeper: locked inside unreadable inside locked …
    try { await fsp.rm(folder, { recursive: true, force: true, maxRetries: 3 }); return; } catch (e) { if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes(e.code) || round === 10) throw e; }
    if (process.platform === 'darwin') await new Promise((ok) => { execFile('/usr/bin/chflags', ['-R', '-P', 'nouchg,nouappnd', folder], { timeout: 30e3 }, () => ok()); });
    try { await open(folder); } catch { /* the next round */ }
  }
}

export class Workspaces {
  made = new Map(); // folder → which one we made (device and inode)

  // deny: src/paths.js DenyList (built-in secrets, the hard list, the Settings list)
  constructor(stateDir, deny, { maxFiles = 20000, maxBytes = 300 * 1024 * 1024 } = {}) {
    this.base = path.join(stateDir, 'orchestrator', 'runs');
    Object.assign(this, { deny, maxFiles, maxBytes });
  }

  dir(id) {
    if (!ID_RE.test(id)) throw new WorkspaceError('bad run id');
    return path.join(this.base, id);
  }

  own(id, args, o) { return gitRun(OWN, ['--git-dir', path.join(this.dir(id), 'git')], args, o); }

  // Which files of a commit a worker would get, without writing anything.
  // leaveOut: the project's own patterns. unused: those that match nothing (a typing mistake?).
  // → { files, excluded: { protected, leftOut, secrets, links, submodules }, left, bytes, unused }
  // left: the paths of the excluded ones, by reason. The names of protected and leftOut files are private too:
  // they are only compared with, never shown or sent.
  async inspect(project, commit, leaveOut = []) {
    if (!OID_RE.test(commit)) throw new WorkspaceError('bad commit');
    const git = (a, o) => source(project, a, o);
    const all = await listTree(git, commit);
    const excluded = { protected: 0, leftOut: 0, secrets: 0, links: 0, submodules: 0 };
    const left = { protected: [], leftOut: [], secrets: [], links: [], submodules: [] };
    const out = new Set();
    const leave = (why, e) => { excluded[why]++; left[why].push(e.path); out.add(e.path); };
    const breathe = breather();
    const mine = leaveOut.map((glob) => ({ glob, match: pathGlob(glob), n: 0 }));
    for (const e of all) {
      const hits = mine.filter((m) => m.match(e.path));
      for (const m of hits) m.n++;
      if (hits.length) leave('leftOut', e);
      else if (e.type !== 'blob') leave('submodules', e);
      else if (!goodPath(e.path) || this.deny.check(path.join(project, e.path), e.path.split('/'))) leave('protected', e);
      await breathe();
    }
    let files = all.filter((e) => !out.has(e.path));
    const bytes = files.reduce((n, e) => n + e.size, 0);
    if (files.length > this.maxFiles || bytes > this.maxBytes) throw new WorkspaceError(`the project is too big for a disposable copy (${files.length} files, ${Math.round(bytes / 1048576)} MB)`);
    await readBlobs(git, files, async (e, buf) => {
      if (e.mode === '120000') { if (!linkInside(e.path, buf)) leave('links', e); return; }
      let secret = false; // in pieces that overlap, so that size makes no difference
      for (let i = 0; i < buf.length && !secret; i += 1 << 20) { secret = hasSecret(buf.toString('latin1', i, i + (1 << 20) + 4096)); await breathe(); }
      if (secret) leave('secrets', e);
    });
    files = files.filter((e) => !out.has(e.path));
    return { files, excluded, left, bytes, unused: mine.filter((m) => !m.n).map((m) => m.glob) };
  }

  // Write the files of `entries` into the new folder `to`. Links last, so none can redirect a file.
  async write(git, entries, to) {
    fs.mkdirSync(to, { recursive: false, mode: 0o700 });
    const links = [];
    const put = (e, fn) => {
      const abs = path.join(to, e.path);
      if (!goodPath(e.path) || !abs.startsWith(to + path.sep)) throw new WorkspaceError('a file name leads out of the folder');
      fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
      fn(abs);
    };
    await readBlobs(git, entries, (e, buf) => {
      if (e.mode === '120000') links.push([e, Buffer.from(buf)]);
      else put(e, (abs) => fs.writeFileSync(abs, buf, { flag: 'wx', mode: e.mode === '100755' ? 0o755 : 0o644 }));
    });
    for (const [e, target] of links) put(e, (abs) => { if (linkInside(e.path, target)) fs.symlinkSync(target.toString('utf8'), abs); });
  }

  // Start a run: its private repository with the filtered commit as the starting point.
  // → { tree, files, excluded, left }
  async create(id, project, commit, leaveOut = []) {
    const dir = this.dir(id);
    fs.mkdirSync(this.base, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 }); // fails if it exists: a run is set up once
    const { files, excluded, left } = await this.inspect(project, commit, leaveOut);
    await gitRun(OWN, [], ['init', '-q', '--bare', '--template=', `--object-format=${commit.length === 64 ? 'sha256' : 'sha1'}`, path.join(dir, 'git')]);
    // the content exactly as it is: no line-ending or keyword conversion, whatever the project says
    fs.mkdirSync(path.join(dir, 'git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'git', 'info', 'attributes'), '* -text -eol -ident -filter -working-tree-encoding\n');
    const first = path.join(dir, 'source');
    await this.write((a, o) => source(project, a, o), files, first);
    await this.own(id, ['read-tree', '--empty']);
    await gitRun(OWN, ['-C', first, '--git-dir', path.join(dir, 'git'), '--work-tree', first], ['add', '-A', '-f', '.']);
    const tree = (await this.own(id, ['write-tree'])).toString().trim();
    // proof that the copy is that commit: the same names, modes and content hashes
    const key = (l) => l.map((e) => `${e.mode} ${e.oid} ${e.path}`).sort().join('\n');
    if (key(await listTree((a, o) => this.own(id, a, o), tree)) !== key(files)) throw Object.assign(new WorkspaceError('the copy does not match the commit'), { fatal: true });
    await this.discard(id, first);
    return { tree, files: files.length, excluded, left };
  }

  // Fill the new folder `to`. If that fails half-way (a full disk), it goes again, so that the step
  // can be repeated under the same name. A folder that was there before is left alone.
  async whole(to, fill) {
    let before = null;
    try { before = fs.lstatSync(to); } catch { /* new */ }
    try { await fill(); } catch (e) {
      if (!before) await wipe(to).catch(() => {});
      throw e;
    }
  }

  // The files of `tree` that the rules of today would not let into a copy (they may have been
  // changed since it was made).
  async forbidden(id, project, tree) {
    return (await listTree((a, o) => this.own(id, a, o), tree)).filter((e) => this.deny.check(path.join(project, e.path), e.path.split('/'))).map((e) => e.path);
  }

  // A development's folder stays for weeks: forget every result but these trees, and the workers'
  // temporary files. Only while nothing of it runs.
  async forget(id, trees) {
    const keep = trees.filter((t) => OID_RE.test(t));
    if (!keep.length) return;
    for (const [i, t] of keep.entries()) await this.own(id, ['update-ref', `refs/coord-dash/keep-${i}`, t]);
    await this.own(id, ['read-tree', '--empty']);
    await this.own(id, ['prune', '--expire=now']);
    await this.discard(id, path.join(this.dir(id), 'tmp'));
    for (const n of fs.readdirSync(path.join(this.dir(id), 'git'))) if (n.startsWith('index-')) fs.rmSync(path.join(this.dir(id), 'git', n), { force: true }); // cut off by a crash
  }

  // A fresh folder with the files of `tree`: for one worker, one check or one review.
  async checkout(id, tree, name) {
    if (!OID_RE.test(tree) || !/^[a-z0-9-]{1,60}$/.test(name)) throw new WorkspaceError('bad workspace');
    const to = path.join(this.dir(id), name);
    const git = (a, o) => this.own(id, a, o);
    await this.whole(to, async () => this.write(git, await listTree(git, tree), to));
    const s = fs.lstatSync(to);
    this.made.set(to, `${s.dev}:${s.ino}`);
    return to;
  }

  // Take a finished worker's folder away from it: under a new name, which its sandbox does not
  // cover, and only if it still is the folder we made. (It could have put a link in its place.)
  async take(id, workspace) {
    const taken = `${workspace}-done`;
    if (path.dirname(workspace) !== this.dir(id)) throw new WorkspaceError('not a folder of this run');
    fs.renameSync(workspace, taken); // a link is renamed itself, not followed
    const s = fs.lstatSync(taken);
    if (!s.isDirectory() || this.made.get(workspace) !== `${s.dev}:${s.ino}`) { await this.discard(id, taken); throw new WorkspaceError('the worker replaced its folder with something else'); }
    this.made.delete(workspace);
    return taken;
  }

  // Several tasks may be captured or merged at the same time: each gets an index of its own.
  async indexed(id, fn) {
    const index = path.join(this.dir(id), 'git', `index-${crypto.randomUUID()}`);
    try { return await fn(index); } finally { for (const f of [index, `${index}.lock`]) fs.rmSync(f, { force: true }); }
  }

  // Three-way merge of two trees that both come from `base`, without any working copy.
  // → { tree } or { conflicts: [paths] }. Only what fits together for certain: different files, or
  // different places of the same text file. (Written out, because `git merge-tree --write-tree` is
  // missing in the Git of some systems that are still in use.)
  async merge(id, base, ours, theirs) {
    if (![base, ours, theirs].every((t) => OID_RE.test(t))) throw new WorkspaceError('bad tree');
    const tmp = path.join(this.dir(id), `merge-${crypto.randomUUID().slice(0, 8)}`);
    return this.indexed(id, async (index) => {
      const git = (a, o) => this.own(id, a, { ...o, index });
      await git(['read-tree', '-i', '-m', '--aggressive', base, ours, theirs]);
      const open = new Map(); // path → [, base, ours, theirs]
      for (const l of (await git(['ls-files', '-u', '-z'])).toString('utf8').split('\0').filter(Boolean)) {
        const tab = l.indexOf('\t');
        const [mode, oid, stage] = l.slice(0, tab).split(' ');
        const p = l.slice(tab + 1);
        if (!open.has(p)) open.set(p, []);
        open.get(p)[stage] = { mode, oid };
      }
      const conflicts = [];
      const merged = [];
      if (open.size) fs.mkdirSync(tmp, { mode: 0o700 });
      try {
        for (const [p, [, b, o, t]] of open) {
          const mode = b && o && t && (o.mode === b.mode ? t.mode : t.mode === b.mode || t.mode === o.mode ? o.mode : null);
          if (!mode || [b, o, t].some((x) => !x.mode.startsWith('100'))) { conflicts.push(p); continue; }
          for (const [name, x] of [['base', b], ['ours', o], ['theirs', t]]) await readBlobs(git, [{ oid: x.oid, size: 0, path: p }], (e, buf) => fs.writeFileSync(path.join(tmp, name), buf, { mode: 0o600 }));
          let text;
          try { text = await git(['merge-file', '-p', ...['ours', 'base', 'theirs'].map((n) => path.join(tmp, n))]); } catch (e) {
            if (!(e.exit > 0 && e.exit < 128) && !/binary/i.test(e.message)) throw e;
            conflicts.push(p);
            continue;
          }
          merged.push(`${mode} ${(await git(['hash-object', '-w', '--stdin', '--no-filters'], { input: text })).toString().trim()} 0\t${p}\0`);
        }
      } finally { if (open.size) await this.discard(id, tmp); }
      if (conflicts.length) return { conflicts };
      if (merged.length) await git(['update-index', '-z', '--index-info'], { input: merged.join('') });
      try { return { tree: (await git(['write-tree'])).toString().trim() }; } catch (e) { // one made a file, the other a folder of the same name
        const both = e.message.match(/You have both (.+) and /);
        if (both) return { conflicts: [both[1]] };
        throw e;
      }
    });
  }

  // What a worker left in its folder → the candidate: { tree, patch, sha256, files, problems, warnings }.
  // base: the run's starting point; the patch is always against it.
  async capture(id, base, workspace, rules) {
    const taken = await this.take(id, workspace);
    try { return await this.read(id, base, taken, rules); } finally { try { await this.discard(id, taken); } catch { /* tidy() tries again */ } }
  }

  read(id, base, workspace, rules) { return this.indexed(id, (index) => this.compare(id, index, base, workspace, rules)); }

  async compare(id, index, base, workspace, { project, left = {}, leaveOut = [], protect = [], scope = [], testFiles = TEST_FILES, requireTests = true, maxPatch, maxFiles }) {
    const problems = [];
    // look before git does: a planted .git folder or a device file never reaches it
    const odd = [];
    let n = 0;
    const breathe = breather();
    const walk = async (dir, rel) => {
      for (const d of await fsp.readdir(dir, { withFileTypes: true })) {
        await breathe();
        const p = rel ? `${rel}/${d.name}` : d.name;
        if (++n > 200000) throw new WorkspaceError('the worker left too many files');
        if (d.name.toLowerCase() === '.git' || (!d.isFile() && !d.isDirectory() && !d.isSymbolicLink())) odd.push(p);
        else if (d.isDirectory()) await walk(path.join(dir, d.name), p);
      }
    };
    await walk(workspace, '');
    if (odd.length) throw new WorkspaceError(`the worker created something that can't be in a patch: ${visible(odd.slice(0, 5).join(', '))}`);
    const git = (a, o) => this.own(id, a, { ...o, index });
    await git(['read-tree', base]);
    await gitRun(OWN, ['-C', workspace, '--git-dir', path.join(this.dir(id), 'git'), '--work-tree', workspace], ['add', '-A', '.'], { index });
    const tree = (await git(['write-tree'])).toString().trim();
    const raw = (await git(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--full-index', base, tree])).toString('utf8').split('\0').filter(Boolean);
    const isTest = matcher(testFiles);
    const isProtected = matcher([...ALWAYS_PROTECTED, ...protect]);
    const inScope = scope.length ? matcher(scope) : () => true;
    const files = [];
    const count = raw.length / 2;
    // (far too many: some are enough to see what happened, the patch is refused anyway)
    for (let i = 0; i < Math.min(raw.length, 2 * Math.max(maxFiles, 500)); i += 2) {
      const [, mode, , , st] = raw[i].slice(1).split(' ');
      files.push({ path: raw[i + 1], change: { A: 'added', D: 'deleted', M: 'modified', T: 'type changed' }[st[0]] || st, mode, test: isTest(raw[i + 1]) });
    }
    let patch = Buffer.alloc(0);
    try {
      patch = await git(['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', base, tree], { max: maxPatch });
    } catch (e) {
      if (!e.big) throw e;
      problems.push(`The patch is bigger than the limit (${Math.round(maxPatch / 1024)} KB).`);
    }
    const list = (fs_) => visible(fs_.slice(0, 8).map((f) => f.path).join(', ')) + (fs_.length > 8 ? `, and ${fs_.length - 8} more` : '');
    const rule = (bad, text) => { if (bad.length) problems.push(`${text}: ${list(bad)}`); };
    if (!files.length) problems.push('The patch is empty: nothing was changed.');
    if (count > maxFiles) problems.push(`The patch touches ${count} files; the limit is ${maxFiles}.`);
    const now = new Map((await listTree(git, tree)).map((e) => [e.path, e]));
    const badLinks = [];
    const changedLinks = files.filter((f) => f.mode === '120000').map((f) => now.get(f.path));
    await readBlobs(git, changedLinks, (e, buf) => { if (!linkInside(e.path, buf)) badLinks.push(e); });
    rule(badLinks, 'Links that lead out of the project');
    rule(files.filter((f) => f.mode === '160000' || !goodPath(f.path)), 'File names or entries that are not allowed');
    rule(files.filter((f) => !isProtected(f.path) && this.deny.check(path.join(project, f.path), f.path.split('/'))), 'Files with a protected name');
    rule(files.filter((f) => leaveOut.length && matcher(leaveOut)(f.path)), 'Files in a part of the project that is left out of the copy');
    rule(files.filter((f) => isProtected(f.path)), 'Protected files were changed');
    // The AI can't know that these exist (or, for a key, was told not to touch them). Such a patch
    // could not be applied to the project.
    const gone = Object.values(left).flat().map((p) => p.toLowerCase());
    const taken = new Set(gone);
    const parents = new Set(gone.flatMap((p) => p.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))));
    rule(files.filter((f) => f.change === 'added' && (parents.has(f.path.toLowerCase()) || f.path.toLowerCase().split('/').some((_, i, a) => taken.has(a.slice(0, i + 1).join('/'))))), 'New files where the project already has files that were left out of the copy');
    rule(files.filter((f) => !inScope(f.path)), 'Files outside the allowed part of the project');
    rule(files.filter((f) => f.test && f.change === 'deleted'), 'Tests were deleted');
    const added = patch.toString('utf8').split(/^(?=diff --git )/m).filter((part) => isTest((part.match(/^\+\+\+ b\/(.*)$/m)?.[1] || '').replace(/\t$/, '')));
    if (added.some((part) => content(part).some((l) => l.startsWith('+') && SKIPPED_TEST.test(l)))) problems.push('Tests were switched off (skip, only or todo).');
    const sha256 = crypto.createHash('sha256').update(patch).digest('hex');
    const secret = hasSecret(patch.toString('latin1'));
    if (secret) problems.push('The patch contains something that looks like a password or key, so it is not stored or shown.');
    const code = files.filter((f) => !f.test && !/\.(md|txt|rst)$/i.test(f.path));
    if (requireTests && code.length && !files.some((f) => f.test && f.change !== 'deleted')) problems.push('No test was added or changed for this change.');
    const warnings = [];
    const edited = files.filter((f) => f.test && f.change === 'modified' && added.some((part) => part.includes(`\n+++ b/${f.path}`) && content(part).some((l) => l.startsWith('-'))));
    if (edited.length) warnings.push(`Existing tests were changed, not only added to: ${list(edited)}`);
    if (/^GIT binary patch$/m.test(patch.toString('latin1'))) warnings.push('Files that are not text were changed; their content can\'t be shown');
    const exec = files.filter((f) => f.mode === '100755' && raw[files.indexOf(f) * 2].slice(1, 7) !== '100755');
    if (exec.length) warnings.push(`Files became programs that can be started: ${list(exec)}`);
    return { tree, patch: secret ? Buffer.alloc(0) : patch, sha256, files, problems, warnings, editedTests: edited.map((f) => f.path) };
  }

  // `tree` with the test files as they were at the start: do the original tests still pass?
  async withOriginalTests(id, base, tree, names, name) {
    const to = await this.checkout(id, tree, name);
    const git = (a, o) => this.own(id, a, o);
    await readBlobs(git, (await listTree(git, base)).filter((e) => names.includes(e.path) && e.mode !== '120000'), (e, buf) => {
      const abs = path.join(to, e.path);
      fs.rmSync(abs, { force: true });
      fs.writeFileSync(abs, buf, { flag: 'wx' });
    });
    return to;
  }

  // The whole difference between two trees: { patch, sha256, files }.
  async diff(id, base, tree, max = 50 * 1024 * 1024) {
    const git = (a, o) => this.own(id, a, o);
    const opts = ['--no-renames', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color'];
    const patch = await git(['diff-tree', '-r', '-p', '--binary', ...opts, '--src-prefix=a/', '--dst-prefix=b/', base, tree], { max });
    const files = (await git(['diff-tree', '-r', '-z', '--name-only', '--no-renames', base, tree])).toString('utf8').split('\0').filter(Boolean);
    return { patch, sha256: crypto.createHash('sha256').update(patch).digest('hex'), files };
  }

  // A copy of a worker's folder, to try the checks on what it has so far. (Links are copied as links.)
  async duplicate(id, folder, name) {
    const to = path.join(this.dir(id), name);
    if (path.dirname(folder) !== this.dir(id) || !/^[a-z0-9-]{1,60}$/.test(name)) throw new WorkspaceError('not a folder of this run');
    await this.whole(to, () => fsp.cp(folder, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false }));
    return to;
  }

  // Remove a folder of this run (fs.rm removes a link itself, never what it points to).
  async discard(id, folder) {
    const dir = this.dir(id);
    if (path.dirname(folder) !== dir || fs.lstatSync(dir).isSymbolicLink()) throw new WorkspaceError('not a folder of this run');
    this.made.delete(folder);
    await wipe(folder);
  }

  // After a restart: folders of steps that were cut off. The run's Git data stays.
  async tidy(id) {
    let names = [];
    try { names = fs.readdirSync(this.dir(id)); } catch { return; }
    for (const n of names) if (n !== 'git') await this.discard(id, path.join(this.dir(id), n));
  }

  // Runs that have a folder here.
  present() { try { return fs.readdirSync(this.base).filter((n) => ID_RE.test(n)); } catch { return []; } }

  // After the final decision: everything of the run but its database entries.
  async remove(id) {
    const dir = this.dir(id);
    try { if (fs.lstatSync(dir).isSymbolicLink() || fs.realpathSync(dir) !== path.join(fs.realpathSync(this.base), id)) throw new WorkspaceError('not a run folder'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    await wipe(dir);
  }
}
