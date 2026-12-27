// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// "Send when idle": messages waiting until their agent has been idle for controls.idleSec
// seconds (finished its turn, no question, no permission prompt), then typed in like the Send
// button does. One message per idle moment: the agent starts working on it, and the next one
// waits for the next idle moment. The status card only says when it is worth trying; whether the
// message really goes in is decided by a fresh look at the screen (src/input.js, queued()).
// Waiting messages can be changed or cancelled. Kept in <stateDir>/queue.json (mode 600), so a
// restart of coord-dash loses nothing, and never types a message twice.
//
// status: waiting (held: true = waits for your OK, because read-only mode was on meanwhile)
//         → sending (being typed) → sent | failed; or cancelled
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEEP_DONE = 30; // sent / cancelled / failed messages kept for the list

export class Queue {
  // send(session, text, begin): looks at the agent, calls begin() right before typing (false =
  // don't), types the text and Enter. → null when sent, or why it has to wait.
  // isLocked(session) = read-only mode; cardOf(session) = the status monitor's card;
  // lastInput(session) = when something was last typed into it from the dashboard.
  constructor(cfg, { send, isLocked = () => false, cardOf = () => null, sessionKey = null, lastInput = () => 0, log = () => {}, now = Date.now } = {}) {
    Object.assign(this, { cfg, send, isLocked, cardOf, sessionKey, lastInput, log, now });
    this.file = path.join(cfg.stateDir, 'queue.json');
    this.items = this.load();
    this.busy = false;
    this.lastSent = new Map(); // session → when we last typed a queued message into it
    for (const i of this.items) if (i.sentAt && ['sent', 'failed'].includes(i.status)) this.lastSent.set(i.session, Math.max(this.lastSent.get(i.session) || 0, i.sentAt));
  }

  load() {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const items = Array.isArray(v) ? v.filter((x) => x && typeof x.id === 'string') : [];
      for (const i of items) {
        if (i.status !== 'sending') continue;
        // stopped in the middle of typing: it may or may not have arrived, so never again by itself
        i.status = 'failed';
        i.error = 'coord-dash stopped while typing this message. Look at the agent: it may have arrived, or be in its input box.';
      }
      return items;
    } catch {
      return [];
    }
  }

  save() {
    // keep the order they were added in; forget the oldest finished ones beyond KEEP_DONE
    const done = (i) => i.status === 'sent' || i.status === 'cancelled';
    let extra = this.items.filter(done).length - KEEP_DONE;
    this.items = this.items.filter((i) => !done(i) || extra-- <= 0);
    fs.mkdirSync(this.cfg.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.items), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  list(session = null) {
    return this.items.filter((i) => !session || i.session === session).map((i) => ({ ...i }));
  }

  // by: the account it is from, if not the main one
  add(session, text, by = null) {
    const item = { id: crypto.randomUUID(), session, text, sessionKey: this.sessionKey?.(session) || null, status: 'waiting', createdAt: this.now(), sentAt: null, error: null, ...(by ? { by } : {}) };
    this.items.push(item);
    this.save();
    return { ...item };
  }

  // An account may no longer type into these agents: what it left waiting is not sent.
  dropFrom(by, may) {
    let n = 0;
    for (const i of this.items) if (i.by === by && ['waiting', 'failed'].includes(i.status) && !may(i.session)) { i.status = 'cancelled'; n++; }
    if (n) this.save();
    return n;
  }

  change(id, text, by = null) {
    const i = this.items.find((x) => x.id === id && x.status === 'waiting');
    if (!i) return null;
    i.text = text;
    if (by) i.by = by; else delete i.by;
    this.save();
    return { ...i };
  }

  // Cancel a waiting message, or take a failed one off the list.
  cancel(id) {
    const i = this.items.find((x) => x.id === id && (x.status === 'waiting' || x.status === 'failed'));
    if (!i) return null;
    i.status = 'cancelled';
    i.sentAt = this.now();
    this.save();
    return { ...i };
  }

  // Your OK for a message held by read-only mode, or another try for a failed one.
  release(id) {
    const i = this.items.find((x) => x.id === id && ((x.status === 'waiting' && x.held) || x.status === 'failed'));
    if (!i || this.isLocked(i.session)) return null;
    Object.assign(i, { status: 'waiting', held: false, error: null, sentAt: null, sessionKey: this.sessionKey?.(i.session) || null });
    this.save();
    return { ...i };
  }

  // Messages waiting while their agent is read-only need your OK afterwards: they may be old.
  holdLocked() {
    let n = 0;
    for (const i of this.items) if (i.status === 'waiting' && !i.held && this.isLocked(i.session)) { i.held = true; n++; }
    if (n) this.save();
  }

  // Worth trying = a current card says idle for at least controls.idleSec, not locked, and idle again since our last
  // message (the status needs a few seconds to see it working on it).
  ready(session) {
    const c = this.cardOf(session);
    if (c?.checkedAt && this.now() - c.checkedAt > Math.max(15e3, 3000 * this.cfg.status.intervalSec)) return false; // an old card
    if (this.now() - this.lastInput(session) < this.cfg.controls.idleSec * 1000) return false; // you just typed something
    return !!c && c.state === 'idle' && this.now() - c.since >= this.cfg.controls.idleSec * 1000 && !this.isLocked(session)
      && (c.since > (this.lastSent.get(session) || 0) || this.now() - (this.lastSent.get(session) || 0) > 120e3);
  }

  // Send the oldest waiting message of every agent that is ready. Called every few seconds.
  async tick() {
    if (this.busy) return 0;
    this.busy = true;
    let n = 0;
    try {
      this.holdLocked();
      const waits = (i) => i.status === 'waiting' && !i.held;
      const sessions = [...new Set(this.items.filter(waits).map((i) => i.session))];
      for (const s of sessions) {
        try { if (!this.ready(s)) continue; } catch { continue; }
        const item = this.items.find((i) => i.session === s && waits(i));
        const text = item.text;
        const key = this.sessionKey?.(s) || null;
        item.sessionKey ||= key; // written before the session was seen, or by an older version
        if (key && item.sessionKey !== key) {
          Object.assign(item, { status: 'failed', sentAt: this.now(), error: 'This session was started anew after you wrote the message. Try again if it should still go there.' });
          this.save();
          continue;
        }
        const begin = (look) => {
          if (this.sessionKey && (!item.sessionKey || look?.pid !== item.sessionKey)) return false;
          if (item.status !== 'waiting' || item.text !== text || !this.ready(s)) return false;
          item.status = 'sending'; // on disk before the first key, see load()
          item.sentAt = this.now();
          this.save();
          this.lastSent.set(s, this.now());
          return true;
        };
        try {
          const why = await this.send(s, text, begin);
          if (why) {
            if (item.status === 'sending') { item.status = 'failed'; item.error = why; item.sentAt = this.now(); this.save(); continue; }
            item.why = why;
            continue;
          }
          item.status = 'sent';
          this.log({ action: 'queue-sent', session: s, chars: item.text.length });
          n++;
        } catch (e) {
          if (item.status !== 'sending') { // nothing was typed: keep waiting
            item.why = e.message;
            continue;
          }
          item.status = 'failed';
          item.error = e.message;
        }
        item.sentAt = this.now();
        this.save();
      }
    } finally {
      this.busy = false;
    }
    return n;
  }

  start(everyMs = 3000) {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch((e) => console.warn(`queue: ${e.message}`)), everyMs);
    this.timer.unref?.();
  }
}
