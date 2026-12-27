// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Accounts besides the main one, and what each may do. Only the main account (whoever set up
// coord-dash; its password is in config.json) manages them. Kept in <stateDir>/accounts.json
// (mode 600), passwords only as scrypt hashes. src/gate.js decides with this on every request.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE } from './config.js';
import { checkPassword } from './http.js';

export const OWNER = 'owner';
export const MIN_PASSWORD = 12;
const FIRST_DAYS = 7; // how long a first password is good for
const MAX_ACCOUNTS = 50;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]{1,39}$/u;
const MAIN_NAMES = new Set(['', 'admin', 'coord-dash', 'owner']); // the main account, on the login page
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const fold = (s) => String(s).normalize('NFKC').trim().toLowerCase();

const YES_NO = ['chat', 'start', 'see', 'write', 'history', 'files', 'develop', 'settings'];
export const NONE = Object.freeze({ ...Object.fromEntries(YES_NO.map((k) => [k, false])), models: [], programs: [], agents: [] });
export const PRESETS = {
  chat: { ...NONE, chat: true, models: 'all' },
  full: { ...Object.fromEntries(YES_NO.map((k) => [k, true])), models: 'all', programs: ['claude', 'codex'], agents: 'all' },
};

// Exactly the known rights, or an error: nothing unknown is ever stored or taken for a yes.
export function checkRights(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw fail('Choose what this account may do.');
  for (const k of Object.keys(v)) if (!Object.hasOwn(NONE, k)) throw fail(`There is no such right: ${String(k).slice(0, 40)}.`);
  const out = {};
  for (const k of YES_NO) {
    if (v[k] !== undefined && typeof v[k] !== 'boolean') throw fail(`${k}: yes or no.`);
    out[k] = v[k] === true;
  }
  const list = (k, ok, what) => {
    const x = v[k] ?? [];
    if (x === 'all') return 'all';
    if (!Array.isArray(x) || x.length > 200 || !x.every((n) => typeof n === 'string' && ok(n))) throw fail(`Choose ${what} from the list.`);
    return [...new Set(x)];
  };
  out.models = list('models', (n) => n.length > 0 && n.length <= 300 && !/[\x00-\x1f]/.test(n), 'the local models');
  out.agents = list('agents', (n) => NAME_RE.test(n), 'the agents');
  out.programs = list('programs', (n) => ['claude', 'codex'].includes(n), 'Claude Code or Codex');
  if (out.programs === 'all') out.programs = ['claude', 'codex'];
  if (out.write) out.see = true; // nobody types blind
  if (out.start && !out.programs.length) throw fail('New chats with Claude or Codex: choose at least one of the two.');
  return out;
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await new Promise((ok, no) => crypto.scrypt(password, salt, 32, (e, k) => (e ? no(e) : ok(k))));
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
const NOBODY = `scrypt$${crypto.randomBytes(16).toString('base64')}$${crypto.randomBytes(32).toString('base64')}`; // checked for unknown names, so that they take as long

// Easy to read out and to type: no 0/o, 1/l/i. 20 characters of 31 are about 99 bits.
function firstPassword() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: 4 }, () => Array.from({ length: 5 }, () => abc[crypto.randomInt(abc.length)]).join('')).join('-');
}

// What one person may do. Everything asks these few functions; a missing answer is a no.
export class Person {
  constructor(account = null) {
    this.owner = !account;
    this.id = account?.id || OWNER;
    this.name = account?.name || 'Admin';
    this.rights = account ? account.rights : PRESETS.full;
    this.own = new Set(account?.sessions || []); // chats with Claude or Codex this person began
    this.places = new Set(account?.places || []); // environments this person made
    this.change = !!account?.change; // must choose a password first
    this.maxMB = account?.maxMB ?? 0;
  }
  may(right) { return this.owner || this.rights[right] === true; }
  get all() { return this.owner || this.rights.agents === 'all'; } // not limited to some agents
  listed(name) { return this.all || (Array.isArray(this.rights.agents) && this.rights.agents.includes(name)); }
  mine(name) { return this.may('start') && this.own.has(name); }
  sees(name) { return typeof name === 'string' && ((this.may('see') && this.listed(name)) || this.mine(name)); }
  writes(name) { return typeof name === 'string' && ((this.may('write') && this.listed(name)) || this.mine(name)); }
  reads(name) { return typeof name === 'string' && this.may('history') && (this.listed(name) || this.mine(name)); } // history and logs
  opens(root) { return typeof root === 'string' && this.may('files') && (this.listed(root.replace(/\.wt\d{1,3}$/, '')) || this.mine(root.replace(/\.wt\d{1,3}$/, ''))); }
  model(id) { return this.may('chat') && (this.owner || this.rights.models === 'all' || this.rights.models.includes(id)); }
  program(id) { return this.may('start') && (this.owner || this.rights.programs.includes(id)); }
  // For the pages: what to show. (What is allowed is decided on the server.)
  view() {
    const { models, ...rights } = this.rights;
    return { id: this.id, name: this.name, owner: this.owner, ...(this.change ? { change: true } : {}), rights: { ...rights, all: this.all } };
  }
}

