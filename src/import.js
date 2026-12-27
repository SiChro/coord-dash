// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Copies what is in Claude Code's transcripts into the Replies files and the history, each record
// once, and without losing any: also the end of a conversation you just left, and what was
// written while coord-dash was not running. Used by the status monitor (src/monitor.js).
//
// For every transcript, the Replies and the history each remember up to which byte they have it
// (Replies: replies/.offsets.json; history: in history.db itself, so a new database starts from
// the beginning). A position only moves on once everything before it is written. If one of the
// two can't write (disk full, database locked), it pauses and tries again from the same place,
// while the other one goes on. Records seen before under another file name (a resumed, copied or
// moved conversation) are recognised by their id.
//
// Work is done in small pieces with a time budget, so the live views never wait for it.
import fs from 'node:fs';
import path from 'node:path';
import { readRecords, TranscriptSummary } from './transcripts.js';
import { CodexSummary } from './codex-transcripts.js';
import { projectDirName } from './claude.js';
import { mark } from './logstore.js';
import { zoned } from './time.js';

const IDS = '.ids'; // per session: ids of the records in its Replies
const SCAN_MS = 60e3; // how often all known transcripts are checked for growth
const TRANSCRIPT_RE = /^[0-9a-f-]{8,64}\.jsonl$/i; // a conversation (not a sub-agent's file)
const summaryOf = (file) => path.basename(file).startsWith('rollout-') ? new CodexSummary() : new TranscriptSummary();

const pause = () => new Promise((r) => setImmediate(r));
const stat = (file) => { try { return fs.statSync(file); } catch { return null; } };
// 64 bits of a record's UUID are plenty to tell records apart; other ids are kept as they are
const shortId = (uuid) => (typeof uuid !== 'string' || !uuid || /\s/.test(uuid) ? null
  : /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(uuid) ? uuid.replace(/-/g, '').slice(0, 16).toLowerCase() : uuid.slice(0, 80));

// The Replies side: day files plus .offsets.json { file: { offset, session, ino, ids } }.
class RepliesSink {
  constructor(cfg, store) {
    Object.assign(this, { name: 'replies', cfg, store, dirty: false, pausedUntil: 0 });
    this.file = path.join(store.root, '.offsets.json');
    this.known = new Map(); // session → Set of record ids
    this.offsets = {};
    this.lastRun = null; // ms: when coord-dash last ran before this start
    try {
      this.offsets = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {};
      this.lastRun = Number(this.offsets.lastRun?.time) || fs.statSync(this.file).mtimeMs;
    } catch { /* first run */ }
    delete this.offsets.lastRun;
  }

  ready() { return true; }
  position(file) { return this.offsets[file] ? { pos: this.offsets[file].offset || 0, ino: this.offsets[file].ino ?? null } : null; }

  ids(session) {
    let set = this.known.get(session);
    if (!set) {
      set = new Set();
      try {
        for (const l of fs.readFileSync(path.join(this.store.dir(session), IDS), 'utf8').split('\n')) if (l) set.add(l);
      } catch { /* none yet */ }
      this.known.set(session, set);
    }
    return set;
  }

  write(session, file, items, end, ino) {
    const ids = this.ids(session);
    const fresh = new Set();
    const days = new Map();
    for (const { entries } of items) {
      for (const e of entries) {
        if (!e.time) continue;
        const id = shortId(e.uuid);
        if (id && (ids.has(id) || fresh.has(id))) continue;
        const { date, time } = zoned(new Date(e.time), this.cfg.timeZone);
        // a reply line that looks like our own time stamp is indented, so it can't be taken for one
        const text = e.text.replace(/^(=== coord-dash · )/gm, ' $1');
        days.set(date, `${days.get(date) || ''}${mark(date, time, e.role === 'you' ? 'you' : session)}\n${text}\n\n`);
        if (id) fresh.add(id);
      }
    }
    if (days.size) this.store.appendAll(session, days, fresh.size ? [[IDS, `${[...fresh].join('\n')}\n`]] : []);
    for (const id of fresh) ids.add(id);
    this.offsets[file] = { ...this.offsets[file], offset: end, session, ino, ids: this.offsets[file]?.ids ?? true };
    this.dirty = true;
    this.save();
  }

