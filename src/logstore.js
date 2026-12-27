// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Day files per session: <stateDir>/<kind>/<session>/YYYY-MM-DD.log (plain text), gzipped once
// they are two days old (YYYY-MM-DD.log.gz). kind "logs": the agent log, plus <session>/screen.txt
// (the visible screen, rewritten). kind "replies": prompts and answers from the Claude Code
// transcripts. Listing, reading, searching and clean-up (retention days, size cap).
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { NAME_RE } from './config.js';
import { DATE_RE, daysBetween, zoned } from './time.js';

// A line the logger writes itself (time stamps, notes), never agent output.
export const MARK_RE = /^=== coord-dash · (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?: · (.*))? ===$/;
export const mark = (date, time, note) => `=== coord-dash · ${date} ${time}${note ? ` · ${note}` : ''} ===`;

const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.log(\.gz)?$/;
export const MAX_READ = 64 * 1024 * 1024; // a day bigger than this is not shown whole

export class LogStore {
  // keep: () => { keepDays, maxMB }, read at every clean-up so changed settings apply at once;
  // default: the agent log's settings (cfg.log).
  constructor(cfg, { kind = 'logs', keep = () => cfg.log } = {}) {
    this.cfg = cfg;
    this.kind = kind;
    this.keepFn = typeof keep === 'function' ? keep : () => keep;
    this.root = path.join(cfg.stateDir, kind);
  }

  dir(session) {
    if (!NAME_RE.test(session)) throw new Error('bad session name');
    return path.join(this.root, session);
  }

  ensureDir(session) {
    fs.mkdirSync(this.cfg.stateDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.dir(session), { recursive: true, mode: 0o700 });
  }

  append(session, date, text) {
    this.appendAll(session, [[date, text]]);
  }

  // Append to several days of one session (and, with `extra`, to other files of its folder:
  // [[name, text]]), all or nothing: if one can't be written (a full disk), what was written is
  // taken back and the error is thrown, so the caller can simply try again later.
  appendAll(session, days, extra = []) {
    this.ensureDir(session);
    const dir = this.dir(session);
    const undo = [];
    try {
      for (const [name, text] of [...[...days].map(([d, t]) => [`${d}.log`, t]), ...extra]) {
        const file = path.join(dir, name);
        // an older day that is already gzipped: unpack it first (it is gzipped again later),
        // under another name, so a crash half-way can't leave half a day in its place
        if (!fs.existsSync(file) && fs.existsSync(`${file}.gz`)) {
          fs.writeFileSync(`${file}.tmp`, zlib.gunzipSync(fs.readFileSync(`${file}.gz`)), { mode: 0o600 });
          fs.renameSync(`${file}.tmp`, file);
          fs.rmSync(`${file}.gz`);
        }
        let size = 0;
        try { size = fs.statSync(file).size; } catch { /* new */ }
        undo.push([file, size]);
        fs.appendFileSync(file, text, { mode: 0o600 });
      }
    } catch (e) {
      for (const [file, size] of undo) {
        try { if (fs.statSync(file).size > size) fs.truncateSync(file, size); } catch { /* was never made */ }
      }
      throw e;
    }
  }

