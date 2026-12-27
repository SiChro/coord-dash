// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Path safety for the read-only file browser. Every file request goes through resolve(), which
// only returns a path that is
//   1. inside one of the allowed project roots, both as written and after following every
//      symlink (realpath): no "..", no absolute paths, no symlink leading out of the root;
//   2. not denied: built-in rules (secrets, the .git folder, system folders), the hard deny list
//      from the config file (cannot be changed from the dashboard), and the editable deny list.
// A denied path behaves like a missing one: listings leave it out, reading it fails.
// A denied folder inside a git repository is denied in every worktree of that repository too.
// (Not covered: a separate clone or copy elsewhere, and hard links. Use a name rule for those.)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Names denied anywhere in a path (a folder with such a name hides everything inside it).
export const BUILTIN_NAMES = [
  '.git', '.env', '.env.*', '*.key', '*.pem', '*.p12', '*.pfx', '*.keystore', '*.jks', '*.kdbx',
  'id_*', '.ssh', '.gnupg', '.git-credentials', '.netrc', '.npmrc', '.pypirc', '.htpasswd',
  '.aws', '.kube', '.docker', 'credentials.json', '*.ovpn',
];

// Folders denied with everything below them (on top of "never outside a root").
export function builtinPaths(cfg) {
  const home = os.homedir();
  return [
    '/etc', '/root', '/proc', '/sys', '/dev', '/boot', '/var/lib/docker',
    path.join(home, '.ssh'), path.join(home, '.gnupg'), path.join(home, '.claude'), path.join(home, '.config'),
    path.join(home, '.local', 'share', 'keyrings'), cfg.stateDir, cfg.claudeHome,
    path.join(home, '.codex'), cfg.codexHome || process.env.CODEX_HOME,
  ].filter(Boolean);
}