export class Accounts {
  // onChange(id): rights, password or the account itself changed: its open connections must end
  constructor(cfg, { now = Date.now, onChange = () => {} } = {}) {
    Object.assign(this, { cfg, now, onChange, file: path.join(cfg.stateDir, 'accounts.json'), items: [] });
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    try {
      const v = JSON.parse(raw);
      if (v?.version !== 1 || !Array.isArray(v.accounts)) throw new Error('unknown form');
      this.items = v.accounts.map((a) => {
        if (!UUID.test(a.id) || !NAME.test(a.name) || !/^scrypt\$[\w+/=]+\$[\w+/=]+$/.test(a.hash)) throw new Error('an account is damaged');
        return { id: a.id, name: a.name, hash: a.hash, rights: checkRights(a.rights), blocked: a.blocked !== false, change: a.change !== false, until: Number(a.until) || 0, maxMB: Number.isInteger(a.maxMB) ? a.maxMB : 500,
          created: Number(a.created) || 0, seen: Number(a.seen) || 0, sessions: (a.sessions || []).filter((s) => NAME_RE.test(s)), places: (a.places || []).filter((s) => typeof s === 'string') };
      });
      if (new Set(this.items.map((a) => a.id)).size !== this.items.length || new Set(this.items.map((a) => fold(a.name))).size !== this.items.length) throw new Error('an account is there twice');
    } catch (e) { // nobody but the main account gets in, and the file is kept as it is
      this.items = [];
      const to = `${this.file}.damaged-${this.now()}`;
      fs.renameSync(this.file, to);
      console.warn(`accounts: ${this.file} can't be used (${e.message}). Only the main account works. The file was kept as ${to}`);
    }
  }

  save(items = this.items) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, `${JSON.stringify({ version: 1, accounts: items }, null, 1)}\n`, { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    this.items = items;
  }
  change(id, values) { this.save(this.items.map((a) => (a.id === id ? { ...a, ...values } : a))); }
  get(id) {
    const a = this.items.find((x) => x.id === id);
    if (!a) throw fail('This account does not exist any more.', 404);
    return a;
  }

  // → Person, or null if there is no such account or it is blocked
  person(id) {
    if (id === OWNER) return new Person();
    const a = this.items.find((x) => x.id === id);
    return a && !a.blocked && !this.expired(a) ? new Person(a) : null;
  }
  expired(a) { return a.change && a.until < this.now(); } // a first password that was never replaced

  // Which account a name stands for, as something to count attempts by
  target(name) { return MAIN_NAMES.has(fold(name)) ? OWNER : this.items.find((a) => fold(a.name) === fold(name))?.id || 'nobody'; }

  // → the id of the account, or null. Always takes as long, whether the name exists or not.
  async login(name, password) {
    if (typeof password !== 'string' || !password || password.length > 1000 || typeof name !== 'string' || name.length > 200) return null;
    if (MAIN_NAMES.has(fold(name))) return (await checkPassword(this.cfg.passwordHash, password)) ? OWNER : null;
    const a = this.items.find((x) => fold(x.name) === fold(name));
    const ok = await checkPassword(a?.hash || NOBODY, password);
    if (!a || !ok) return null;
    const now = this.items.find((x) => x.id === a.id); // it may have changed while the password was checked
    if (!now || now.hash !== a.hash || now.blocked || this.expired(now)) return null;
    this.change(a.id, { seen: this.now() });
    return a.id;
  }

