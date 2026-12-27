// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// For the Settings area: how much is stored, which programs and models can be reached, which version
// this is. Only looks; nothing here asks a model or uses an allowance.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const kinds = [
  ['history', 'History', 'Recorded activity and screens.'], ['logs', 'Screen logs', 'Saved agent screens.'],
  ['replies', 'Replies', 'Prompts and agent replies.'], ['chats', 'Private chats', 'Chats with local models.'],
  ['photos', 'Photos and files', 'Photos and files sent to agents.'], ['library', 'Library', 'Saved library items.'],
  ['developments', 'Developments', 'Development work and its records.'], ['other', 'Other', 'Other saved data.'],
];
const category = (s) => /^history\.db(?:-wal|-shm)?$/.test(s) ? 'history'
  : s === 'orchestrator' || /^orchestrator\.db(?:-wal|-shm)?$/.test(s) ? 'developments'
    : ['logs', 'replies', 'chats', 'photos', 'library'].includes(s) ? s : 'other';
const count = (n) => `${n} model${n === 1 ? '' : 's'} available.`;
const clean = (s) => String(s || '').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
const safe = (s, fallback) => {
  s = clean(s).trim();
  if (!s || (os.homedir() && s.includes(os.homedir())) || /\b(?:key|token|secret|password|bearer)\b|\/Users\/|\/home\/|\\Users\\|~\/|https?:\/\//i.test(s)) return fallback;
  return s.slice(0, 300);
};
const timed = (fn) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Timed out')), 5000);
  Promise.resolve().then(fn).then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

export class Insight {
  constructor(cfg, { models = null, llm = null, usage = null, run = (file, args, opts) => exec(file, args, opts), now = Date.now, root = rootDir } = {}) {
    Object.assign(this, { cfg, models, llm, usage, run, now, root });
  }
  async storage() {
    if (this.storagePending) return this.storagePending;
    if (this.storageCache && this.now() >= this.storageAt && this.now() - this.storageAt < 60000) return this.storageCache;
    this.storagePending = this.walk().then((v) => { this.storageAt = this.now(); return (this.storageCache = v); }).finally(() => { this.storagePending = null; });
    return this.storagePending;
  }
  async walk() {
    const parts = kinds.map(([id, title, about]) => ({ id, title, about, bytes: 0, files: 0, oldest: null }));
    const byId = Object.fromEntries(parts.map((p) => [p.id, p]));
    const root = path.resolve(this.cfg.stateDir);
    let free = null, entries = 0, cut = false;
    try { const s = await fsp.statfs(root); free = s.bavail * s.bsize; } catch { /* The disk may be unavailable. */ }
    let st;
    try { st = await fsp.lstat(root); } catch { return { total: 0, free, parts }; }
    const dirs = st.isDirectory() ? [[root, null]] : [];
    while (dirs.length && !cut) {
      const [dir, parent] = dirs.pop();
      let handle;
      try { handle = await fsp.opendir(dir); } catch { continue; }
      try {
        for await (const entry of handle) {
          if (entries >= 200000) { cut = true; break; }
          if (++entries % 256 === 0) await new Promise((resolve) => setImmediate(resolve));
          const file = path.join(dir, entry.name), id = parent || category(entry.name);
          try { st = await fsp.lstat(file); } catch { continue; }
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) dirs.push([file, id]);
          else if (st.isFile()) {
            const p = byId[id]; p.bytes += st.size; p.files++; p.oldest = p.oldest === null ? st.mtimeMs : Math.min(p.oldest, st.mtimeMs);
          }
        }
      } catch { /* A folder may disappear during the walk. */ }
    }
    return { total: parts.reduce((n, p) => n + p.bytes, 0), free, parts, ...(cut ? { cut: true } : {}) };
  }
  async connections({ fresh = false } = {}) {
    if (this.connectionsPending) return this.connectionsPending;
    if (!fresh && this.connectionsCache && this.now() >= this.connectionsAt && this.now() - this.connectionsAt < 300000) return this.connectionsCache;
    this.connectionsPending = this.checkConnections(fresh).then((v) => { this.connectionsAt = this.now(); return (this.connectionsCache = v); }).finally(() => { this.connectionsPending = null; });
    return this.connectionsPending;
  }
  async checkConnections(fresh) {
    const version = async (id, args) => {
      try { const r = await timed(() => this.run(id, args, { timeout: 5000, maxBuffer: 65536 })); return clean(String(r?.stdout ?? r ?? '').split(/\r?\n/)[0]).slice(0, 60) || null; } catch { return null; }
    };
    const modelList = timed(() => this.models?.list({ fresh })).catch(() => null);
    const localList = timed(() => this.llm?.models()).catch(() => null);
    const agents = ['claude', 'codex'].map(async (id) => {
      const title = id === 'claude' ? 'Claude Code' : 'Codex';
      const [v, list] = await Promise.all([version(this.models?.[id] || id, ['--version']), modelList]);
      const item = list?.[id], fallback = `${title} could not provide its models.`;
      return { id, title, state: item && !item.error ? 'ok' : 'problem', detail: item?.error ? safe(item.error, fallback) : item ? count(item.models?.length || 0) : fallback, version: v };
    });
    const locals = [['llama', 'llama.cpp', 'llamaCpp'], ['ollama', 'Ollama', 'ollama']].map(async ([id, title, key]) => {
      const url = this.cfg.ask?.[key];
      if (!url) return { id, title, state: 'off', detail: 'Not set up.', version: null };
      let address;
      try { address = new URL(url).host; } catch { address = 'address unavailable'; }
      const list = await localList;
      const problem = list?.problems?.find((p) => {
        const text = String(p).toLowerCase();
        return text.includes(title.toLowerCase()) || (!text.includes('llama.cpp') && !text.includes('ollama'));
      });
      const detail = !list ? 'Could not get the models.' : problem ? safe(problem, 'Could not get the models.') : count((list.models || []).filter((m) => m.engine === title).length);
      return { id, title, state: !list || problem ? 'problem' : 'ok', detail: `${address}: ${detail}`, version: null };
    });
    const programs = [['tmux', 'tmux', ['-V']], ['git', 'Git', ['--version']]].map(async ([id, title, args]) => {
      const v = await version(id, args);
      return { id, title, state: v ? 'ok' : 'problem', detail: v ? 'Available.' : 'Could not check this program.', version: v };
    });
    return Promise.all([...agents, ...locals, ...programs]);
  }
  version() {
    let version = null, commit = null;
    try { version = JSON.parse(fs.readFileSync(path.join(this.root, 'package.json'), 'utf8')).version || null; } catch { /* Unknown version. */ }
    try {
      let dir = path.join(this.root, '.git');
      if (fs.statSync(dir).isFile()) {
        const match = /^gitdir: (.+)\s*$/m.exec(fs.readFileSync(dir, 'utf8'));
        if (!match) throw new Error('Bad git directory');
        dir = path.resolve(this.root, match[1].trim());
      }
      let common = dir;
      try { common = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim()); } catch { /* A normal repository. */ }
      let head = fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim();
      if (head.startsWith('ref: ')) {
        const ref = head.slice(5);
        if (!/^refs\/[A-Za-z0-9._/-]+$/.test(ref) || ref.split('/').includes('..')) throw new Error('Bad ref');
        try { head = fs.readFileSync(path.join(dir, ref), 'utf8').trim(); } catch {
          try { head = fs.readFileSync(path.join(common, ref), 'utf8').trim(); } catch {
            head = fs.readFileSync(path.join(common, 'packed-refs'), 'utf8').split('\n').find((line) => line.endsWith(` ${ref}`))?.split(' ')[0] || '';
          }
        }
      }
      if (/^[0-9a-f]{40,64}$/i.test(head)) commit = head;
    } catch { /* Git information is optional. */ }
    return { version, commit, date: null, node: process.version, platform: process.platform, uptime: process.uptime() };
  }
}
