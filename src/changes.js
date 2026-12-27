// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Git and work visibility, read-only: per project folder (the same ones as the Files page) the
// branch, ahead/behind (against the last fetch: coord-dash never fetches), uncommitted changes,
// worktrees, recent commits, diffs of the working changes and of any commit, and "what changed
// since I last looked" (commits, files, and the agent's replies since then).
// Files the Files page would not show (secrets, protected names) are left out of every list and
// diff here too; only their number is given.
import fs from 'node:fs';
import path from 'node:path';
import { git, tryGit } from './git.js';
import { PathError } from './paths.js';
import { MARK_RE } from './logstore.js';
import { zoned } from './time.js';

const SHA_RE = /^[0-9a-f]{7,64}$/;
const MAX_FILES = 400; // files per diff
const MAX_LINES = 3000; // lines shown per file in a diff
const MAX_DIFF = 3 * 1024 * 1024; // bytes of a diff; more is "too big to show"
const LOG_NAME = /^\n+/; // git puts line breaks between a commit and its file names
const LOG_FMT = '%H%x1f%h%x1f%an%x1f%at%x1f%s%x1f%D%x1e';

const literal = (p) => `:(literal)${p}`;

function parseLog(out) {
  return (out || '').split('\x1e').map((r) => r.replace(/^\n/, '')).filter(Boolean).map((r) => {
    const [sha, short, author, at, subject, refs] = r.split('\x1f');
    return { sha, short, author, time: Number(at) * 1000, subject, refs: refs ? refs.split(', ').filter(Boolean) : [] };
  });
}

// git status --porcelain=v2 --branch -z → { branch, files }
export function parseStatus(out) {
  const branch = { head: null, oid: null, upstream: null, ahead: null, behind: null };
  const files = [];
  const recs = out.split('\0');
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (!r) continue;
    if (r.startsWith('# branch.head ')) branch.head = r.slice(14);
    else if (r.startsWith('# branch.oid ')) branch.oid = r.slice(13);
    else if (r.startsWith('# branch.upstream ')) branch.upstream = r.slice(18);
    else if (r.startsWith('# branch.ab ')) { const m = r.match(/\+(\d+) -(\d+)/); if (m) { branch.ahead = +m[1]; branch.behind = +m[2]; } }
    else if (r[0] === '1') { const f = r.split(' '); files.push({ xy: f[1], path: f.slice(8).join(' ') }); }
    else if (r[0] === '2') { const f = r.split(' '); files.push({ xy: f[1], path: f.slice(9).join(' '), orig: recs[++i] }); }
    else if (r[0] === 'u') { const f = r.split(' '); files.push({ xy: f[1], path: f.slice(10).join(' '), conflict: true }); }
    else if (r[0] === '?') files.push({ xy: '??', path: r.slice(2), untracked: true });
  }
  for (const f of files) {
    f.staged = !f.untracked && f.xy[0] !== '.';
    f.unstaged = f.untracked || f.xy[1] !== '.';
    const c = f.conflict ? 'U' : f.untracked ? '?' : f.xy[0] !== '.' ? f.xy[0] : f.xy[1];
    f.kind = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed', U: 'conflict', '?': 'new, not in git yet' }[c] || 'changed';
  }
  return { branch, files };
}

