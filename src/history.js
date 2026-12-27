// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// History: what each agent did, day by day, in one SQLite file (<stateDir>/history.db, mode 600),
// using Node's built-in node:sqlite (no dependency). Events: your prompts and the agent's
// replies, commands it ran (tests marked, with pass/fail), files it edited, sub-agents it started,
// API errors, commits in its project, the moments it needed you or finished; plus a snapshot of
// its screen every few minutes. Full-text search (SQLite FTS5) when available, else plain search.
// Retention in days and a size cap. If the file is deleted (or damaged: then it is set aside),
// coord-dash starts a new one and re-reads the transcripts that are still on disk.
// If the file can't be opened or written for a while, only the history waits, nothing else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zoned } from './time.js';
import { git } from './git.js';

export const KINDS = ['prompt', 'reply', 'command', 'test', 'edit', 'agent', 'commit', 'attention', 'error'];

const EV = 'e.id, e.session, e.time, e.day, e.kind, e.title, e.status';

const TEST_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\bnode\s+(?:--\S+\s+)*--test\b|\b(?:pytest|vitest|jest|mocha|phpunit|rspec|ctest|tox|nox)\b|\bplaywright\s+test\b|\b(?:go|cargo|dotnet|mix|swift|deno)\s+test\b|\bmake\s+(?:test|check)\b|\bpython3?\s+-m\s+(?:pytest|unittest)\b|test\/docker-test\.sh/i;
export const isTestCommand = (cmd) => TEST_RE.test(cmd || '');

const firstLine = (s, n = 200) => {
  const l = String(s || '').split('\n').find((x) => x.trim()) || '';
  return l.trim().length > n ? `${l.trim().slice(0, n - 1)}…` : l.trim();
};
const cap = (s, n) => (s && s.length > n ? `${s.slice(0, n)}\n…` : s || null);

// How a test run ended, from the end of its output: a failure can hide behind `… | tail`, which
// succeeds itself. Looks only at summary lines, as the common test runners print them.
const LEAD = String.raw`^[\s=*#ℹ✖×✗|>-]*(?:(?:Tests?|Test Files|Test Suites):?\s+)?`;
const N_FAILED = String.raw`[1-9]\d*\s+(?:failed|failing|failures?|errors?|errored)\b`;
const FAIL_RE = new RegExp([
  `${LEAD}(?:\\d+\\s+[a-z]+\\s*[,;|·]\\s*)*${N_FAILED}`, // "3 failed, 40 passed", "Tests: 5 passed, 1 failed", "2 failing"
  String.raw`^[#ℹ\s]*fail\s+[1-9]`, // node --test
  String.raw`^test result: FAILED`, // cargo
  String.raw`^\s*(?:--- FAIL:|FAIL\b|FAILED\b|Failed!)`, // go, jest, unittest, dotnet
].join('|'), 'm');
export function testFailed(text) {
  return FAIL_RE.test(text || '');
}
const COUNTS_RE = /\b\d+\s+(?:passed|failed|failing|passing|tests? passed|errors?)\b[^\n]*/i;
const DECLINED_RE = /^\s*The user doesn't want to (?:proceed with this tool use|take this action)/;
const BACKGROUND_RE = /^\s*Command (?:is )?running in (?:the )?background/i;

// SQLite errors that concern one record only (it is left out); anything else (disk full, locked,
// damaged, …) is worth trying again.
const errno = (e) => (typeof e?.errcode === 'number' ? e.errcode & 0xff : null);
const badRecord = (e) => [18, 19, 20, 25].includes(errno(e)) || e?.code === 'ERR_INVALID_ARG_TYPE' || e?.code === 'ERR_INVALID_ARG_VALUE'; // too big, constraint, mismatch, range
const damaged = (e) => [11, 26].includes(errno(e)); // corrupt, not a database
const breathe = () => new Promise((r) => setImmediate(r)); // let everything else run

// Load node:sqlite without its "experimental" warning in the log. null if this Node lacks it.
async function sqlite() {
  const orig = process.emitWarning;
  process.emitWarning = (w, ...a) => (/SQLite/i.test(String(w?.message || w)) ? undefined : orig.call(process, w, ...a));
  try {
    return (await import('node:sqlite')).DatabaseSync;
  } catch {
    return null;
  } finally {
    process.emitWarning = orig;
  }
}

const WORK = ['working', 'permission'];
const endPause = (w, t) => {
  if (w.waiting !== null && t > w.waiting) w.pauses.push([w.waiting, t]);
  w.waiting = null;
};

const only = (column, session) => (session === null || session === undefined || session === '' ? ['', []]
  : Array.isArray(session) ? [`${column} IN (${session.map(() => '?').join(', ')})`, session] : [`${column} = ?`, [session]]);

export class History {
  // cfg.history: { enabled, keepDays, maxMB, snapshotMinutes }
  constructor(cfg, { file = path.join(cfg.stateDir, 'history.db'), deny = null } = {}) {
    this.cfg = cfg;
    this.file = file;
    this.deny = deny; // DenyList: file names of protected files are not recorded
    this.db = null;
    this.fts = false;
    this.lastShot = new Map(); // session → { time, text } of the last snapshot
    this.work = new Map(); // session → its current piece of work, see attention()
  }

  // Never throws: without a database the history is just off, and tried again every minute.
  async open() {
    this.DatabaseSync = await sqlite();
    if (!this.DatabaseSync) { console.warn('history: this Node.js has no built-in SQLite (needs 22.13 or newer): history is off'); return this; }
    this.tryOpen();
    return this;
  }

