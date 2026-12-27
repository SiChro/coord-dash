// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// How you organise your conversations on the Chat page: folders, pinned, archived, own titles, tags.
// Only this list changes; the conversations themselves stay where they are.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { NAME_RE } from './config.js';

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validKey = (key) => typeof key === 'string' && (key.startsWith('agent:') ? NAME_RE.test(key.slice(6)) : /^(chat|dev):/.test(key) && uuid.test(key.slice(key.indexOf(':') + 1)));
const defaults = () => ({ title: null, pinned: false, archived: false, folder: null, tags: [] });
const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
function checkedMark(changes, folders) {
  if (!object(changes) || Object.keys(changes).some((k) => !['title', 'pinned', 'archived', 'folder', 'tags'].includes(k))) fail('Please check the conversation details.');
  for (const [k, v] of Object.entries(changes)) {
    if (k === 'title' && v !== null && (typeof v !== 'string' || v.length > 120)) fail('Please use a title of at most 120 characters.');
    if ((k === 'pinned' || k === 'archived') && typeof v !== 'boolean') fail('Please choose yes or no.');
    if (k === 'folder' && v !== null && (typeof v !== 'string' || !folders.some((f) => f.id === v))) fail('That folder could not be found.', 404);
    if (k === 'tags' && (!Array.isArray(v) || v.length > 10 || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > 30) || new Set(v.map((x) => x.toLowerCase())).size !== v.length)) fail('Please use up to 10 different tags, each 1 to 30 characters long.');
  }
}
function sparse(mark) { return Object.fromEntries(Object.entries(mark).filter(([k, v]) => k === 'tags' ? v.length : v !== defaults()[k])); }
export class Shelf {
  constructor(cfg, { now = Date.now } = {}) {
    this.file = path.join(cfg.stateDir, 'shelf.json'); this.now = now; this.folders = []; this.marks = new Map();
    let data;
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return; if (e instanceof SyntaxError) return this.damaged(); throw e; }
    try {
      if (!object(data) || !Array.isArray(data.folders) || data.folders.length > 100 || !object(data.marks) || Object.keys(data.marks).length > 5000) throw 0;
      const ids = new Set(), names = new Set();
      for (const f of data.folders) {
        if (!object(f) || typeof f.id !== 'string' || !uuid.test(f.id) || typeof f.name !== 'string' || !f.name.trim() || f.name.length > 60 || typeof f.open !== 'boolean' || ids.has(f.id) || names.has(f.name.toLowerCase())) throw 0;
        ids.add(f.id); names.add(f.name.toLowerCase());
      }
      for (const [key, value] of Object.entries(data.marks)) {
        if (!validKey(key) || !object(value) || typeof value.changed !== 'number' || !Number.isFinite(value.changed)) throw 0;
        const { changed, ...mark } = value; checkedMark(mark, data.folders);
        if (!Object.keys(sparse({ ...defaults(), ...mark })).length) throw 0;
        this.marks.set(key, { ...sparse({ ...defaults(), ...mark }), changed });
      }
      this.folders = data.folders.map((f) => ({ id: f.id, name: f.name, open: f.open }));
    } catch { this.folders = []; this.marks.clear(); this.damaged(); }
  }
  damaged() {
    const base = `${this.file}.damaged-${new Date(this.now()).toISOString().replace(/\D/g, '').slice(0, 14)}`;
    let dest = base, n = 2;
    while (fs.existsSync(dest)) dest = `${base}-${n++}`;
    fs.renameSync(this.file, dest);
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    try { fs.writeFileSync(tmp, JSON.stringify({ folders: this.folders, marks: Object.fromEntries(this.marks) }, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, this.file); }
    finally { fs.rmSync(tmp, { force: true }); }
  }
  all() { return { folders: this.folders.map((f) => ({ ...f })), marks: Object.fromEntries([...this.marks].map(([key, { changed, ...mark }]) => [key, { ...mark, ...(mark.tags ? { tags: [...mark.tags] } : {}) }])) }; }
  mark(key, changes) {
    if (!validKey(key)) fail('Please choose a valid conversation.');
    checkedMark(changes, this.folders);
    const next = { ...defaults(), ...this.marks.get(key), ...changes }; delete next.changed;
    const value = sparse(next);
    if (Object.keys(value).length && !this.marks.has(key) && this.marks.size >= 5000) fail('There is no room for more conversations.', 409);
    if (Object.keys(value).length) this.marks.set(key, { ...value, ...(value.tags ? { tags: [...value.tags] } : {}), changed: this.now() }); else this.marks.delete(key);
    this.save(); return { ...next, tags: [...next.tags] };
  }
  saveFolder({ id = null, name, open } = {}) {
    const current = id === null ? null : this.folders.find((f) => f.id === id);
    if (id !== null && !current) fail('That folder could not be found.', 404);
    if (name === undefined && current) name = current.name;
    if (open === undefined) open = current ? current.open : true;
    if (typeof name !== 'string' || !name.trim() || name.length > 60 || typeof open !== 'boolean') fail('Please choose a folder name and whether it is open.');
    if (this.folders.some((f) => f !== current && f.name.toLowerCase() === name.toLowerCase())) fail('A folder already has that name.', 409);
    if (!current && this.folders.length >= 100) fail('There is no room for more folders.', 409);
    if (current) Object.assign(current, { name, open }); else { id = randomUUID(); this.folders.push({ id, name, open }); }
    this.save(); return id;
  }
  removeFolder(id) {
    const index = this.folders.findIndex((f) => f.id === id); if (index < 0) fail('That folder could not be found.', 404);
    this.folders.splice(index, 1);
    for (const [key, mark] of this.marks) if (mark.folder === id) { const { folder, changed, ...rest } = mark; if (Object.keys(rest).length) this.marks.set(key, { ...rest, changed: this.now() }); else this.marks.delete(key); }
    this.save();
  }
  moveFolder(id, before) {
    const from = this.folders.findIndex((f) => f.id === id), to = before === null ? this.folders.length : this.folders.findIndex((f) => f.id === before);
    if (from < 0 || to < 0) fail('That folder could not be found.', 404);
    if (id === before) fail('Please choose another folder.');
    const [item] = this.folders.splice(from, 1); this.folders.splice(to - (from < to ? 1 : 0), 0, item); this.save();
  }
  forget(key) { if (!validKey(key)) fail('Please choose a valid conversation.'); if (this.marks.delete(key)) this.save(); }
}
