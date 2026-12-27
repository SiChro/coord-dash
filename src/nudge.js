// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs';
import path from 'node:path';
import { zoned } from './time.js';

export const NUDGE_TEXT = 'Are you still on it? If there is anything left to do, please continue with the next step on your own. If you need something from me, ask. If everything is finished, reply with exactly: ALL DONE';
// "Activity timer": writes to an agent that has been idle for a while, so that it goes on by itself.
// Switched on per session; the same care as for "send when idle" (src/queue.js). Never answers a
// question, and counts its wake-ups in a row, because each one uses some of the allowance.
const defaults = (n = {}) => ({ on: false, minutes: n.minutes || 10, text: n.text || NUDGE_TEXT, max: n.max ?? 10, from: null, to: null, stopWhenDone: n.stopWhenDone ?? true, sent: 0, lastAt: null, state: 'off', why: null, ownInput: 0, resetAt: 0 });
const error = (message) => Object.assign(new Error(message), { status: 400 });
const time = (v) => typeof v === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
const reasons = { question: 'It is waiting for your answer.', permission: 'It is waiting for your permission.', error: 'It has an error.', menu: 'It is waiting for a choice.', working: 'It is still working.', 'no-claude': 'The agent is not running.', missing: 'The session is missing.' };

export class Nudges {
  constructor(cfg, { send, isLocked = () => false, cardOf = () => null, sessionKey = null, lastInput = () => 0, lastReply = () => null, waiting = () => false, log = () => {}, now = Date.now, clock = null } = {}) {
    Object.assign(this, { cfg, send, isLocked, cardOf, sessionKey, lastInput, lastReply, waiting, log, now });
    this.typing = new Map(); // session → when somebody last wrote in a message box of a browser
    this.clock = clock || ((ms) => zoned(new Date(ms), cfg.timeZone).time);
    this.file = path.join(cfg.stateDir, 'nudges.json');
    this.items = new Map();
    this.busy = false;
    try {
      const entries = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(entries) || entries.length > 500) throw new Error('Invalid data');
      for (const [s, v] of entries) {
        if (typeof s !== 'string' || !v || typeof v !== 'object') throw new Error('Invalid data');
        this.items.set(s, { ...defaults(cfg.nudge), ...v, state: v.state === 'sending' ? 'failed' : v.state });
      }
    } catch { this.items.clear(); }
  }

  save() {
    fs.mkdirSync(this.cfg.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify([...this.items]), { mode: 0o600 });
    fs.chmodSync(`${this.file}.tmp`, 0o600);
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  view(s, i) {
    const input = this.lastInput(s) || 0;
    if (i.lastAt != null && input > i.lastAt && input > i.ownInput) {
      i.sent = 0; i.resetAt = input; i.ownInput = input;
      if (i.state !== 'failed') i.state = i.on ? 'waiting' : 'off';
      this.save();
    }
    let state = i.on ? 'waiting' : 'off', why = null;
    const reply = this.lastReply(s);
    if (i.state === 'failed') { state = 'failed'; why = 'Typing stopped. Check the agent before switching this on again.'; }
    else if (i.on && i.stopWhenDone && (i.state === 'done' || (i.lastAt != null && reply?.time > Math.max(i.lastAt, i.resetAt) && typeof reply.text === 'string' && /^[\s"'*\.]*ALL DONE[\s"'*\.]*$/.test(reply.text)))) {
      state = 'done';
      if (i.state !== 'done') { i.state = 'done'; this.save(); }
    }
    else if (i.on && i.max > 0 && i.sent >= i.max) state = 'limit';
    if (state === 'waiting') {
      const c = this.cardOf(s), now = this.now(), delay = i.minutes * 60e3;
      const key = this.sessionKey?.(s) || null;
      if (key && !i.sessionKey) { i.sessionKey = key; this.save(); } // a chat that had only just started
      if (this.sessionKey && !key) why = 'Waiting for a current status.';
      else if (key && key !== i.sessionKey) why = 'This session has changed. Switch the timer off and on again.';
      else if (this.isLocked(s)) why = 'This session is read-only.';
      else if (now - (this.typing.get(s) ?? -Infinity) < 120e3) why = 'Somebody is writing a message to this agent.';
      else if (this.waiting(s)) why = 'A message is waiting to be sent first.';
      else if (!c || (c.checkedAt && now - c.checkedAt > Math.max(15e3, 3000 * (this.cfg.status?.intervalSec || 0)))) why = 'Waiting for a current status.';
      else if (c.state !== 'idle') why = reasons[c.state] || 'Waiting for the agent to be idle.';
      else if (now - c.since < delay || now - input < delay || (i.lastAt != null && now - i.lastAt < delay)) why = 'Waiting until the agent has been idle long enough.';
      else if (i.from !== null) {
        const t = this.clock(now);
        if (!(i.from <= i.to ? t >= i.from && t < i.to : t >= i.from || t < i.to)) why = 'Waiting for the chosen hours.';
      }
    }
    const { ownInput, resetAt, sessionKey, ...out } = i;
    return { ...out, state, why };
  }
  get(session) { return this.view(session, this.items.get(session) || defaults(this.cfg.nudge)); }
  list() { return [...this.items].map(([session, i]) => ({ session, ...this.view(session, i) })).filter((i) => i.on || i.state === 'failed'); }

  // The page says so while you write; the timer then waits two minutes. Nothing of the text is sent.
  writing(session) { if (this.items.has(session)) this.typing.set(session, this.now()); }

  // An account may no longer type into these agents: the timers it set stop.
  dropFrom(by, may) {
    let n = 0;
    for (const [s, i] of this.items) if (i.by === by && i.on && !may(s)) { i.on = false; n++; }
    if (n) this.save();
    return n;
  }

  // by: the account it is from, if not the main one.
  // again: a timer that has come to its end begins anew. Saving values alone never does that.
  set(session, { again = false, ...changes } = {}, by = null) {
    if (typeof session !== 'string' || !session) throw error('Please provide a session and settings.');
    const next = { ...(this.items.get(session) || defaults(this.cfg.nudge)) };
    const wasOn = next.on && !(changes.on === true && (next.state === 'failed' || again === true));
    for (const [key, value] of Object.entries(changes)) {
      if (!['on', 'minutes', 'text', 'max', 'from', 'to', 'stopWhenDone'].includes(key)) throw error('This setting is not supported.');
      if (['on', 'stopWhenDone'].includes(key) && typeof value !== 'boolean') throw error('Please use true or false.');
      if (key === 'minutes' && (!Number.isInteger(value) || value < 1 || value > 1440)) throw error('Minutes must be between 1 and 1440.');
      if (key === 'max' && (!Number.isInteger(value) || value < 0 || value > 500)) throw error('The limit must be between 0 and 500.');
      if (key === 'text') {
        if (typeof value !== 'string') throw error('Please enter a message.');
        next.text = value.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
        if (!next.text.trim() || next.text.length > 4000) throw error('The message must be between 1 and 4000 characters.');
      } else {
        if (['from', 'to'].includes(key) && value !== null && !time(value)) throw error('Please enter a time as HH:MM.');
        next[key] = value;
      }
    }
    if ((next.from === null) !== (next.to === null)) throw error('Please set both times or clear both.');
    if (!wasOn && next.on) { next.sent = 0; next.resetAt = this.now(); next.ownInput = this.lastInput(session) || 0; next.sessionKey = this.sessionKey?.(session) || null; }
    if (!next.on) next.state = 'off';
    else if (!wasOn && changes.on === true) next.state = 'waiting';
    if (!this.items.has(session) && this.items.size >= 500) {
      const old = [...this.items].find(([, v]) => !v.on);
      if (!old) throw error('There are already 500 timers.');
      this.items.delete(old[0]);
    }
    if (by) next.by = by; else delete next.by;
    this.items.delete(session); this.items.set(session, next); this.save();
    return this.get(session);
  }

  async tick() {
    if (this.busy) return 0;
    this.busy = true;
    let count = 0;
    try {
      for (const [s, i] of this.items) {
        try {
          const v = this.view(s, i);
          if (v.state !== 'waiting' || v.why) continue;
          const text = i.text;
          let began = false;
          const begin = (look) => {
            const current = this.view(s, i);
            if (this.items.get(s) !== i || i.text !== text || current.state !== 'waiting' || current.why || (this.sessionKey && look?.pid !== i.sessionKey)) return false;
            i.state = 'sending'; i.sent++; i.lastAt = this.now();
            this.save(); began = true;
            return true;
          };
          const why = await this.send(s, text, begin);
          if (began) {
            if (why) i.state = 'failed';
            else { i.state = 'waiting'; i.ownInput = this.lastInput(s) || 0; count++; this.log({ action: 'nudge', session: s, n: i.sent }); }
            this.save();
          }
        } catch {
          if (i.state === 'sending') { i.state = 'failed'; try { this.save(); } catch {} }
        }
      }
    } finally { this.busy = false; }
    return count;
  }
  start(everyMs = 5000) {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(() => {}), everyMs);
    this.timer.unref?.();
  }
  stop() { clearInterval(this.timer); this.timer = null; }
}