  // Before version 0.2 the ids were not kept: collect them from what was copied back then.
  // Returns true when there is nothing (left) to collect for this session.
  async collectIds(session, deadline) {
    for (const [file, o] of Object.entries(this.offsets)) {
      if (o.ids || (session && o.session !== session)) continue;
      let at = o.idsAt || 0;
      if ((stat(file)?.size ?? 0) < o.offset) at = o.offset; // rewritten since: what is in it now may be new
      while (at < o.offset && stat(file)) {
        if (Date.now() > deadline) return false;
        const { records, next } = readRecords(file, at);
        if (next <= at) break;
        const s = summaryOf(file);
        const ids = this.ids(o.session);
        const fresh = new Set();
        for (const { r, end } of records) {
          if (end > o.offset) break;
          let entries = [];
          try { entries = s.add(r); } catch { /* an odd record */ }
          s.events.length = 0;
          for (const e of entries) { const id = shortId(e.uuid); if (id && !ids.has(id)) fresh.add(id); }
        }
        if (fresh.size) this.store.appendAll(o.session, [], [[IDS, `${[...fresh].join('\n')}\n`]]);
        for (const id of fresh) ids.add(id);
        at = o.idsAt = next;
        await pause();
      }
      delete o.idsAt;
      o.ids = true;
      this.dirty = true;
    }
    return true;
  }

  save(alive = false) {
    if (!this.dirty && !alive) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ ...this.offsets, lastRun: { time: Date.now() } }), { mode: 0o600 });
      fs.renameSync(`${this.file}.tmp`, this.file);
      this.dirty = false;
    } catch (e) {
      if (!this.warned) console.warn(`replies: ${e.message}`);
      this.warned = true;
      return;
    }
    this.warned = false;
  }
}

// The history side: events and position are saved together in the database.
class HistorySink {
  constructor(history, before) {
    Object.assign(this, { name: 'history', history, before, pausedUntil: 0 });
  }

  ready() {
    if (!this.history.on) return false;
    // a database from before it kept its own positions: it has what the Replies had back then
    if (this.history.needsPositions) {
      try { this.history.adoptPositions(this.before); } catch { return false; }
    }
    return true;
  }
  position(file) { return this.history.transcriptPosition(file); }
  write(session, file, items, end, ino) { this.history.importTranscript(session, file, items.flatMap((i) => i.events), end, ino); }
}

export class TranscriptImport {
  constructor(cfg, replies = null, history = null) {
    this.cfg = cfg;
    this.replies = replies ? new RepliesSink(cfg, replies) : null;
    this.history = history ? new HistorySink(history, structuredClone(this.replies?.offsets || {})) : null;
    this.sinks = [this.replies, this.history].filter(Boolean);
    this.live = new Map(); // transcript → session, of the conversations open now
    this.backlog = new Map(); // transcript → session: others with something not copied yet
    this.codex = new Map(); // deduplication across pieces, including a failed piece read again
    this.lastScan = 0;
    this.started = false;
    this.retryMs = 30e3; // pause after a failed write
  }

  // Where a sink stands in this file; 0 if it is new to it, or was replaced by another one.
  at(sink, file, st) {
    const p = sink.position(file);
    return !p || st.size < p.pos || (p.ino !== null && p.ino !== st.ino) ? 0 : p.pos;
  }

  sessionOf(file) {
    return this.replies?.offsets[file]?.session ?? this.history?.position(file)?.session ?? null;
  }

  // Every known transcript that has more than was copied.
  scan() {
    const files = new Set([...Object.keys(this.replies?.offsets || {}), ...(this.history?.ready() ? this.history.history.transcriptFiles() : [])]);
    for (const file of files) {
      if (this.live.has(file) || this.backlog.has(file)) continue;
      const st = stat(file);
      const session = st && this.sessionOf(file);
      if (session && this.sinks.some((s) => s.ready() && this.at(s, file, st) < st.size)) this.backlog.set(file, session);
    }
  }

  // Conversations that were held while coord-dash was not running, in the project folder of one
  // of its sessions. Skipped when it is not clear whose they are.
  missed(panes, instances) {
    const lastRun = this.replies?.lastRun;
    if (!lastRun) return;
    const folders = new Map(); // folder → sessions known to work there
    const know = (dir, session) => folders.set(dir, (folders.get(dir) || new Set()).add(session));
    for (const [file, o] of Object.entries(this.replies.offsets)) know(path.dirname(file), o.session);
    for (const [file, session] of this.live) know(path.dirname(file), session);
    const open = new Set(instances.map((i) => `${i.sessionId}.jsonl`));
    const found = [];
    for (const [dir, sessions] of folders) {
      const now = panes.filter((p) => sessions.has(p.name) && p.cwd && projectDirName(p.cwd) === path.basename(dir)).map((p) => p.name);
      const owner = now.length === 1 ? now[0] : !now.length && sessions.size === 1 ? [...sessions][0] : null;
      let names = [];
      try { names = fs.readdirSync(dir); } catch { /* gone */ }
      for (const n of names) {
        const file = path.join(dir, n);
        if (!TRANSCRIPT_RE.test(n) || open.has(n) || this.replies.offsets[file] || this.live.has(file)) continue;
        const st = stat(file);
        if (!st?.isFile() || st.mtimeMs < lastRun - 1000) continue; // (a file's time can lag some ms behind the clock)
        // begun before we stopped, yet not known: it was not in a tmux session
        let first = null;
        try {
          for (const { r } of readRecords(file, 0).records) if ((first = Date.parse(r.timestamp) || null)) break;
        } catch { /* unreadable */ }
        if (!first || first < lastRun - 2 * this.cfg.status.intervalSec * 1000) continue;
        if (owner) found.push({ file, owner, first });
        else console.warn(`replies: ${file} was written while coord-dash was off; several sessions work there, so it is left out`);
      }
    }
    for (const f of found.sort((a, b) => a.first - b.first)) {
      this.backlog.set(f.file, f.owner);
      this.replies.offsets[f.file] = { offset: 0, session: f.owner, ids: true }; // known from now on, also after a restart
      this.replies.dirty = true;
    }
  }