// "*.key" → a case-insensitive regular expression for one path segment.
export function globToRegExp(glob) {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${body}$`, 'iu');
}

// The same name can be stored in two Unicode forms ("ü", or "u" plus dots; macOS does the latter),
// and macOS ignores upper and lower case: compare in one form.
const nfc = (s) => s.normalize('NFC');
const canon = process.platform === 'darwin' ? (p) => nfc(p).toLowerCase() : nfc;

const expandHome = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const within = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const realpath = (p) => fs.realpathSync.native(p); // native: with the real upper/lower case
const realOrSelf = (p) => { try { return realpath(p); } catch { return p; } };

// The folders (top of the main checkout and of every worktree) of the git repository `p` is in,
// and `p` relative to its own: read from the .git folder, without running git.
function sameRepo(p) {
  let top = p;
  while (!fs.existsSync(path.join(top, '.git'))) {
    const up = path.dirname(top);
    if (up === top) return null;
    top = up;
  }
  try {
    let common = path.join(top, '.git');
    if (fs.statSync(common).isFile()) { // a worktree: "gitdir: <main>/.git/worktrees/<name>"
      const dir = path.resolve(top, fs.readFileSync(common, 'utf8').replace(/^gitdir:\s*/, '').trim());
      common = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim());
    }
    const tops = path.basename(common) === '.git' ? [path.dirname(common)] : [];
    let names = [];
    try { names = fs.readdirSync(path.join(common, 'worktrees')); } catch { /* none */ }
    for (const n of names) {
      try { tops.push(path.dirname(path.resolve(common, 'worktrees', n, fs.readFileSync(path.join(common, 'worktrees', n, 'gitdir'), 'utf8').trim()))); } catch { /* half removed */ }
    }
    return { rel: path.relative(top, p), tops };
  } catch {
    return null;
  }
}
const RULES_MS = 2000; // how long resolved rules are reused (a listing checks every file)

// The rules: names (any segment) and folders (prefix), each with where it came from.
export class DenyList {
  constructor(cfg) {
    this.cfg = cfg;
  }

  rules() {
    const f = this.cfg.files;
    const key = JSON.stringify([f.hardDeny, f.deny, this.cfg.stateDir, this.cfg.claudeHome, this.cfg.codexHome, process.env.CODEX_HOME]);
    if (this.cached && this.cached.key === key && Date.now() - this.cached.at < RULES_MS) return this.cached.rules;
    const names = [
      ...BUILTIN_NAMES.map((g) => ({ g, from: 'built-in' })),
      ...f.hardDeny.names.map((g) => ({ g, from: 'hard' })),
      ...f.deny.map((g) => ({ g, from: 'settings' })),
    ].map((r) => ({ ...r, re: globToRegExp(nfc(r.g)) }));
    const dirs = [...builtinPaths(this.cfg), ...f.hardDeny.paths.map(expandHome)]
      .map((p) => path.resolve(p))
      .flatMap((p) => [p, realOrSelf(p)]); // both as written and with symlinks resolved
    for (const p of f.hardDeny.paths.map((x) => realOrSelf(path.resolve(expandHome(x))))) {
      const repo = sameRepo(p);
      if (repo) for (const t of repo.tops) dirs.push(path.join(t, repo.rel), path.join(realOrSelf(t), repo.rel));
    }
    const rules = { names, dirs: [...new Set(dirs.map(canon))] };
    this.cached = { key, at: Date.now(), rules };
    return rules;
  }

  // A name of its own (a model, a word) that you put on a list of private names
  named(name) { return this.rules().names.some((r) => r.from !== 'built-in' && String(name).split(/[/\\:]/).some((s) => r.re.test(nfc(s)))); }
  // A text with such names taken out
  mask(text) { return String(text).replace(/[^\s"'|,;()[\]{}]+/g, (w) => (this.named(w) ? '(private)' : w)); }

  // Why `abs` (an absolute path) is denied, or null. relSegments: its segments below the root.
  check(abs, relSegments) {
    const { names, dirs } = this.rules();
    const a = canon(abs);
    for (const d of dirs) if (within(a, d)) return `inside the protected folder ${d}`;
    for (const seg of relSegments) {
      const s = nfc(seg);
      for (const r of names) if (r.re.test(s)) return `"${seg}" matches the hidden name ${r.g}`;
    }
    return null;
  }
}

export class PathError extends Error {
  constructor(msg, status = 404) {
    super(msg);
    this.status = status;
  }
}

// Can `dir` be a project root? Not /, not your home folder or anything above it, not a
// protected folder. Returns null if fine, else the reason.
export function rootProblem(dir, deny) {
  const home = os.homedir();
  if (!dir || !path.isAbsolute(dir)) return 'not an absolute path';
  let real;
  try {
    real = realpath(dir);
    if (!fs.statSync(real).isDirectory()) return 'not a folder';
  } catch {
    return 'no such folder';
  }
  if (real === path.parse(real).root) return 'the whole disk';
  for (const h of new Set([home, realOrSelf(home)])) if (within(h, real)) return 'your home folder (or a folder above it): choose a project folder';
  const why = deny.check(real, real.split(path.sep).filter(Boolean));
  if (why) return `protected: ${why}`;
  return null;
}

// Resolve `rel` (from the browser, relative to the root, "/" separated) inside `root`.
// Returns { abs, real, rel, stat } or throws PathError (404 for missing and denied alike,
// 400 for malformed input).
export function resolve(root, rel, deny) {
  if (typeof rel !== 'string' || rel.length > 4096) throw new PathError('bad path', 400);
  if (rel.includes('\0')) throw new PathError('bad path', 400);
  const parts = rel.split('/').filter((s) => s !== '' && s !== '.');
  if (parts.some((s) => s === '..' || s.includes('\\'))) throw new PathError('bad path', 400);
  const rootReal = realpath(root);
  const abs = path.join(rootReal, ...parts);
  if (!within(abs, rootReal)) throw new PathError('bad path', 400);
  // as written: no denied name on the way
  if (deny.check(abs, parts)) throw new PathError('not found');
  let real;
  try {
    real = realpath(abs);
  } catch {
    throw new PathError('not found');
  }
  // after following symlinks: still inside the root, and still not denied
  if (!within(real, rootReal)) throw new PathError('not found');
  const realParts = path.relative(rootReal, real).split(path.sep).filter(Boolean);
  if (deny.check(real, realParts)) throw new PathError('not found');
  return { abs, real, rel: parts.join('/'), stat: fs.statSync(real) };
}

// Open a file resolve() has allowed, for reading: { fd, stat }. Only regular files: opening a
// named pipe would wait forever. Not through a symlink put there in the meantime.
export function openFile(real) {
  let fd;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  } catch (e) {
    throw e.code === 'EACCES' || e.code === 'EPERM' ? new PathError('coord-dash is not allowed to read this file', 403) : new PathError('not found');
  }
  const stat = fs.fstatSync(fd);
  if (stat.isFile()) return { fd, stat };
  fs.closeSync(fd);
  throw new PathError('not a regular file', 400);
}
