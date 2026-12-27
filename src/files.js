// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Read-only file browser: each tmux session's project folder (its git repository's main folder,
// found from where the session works, or one set on the Settings page), plus git worktrees
// that live outside it. Listing, reading, download, file name and content search, pinned notes.
// Nothing here writes, renames or deletes; every path goes through src/paths.js.
import fs from 'node:fs';
import path from 'node:path';
import { listSessions, target, tmux } from './tmux.js';
import { DenyList, openFile, PathError, resolve, rootProblem } from './paths.js';
import { tryGit } from './git.js';

const IMAGE_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif', '.svg': 'image/svg+xml',
};
const MARKDOWN = new Set(['.md', '.markdown', '.mdown', '.mkd']);
// Big generated folders: left out of searches (still browsable).
const SEARCH_SKIP = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.cache', '.next', '.pnpm-store', '.tox', '.mypy_cache', '.pytest_cache']);
const MAX_ENTRIES = 5000; // shown per folder
const PIN_NAMES = ['STATUS.md', 'QUESTIONS.md', 'HANDOFF.md', 'HANDOVER.md', 'TODO.md', 'CLAUDE.md', 'AGENTS.md'];
const PIN_DIRS = ['', 'orchestration', 'specs', 'docs', 'notes'];
const REPORT_DIRS = ['docs/reports', 'orchestration/reports', 'specs/reports', 'reports'];

// The project folder for a working directory: the main folder of its git repository (also
// when the session works in a worktree of it), else the directory itself; plus worktrees.
export async function projectOf(cwd) {
  const out = await tryGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], { timeout: 3000 });
  if (!out) return { main: cwd, worktrees: [] };
  const [common, top] = out.trim().split('\n');
  const main = common && path.basename(common) === '.git' ? path.dirname(common) : top || cwd;
  const wt = await tryGit(main, ['worktree', 'list', '--porcelain'], { timeout: 3000 });
  const worktrees = wt ? wt.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).filter((p) => p !== main) : [];
  return { main, worktrees };
}

export class Files {
  constructor(cfg) {
    this.cfg = cfg;
    this.deny = new DenyList(cfg);
    this.cache = { at: 0, roots: [] };
  }

  // [{ id, session, path, kind: 'project'|'worktree', how: 'detected'|'settings', problem }]
  async roots(fresh = false) {
    if (!fresh && Date.now() - this.cache.at < 60e3) return this.cache.roots;
    const names = new Set([...(await listSessions(this.cfg)), ...Object.keys(this.cfg.files.roots)]);
    const roots = [];
    for (const session of [...names].sort()) {
      const set = this.cfg.files.roots[session];
      let main;
      let worktrees = [];
      let how = 'settings';
      if (set) {
        main = set;
      } else {
        how = 'detected';
        let cwd = null;
        try { cwd = (await tmux(this.cfg, ['display-message', '-p', '-t', target(session), '#{pane_current_path}'])).trim(); } catch { /* gone */ }
        if (!cwd) continue;
        ({ main, worktrees } = await projectOf(cwd));
      }
      roots.push({ id: session, session, path: main, kind: 'project', how, problem: rootProblem(main, this.deny) });
      const outside = worktrees.filter((w) => !w.startsWith(main + path.sep));
      outside.forEach((w, i) => {
        roots.push({ id: `${session}.wt${i + 1}`, session, path: w, kind: 'worktree', how, problem: rootProblem(w, this.deny) });
      });
    }
    this.cache = { at: Date.now(), roots };
    return roots;
  }

  async root(id) {
    const r = (await this.roots()).find((x) => x.id === id) || (await this.roots(true)).find((x) => x.id === id);
    if (!r) throw new PathError('no such project');
    if (r.problem) throw new PathError(`this project folder can't be shown: ${r.problem}`, 403);
    return r;
  }

