// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Who is logged in, and how often a wrong password may be tried.
// Logins are kept in <stateDir>/logins.json (mode 600; only a hash of each id), so they survive
// a restart, and logging out really ends one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { OWNER } from './accounts.js';

const PER_ACCOUNT = 50; // logins of one account at the same time; the oldest go first
const WINDOW = 10 * 60e3;
const PER_VISITOR = 10; // wrong passwords per visitor and 10 minutes
const TOTAL = 60; // and from everybody together

const hash = (id) => crypto.createHash('sha256').update(id).digest('base64url');

export class Logins {
  constructor(stateDir, { now = Date.now } = {}) {
    this.file = path.join(stateDir, 'logins.json');
    this.now = now;
    this.map = new Map(); // hash → { exp: when it ends, who: account id }
    try {
      for (const [h, exp] of Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8')))) {
        const [until, who] = Array.isArray(exp) ? exp : [exp, OWNER]; // from before there were accounts: the main one
        if (Number(until) > now() && typeof who === 'string') this.map.set(h, { exp: Number(until), who });
      }
    } catch { /* none yet */ }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(Object.fromEntries([...this.map].map(([h, { exp, who }]) => [h, who === OWNER ? exp : [exp, who]]))), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  add(exp, who = OWNER) {
    const id = crypto.randomBytes(24).toString('base64url');
    for (const [h, e] of this.map) if (e.exp <= this.now()) this.map.delete(h);
    const own = [...this.map].filter(([, e]) => e.who === who); // nobody can push out the logins of others
    if (own.length >= PER_ACCOUNT) for (const [h] of own.slice(0, own.length - PER_ACCOUNT + 1)) this.map.delete(h);
    this.map.set(hash(id), { exp, who });
    this.save();
    return id;
  }

  // → the id of the account, or null
  has(id) { const e = this.map.get(hash(String(id))); return e && e.exp > this.now() ? e.who : null; }

  // every other browser of this account has to log in again (without id: every one); → how many
  others(id, who = OWNER) {
    const mine = id ? hash(String(id)) : null;
    const old = [...this.map].filter(([h, e]) => e.who === who && h !== mine);
    for (const [h] of old) this.map.delete(h);
    this.save();
    return old.filter(([, e]) => e.exp > this.now()).length;
  }
  count(who = OWNER) { return [...this.map.values()].filter((e) => e.who === who && e.exp > this.now()).length; }

  remove(id) { if (this.map.delete(hash(String(id)))) this.save(); }
}

// Counts an attempt when it starts, so many at once can't slip through; ok() takes it back.
export class Attempts {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.list = []; // { who, target, at }
  }

  // who: the visitor, '' if not known; target: the account that is tried. A right password only takes
  // back the attempts on that account: nobody can go on guessing by logging in to their own in between.
  // → null (too many: wait) or { ok() }
  begin(who, target = '') {
    const t = this.now();
    this.list = this.list.filter((a) => a.at > t - WINDOW);
    const from = this.list.filter((a) => a.who === who);
    // the others together can't use up the attempts of the main account, nor unknown visitors those of known ones
    const pool = this.list.filter((a) => (a.target === OWNER) === (target === OWNER) && !a.who === !who);
    if (pool.length >= TOTAL || from.filter((a) => a.target === target).length >= PER_VISITOR || (who && from.length >= 2 * PER_VISITOR)) return null;
    const a = { who, target, at: t };
    this.list.push(a);
    return { ok: () => { this.list = this.list.filter((x) => x.who !== who || x.target !== target); } };
  }
}
