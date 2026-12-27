// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: everything about the runs, in its own SQLite file (<stateDir>/orchestrator.db,
// mode 600). It is separate from the history database on purpose: the history's retention and
// repair never touch a run. Every change of a run's state is one transaction that checks the
// state it starts from, so two clicks, two browser tabs or a repeated event can't do it twice.
// Structured results are kept (summary, findings, check results, the patch), not transcripts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ACTIVE, allowed, FINAL } from './states.js';

// One entry per version of the database; never change an entry that was released, add one.
export const MIGRATIONS = [`
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, project TEXT NOT NULL, source_path TEXT NOT NULL, source_commit TEXT NOT NULL,
    goal TEXT NOT NULL, criteria TEXT NOT NULL, implementer TEXT NOT NULL, reviewer TEXT NOT NULL CHECK (reviewer <> implementer),
    profile TEXT NOT NULL, limits TEXT NOT NULL, snapshot TEXT, state TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
    activity TEXT, job TEXT, resume_state TEXT, reason TEXT, feedback TEXT, candidate INTEGER, repairs INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, since INTEGER NOT NULL, finished INTEGER);
  CREATE TABLE attempts (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), n INTEGER NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL,
    state TEXT NOT NULL, workspace TEXT, started INTEGER NOT NULL, ended INTEGER,
    result TEXT, usage TEXT, limits TEXT, error TEXT, UNIQUE (run, n));
  CREATE TABLE candidates (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), attempt INTEGER NOT NULL UNIQUE REFERENCES attempts(id), n INTEGER NOT NULL,
    tree TEXT NOT NULL, sha256 TEXT NOT NULL, patch BLOB NOT NULL, files TEXT NOT NULL, problems TEXT NOT NULL, warnings TEXT NOT NULL,
    created INTEGER NOT NULL, UNIQUE (run, n));
  CREATE TABLE checks (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), candidate INTEGER REFERENCES candidates(id), round INTEGER NOT NULL,
    check_id TEXT NOT NULL, command TEXT NOT NULL, required INTEGER NOT NULL, status TEXT NOT NULL, exit INTEGER, ms INTEGER NOT NULL,
    tests TEXT, output TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE (run, round, check_id));
  CREATE TABLE validations (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), candidate INTEGER NOT NULL REFERENCES candidates(id), sha256 TEXT NOT NULL,
    ok INTEGER NOT NULL, problems TEXT NOT NULL, warnings TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE verdicts (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), candidate INTEGER NOT NULL REFERENCES candidates(id), attempt INTEGER NOT NULL UNIQUE,
    sha256 TEXT NOT NULL, provider TEXT NOT NULL, verdict TEXT NOT NULL, summary TEXT NOT NULL, findings TEXT NOT NULL, missing TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE decisions (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), candidate INTEGER, sha256 TEXT, who TEXT, decision TEXT NOT NULL, note TEXT, created INTEGER NOT NULL);
  CREATE TABLE events (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), time INTEGER NOT NULL, kind TEXT NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL);
  CREATE INDEX events_run ON events (run, id);
  -- programs that are running now (workers and checks): after a crash, these are looked for and stopped
  CREATE TABLE procs (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), pid INTEGER NOT NULL, spawned_from INTEGER NOT NULL, spawned_to INTEGER NOT NULL, what TEXT NOT NULL);
  CREATE TABLE notices (key TEXT PRIMARY KEY, time INTEGER NOT NULL);
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
`, `
  -- developments (dev.js): a goal that a lead AI works towards in many runs
  CREATE TABLE devs (
    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, title TEXT NOT NULL, project TEXT NOT NULL, source_path TEXT NOT NULL, source_commit TEXT NOT NULL,
    goal TEXT NOT NULL, lead TEXT NOT NULL, options TEXT NOT NULL, profile TEXT NOT NULL, snapshot TEXT NOT NULL, tree TEXT NOT NULL,
    state TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, activity TEXT, reason TEXT, until INTEGER, fails INTEGER NOT NULL DEFAULT 0, notes TEXT,
    created INTEGER NOT NULL, since INTEGER NOT NULL, finished INTEGER);
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY, dev TEXT NOT NULL REFERENCES devs(id), n INTEGER NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL, criteria TEXT NOT NULL,
    worker TEXT NOT NULL, alone INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, run TEXT, tries INTEGER NOT NULL DEFAULT 0, note TEXT, result TEXT,
    told INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, finished INTEGER);
  CREATE INDEX tasks_dev ON tasks (dev, id);
  CREATE TABLE talk (
    id INTEGER PRIMARY KEY, dev TEXT NOT NULL REFERENCES devs(id), time INTEGER NOT NULL, who TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
    data TEXT, seen INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX talk_dev ON talk (dev, id);
  CREATE TABLE steps (
    id INTEGER PRIMARY KEY, dev TEXT NOT NULL REFERENCES devs(id), provider TEXT NOT NULL, why TEXT NOT NULL, state TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER,
    usage TEXT, limits TEXT, error TEXT);
  CREATE INDEX steps_dev ON steps (dev, id);
  -- what you accepted of a development: the exact patch
  CREATE TABLE results (
    id INTEGER PRIMARY KEY, dev TEXT NOT NULL REFERENCES devs(id), n INTEGER NOT NULL, sha256 TEXT NOT NULL, tree TEXT NOT NULL, patch BLOB NOT NULL,
    tasks INTEGER NOT NULL, files INTEGER NOT NULL, who TEXT, created INTEGER NOT NULL, UNIQUE (dev, n));
  ALTER TABLE runs ADD COLUMN dev TEXT REFERENCES devs(id);
  ALTER TABLE runs ADD COLUMN task INTEGER;
  ALTER TABLE runs ADD COLUMN block TEXT; -- why it is blocked: limit | auth | passing | help | result
  ALTER TABLE runs ADD COLUMN until INTEGER; -- a development tries again then
  ALTER TABLE runs ADD COLUMN retries INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX runs_dev ON runs (dev, created);
  -- programs belong to a run or to a development
  CREATE TABLE procs_all (
    id INTEGER PRIMARY KEY, run TEXT NOT NULL, pid INTEGER NOT NULL, spawned_from INTEGER NOT NULL, spawned_to INTEGER NOT NULL, what TEXT NOT NULL);
  INSERT INTO procs_all SELECT id, run, pid, spawned_from, spawned_to, what FROM procs;
  DROP TABLE procs;
  ALTER TABLE procs_all RENAME TO procs;
`, `
  -- a development led by the local model may have its work reviewed by a new session of the same model
  CREATE TABLE runs_all (
    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, project TEXT NOT NULL, source_path TEXT NOT NULL, source_commit TEXT NOT NULL,
    goal TEXT NOT NULL, criteria TEXT NOT NULL, implementer TEXT NOT NULL, reviewer TEXT NOT NULL CHECK (reviewer <> implementer OR (dev IS NOT NULL AND implementer = 'local')),
    profile TEXT NOT NULL, limits TEXT NOT NULL, snapshot TEXT, state TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
    activity TEXT, job TEXT, resume_state TEXT, reason TEXT, feedback TEXT, candidate INTEGER, repairs INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, since INTEGER NOT NULL, finished INTEGER,
    dev TEXT REFERENCES devs(id), task INTEGER,
    block TEXT, -- limit | auth | model | passing | help | result
    until INTEGER, retries INTEGER NOT NULL DEFAULT 0);
  INSERT INTO runs_all SELECT id, key, project, source_path, source_commit, goal, criteria, implementer, reviewer, profile, limits, snapshot, state, paused,
    activity, job, resume_state, reason, feedback, candidate, repairs, created, since, finished, dev, task, block, until, retries FROM runs ORDER BY rowid;
  DROP TABLE runs;
  ALTER TABLE runs_all RENAME TO runs;
  CREATE INDEX runs_dev ON runs (dev, created);
`, `
  -- teams (team.js) and several tasks at once
  CREATE TABLE runs_all (
    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, project TEXT NOT NULL, source_path TEXT NOT NULL, source_commit TEXT NOT NULL,
    goal TEXT NOT NULL, criteria TEXT NOT NULL, implementer TEXT NOT NULL, reviewer TEXT NOT NULL CHECK (reviewer <> implementer OR (dev IS NOT NULL AND (implementer = 'local' OR same = 1))),
    profile TEXT NOT NULL, limits TEXT NOT NULL, snapshot TEXT, state TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
    activity TEXT, job TEXT, resume_state TEXT, reason TEXT, feedback TEXT, candidate INTEGER, repairs INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, since INTEGER NOT NULL, finished INTEGER,
    dev TEXT REFERENCES devs(id), task INTEGER,
    block TEXT, -- limit | auth | model | passing | help | result
    until INTEGER, retries INTEGER NOT NULL DEFAULT 0,
    same INTEGER NOT NULL DEFAULT 0, -- 1: you named the program that wrote it as the reviewer, and there is no other
    who TEXT, -- { work, review }: the worker with its model and effort
    merged TEXT); -- the tree after it was put together with what other tasks had finished meanwhile
  INSERT INTO runs_all SELECT id, key, project, source_path, source_commit, goal, criteria, implementer, reviewer, profile, limits, snapshot, state, paused,
    activity, job, resume_state, reason, feedback, candidate, repairs, created, since, finished, dev, task, block, until, retries, 0, NULL, NULL FROM runs ORDER BY rowid;
  DROP TABLE runs;
  ALTER TABLE runs_all RENAME TO runs;
  CREATE INDEX runs_dev ON runs (dev, created);
  ALTER TABLE tasks ADD COLUMN kind TEXT;
  ALTER TABLE tasks ADD COLUMN needs TEXT; -- numbers of the tasks it builds on; NULL: all before it, unless "alone"
  ALTER TABLE tasks ADD COLUMN wish TEXT; -- { model, label, effort } the lead asked for; not: workers that did not manage it
  ALTER TABLE tasks ADD COLUMN who TEXT; -- who did it, for the page
  ALTER TABLE tasks ADD COLUMN clashes INTEGER NOT NULL DEFAULT 0; -- times it did not fit together with another task
`];