  async list(id, rel = '') {
    const r = await this.root(id);
    const dir = resolve(r.path, rel, this.deny);
    if (!dir.stat.isDirectory()) throw new PathError('not a folder', 400);
    const entries = [];
    let hidden = 0;
    let n = 0;
    const all = await fs.promises.readdir(dir.real, { withFileTypes: true });
    for (const d of all.slice(0, MAX_ENTRIES)) {
      if (++n % 200 === 0) await new Promise((res) => setImmediate(res)); // let the live views run
      const childRel = dir.rel ? `${dir.rel}/${d.name}` : d.name;
      let c;
      try {
        c = resolve(r.path, childRel, this.deny);
      } catch {
        hidden++; // denied, or a link leading out of the project
        continue;
      }
      entries.push({
        name: d.name, type: c.stat.isDirectory() ? 'dir' : 'file', link: d.isSymbolicLink(),
        size: c.stat.isDirectory() ? null : c.stat.size, mtime: c.stat.mtimeMs,
      });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.type === 'dir' ? -1 : 1));
    return { root: id, path: dir.rel, entries, hidden, more: Math.max(0, all.length - MAX_ENTRIES) };
  }

  // { kind: markdown|text|image|binary, size, mtime, text?, truncated? }
  async read(id, rel) {
    const r = await this.root(id);
    const f = resolve(r.path, rel, this.deny);
    if (f.stat.isDirectory()) throw new PathError('this is a folder', 400);
    const ext = path.extname(f.real).toLowerCase();
    const base = { root: id, path: f.rel, size: f.stat.size, mtime: f.stat.mtimeMs };
    if (IMAGE_TYPES[ext] && f.stat.isFile()) return { ...base, kind: 'image' };
    const max = this.cfg.files.maxTextKB * 1024;
    const { fd } = openFile(f.real);
    const buf = Buffer.alloc(Math.min(f.stat.size, max));
    try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    if (buf.subarray(0, 8000).includes(0)) return { ...base, kind: 'binary' };
    let text = buf.toString('utf8');
    if (f.stat.size > max) text = text.replace(/�$/, ''); // a character cut at the limit
    return { ...base, kind: MARKDOWN.has(ext) ? 'markdown' : 'text', text, truncated: f.stat.size > max };
  }

  // For downloads and image previews: { fd, size, image, name } (size-checked); the caller closes fd.
  async raw(id, rel) {
    const r = await this.root(id);
    const f = resolve(r.path, rel, this.deny);
    if (f.stat.isDirectory()) throw new PathError('this is a folder', 400);
    if (f.stat.size > this.cfg.files.maxDownloadMB * 1024 * 1024) throw new PathError(`larger than ${this.cfg.files.maxDownloadMB} MB`, 413);
    const ext = path.extname(f.real).toLowerCase();
    const { fd, stat } = openFile(f.real);
    return { fd, size: stat.size, image: IMAGE_TYPES[ext] || null, name: path.basename(f.real) };
  }

  // Search names (mode 'name') or contents (mode 'content'), plain text, not case-sensitive.
  async search(id, q, mode, { limit = 300, budgetMs = 5000, maxEntries = 100000, perFile = 20, maxFileKB = 2048 } = {}) {
    const r = await this.root(id);
    const needle = q.toLowerCase();
    const hits = [];
    const start = Date.now();
    let seen = 0;
    let truncated = false;
    const skipped = new Set();
    const queue = [''];
    outer: while (queue.length) {
      const relDir = queue.shift();
      let dir;
      try { dir = resolve(r.path, relDir, this.deny); } catch { continue; }
      let list;
      try { list = fs.readdirSync(dir.real, { withFileTypes: true }); } catch { continue; }
      for (const d of list) {
        if (++seen > maxEntries || Date.now() - start > budgetMs || hits.length >= limit) { truncated = true; break outer; }
        if (seen % 200 === 0) await new Promise((res) => setImmediate(res));
        const rel = relDir ? `${relDir}/${d.name}` : d.name;
        let c;
        try { c = resolve(r.path, rel, this.deny); } catch { continue; }
        if (c.stat.isDirectory()) {
          if (SEARCH_SKIP.has(d.name)) { skipped.add(d.name); continue; }
          if (!d.isSymbolicLink()) queue.push(rel); // links to folders: not followed (no loops)
          if (mode === 'name' && d.name.toLowerCase().includes(needle)) hits.push({ path: rel, type: 'dir' });
          continue;
        }
        if (mode === 'name') {
          if (d.name.toLowerCase().includes(needle)) hits.push({ path: rel, type: 'file' });
          continue;
        }
        if (c.stat.size > maxFileKB * 1024 || IMAGE_TYPES[path.extname(d.name).toLowerCase()]) continue;
        let buf;
        try {
          const { fd } = openFile(c.real);
          try { buf = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
        } catch { continue; }
        if (buf.subarray(0, 8000).includes(0)) continue;
        const lines = buf.toString('utf8').split('\n');
        let n = 0;
        for (let i = 0; i < lines.length && n < perFile && hits.length < limit; i++) {
          if (!lines[i].toLowerCase().includes(needle)) continue;
          hits.push({ path: rel, type: 'file', line: i + 1, text: lines[i].trim().slice(0, 300) });
          n++;
        }
      }
    }
    return { root: id, hits, truncated, skipped: [...skipped].sort() };
  }

  // Notes to show first: the ones set on the Settings page, then STATUS / QUESTIONS / handoff /
  // CLAUDE.md / AGENTS.md (in the project folder and in orchestration/, specs/, docs/, notes/),
  // then the 3 newest reports.
  async pinned(id) {
    const r = await this.root(id);
    const out = [];
    const add = (rel, why) => {
      if (out.some((x) => x.path === rel)) return;
      try {
        const f = resolve(r.path, rel, this.deny);
        if (f.stat.isFile()) out.push({ path: f.rel, name: path.basename(f.rel), mtime: f.stat.mtimeMs, why });
      } catch { /* missing or denied: skip */ }
    };
    for (const rel of this.cfg.files.pins[r.session] || []) add(rel, 'settings');
    if (this.cfg.files.pinAuto) {
      for (const dir of PIN_DIRS) {
        let names = [];
        try { names = fs.readdirSync(path.join(r.path, dir)); } catch { continue; }
        for (const n of PIN_NAMES) {
          const found = names.find((x) => x.toLowerCase() === n.toLowerCase());
          if (found) add(dir ? `${dir}/${found}` : found, 'auto');
        }
        for (const n of names) if (/^(handoff|handover)[^/]*\.md$/i.test(n)) add(dir ? `${dir}/${n}` : n, 'auto');
      }
      const reports = [];
      for (const dir of REPORT_DIRS) {
        let list = [];
        try { list = fs.readdirSync(path.join(r.path, dir), { withFileTypes: true }); } catch { continue; }
        for (const d of list) {
          if (!d.isFile() || d.name.startsWith('.')) continue;
          try { reports.push({ rel: `${dir}/${d.name}`, m: fs.statSync(path.join(r.path, dir, d.name)).mtimeMs }); } catch { /* gone */ }
        }
      }
      reports.sort((a, b) => b.m - a.m).slice(0, 3).forEach((x) => add(x.rel, 'report'));
    }
    return { root: id, pins: out };
  }
}
