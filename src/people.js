// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// What each person has of their own: private chats, library (instructions, knowledge, prompts,
// models), folders and look. The main account's things are where they always were; everybody else
// has <stateDir>/people/<account id>/ with the same files, read by the same code.
import fs from 'node:fs';
import path from 'node:path';
import { Chats } from './chats.js';
import { Library } from './library.js';
import { Settings } from './settings.js';
import { Shelf } from './shelf.js';

// Settings that would open what the other rights keep closed, or that are about the main account:
// project folders and hidden names, its phone, its assistant. Only it sees and changes them.
export const RESERVED = ['files', 'notifications', 'helper'];
const MAX_SEARCH = 60 * 1024 * 1024; // of the text of one's knowledge, per question
export const PERSONAL = ['appearance', 'chat', 'personal']; // sections of the settings that are each person's own
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function sizeOf(dir) {
  let n = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) n += sizeOf(f);
    else if (e.isFile()) { try { n += fs.statSync(f).size; } catch { /* just gone */ } }
  }
  return n;
}

export class People {
  // main: { cfg, library, shelf, chats, settings } of the main account
  constructor(cfg, main, { denied = () => false, now = Date.now } = {}) {
    Object.assign(this, { cfg, main: { cfg, ...main }, denied, now, dir: path.join(cfg.stateDir, 'people'), open: new Map(), pending: new Map(), gone: new Set() });
  }
  dirOf(id) {
    if (!UUID.test(id)) throw new Error('not an account');
    return path.join(this.dir, id);
  }

  of(person) {
    if (person.owner) return this.main;
    if (this.gone.has(person.id)) throw Object.assign(new Error('This account does not exist any more.'), { status: 401 });
    let mine = this.open.get(person.id);
    if (mine) { mine.person = person; return mine; } // its limit may have changed
    const stateDir = this.dirOf(person.id);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // the same configuration, always as it is now, except for what is personal
    const cfg = Object.create(this.cfg, { stateDir: { value: stateDir, enumerable: true } });
    const base = this.main.settings.base;
    for (const [k, v] of Object.entries(base)) {
      const [top, name] = k.split('.');
      if (!['ui', 'chat', 'you'].includes(top)) continue;
      if (!Object.hasOwn(cfg, top)) cfg[top] = {};
      cfg[top][name] = structuredClone(top === 'you' ? (typeof v === 'boolean' ? false : '') : v); // nothing about you is told to others
    }
    const settings = new Settings(cfg, path.join(stateDir, 'settings.json'), { sections: PERSONAL }).load();
    const library = new Library(cfg, { denied: this.denied, maxSearch: MAX_SEARCH, room: (bytes) => { const p = this.open.get(person.id)?.person; if (p) this.room(p, bytes)(); } });
    library.readAll().catch((e) => console.warn(`knowledge: ${e.message}`));
    const shelf = new Shelf(cfg);
    const chats = new Chats(cfg, { llm: this.main.chats.llm, library, pinned: (id) => !!shelf.marks.get(`chat:${id}`)?.pinned });
    mine = { cfg, settings, library, shelf, chats, person };
    this.open.set(person.id, mine);
    return mine;
  }

  // Is there room for `more` bytes? → what to call when they are written (or not). Until then they
  // count, too: many requests at once can't slip through. The main account has no limit.
  room(person, more = 0) {
    if (person.owner) return () => {};
    const { id } = person;
    const waiting = this.pending.get(id) || 0;
    if (sizeOf(this.dirOf(id)) + waiting + more > person.maxMB * 1024 * 1024) throw Object.assign(new Error(`Your storage is full (${person.maxMB} MB). Delete some documents or chats first.`), { status: 413 });
    this.pending.set(id, waiting + more);
    let done = false;
    return () => { if (done) return; done = true; this.pending.set(id, this.pending.get(id) - more); };
  }
  used(id) { return sizeOf(this.dirOf(id)); }

  tidy() {
    for (const { chats } of this.open.values()) chats.tidy();
    for (const id of this.gone) this.erase(id);
  }
  // For good. What was still being written at that moment (an answer, a document) is stopped or, if it
  // comes in later, deleted again.
  forget(id) {
    const mine = this.open.get(id);
    if (mine) mine.chats.closed = mine.library.closed = true;
    this.open.delete(id);
    this.gone.add(id);
    this.erase(id);
    for (const s of [3, 30, 300]) setTimeout(() => this.erase(id), s * 1000).unref();
  }
  erase(id) { fs.rmSync(this.dirOf(id), { recursive: true, force: true }); }
}