const JSON_COLS = {
  runs: ['profile', 'limits', 'snapshot', 'job', 'who'], attempts: ['result', 'usage', 'limits'], candidates: ['files', 'problems', 'warnings'],
  checks: ['tests'], validations: ['problems', 'warnings'], verdicts: ['findings', 'missing'], decisions: [], events: [], procs: [],
  devs: ['options', 'profile', 'snapshot'], tasks: ['result', 'needs', 'wish', 'who'], talk: ['data'], steps: ['usage', 'limits'], results: [],
};
const decode = (table, row) => {
  if (!row) return null;
  const out = { ...row };
  for (const c of JSON_COLS[table]) if (typeof out[c] === 'string') out[c] = JSON.parse(out[c]);
  return out;
};
// A provider may review its own work only in two cases: the local model, in a development it leads; and
// a program that you named for it in a team without another one (`same`).
// (A review is always a new session, which sees only the project, the task and the change.)
export const ownReview = (run) => !!run.dev && run.implementer === run.reviewer && (run.implementer === 'local' || !!run.same);
const encode = (v) => (v === undefined ? null : v !== null && typeof v === 'object' && !(v instanceof Uint8Array) ? JSON.stringify(v) : typeof v === 'boolean' ? Number(v) : v);

export class StateError extends Error {
  constructor(msg, status = 409) {
    super(msg);
    this.status = status;
  }
}