  tryOpen() {
    this.nextTry = Date.now() + 60e3;
    for (let i = 0; i < 2; i++) {
      try {
        this.openFile();
        return true;
      } catch (e) {
        try { this.db?.close(); } catch { /* was not open */ }
        this.db = null;
        if (damaged(e) && i === 0 && this.setAside(e)) continue;
        if (!this.warned) console.warn(`history: ${this.file} can't be opened: ${e.message} (trying again every minute)`);
        this.warned = true;
        return false;
      }
    }
    return false;
  }

  // A damaged database is kept under another name, for whoever wants to rescue something.
  setAside(e) {
    const to = `${this.file}.damaged-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
    try {
      for (const x of ['-wal', '-shm', '']) if (fs.existsSync(this.file + x)) fs.renameSync(this.file + x, to + x);
    } catch { return false; }
    console.warn(`history: the database is damaged (${e.message}); it was set aside as ${path.basename(to)}, starting a new one from the transcripts`);
    return true;
  }

  // For writes: a database that turns out to be damaged is replaced (at most 3 times).
  guard(fn) {
    try {
      return fn();
    } catch (e) {
      if (damaged(e) && (this.replaced = (this.replaced || 0) + 1) <= 3) {
        try { this.db.close(); } catch { /* as good as closed */ }
        this.db = null;
        if (this.setAside(e)) this.tryOpen();
      }
      throw e;
    }
  }

  openFile() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const fresh = !fs.existsSync(this.file) || fs.statSync(this.file).size === 0;
    this.db = new this.DatabaseSync(this.file);
    if (fresh) fs.chmodSync(this.file, 0o600);
    const db = this.db;
    // wait only briefly for another program that locks the file: everything else would wait too
    db.exec('PRAGMA busy_timeout = 250');
    const vacuumMode = db.prepare('PRAGMA auto_vacuum').get().auto_vacuum;
    if (vacuumMode !== 2) {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      // an existing file has to be rebuilt once to give space back; without room for that it stays as it is
      if (!fresh && vacuumMode === 0) try { db.exec('VACUUM'); } catch (e) { console.warn(`history: can’t be made smaller now (${e.message})`); }
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA journal_size_limit = 33554432;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, uid TEXT UNIQUE, session TEXT NOT NULL, time INTEGER NOT NULL, day TEXT NOT NULL,
        kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, status TEXT, ref TEXT);
      CREATE INDEX IF NOT EXISTS events_sdt ON events (session, day, time);
      CREATE INDEX IF NOT EXISTS events_st ON events (session, time, id);
      CREATE INDEX IF NOT EXISTS events_day ON events (day, time);
      CREATE INDEX IF NOT EXISTS events_ref ON events (session, ref);
      CREATE INDEX IF NOT EXISTS events_count ON events (session, kind, day, status);
      CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY, session TEXT NOT NULL, time INTEGER NOT NULL, day TEXT NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS snapshots_sdt ON snapshots (session, day, time);
      CREATE INDEX IF NOT EXISTS snapshots_day ON snapshots (day);
      CREATE TABLE IF NOT EXISTS usage (time INTEGER PRIMARY KEY, five REAL, five_reset INTEGER, week REAL, week_reset INTEGER);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS transcripts (file TEXT PRIMARY KEY, session TEXT NOT NULL, pos INTEGER NOT NULL, ino INTEGER);
    `);
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(title, detail, content='events', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
        CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN INSERT INTO events_fts(rowid, title, detail) VALUES (new.id, new.title, new.detail); END;
        CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN INSERT INTO events_fts(events_fts, rowid, title, detail) VALUES ('delete', old.id, old.title, old.detail); END;
        CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
          INSERT INTO events_fts(events_fts, rowid, title, detail) VALUES ('delete', old.id, old.title, old.detail);
          INSERT INTO events_fts(rowid, title, detail) VALUES (new.id, new.title, new.detail); END;
        CREATE VIRTUAL TABLE IF NOT EXISTS snapshots_fts USING fts5(text, content='snapshots', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
        CREATE TRIGGER IF NOT EXISTS snapshots_ai AFTER INSERT ON snapshots BEGIN INSERT INTO snapshots_fts(rowid, text) VALUES (new.id, new.text); END;
        CREATE TRIGGER IF NOT EXISTS snapshots_ad AFTER DELETE ON snapshots BEGIN INSERT INTO snapshots_fts(snapshots_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
      `);
      this.fts = true;
    } catch (e) {
      if (errno(e) !== 1) throw e; // locked, damaged, …
      this.fts = false; // SQLite without FTS5: plain search
    }
    this.q = {
      add: db.prepare('INSERT OR IGNORE INTO events (uid, session, time, day, kind, title, detail, status, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      byRef: db.prepare("SELECT id, kind FROM events WHERE session = ? AND ref = ? AND ((kind IN ('command', 'test', 'agent') AND status = 'running') OR (kind = 'edit' AND status IS NULL))"),
      result: db.prepare("UPDATE events SET status = ?, detail = NULLIF(COALESCE(detail, '') || ?, '') WHERE id = ?"),
      shot: db.prepare('INSERT INTO snapshots (session, time, day, text) VALUES (?, ?, ?, ?)'),
      position: db.prepare('SELECT session, pos, ino FROM transcripts WHERE file = ?'),
      setPosition: db.prepare('INSERT INTO transcripts (file, session, pos, ino) VALUES (?, ?, ?, ?) ON CONFLICT(file) DO UPDATE SET session = excluded.session, pos = excluded.pos, ino = excluded.ino'),
    };
    const st = fs.statSync(this.file);
    this.identity = { dev: st.dev, ino: st.ino };
    if (fresh) this.meta('positions', 1);
    this.needsPositions = !this.meta('positions'); // made by a version that kept them with the Replies
    this.loadWork();
    this.warned = false;
  }

  get on() {
    if (this.db) {
      let st;
      try { st = fs.statSync(this.file); } catch { /* deleted */ }
      if (!st || st.dev !== this.identity.dev || st.ino !== this.identity.ino) {
        try { this.db.close(); } catch { /* already lost */ }
        this.db = null;
        this.nextTry = 0;
        this.lastShot.clear(); // the new file has no screens yet
      }
    }
    if (!this.db && this.DatabaseSync && Date.now() >= this.nextTry) this.tryOpen();
    return !!this.db && this.cfg.history.enabled;
  }
  dayOf(time) { return zoned(new Date(time), this.cfg.timeZone).date; }

  add(session, { uid = null, time, kind, title, detail = null, status = null, ref = null }) {
    if (!this.on || !time) return false;
    // ids are unique per agent (the same transcript record is stored once, even when read again)
    return this.q.add.run(uid === null ? null : `${session}|${uid}`, session, time, this.dayOf(time), kind, title || kind, cap(detail, 20000), status, ref).changes > 0;
  }

  // ---- how far each transcript was read (kept here, so it always fits what is in the database)
  transcriptPosition(file) { return this.on ? this.q.position.get(file) ?? null : null; }
  transcriptFiles() { return this.db ? this.db.prepare('SELECT file FROM transcripts').all().map((r) => r.file) : []; }

  adoptPositions(offsets) {
    this.transaction(() => {
      for (const [file, o] of Object.entries(offsets)) if (o?.session) this.q.setPosition.run(file, o.session, o.offset || 0, null);
      this.meta('positions', 1);
    });
    this.needsPositions = false;
  }

  transaction(fn) {
    return this.guard(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const r = fn();
        this.db.exec('COMMIT');
        return r;
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch { /* SQLite already did */ }
        throw e;
      }
    });
  }

  // A piece of a transcript: its events and the new position, all or nothing. Throws when it
  // can't be written now; a single event SQLite won't take is left out.
  importTranscript(session, file, events, pos, ino = null) {
    this.transaction(() => {
      for (const e of events) {
        try { this.fromTranscript(session, e); } catch (err) {
          if (!badRecord(err)) throw err;
          console.warn(`history ${session}: one record left out: ${err.message}`);
        }
      }
      this.q.setPosition.run(file, session, pos, ino);
    });
  }

  // ---- from the transcripts (events from src/transcripts.js)
  protectedPath(p) {
    if (!this.deny || !p) return false;
    return !!this.deny.check(path.resolve(String(p)), String(p).split('/').filter(Boolean));
  }

  fromTranscript(session, e) {
    if (!this.on) return;
    if (e.kind === 'prompt') this.add(session, { uid: e.uid, time: e.time, kind: 'prompt', title: firstLine(e.text), detail: e.text });
    else if (e.kind === 'reply') this.add(session, { uid: e.uid, time: e.time, kind: 'reply', title: firstLine(e.text), detail: e.text });
    else if (e.kind === 'error') this.add(session, { uid: e.uid, time: e.time, kind: 'error', title: firstLine(e.text), detail: e.text });
    else if (e.kind === 'tool') {
      const i = e.input || {};
      if (e.name === 'Bash' && typeof i.command === 'string') {
        const test = isTestCommand(i.command);
        this.add(session, {
          uid: e.uid, time: e.time, kind: test ? 'test' : 'command', ref: e.id, status: 'running',
          title: firstLine(i.description || i.command), detail: `$ ${i.command}${i.run_in_background ? '\n(in the background)' : ''}`,
        });
      } else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(e.name)) {
        const p = i.file_path || i.notebook_path || '';
        const shown = this.protectedPath(p) ? 'a protected file' : p.replace(/^\/home\/[^/]+\/|^\/Users\/[^/]+\//, '~/');
        this.add(session, { uid: e.uid, time: e.time, kind: 'edit', title: `${e.name === 'Write' ? 'Wrote' : 'Edited'} ${shown}`, ref: e.id });
      } else if (e.name === 'Task' || e.name === 'Agent') {
        this.add(session, { uid: e.uid, time: e.time, kind: 'agent', ref: e.id, status: 'running', title: `Sub-agent: ${firstLine(i.description || i.prompt || 'started')}`, detail: cap(i.prompt, 4000) });
      }
    } else if (e.kind === 'result') {
      const text = String(e.text || '');
      for (const row of this.q.byRef.all(session, e.id)) {
        const declined = e.isError && DECLINED_RE.test(text); // you said no: it never ran
        const failed = e.isError || (row.kind === 'test' && testFailed(text));
        if (row.kind === 'edit' && !failed) continue; // no badge for an edit that worked
        const counts = row.kind === 'edit' || declined ? null : text.match(COUNTS_RE)?.[0];
        const status = declined ? 'not run' : failed ? 'failed' : BACKGROUND_RE.test(text) ? 'started' : 'ok';
        this.q.result.run(status, counts ? `\n${counts.trim().slice(0, 200)}` : '', row.id);
      }
    }
  }

  // ---- from the status monitor: when an agent needed you, stopped with an error, or finished.
  // A piece of work: { since, pauses: [[from, to]] waiting for your permission, waiting: since when
  // it waits now, unsure: since when its state is unknown, seen: when it was last seen at it }.
  attention(card, prev) {
    if (!this.on && !this.DatabaseSync) return;
    const n = card.name;
    const t = card.since;
    let w = this.work.get(n);
    if (card.state === 'unknown') { // may go on, or be over: decided by what comes next
      if (w) { w.unsure ??= t; this.keepWork(n, t); }
      return;
    }
    if (WORK.includes(card.state)) {
      // a new prompt after its state was unknown: that work was over, and this is new work
      if (w && w.unsure !== null && card.promptAt > w.unsure) { this.endWork(n, w.unsure, 'Stopped working'); w = null; }
      const waited = w && w.waiting !== null;
      if (!w) { w = { since: t, pauses: [], waiting: null, unsure: null, seen: t }; this.work.set(n, w); }
      w.unsure = null;
      w.seen = Math.max(w.seen || 0, t);
      if (card.state === 'permission') w.waiting ??= t; else endPause(w, t);
      this.keepWork(n, t);
      if (card.state === 'permission' && !waited) this.note(n, { time: t, kind: 'attention', title: 'Needed permission', detail: card.permission ? [...(card.permission.context || []), card.permission.question].filter(Boolean).join('\n') : null });
      return;
    }
    const end = w?.unsure ? Math.min(t, Math.max(w.unsure, card.lastRecord || 0)) : t;
    if (w) this.endWork(n, end, card.state === 'idle' ? 'Finished' : 'Stopped working');
    if (card.state === 'question') this.note(n, { time: t, kind: 'attention', title: 'Waited for your answer', detail: card.question });
    else if (card.state === 'error') this.note(n, { time: t, kind: 'attention', title: 'Stopped with an error', detail: card.error });
    else if (card.state === 'missing') this.note(n, { time: t, kind: 'attention', title: 'Session gone' });
  }

  // The end of a piece of work: an entry that also keeps when it began and when it waited.
  endWork(n, t, title) {
    const w = this.work.get(n);
    if (!w) return;
    this.noteWork(n, w, t, title);
    this.work.delete(n);
    this.keepWork(n);
  }

  noteWork(n, w, t, title) {
    const end = Math.max(t, w.since);
    endPause(w, end);
    const min = Math.max(0, Math.round((end - w.since - w.pauses.reduce((ms, [a, b]) => ms + b - a, 0)) / 60e3));
    this.note(n, { uid: `work:${w.since}`, time: end, kind: 'attention', title: `${title} (worked ${min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`})`, ref: `work:${w.since}:${w.pauses.map((x) => x.join('-')).join(',')}` });
  }

  // The first look at a session after coord-dash started. What it was at when coord-dash stopped
  // may have ended meanwhile: with the last thing it wrote, or with the computer.
  resume(card) {
    const n = card.name;
    const w = this.work.get(n);
    if (w) {
      const last = Math.max(w.seen || 0, w.since);
      const boot = this.bootedAt();
      const wrote = card.lastRecord || 0;
      if (boot > last) this.endWork(n, wrote < boot ? Math.max(last, wrote) : last, 'Stopped working');
      else if (card.state === 'permission') w.waiting ??= Math.min(card.since, Math.max(last, wrote));
      else if (!WORK.includes(card.state) && card.state !== 'unknown') this.endWork(n, Math.min(card.since, Math.max(last, wrote)), card.state === 'idle' ? 'Finished' : 'Stopped working');
    }
    if (WORK.includes(card.state) && !this.work.has(n)) this.work.set(n, { since: card.since, pauses: [], waiting: card.state === 'permission' ? card.since : null, unsure: null, seen: card.since });
    const x = this.work.get(n);
    if (!x) return;
    if (card.state === 'working') endPause(x, card.since);
    if (WORK.includes(card.state)) { x.unsure = null; x.seen = card.since; }
    else x.unsure ??= Math.max(x.seen || 0, card.lastRecord || 0) || card.since; // 'unknown'
    this.keepWork(n, card.since);
  }

  // After each look at all sessions. working: the names seen at work just now; all: every session
  // there is a card for. What belongs to none of them any more (closed) ended when last seen.
  lookedAt(working, all, now = Date.now()) {
    this.looked = true;
    for (const n of working) {
      const w = this.work.get(n);
      if (!w) continue;
      w.seen = now;
      if (now - (w.kept || 0) >= 60e3) this.keepWork(n, now);
    }
    for (const [n, w] of [...this.work]) if (!all.has(n)) this.endWork(n, w.unsure ?? w.seen ?? w.since, 'Session gone');
  }

  bootedAt() { return Date.now() - os.uptime() * 1000; }

  // The current pieces of work are kept in the database too, for after a restart. (`work:` alone
  // is what earlier versions know.)
  keepWork(session, now = Date.now()) {
    const w = this.work.get(session);
    if (w) w.kept = now;
    try {
      this.meta(`work:${session}`, w ? w.since : '');
      this.meta(`workinfo:${session}`, w ? JSON.stringify({ since: w.since, pauses: w.pauses, waiting: w.waiting, unsure: w.unsure, seen: w.seen }) : '');
    } catch { /* only matters after a restart */ }
  }

  loadWork() {
    for (const { k, v } of this.db.prepare("SELECT k, v FROM meta WHERE k LIKE 'work:%'").all()) {
      const n = k.slice(5);
      const since = Number(v);
      if (!v || !Number.isFinite(since) || this.work.get(n)?.since === since) continue;
      let x = null;
      try { x = JSON.parse(this.meta(`workinfo:${n}`) || 'null'); } catch { /* without it */ }
      if (x?.since !== since) x = null; // from an earlier version
      const w = { since, pauses: Array.isArray(x?.pauses) ? x.pauses : [], waiting: x?.waiting ?? null, unsure: x?.unsure ?? null, seen: x?.seen ?? null };
      if (!this.looked) { this.work.set(n, w); continue; }
      // the database could only be opened later: what became of that work was missed
      this.noteWork(n, w, w.unsure ?? w.seen ?? since, 'Stopped working');
      this.keepWork(n);
    }
  }

  // An event that is seen only once: if it can't be written now, it is kept for later.
  note(session, ev) {
    if (!this.cfg.history.enabled) return;
    this.waiting = [...(this.waiting || []), [session, ev]].slice(-500);
    this.flush();
  }

  flush() {
    if (!this.waiting?.length || !this.on) return;
    try {
      while (this.waiting.length) {
        const [session, ev] = this.waiting[0];
        try { this.guard(() => this.add(session, ev)); } catch (e) { if (!badRecord(e)) throw e; }
        this.waiting.shift();
      }
    } catch { /* locked or full: with the next one, or the next screen */ }
  }

  // ---- screen snapshots, at most every history.snapshotMinutes, only when the screen changed
  snapshot(session, lines, now = Date.now()) {
    this.flush();
    const every = this.cfg.history.snapshotMinutes;
    if (!this.on || !every) return false;
    const text = lines.join('\n').replace(/\n+$/, '');
    const last = this.lastShot.get(session);
    if (!text.trim() || (last && (now - last.time < every * 60e3 || last.text === text))) return false;
    this.guard(() => this.q.shot.run(session, now, this.dayOf(now), text));
    this.lastShot.set(session, { time: now, text });
    return true;
  }

  // ---- reading
  // session, also below: a name, several (an account that sees only some agents), or null for all
  days(session = null) {
    if (!this.db) return [];
    const [is, args] = only('session', session);
    const where = is && `WHERE ${is}`;
    const ev = this.db.prepare(`SELECT day, count(*) AS n FROM events ${where} GROUP BY day`).all(...args);
    const sh = this.db.prepare(`SELECT day, count(*) AS n FROM snapshots ${where} GROUP BY day`).all(...args);
    const m = new Map();
    for (const r of ev) m.set(r.day, { day: r.day, events: r.n, snapshots: 0 });
    for (const r of sh) m.set(r.day, { ...(m.get(r.day) || { day: r.day, events: 0 }), snapshots: r.n });
    return [...m.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
  }

  // The newest entries of an agent before a point in its history, oldest first (the Chat page).
  tail(session, { kinds, before = null, limit = 60 }) {
    if (!this.db) return [];
    const rows = this.db.prepare(`SELECT id, time, kind, title, detail, status FROM events WHERE session = ? AND kind IN (${kinds.map(() => '?').join(', ')})
      ${before ? 'AND (time < ? OR (time = ? AND id < ?))' : ''} ORDER BY time DESC, id DESC LIMIT ?`).all(session, ...kinds, ...(before ? [before.time, before.time, before.id] : []), limit);
    return rows.reverse().map((r) => ({ ...r }));
  }

  day(session, day) {
    if (!this.db) return { events: [], snapshots: [] };
    const [is, some] = only('session', session);
    const where = is ? `${is} AND day = ?` : 'day = ?';
    const args = [...some, day];
    const events = this.db.prepare(`SELECT id, session, time, kind, title, detail, status, ref FROM events WHERE ${where} ORDER BY time, id`).all(...args).map((r) => ({ ...r }));
    const snapshots = this.db.prepare(`SELECT id, session, time FROM snapshots WHERE ${where} ORDER BY time`).all(...args).map((r) => ({ ...r }));
    return { events, snapshots };
  }

  // ---- for the summary (src/summary.js)
  // All events from `from` up to `to` (ms), oldest first, without their long text.
  between(from, to) {
    if (!this.db) return [];
    return this.db.prepare('SELECT id, session, time, kind, title, status, ref FROM events WHERE day >= ? AND day <= ? AND time >= ? AND time < ? ORDER BY time, id')
      .all(this.dayOf(from), this.dayOf(to), from, to);
  }

  detail(id) { return this.db?.prepare('SELECT detail FROM events WHERE id = ?').get(id)?.detail ?? null; }

  // The pieces of work of the period, also those that began before it or ended after it:
  // Map session → [{ from, to, pauses: [[from, to]] }]. (Kept with the event at the end of each.)
  workBetween(from, to, now = Date.now()) {
    const out = new Map();
    const add = (session, w) => { if (w.from < to && w.to > from) out.set(session, [...(out.get(session) || []), w]); };
    if (!this.db) return out;
    for (const r of this.db.prepare("SELECT session, time, title, ref FROM events WHERE day >= ? AND time >= ? AND kind = 'attention' AND (ref LIKE 'work:%' OR (ref IS NULL AND title LIKE 'Finished (worked %'))").all(this.dayOf(from), from)) {
      if (!r.ref) { // from an earlier version: only how long
        const m = /worked (?:(\d+) h )?(\d+) min/.exec(r.title);
        if (m) add(r.session, { from: r.time - (Number(m[1] || 0) * 60 + Number(m[2])) * 60e3, to: r.time, pauses: [] });
        continue;
      }
      const [, since, pauses] = r.ref.split(':');
      add(r.session, { from: Number(since), to: r.time, pauses: pauses ? pauses.split(',').map((x) => x.split('-').map(Number)) : [] });
    }
    for (const [session, w] of this.work) { // still at it
      add(session, { from: w.since, to: w.unsure ?? now, pauses: [...w.pauses, ...(w.waiting !== null ? [[w.waiting, w.unsure ?? now]] : [])] });
    }
    return out;
  }

  // The plan's allowance used (windows of src/usage.js), kept when it changed.
  usageSample(windows, now = Date.now()) {
    if (!this.on) return false;
    const w = (id) => windows.find((x) => x.id === id && x.used !== null) || { used: null, resetsAt: null };
    const [five, week] = [w('five_hour'), w('seven_day')];
    const key = `${five.used} ${five.resetsAt} ${week.used} ${week.resetsAt}`;
    if ((five.used === null && week.used === null) || key === this.lastUsage) return false;
    this.guard(() => this.db.prepare('INSERT OR REPLACE INTO usage (time, five, five_reset, week, week_reset) VALUES (?, ?, ?, ?, ?)').run(now, five.used, five.resetsAt, week.used, week.resetsAt));
    this.lastUsage = key;
    return true;
  }

  // The weekly allowance over a period: { start, end, used, reset } in %, or null if not known.
  // end is null when a new week has begun and no answer since then told how much of it is used.
  usageBetween(from, to) {
    if (!this.db) return null;
    const cols = 'SELECT week, week_reset AS ends FROM usage WHERE week IS NOT NULL AND';
    const rows = this.db.prepare(`${cols} time > ? AND time < ? ORDER BY time`).all(from, to);
    const first = this.db.prepare(`${cols} time <= ? ORDER BY time DESC LIMIT 1`).get(from) || rows[0];
    if (!first) return null;
    const HOUR = 3600e3; // the same week, even if its end is given a little differently
    let used = 0; // summed up, so that a new week in between counts too
    let reset = false;
    let week = first; // the current week, with the most seen of it
    const over = (t) => week.ends !== null && week.ends <= t;
    const start = over(from) ? 0 : first.week;
    for (const r of rows) {
      const known = r.ends !== null && week.ends !== null;
      if (known && r.ends < week.ends - HOUR) continue; // old numbers
      if (known && r.ends > week.ends + HOUR) {
        if (!over(from)) reset = true;
        used += r.week;
        week = r;
      } else if (r.week > week.week) { // less than before in the same week: numbers of an older answer
        used += r.week - week.week;
        week = { week: r.week, ends: r.ends ?? week.ends };
      }
    }
    if (over(to)) return { start, end: null, used, reset: reset || !over(from) };
    return { start, end: week.week, used, reset };
  }

  snapshotText(id) {
    const r = this.db?.prepare('SELECT session, time, text FROM snapshots WHERE id = ?').get(id);
    return r ? { ...r } : null;
  }

  // ---- for questions (src/ask.js)
  // Entries with any of the words, the best matches first. Days from–to and session: optional.
  find({ words, limit = 80, ...scope }) {
    if (!this.db || !words.length) return [];
    const [where, args] = this.scope(scope);
    if (!this.fts) {
      const has = "(e.title || ' ' || COALESCE(e.detail, '')) LIKE ? ESCAPE '\\'";
      const likes = words.map((w) => `%${w.replace(/[\\%_]/g, '\\$&')}%`);
      return this.db.prepare(`SELECT ${EV}, ${words.map(() => `(${has})`).join(' + ')} AS score FROM events e WHERE (${words.map(() => has).join(' OR ')})${where} ORDER BY score DESC, e.time DESC LIMIT ?`)
        .all(...likes, ...likes, ...args, limit);
    }
    const match = words.map((w) => `"${w.replace(/["\0]/g, ' ')}"${w.length > 3 ? '*' : ''}`).join(' OR ');
    return this.db.prepare(`SELECT ${EV} FROM events_fts JOIN events e ON e.id = events_fts.rowid WHERE events_fts MATCH ?${where} ORDER BY bm25(events_fts, 2.0, 1.0), e.time DESC LIMIT ?`)
      .all(match, ...args, limit);
  }

  // In how many entries a word is, counted up to `max` (quick, however large the history is).
  // null without full-text search, where every count would read everything.
  rarity(word, max) {
    if (!this.db || !this.fts) return null;
    return this.db.prepare('SELECT count(*) AS n FROM (SELECT 1 FROM events_fts WHERE events_fts MATCH ? LIMIT ?)').get(`"${word.replace(/["\0]/g, ' ')}"${word.length > 3 ? '*' : ''}`, max).n;
  }

  // The newest entries of these kinds.
  recent({ kinds = KINDS, limit = 80, ...scope }) {
    if (!this.db) return [];
    const [where, args] = this.scope(scope);
    return this.db.prepare(`SELECT ${EV} FROM events e WHERE e.kind IN (${kinds.map(() => '?').join(', ')})${where} ORDER BY e.day DESC, e.time DESC, e.id DESC LIMIT ?`).all(...kinds, ...args, limit);
  }

  countKinds(scope) {
    if (!this.db) return [];
    const [where, args] = this.scope(scope);
    return this.db.prepare(`SELECT e.session, e.kind, count(*) AS n, sum(e.status LIKE 'failed%') AS failed FROM events e WHERE 1${where} GROUP BY e.session, e.kind ORDER BY e.session, n DESC, e.kind`).all(...args);
  }

  // Of one agent, from day to day, and in these days from one moment (ms) up to another.
  scope({ session, from, to, since, until }) {
    const parts = [['e.session = ?', session], ['e.day >= ?', from], ['e.day <= ?', to], ['e.time >= ?', since], ['e.time < ?', until]].filter(([, v]) => v);
    return [parts.map(([sql]) => ` AND ${sql}`).join(''), parts.map(([, v]) => v)];
  }

  // The last entry of this kind before entry e of the same agent, at most `within` ms older.
  before(e, kind, within) {
    return this.db?.prepare('SELECT title, detail FROM events WHERE session = ? AND day >= ? AND day <= ? AND time >= ? AND time <= ? AND id <> ? AND kind = ? ORDER BY time DESC, id DESC LIMIT 1')
      .get(e.session, this.dayOf(e.time - within), e.day, e.time - within, e.time, e.id, kind) ?? null;
  }

  oldestDay() { return this.db?.prepare('SELECT min(day) AS d FROM events').get().d ?? null; }

  sessionNames() { return this.db ? this.db.prepare('SELECT DISTINCT session FROM events ORDER BY session').all().map((r) => r.session) : []; }

  // Search all days (newest first): words must all appear (any order), not case-sensitive;
  // the beginning of a word is enough ("deploy" finds "deployment").
  search(q, session = null, limit = 200) {
    if (!this.db) return { hits: [], fts: false };
    const words = q.replace(/\0/g, ' ').split(/\s+/).map((w) => w.trim()).filter(Boolean).slice(0, 8);
    if (!words.length) return { hits: [], fts: this.fts };
    const [is, sa] = only('e.session', session);
    const s = is && ` AND ${is}`;
    let ev;
    let sh;
    if (this.fts) {
      const match = words.map((w) => `"${w.replace(/"/g, '""')}"*`).join(' ');
      ev = this.db.prepare(`SELECT e.id, e.session, e.time, e.day, e.kind, e.title, snippet(events_fts, 1, '[', ']', '…', 12) AS snip
        FROM events_fts JOIN events e ON e.id = events_fts.rowid WHERE events_fts MATCH ?${s} ORDER BY e.time DESC LIMIT ?`).all(match, ...sa, limit);
      sh = this.db.prepare(`SELECT e.id, e.session, e.time, e.day, snippet(snapshots_fts, 0, '[', ']', '…', 12) AS snip
        FROM snapshots_fts JOIN snapshots e ON e.id = snapshots_fts.rowid WHERE snapshots_fts MATCH ?${s} ORDER BY e.time DESC LIMIT ?`).all(match, ...sa, limit);
    } else {
      const like = words.map(() => "(e.title || ' ' || COALESCE(e.detail, '')) LIKE ? ESCAPE '\\'").join(' AND ');
      const likes = words.map((w) => `%${w.replace(/[\\%_]/g, '\\$&')}%`);
      ev = this.db.prepare(`SELECT e.id, e.session, e.time, e.day, e.kind, e.title, NULL AS snip FROM events e WHERE ${like}${s} ORDER BY e.time DESC LIMIT ?`).all(...likes, ...sa, limit);
      sh = this.db.prepare(`SELECT e.id, e.session, e.time, e.day, NULL AS snip FROM snapshots e WHERE ${words.map(() => "e.text LIKE ? ESCAPE '\\'").join(' AND ')}${s} ORDER BY e.time DESC LIMIT ?`).all(...likes, ...sa, limit);
    }
    const hits = [...ev.map((r) => ({ ...r, type: 'event' })), ...sh.map((r) => ({ ...r, type: 'snapshot', kind: 'screen', title: 'Screen' }))]
      .sort((a, b) => b.time - a.time).slice(0, limit);
    return { hits, fts: this.fts };
  }

  stats() {
    if (!this.db) return { on: false };
    const one = (sql) => this.db.prepare(sql).get();
    const size = one('PRAGMA page_count').page_count * one('PRAGMA page_size').page_size;
    return {
      on: this.on, fts: this.fts, bytes: size,
      events: one('SELECT count(*) AS n FROM events').n, snapshots: one('SELECT count(*) AS n FROM snapshots').n,
      oldest: one('SELECT min(day) AS d FROM (SELECT day FROM events UNION ALL SELECT day FROM snapshots)').d,
    };
  }

  // Delete days past history.keepDays, then, above history.maxMB, the oldest days (screens
  // first) until a tenth is free again. Today is never deleted. In small steps with pauses, so
  // nothing else has to wait; the search index is compacted once at the end.
  async maintain(now = Date.now()) {
    if (!this.db || this.maintaining) return 0;
    this.maintaining = true;
    const db = this.db;
    const open = () => this.db === db; // closed or replaced meanwhile: stop
    try {
      const { keepDays, maxMB } = this.cfg.history;
      const today = this.dayOf(now);
      let removed = 0;
      const drop = async (table, where, arg) => {
        const q = db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE day ${where} ? AND day < ? LIMIT 50)`);
        for (let n = 1; n && open(); await breathe()) removed += (n = q.run(arg, today).changes);
      };
      const vacuum = async () => {
        if (!open()) return;
        if (db.prepare('PRAGMA auto_vacuum').get().auto_vacuum !== 2) return;
        let free = db.prepare('PRAGMA freelist_count').get().freelist_count;
        while (open() && free > 0) {
          db.exec('PRAGMA incremental_vacuum(500)');
          const next = db.prepare('PRAGMA freelist_count').get().freelist_count;
          if (next >= free) break;
          free = next;
          await breathe();
        }
      };
      // the search index keeps deleted entries until its parts are merged
      const compact = async () => {
        if (this.fts) {
          for (const t of ['events_fts', 'snapshots_fts']) {
            const total = () => db.prepare('SELECT total_changes() AS n').get().n;
            for (let pages = -64, n = 2; n >= 2 && open(); pages = 64) {
              const before = total();
              db.prepare(`INSERT INTO ${t}(${t}, rank) VALUES ('merge', ?)`).run(pages);
              n = total() - before;
              await breathe();
            }
          }
        }
        await vacuum();
      };
      if (keepDays > 0) {
        const cut = this.dayOf(now - keepDays * 86400e3);
        await drop('events', '<=', cut);
        await drop('snapshots', '<=', cut);
        if (open()) db.prepare('DELETE FROM usage WHERE time < ?').run(now - keepDays * 86400e3);
        if (removed) await compact();
      }
      const size = () => db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
      const limit = maxMB * 1024 * 1024;
      // text of one day in bytes; how much of the file that takes (table and index) is guessed
      // high the first time, so not too much is deleted, and then measured
      let factor = 3;
      const text = { snapshots: 'octet_length(text)', events: "octet_length(title) + COALESCE(octet_length(detail), 0) + 200" };
      for (let round = 0; maxMB > 0 && round < 10 && open() && size() > limit; round++) {
        await vacuum();
        const full = size();
        let excess = full - limit * 0.9;
        let gone = 0;
        const before = removed;
        for (const table of ['snapshots', 'events']) {
          while (excess > 0 && open()) {
            const day = db.prepare(`SELECT min(day) AS d FROM ${table} WHERE day < ?`).get(today).d;
            if (!day) break;
            const bytes = db.prepare(`SELECT sum(${text[table]}) AS n FROM ${table} WHERE day = ?`).get(day).n || 0;
            gone += bytes;
            excess -= factor * bytes;
            await drop(table, '=', day);
          }
        }
        if (removed === before) break;
        await compact();
        if (gone) factor = Math.min(4, Math.max(1, (full - size()) / gone));
      }
      if (removed && open()) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      return removed;
    } finally {
      this.maintaining = false;
    }
  }

  meta(k, v) {
    if (!this.db) return null;
    if (v === undefined) return this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k)?.v ?? null;
    this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
    return v;
  }

  // Commits of every project folder that were not there at the last look (the first time: of the
  // last 30 days). Remembers the newest commit of each branch, so commits you pulled, which may
  // be older than the last look, are found too. If git fails, the next look tries again.
  async importCommits(files, changes, now = Date.now()) {
    if (!this.on) return 0;
    let n = 0;
    const done = new Set(); // two agents in one folder: its commits once, under the first of them
    const { keepDays } = this.cfg.history;
    for (const r of await files.roots()) {
      if (r.problem || r.kind !== 'project' || done.has(r.path)) continue; // worktrees share the project's history
      done.add(r.path);
      let root;
      try { root = await changes.repo(r.id); } catch { continue; } // not a git project
      const key = `tips:${r.id}`;
      try {
        const log = (...args) => git(root.path, ['log', '--branches', ...args], { timeout: 15000 });
        const tips = [...new Set((await log('--no-walk', '--format=%H')).split('\n').filter(Boolean))];
        const seen = (this.meta(key) || '').split(' ').filter((x) => /^[0-9a-f]{40,64}$/.test(x));
        if (seen.length && seen.length === tips.length && tips.every((t) => seen.includes(t))) continue; // nothing new
        const fmt = ['-n', '500', '--format=%x1e%H%x1f%h%x1f%an%x1f%ct%x1f%s', '--name-only'];
        const since = (days) => [`--since=@${Math.floor((now - days * 86400e3) / 1000)}`];
        const commits = (...args) => git(root.path, ['log', ...tips, ...args], { timeout: 15000 });
        let range = null;
        let out = null;
        if (seen.length) {
          // (fails when an old tip is gone after a rebase and clean-up: then by date)
          try { range = [...(keepDays > 0 ? since(keepDays) : []), '--not', ...seen]; out = await commits(...fmt, ...range); } catch (e) { if (!/bad object|bad revision|unknown revision/i.test(e.message)) throw e; }
        }
        if (out === null) { range = since(30); out = await commits(...fmt, ...range); }
        for (let skip = 0; ; skip += 500) {
          const records = out.split('\x1e').filter((x) => x.trim());
          this.transaction(() => {
            for (const rec of records) {
              const [head, ...rest] = rec.split('\n');
              const [sha, short, author, at, subject] = head.split('\x1f');
              const all = rest.map((l) => l.trim()).filter(Boolean);
              const shown = all.filter((p) => !changes.hidden(root, p));
              const hidden = all.length - shown.length;
              const list = shown.slice(0, 50).join('\n') + (shown.length > 50 ? `\n… ${shown.length - 50} more` : '') + (hidden ? `\n(${hidden} protected file${hidden === 1 ? '' : 's'} not listed)` : '');
              if (this.add(r.session, { uid: `git:${sha}`, time: Number(at) * 1000, kind: 'commit', title: subject, detail: `${short} by ${author}\n${list}`.trim(), ref: sha })) n++;
            }
          });
          if (records.length < 500) break;
          out = await commits(...fmt, `--skip=${skip + 500}`, ...range);
        }
        this.meta(key, tips.slice(0, 500).join(' '));
        this.gitWarned?.delete(r.id);
      } catch (e) {
        this.gitWarned ??= new Set();
        if (!this.gitWarned.has(r.id)) console.warn(`history: commits of ${r.id}: ${e.message}`);
        this.gitWarned.add(r.id);
      }
    }
    return n;
  }

  close() {
    this.db?.close();
    this.db = null;
    this.nextTry = Infinity; // closed on purpose
  }
}