  writeScreen(session, text) {
    this.ensureDir(session);
    const file = path.join(this.dir(session), 'screen.txt');
    fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  // What the logger remembers about a session's window for after a restart: { pane, hs, held }.
  readState(session) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir(session), '.state.json'), 'utf8')) || {}; } catch { return {}; }
  }

  writeState(session, state) {
    this.ensureDir(session);
    const file = path.join(this.dir(session), '.state.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  sessions() {
    try {
      return fs.readdirSync(this.root).filter((n) => NAME_RE.test(n) && fs.statSync(path.join(this.root, n)).isDirectory()).sort();
    } catch {
      return [];
    }
  }

  // Days of one session, newest first: [{ date, bytes, gz }].
  days(session) {
    const dir = this.dir(session); // throws on a bad name
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const byDate = new Map();
    for (const n of names) {
      const m = n.match(FILE_RE);
      if (!m) continue;
      const bytes = fs.statSync(path.join(this.dir(session), n)).size;
      const prev = byDate.get(m[1]);
      // both exist only for a moment while gzipping: count the plain one
      if (!prev || prev.gz) byDate.set(m[1], { date: m[1], bytes, gz: !!m[2] });
    }
    return [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
  }

  screen(session) {
    const file = path.join(this.dir(session), 'screen.txt');
    try {
      const st = fs.statSync(file);
      return { mtime: st.mtimeMs, bytes: st.size };
    } catch {
      return null;
    }
  }

  readScreen(session) {
    try {
      return fs.readFileSync(path.join(this.dir(session), 'screen.txt'), 'utf8');
    } catch {
      return null;
    }
  }

  // Text of one day, or null if there is no such day.
  readDay(session, date) {
    if (!DATE_RE.test(date)) throw new Error('bad date');
    const base = path.join(this.dir(session), `${date}.log`);
    try {
      const st = fs.statSync(base);
      if (st.size > MAX_READ) throw Object.assign(new Error('day too large to show'), { status: 413 });
      return fs.readFileSync(base, 'utf8');
    } catch (e) {
      if (e.status) throw e;
    }
    try {
      return zlib.gunzipSync(fs.readFileSync(`${base}.gz`), { maxOutputLength: MAX_READ }).toString('utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      if (e.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|too large/i.test(e.message))
        throw Object.assign(new Error('day too large to show'), { status: 413 });
      throw e;
    }
  }

  // The last `n` agent lines logged for a session (markers left out), over as many days as it
  // takes: what the logger lines up new output against after a restart.
  tail(session, n = 200) {
    let out = [];
    for (const d of this.days(session)) {
      let lines = [];
      try {
        lines = d.gz ? this.readDay(session, d.date).replace(/\n$/, '').split('\n').filter((l) => !MARK_RE.test(l))
          : this.lastLines(path.join(this.dir(session), `${d.date}.log`), n - out.length);
      } catch { /* unreadable: the days before it */ }
      out = [...lines.slice(-(n - out.length)), ...out];
      if (out.length >= n) break;
    }
    return out;
  }

  // The last n lines of a plain file that are not markers, without reading all of a big one.
  lastLines(file, n) {
    const fd = fs.openSync(file, 'r');
    try {
      const { size } = fs.fstatSync(fd);
      for (let want = 256 * 1024; ; want *= 4) {
        const len = Math.min(want, size);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        const text = (len < size ? buf.subarray(buf.indexOf(10) + 1) : buf).toString('utf8');
        const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n').filter((l) => !MARK_RE.test(l));
        if (lines.length >= n || len === size || want > MAX_READ) return lines.slice(-n);
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  // The text of one day in pieces of whole lines (about 1 MB), unpacked on the way: a big day
  // never has to be in memory at once, and other work runs in between.
  async *pieces(session, date) {
    const base = path.join(this.dir(session), `${date}.log`);
    const plain = fs.existsSync(base);
    const file = fs.createReadStream(plain ? base : `${base}.gz`, { highWaterMark: 256 * 1024 });
    let src = file;
    if (!plain) {
      src = file.pipe(zlib.createGunzip({ chunkSize: 256 * 1024 }));
      file.on('error', (e) => src.destroy(e));
    }
    const dec = new StringDecoder('utf8');
    let rest = '';
    try {
      for await (const chunk of src) {
        rest += dec.write(chunk);
        if (rest.length < 1024 * 1024) continue;
        const nl = rest.lastIndexOf('\n');
        if (nl === -1) continue;
        yield rest.slice(0, nl + 1);
        rest = rest.slice(nl + 1);
        await new Promise((r) => setImmediate(r));
      }
    } finally {
      file.destroy();
    }
    rest += dec.end();
    if (rest) yield rest;
  }

  totalBytes() {
    let sum = 0;
    for (const s of this.sessions()) for (const d of this.days(s)) sum += d.bytes;
    return sum;
  }

  // Search the current screens, then every day of the given sessions (newest first) for `q`
  // (case-insensitive, plain text, no patterns). Stops after `limit` hits or `budgetMs`; then
  // `next` says where to go on: pass it as `from` to search the older ones. Each hit carries the
  // time of the block it is in and two lines of context on each side.
  async search(sessions, q, { limit = 200, budgetMs = 5000, context = 2, from = null } = {}) {
    const needle = q.toLowerCase();
    const hits = [];
    const start = Date.now();
    let searched = 0;
    // One file: its hits, newest (last) first; only those before line `below`.
    const scan = async (session, date, pieces, below = Infinity) => {
      let found = [];
      let time = null;
      let n = 0;
      let before = []; // the last lines, for the context
      let open = []; // hits that still want lines after them
      for await (const piece of pieces) {
        for (const line of piece.replace(/\n$/, '').split('\n')) {
          n++;
          const m = line.startsWith('===') && line.match(MARK_RE);
          if (m) { time = m[2]; continue; }
          if (open.length) {
            for (const h of open) h.after.push(line);
            open = open.filter((h) => h.after.length < context);
          }
          if (n < below && line.toLowerCase().includes(needle)) {
            const h = { session, date, line: n, time, text: line, before, after: [] };
            found.push(h);
            open.push(h);
            if (found.length > 2 * limit) found = found.slice(-limit - 1);
          }
          before = [...before, line].slice(-context);
        }
      }
      const room = limit - hits.length;
      hits.push(...found.reverse().slice(0, room));
      return found.length <= room ? null : { session, date, line: hits.at(-1).line }; // null: all of it fitted
    };
    let next = null;
    if (!from || from.date === 'screen') {
      let resume = !from;
      for (const s of sessions) {
        if (!resume && s !== from.session) continue;
        resume = true;
        if (hits.length >= limit || (searched && Date.now() - start > budgetMs)) { next = { session: s, date: 'screen', line: null }; break; }
        const scr = this.readScreen(s);
        searched++;
        if (scr !== null) next = await scan(s, 'screen', [scr], (from?.session === s && from.line) || Infinity);
        if (next) break;
      }
      if (next) return { hits, truncated: true, searched, next };
      from = null;
    }
    // newest day first across all sessions, so the most recent hits come first
    const all = sessions.flatMap((s) => this.days(s).map((d) => ({ s, ...d })))
      .sort((a, b) => (a.date === b.date ? (a.s < b.s ? -1 : 1) : a.date < b.date ? 1 : -1));
    for (const d of all) {
      const resumed = from && d.date === from.date && d.s === from.session;
      if (from && !resumed && (d.date > from.date || (d.date === from.date && d.s < from.session))) continue;
      // at least one file per call, so going on always gets further
      if (hits.length >= limit || (searched && Date.now() - start > budgetMs)) { next = { session: d.s, date: d.date, line: resumed ? from.line : null }; break; }
      searched++;
      try {
        next = await scan(d.s, d.date, this.pieces(d.s, d.date), (resumed && from.line) || Infinity);
      } catch { /* unreadable, or deleted meanwhile */ }
      if (next) break;
    }
    return { hits, truncated: !!next, searched, next };
  }

  // Delete days past keepDays, then the oldest days until the total is under maxMB, then gzip
  // days older than yesterday. Deleting comes first, so a full disk gets room again, and one
  // file that can't be handled doesn't keep the others. Today's file is never touched.
  async maintain(now = new Date()) {
    const today = zoned(now, this.cfg.timeZone).date;
    const { keepDays, maxMB } = this.keepFn();
    const removed = [];
    const failed = [];
    const attempt = async (what, fn) => { try { await fn(); return true; } catch (e) { failed.push(`${what}: ${e.message}`); return false; } };
    const remove = (d) => attempt(`${d.s}/${d.date}`, () => {
      for (const f of [`${d.date}.log`, `${d.date}.log.gz`]) fs.rmSync(path.join(this.dir(d.s), f), { force: true });
      removed.push(`${d.s}/${d.date}`);
    });
    const list = () => this.sessions().flatMap((s) => this.days(s).map((d) => ({ s, ...d, age: daysBetween(d.date, today) }))).sort((a, b) => (a.date < b.date ? -1 : 1));
    if (keepDays > 0) for (const d of list()) if (d.age >= keepDays) await remove(d);
    const cap = async () => {
      if (!(maxMB > 0)) return;
      let total = this.totalBytes();
      for (const d of list()) {
        if (total <= maxMB * 1024 * 1024) break;
        if (d.date !== today && await remove(d)) total -= d.bytes;
      }
    };
    const pack = async () => { for (const d of list()) if (!d.gz && d.age >= 2) await attempt(`${d.s}/${d.date}`, () => this.gzipDay(d.s, d.date)); };
    // packing first saves days from the size cap; when that fails for lack of room, delete, then pack
    await pack();
    if (failed.length) { failed.length = 0; await cap(); await pack(); }
    await cap();
    if (failed.length) console.warn(`${this.kind} clean-up: ${failed.slice(0, 3).join('; ')}${failed.length > 3 ? ` and ${failed.length - 3} more` : ''}`);
    return removed;
  }

  async gzipDay(session, date) {
    const base = path.join(this.dir(session), `${date}.log`);
    const tmp = `${base}.gz.tmp`;
    try {
      const src = fs.createReadStream(base);
      await pipeline(src, zlib.createGzip(), fs.createWriteStream(tmp, { mode: 0o600 }));
      if (fs.statSync(base).size !== src.bytesRead) return; // written to meanwhile: next time
      fs.renameSync(tmp, `${base}.gz`);
      fs.rmSync(base);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
}