export class Store {
  constructor(file, { now = Date.now } = {}) {
    this.file = file;
    this.now = now;
  }

  async open() {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || major === 22 && minor < 13) throw new Error('The orchestrator needs Node 22.13 or newer. Please update Node.');
    const orig = process.emitWarning; // no "SQLite is experimental" line in the log
    process.emitWarning = (w, ...a) => (/SQLite/i.test(String(w?.message || w)) ? undefined : orig.call(process, w, ...a));
    let DatabaseSync;
    try { ({ DatabaseSync } = await import('node:sqlite')); } finally { process.emitWarning = orig; }
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.file)) fs.closeSync(fs.openSync(this.file, 'a', 0o600));
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 3000;');
    const v = this.db.prepare('PRAGMA user_version').get().user_version;
    if (v > MIGRATIONS.length) throw new Error('the orchestrator database was written by a newer coord-dash');
    for (let i = v; i < MIGRATIONS.length; i++) this.tx(() => this.db.exec(`${MIGRATIONS[i]}; PRAGMA user_version = ${i + 1};`));
    this.db.exec('PRAGMA foreign_keys = ON'); // not before: a table that is made anew is missing for a moment
    return this;
  }

  close() { this.db?.close(); this.db = null; }

  tx(fn) {
    if (this.inTx) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  insert(table, row) {
    const cols = Object.keys(row);
    const r = this.db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => encode(row[c])));
    return Number(r.lastInsertRowid);
  }

  update(table, id, row) {
    const cols = Object.keys(row);
    if (cols.length) this.db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => encode(row[c])), id);
  }

  procs() { return this.db.prepare('SELECT * FROM procs ORDER BY id').all(); }
  procOver(id) { this.db.prepare('DELETE FROM procs WHERE id = ?').run(id); }

  all(table, run, { columns = '*' } = {}) {
    return this.db.prepare(`SELECT ${columns} FROM ${table} WHERE run = ? ORDER BY id`).all(run).map((r) => decode(table, r));
  }

  // ---- runs
  // The same key (made by the page when the form is opened) gives the same run back: a double
  // click or a repeated request never starts a second one.
  create(row) {
    return this.tx(() => {
      const old = this.db.prepare('SELECT id FROM runs WHERE key = ?').get(row.key);
      if (old) return { run: this.run(old.id), duplicate: true };
      const id = crypto.randomUUID();
      const t = this.now();
      this.insert('runs', { id, state: 'queued', created: t, since: t, ...row });
      this.event(id, 'state', 'user', 'Run created');
      return { run: this.run(id), duplicate: false };
    });
  }

  run(id) { return decode('runs', this.db.prepare('SELECT * FROM runs WHERE id = ?').get(String(id))); }

  // single: without the runs of developments
  runs({ states = null, limit = 100, single = false } = {}) {
    const cond = [states && `state IN (${states.map(() => '?').join(', ')})`, single && 'dev IS NULL'].filter(Boolean);
    const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM runs ${where} ORDER BY created DESC, rowid DESC LIMIT ?`).all(...(states || []), limit).map((r) => decode('runs', r));
  }

  // The only way a state changes. `from`: the state(s) the caller believes the run is in.
  move(id, from, to, who, { event = null, ...set } = {}) {
    return this.tx(() => {
      const run = this.run(id);
      if (!run) throw new StateError('no such run', 404);
      const froms = [].concat(from);
      if (!froms.includes(run.state)) throw new StateError(`the run is "${run.state}" now, not "${froms.join('" or "')}"`);
      if (!allowed(run.state, to, who)) throw new StateError(`a run can't go from "${run.state}" to "${to}" (${who})`);
      const t = this.now();
      this.update('runs', id, { activity: null, job: null, ...(ACTIVE.includes(to) ? { reason: null, resume_state: null, block: null, until: null } : {}), ...set, state: to, since: t, ...(FINAL.includes(to) ? { finished: t, paused: 0 } : {}) });
      this.event(id, 'state', who, event || to);
      return this.run(id);
    });
  }

  set(id, row) { this.update('runs', id, row); }

  event(run, kind, who, text) { return this.insert('events', { run, time: this.now(), kind, who, text: String(text).slice(0, 2000) }); }

  // ---- candidates: the exact patch, found by its hash
  candidate(id) { return id ? decode('candidates', this.db.prepare('SELECT * FROM candidates WHERE id = ?').get(id)) : null; }

  // Everything that must be true of the current patch before a person may accept it. null = fine.
  notAcceptable(run) {
    const c = this.candidate(run.candidate);
    if (!c) return 'there is no patch';
    if (crypto.createHash('sha256').update(c.patch).digest('hex') !== c.sha256) return 'the stored patch does not match its hash';
    const v = this.all('validations', run.id).filter((x) => x.candidate === c.id).at(-1);
    if (!v || !v.ok || v.sha256 !== c.sha256) return 'the required checks have not passed for this exact patch';
    const r = this.all('verdicts', run.id).filter((x) => x.candidate === c.id).at(-1);
    if (!r || r.verdict !== 'approve' || r.sha256 !== c.sha256) return 'the reviewer has not approved this exact patch';
    if (r.provider === run.implementer && !ownReview(run)) return 'the review comes from the provider that wrote the patch';
    return null;
  }

  // ---- developments
  dev(id) { return decode('devs', this.db.prepare('SELECT * FROM devs WHERE id = ?').get(String(id))); }
  devs(states = null) {
    return this.db.prepare(`SELECT * FROM devs ${states ? `WHERE state IN (${states.map(() => '?').join(', ')})` : ''} ORDER BY created DESC, rowid DESC LIMIT 200`).all(...(states || [])).map((r) => decode('devs', r));
  }
  ofDev(table, dev, { last = -1, columns = '*' } = {}) { // the newest `last`, oldest first
    return this.db.prepare(`SELECT * FROM (SELECT ${columns} FROM ${table} WHERE dev = ? ORDER BY id DESC LIMIT ?) ORDER BY id`).all(dev, last).map((r) => decode(table, r));
  }
  // Asked every second, so without reading everything a long development has collected.
  currents(dev) { return this.db.prepare(`SELECT * FROM runs WHERE dev = ? AND state NOT IN (${FINAL.map(() => '?').join(', ')}) ORDER BY created, rowid`).all(dev, ...FINAL).map((r) => decode('runs', r)); }
  // The run whose checked result is exactly this tree, or null. (The first one: another may have changed nothing more.)
  collected(dev, tree) { return decode('runs', this.db.prepare("SELECT r.* FROM runs r JOIN candidates c ON c.id = r.candidate WHERE r.dev = ? AND r.state = 'collected' AND coalesce(r.merged, c.tree) = ? ORDER BY r.finished, r.rowid LIMIT 1").get(dev, tree)); }
  unread(dev) { return this.db.prepare("SELECT * FROM talk WHERE dev = ? AND who = 'user' AND seen = 0 ORDER BY id").all(dev).map((r) => decode('talk', r)); }
  openTasks(dev) { // still to do, under way, or not reported to the lead yet
    return this.db.prepare("SELECT * FROM tasks WHERE dev = ? AND (state IN ('todo', 'doing') OR (state IN ('failed', 'dropped') AND told = 0)) ORDER BY id").all(dev).map((r) => decode('tasks', r));
  }
  count(table, dev) { return this.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE dev = ?`).get(dev).n; }
  runsOf(dev) { return this.db.prepare('SELECT * FROM runs WHERE dev = ? ORDER BY created, rowid').all(dev).map((r) => decode('runs', r)); }
  // steps of Claude Code and Codex for a development since `from`
  stepsSince(dev, from) {
    return this.db.prepare("SELECT (SELECT count(*) FROM steps WHERE dev = ? AND provider <> 'local' AND started >= ?) + (SELECT count(*) FROM attempts a JOIN runs r ON r.id = a.run WHERE r.dev = ? AND a.provider <> 'local' AND a.started >= ?) AS n").get(dev, from, dev, from).n;
  }

  // ---- small things
  meta(key) { return this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null; }
  setMeta(key, value) { this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value); }
  // true the first time only: a notification goes out once, also across restarts
  firstTime(key) { return this.db.prepare('INSERT OR IGNORE INTO notices (key, time) VALUES (?, ?)').run(key, this.now()).changes === 1; }
}