  // One piece of one transcript. Returns 'more', 'done' (nothing complete left to copy) or
  // 'wait' (something is left, but writing it failed a moment ago).
  piece(file, session) {
    const st = stat(file);
    if (!st) return 'done'; // deleted meanwhile
    const now = Date.now();
    const behind = this.sinks.filter((s) => s.ready()).map((s) => ({ s, pos: this.at(s, file, st) })).filter((x) => x.pos < st.size);
    const todo = behind.filter((x) => x.s.pausedUntil <= now);
    if (!todo.length) return behind.length ? 'wait' : 'done';
    const from = Math.min(...todo.map((x) => x.pos));
    const { records, next } = readRecords(file, from);
    if (next <= from) return 'done'; // only the start of a line so far
    const summary = summaryOf(file);
    const previous = this.codex.get(file);
    if (summary instanceof CodexSummary && previous?.ino === st.ino && st.size >= previous.pos) {
      if (from === previous.pos) summary.recent = new Map(previous.recent);
      else if (from === previous.from) summary.recent = new Map(previous.before);
    }
    const before = summary instanceof CodexSummary ? new Map(summary.recent) : null;
    const items = [];
    for (const { r, end } of records) {
      try {
        const entries = summary.add(r);
        items.push({ end, entries, events: summary.events.splice(0) });
      } catch { summary.events.length = 0; } // an odd record: left out, never in the way
    }
    if (before) this.codex.set(file, { ino: st.ino, from, pos: next, before, recent: summary.recent });
    for (const { s, pos } of todo) {
      if (pos >= next) continue;
      try {
        s.write(session, file, items.filter((i) => i.end > pos), next, st.ino);
        if (s.failed) console.log(`${s.name}: writing works again`);
        s.failed = false;
      } catch (e) {
        if (!s.failed) console.warn(`${s.name} ${session}: ${e.message}: trying again every ${Math.round(this.retryMs / 1000)} s`);
        s.failed = true;
        s.pausedUntil = Date.now() + this.retryMs;
      }
    }
    return 'more';
  }

  // Called by the monitor on every look. live: Map transcript → session.
  async step(live, { panes = [], instances = [], budgetMs = 1500 } = {}) {
    if (!this.sinks.length) return;
    const deadline = Date.now() + budgetMs;
    // a conversation that was left or closed: read to its end first
    const left = new Map();
    for (const [file, session] of this.live) if (!live.has(file)) left.set(file, session);
    this.live = new Map(live);
    for (const file of live.keys()) this.backlog.delete(file);
    if (Date.now() - this.lastScan >= SCAN_MS) {
      this.lastScan = Date.now();
      this.scan();
      if (!this.started) this.missed(panes, instances);
      this.started = true;
      this.replies?.save(true); // also notes that coord-dash was running now
    }
    let ready = true; // the ids of older Replies are known
    if (this.replies) {
      try { ready = await this.replies.collectIds(null, deadline - budgetMs / 2); } catch { ready = false; } // can't write now: the Replies say so themselves
    }
    this.backlog = new Map([...left, ...this.backlog]);
    // what the Replies still miss comes before a history that is being rebuilt
    const behind = (file) => { const st = stat(file); return !!st && !!this.replies && this.at(this.replies, file, st) < st.size; };
    const jobs = [...[...this.backlog].filter(([f]) => behind(f)), ...this.live, ...[...this.backlog].filter(([f]) => !behind(f))];
    let queue = jobs.filter(([file]) => ready || !this.replies || this.replies.offsets[file]); // a new file waits for the ids
    while (queue.length) {
      const again = [];
      for (const [file, session] of queue) {
        let state = 'done';
        try { state = this.piece(file, session); } catch (e) { console.warn(`transcript of ${session}: ${e.message}`); }
        if (state === 'more') again.push([file, session]);
        else if (state === 'done') this.backlog.delete(file);
        await pause();
        if (Date.now() > deadline) return this.replies?.save();
      }
      queue = again;
    }
    this.replies?.save();
  }
}