  list() {
    return this.items.map(({ hash, sessions, places, ...a }) => ({ ...a, expired: this.expired(a) })).sort((a, b) => a.name.localeCompare(b.name));
  }

  checkName(name, id = null) {
    if (typeof name !== 'string' || !NAME.test(name.normalize('NFC').trim())) throw fail('A name has 2 to 40 letters or digits; spaces, dots and hyphens are fine too.');
    const n = name.normalize('NFC').trim();
    if (MAIN_NAMES.has(fold(n))) throw fail('This name stands for the main account. Choose another one.');
    if (this.items.some((a) => a.id !== id && fold(a.name) === fold(n))) throw fail('There is already an account with this name.', 409);
    return n;
  }
  checkSpace(mb) {
    if (!Number.isInteger(mb) || mb < 10 || mb > 100000) throw fail('Storage: a whole number from 10 to 100,000 MB.');
    return mb;
  }

  async create({ name, rights, maxMB = 500 }) {
    if (this.items.length >= MAX_ACCOUNTS) throw fail(`At most ${MAX_ACCOUNTS} accounts.`, 409);
    const checked = { name: this.checkName(name), rights: checkRights(rights), maxMB: this.checkSpace(maxMB) };
    const password = firstPassword();
    const hash = await hashPassword(password);
    this.checkName(name); // two at the same time
    const id = crypto.randomUUID();
    if (this.items.length >= MAX_ACCOUNTS) throw fail(`At most ${MAX_ACCOUNTS} accounts.`, 409);
    this.save([...this.items, { id, ...checked, hash, blocked: false, change: true, until: this.now() + FIRST_DAYS * 86400e3, created: this.now(), seen: 0, sessions: [], places: [] }]);
    return { id, password };
  }

  update({ id, name, rights, maxMB, blocked }) {
    const a = this.get(id);
    const v = {};
    if (name !== undefined) v.name = this.checkName(name, id);
    if (rights !== undefined) v.rights = checkRights(rights);
    if (maxMB !== undefined) v.maxMB = this.checkSpace(maxMB);
    if (blocked !== undefined) { if (typeof blocked !== 'boolean') throw fail('blocked: yes or no.'); v.blocked = blocked; }
    this.change(a.id, v);
    this.onChange(a.id, { logout: v.blocked === true });
  }

  // A new first password: the old one and all logins end at once
  async reset(id) {
    this.get(id);
    const password = firstPassword();
    const hash = await hashPassword(password);
    this.get(id);
    this.change(id, { hash, change: true, until: this.now() + FIRST_DAYS * 86400e3 });
    this.onChange(id, { logout: true });
    return password;
  }

  // The person's own choice. The caller has limited how often this may be tried.
  async choose(id, old, next) {
    const a = this.get(id);
    if (typeof next !== 'string' || next.length < MIN_PASSWORD || next.length > 1000) throw fail(`Choose at least ${MIN_PASSWORD} characters.`);
    if (typeof old !== 'string' || old.length > 1000 || !await checkPassword(a.hash, old)) throw fail('The current password is wrong.', 403);
    if (old === next) throw fail('Choose a new password, not the same one.');
    const hash = await hashPassword(next);
    const now = this.get(id);
    if (now.hash !== a.hash || now.blocked) throw fail('The password was changed in the meantime.', 409);
    if (this.expired(now)) throw fail('This first password has expired. Ask for a new one.', 403);
    this.change(id, { hash, change: false, until: 0 });
  }

  // Chats and environments that this person began: they see them, whichever agents are allowed
  began(id, { session = null, place = null }) {
    const a = this.items.find((x) => x.id === id);
    if (!a) return;
    if (session && !a.sessions.includes(session)) this.change(id, { sessions: [...a.sessions, session].slice(-1000) });
    if (place && !a.places.includes(place)) this.change(id, { places: [...a.places, place].slice(-1000) });
  }

  remove(id) {
    const a = this.get(id);
    this.save(this.items.filter((x) => x.id !== id));
    this.onChange(id, { logout: true, gone: true });
    return a.name;
  }
}