// A name as git prints it: in quotes with \escapes when it has special characters.
function unquote(s) {
  if (!s.startsWith('"')) return s.replace(/\t$/, ''); // a tab follows names with spaces
  const m = s.match(/^"((?:[^"\\]|\\.)*)"\t?$/s);
  if (!m) return null;
  const bytes = [];
  const esc = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < m[1].length; i++) {
    if (m[1][i] !== '\\') { const c = String.fromCodePoint(m[1].codePointAt(i)); bytes.push(...Buffer.from(c)); i += c.length - 1; continue; }
    const oct = m[1].slice(i + 1).match(/^[0-3][0-7]{2}/)?.[0];
    if (oct) { bytes.push(parseInt(oct, 8)); i += 3; continue; }
    if (!(m[1][i + 1] in esc)) return null;
    bytes.push(esc[m[1][++i]]);
  }
  return Buffer.from(bytes).toString('utf8');
}
const unprefix = (s) => { const n = unquote(s); return n && /^[ab]\//.test(n) ? n.slice(2) : null; };
// "a/NAME b/NAME" (the same name twice) → NAME, else null
function sameName(s) {
  if (s.startsWith('"')) {
    const m = s.match(/^("(?:[^"\\]|\\.)*") (".*")$/s);
    const [a, b] = m ? [unprefix(m[1]), unprefix(m[2])] : [null, null];
    return a !== null && a === b ? a : null;
  }
  const half = (s.length - 1) / 2;
  return Number.isInteger(half) && s[half] === ' ' && s.slice(0, 2) === 'a/' && s.slice(half + 1, half + 3) === 'b/' && s.slice(2, half) === s.slice(half + 3) ? s.slice(2, half) : null;
}

// A unified diff → one entry per file: { path, oldPath, additions, deletions, binary, text, cut }
// path is null when the header can't be understood; callers must leave such a part out.
export function splitDiff(text, maxLines = MAX_LINES) {
  const out = [];
  for (const part of text.split(/^(?=diff --git )/m)) {
    if (!part.startsWith('diff --git ')) continue;
    const lines = part.replace(/\n$/, '').split('\n');
    let p = null;
    let old = null;
    let add = 0;
    let del = 0;
    let binary = false;
    let header = true; // names count only above the first hunk: file contents can look like them
    for (const l of lines) {
      if (l.startsWith('@@')) header = false;
      if (header) {
        if (l.startsWith('+++ ')) p = l === '+++ /dev/null' ? p : unprefix(l.slice(4));
        else if (l.startsWith('--- ')) old = l === '--- /dev/null' ? null : unprefix(l.slice(4));
        else if (l.startsWith('rename to ') || l.startsWith('copy to ')) p = unquote(l.slice(l.indexOf(' to ') + 4));
        else if (l.startsWith('rename from ') || l.startsWith('copy from ')) old = unquote(l.slice(l.indexOf(' from ') + 6));
        else if (l.startsWith('Binary files ') || l === 'GIT binary patch') binary = true;
      } else if (l.startsWith('+')) add++;
      else if (l.startsWith('-')) del++;
    }
    if (!p) p = old ?? sameName(lines[0].slice(11)); // deleted, binary or mode change
    if (old === p) old = null;
    out.push({ path: p, oldPath: old, additions: add, deletions: del, binary, text: lines.slice(0, maxLines).join('\n'), cut: lines.length > maxLines });
  }
  return out;
}

export class Changes {
  constructor(cfg, files, replies = null) {
    this.cfg = cfg;
    this.files = files; // src/files.js: project folders and the deny rules
    this.replies = replies; // LogStore of the Replies
    this.seenFile = path.join(cfg.stateDir, 'seen.json');
    this.diffs = Promise.resolve(); // one diff at a time, for the memory limit
  }

  // Would the Files page leave this file out? Git paths are relative to the repository's top
  // folder; anything outside the project folder counts as hidden too.
  hidden(root, rel) {
    const abs = path.join(root.top, rel);
    const base = root.real;
    if (abs !== base && !abs.startsWith(base + path.sep)) return true;
    return !!this.files.deny.check(abs, path.relative(base, abs).split(path.sep).filter(Boolean));
  }

  // The project folder of `id` and its git repository: { …root, top, real, path: top }.
  async repo(id) {
    const root = await this.files.root(id);
    const top = await tryGit(root.path, ['rev-parse', '--show-toplevel'], { timeout: 3000 });
    if (!top) throw new PathError('this project folder is not a git repository', 404);
    return { ...root, top: fs.realpathSync(top.trim()), real: fs.realpathSync(root.path), path: fs.realpathSync(top.trim()) };
  }

  async summary(id) {
    const root = await this.repo(id);
    const [st, log, wt, common] = await Promise.all([
      git(root.path, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal']),
      tryGit(root.path, ['log', '-n', '30', `--format=${LOG_FMT}`]),
      tryGit(root.path, ['worktree', 'list', '--porcelain']),
      tryGit(root.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    ]);
    const { branch, files } = parseStatus(st);
    const shown = files.filter((f) => !this.hidden(root, f.path) && !(f.orig && this.hidden(root, f.orig)));
    let lastFetch = null;
    try { lastFetch = fs.statSync(path.join(common.trim(), 'FETCH_HEAD')).mtimeMs; } catch { /* never fetched */ }
    // worktrees, each with its branch and how many files are changed there (at most 10 looked at)
    const worktrees = [];
    for (const block of (wt || '').split('\n\n').filter(Boolean)) {
      const w = {};
      for (const l of block.split('\n')) {
        const [k, ...v] = l.split(' ');
        w[k] = v.join(' ') || true;
      }
      if (!w.worktree) continue;
      worktrees.push({ path: w.worktree, branch: typeof w.branch === 'string' ? w.branch.replace(/^refs\/heads\//, '') : null, detached: !!w.detached, locked: !!w.locked, prunable: !!w.prunable, here: path.resolve(w.worktree) === path.resolve(root.path) });
    }
    for (const w of worktrees.slice(0, 10)) {
      if (w.here || w.prunable) { if (w.here) w.changed = shown.length; continue; }
      const s = await tryGit(w.path, ['status', '--porcelain=v2', '-z', '--untracked-files=normal'], { timeout: 5000 });
      w.changed = s === null ? null : parseStatus(s).files.length;
    }
    return {
      root: id, path: root.path, branch, lastFetch,
      files: shown.map(({ path: p, orig, kind, staged, unstaged, untracked }) => ({ path: p, orig: orig || null, kind, staged, unstaged, untracked: !!untracked })),
      hiddenFiles: files.length - shown.length,
      commits: parseLog(log),
      worktrees,
    };
  }

  // Diff for the files given (already allowed), via literal pathspecs; null if nothing to show.
  async diffOf(root, args, paths) {
    if (!paths.length) return [];
    const run = async () => {
      try {
        // a path given to git also stands for everything below it (a file that became a folder):
        // so check every file of the result again, and leave out what can't be identified
        const text = await git(root.path, [...args, '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/', '-M', '--', ...paths.slice(0, MAX_FILES).map(literal)], { maxBuffer: MAX_DIFF });
        return splitDiff(text).filter((f) => f.path && !this.hidden(root, f.path) && !(f.oldPath && this.hidden(root, f.oldPath)));
      } catch (e) {
        if (e.big) return { tooBig: true };
        throw e;
      }
    };
    const mine = this.diffs.then(run);
    this.diffs = mine.catch(() => {});
    return mine;
  }

  // Uncommitted changes (staged and not) against the last commit; new files listed by name.
  async working(id) {
    const root = await this.repo(id);
    const { files } = parseStatus(await git(root.path, ['status', '--porcelain=v2', '-z', '--untracked-files=normal']));
    const allowed = files.filter((f) => !this.hidden(root, f.path) && !(f.orig && this.hidden(root, f.orig)));
    const tracked = allowed.filter((f) => !f.untracked);
    const hasHead = await tryGit(root.path, ['rev-parse', '--verify', '-q', 'HEAD']);
    const paths = [...new Set(tracked.flatMap((f) => (f.orig ? [f.path, f.orig] : [f.path])))];
    const diff = await this.diffOf(root, hasHead ? ['diff', 'HEAD'] : ['diff', '--cached'], paths);
    return {
      root: id, files: diff.tooBig ? [] : diff, tooBig: !!diff.tooBig, more: Math.max(0, paths.length - MAX_FILES),
      untracked: allowed.filter((f) => f.untracked).map((f) => f.path), hiddenFiles: files.length - allowed.length,
    };
  }

  async commit(id, sha) {
    if (!SHA_RE.test(sha)) throw new PathError('bad commit', 400);
    const root = await this.repo(id);
    // only a commit: "git show" of a file's id would print the file
    const id40 = (await tryGit(root.path, ['rev-parse', '--verify', '-q', `${sha}^{commit}`]))?.trim();
    if (!/^[0-9a-f]{40,64}$/.test(id40 || '')) throw new PathError('no such commit', 404);
    const head = await tryGit(root.path, ['show', '-s', '--format=%H%x1f%an%x1f%at%x1f%P%x1f%B', id40, '--']);
    if (!head) throw new PathError('no such commit', 404);
    const [full, author, at, parents, ...msg] = head.split('\x1f');
    const names = (await git(root.path, ['show', '--format=', '-M', '-m', '--first-parent', '--name-status', '-z', full, '--'])).split('\0').filter(Boolean);
    const paths = [];
    for (let i = 0; i < names.length; i++) {
      const st = names[i];
      if (/^[RC]/.test(st)) { paths.push([names[i + 2], names[i + 1]]); i += 2; } else { paths.push([names[i + 1]]); i += 1; }
    }
    const allowed = paths.filter((ps) => ps.every((p) => p && !this.hidden(root, p)));
    const diff = await this.diffOf(root, ['show', '--format=', '-m', '--first-parent', full], [...new Set(allowed.flat())]);
    return {
      root: id, sha: full, author, time: Number(at) * 1000, parents: parents.split(' ').filter(Boolean), message: msg.join('\x1f').trim(),
      files: diff.tooBig ? [] : diff, tooBig: !!diff.tooBig, hiddenFiles: paths.length - allowed.length,
    };
  }

  // Commits on any local branch since `since` (ms), with the files they changed (protected
  // ones left out), oldest first: for the history.
  async commitsSince(id, since) {
    const root = await this.repo(id);
    const out = await tryGit(root.path, ['log', '--branches', `--since=@${Math.floor(since / 1000)}`, '-n', '500', '--reverse',
      '--format=%x1e%H%x1f%h%x1f%an%x1f%ct%x1f%s', '--name-only', '-z'], { timeout: 15000 });
    return (out || '').split('\x1e').filter((r) => r.trim()).map((r) => {
      const [head, ...rest] = r.replace(LOG_NAME, '').split('\0'); // -z: names as they are, not quoted
      const [sha, short, author, at, subject] = head.replace(/\n[\s\S]*$/, '').split('\x1f');
      const files = rest.map((l) => l.replace(LOG_NAME, '')).filter(Boolean);
      const shown = files.filter((p) => !this.hidden(root, p));
      return { sha, short, author, time: Number(at) * 1000, subject, files: shown, hiddenFiles: files.length - shown.length };
    }).filter((c) => /^[0-9a-f]{40,64}$/.test(c.sha));
  }

  // ---- what changed since I last looked

  seenAll() {
    try { return JSON.parse(fs.readFileSync(this.seenFile, 'utf8')) || {}; } catch { return {}; }
  }

  markSeen(id, when = Date.now()) {
    const all = this.seenAll();
    all[id] = when;
    fs.mkdirSync(this.cfg.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.seenFile}.tmp`, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(`${this.seenFile}.tmp`, this.seenFile);
    return when;
  }

  async since(id, now = Date.now()) {
    const root = await this.repo(id);
    const marked = this.seenAll()[id] || null;
    const since = marked || now - 24 * 3600e3; // never looked: the last 24 hours
    const sec = String(Math.floor(since / 1000));
    const [log, names] = await Promise.all([
      tryGit(root.path, ['log', '--branches', `--since=@${sec}`, '-n', '200', `--format=${LOG_FMT}`]),
      tryGit(root.path, ['log', '--branches', `--since=@${sec}`, '-n', '200', '--format=', '--name-only', '-z']),
    ]);
    const all = [...new Set((names || '').split('\0').map((l) => l.replace(LOG_NAME, '')).filter(Boolean))];
    const files = all.filter((p) => !this.hidden(root, p)).sort();
    return {
      root: id, since, marked: !!marked,
      commits: parseLog(log), files, hiddenFiles: all.length - files.length,
      replies: this.repliesSince(root.session, since),
    };
  }

  // Prompts and answers of the session since `since` (from the Replies files), newest last.
  repliesSince(session, since) {
    if (!this.replies) return [];
    const from = zoned(new Date(since), this.cfg.timeZone);
    const key = `${from.date} ${from.time}`;
    const out = [];
    const days = this.replies.days(session).filter((d) => d.date >= from.date).reverse();
    for (const d of days) {
      let text;
      try { text = this.replies.readDay(session, d.date); } catch { continue; }
      let cur = null;
      for (const l of (text || '').split('\n')) {
        const m = l.match(MARK_RE);
        if (m) {
          if (cur) out.push(cur);
          cur = `${m[1]} ${m[2]}` >= key ? { date: m[1], time: m[2], who: m[3] === 'you' ? 'you' : 'agent', text: '' } : null;
        } else if (cur) cur.text += `${l}\n`;
      }
      if (cur) out.push(cur);
    }
    return out.slice(-50).map((r) => ({ ...r, text: r.text.trim().slice(0, 600) }));
  }
}
