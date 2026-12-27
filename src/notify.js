// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Notifications through ntfy (https://ntfy.sh, self-hosted): a message when a session needs
// you (permission prompt, question), stops with an error, or finishes a piece of work.
//
// It listens to the status monitor's state changes. A change only leads to a message if the
// session is still in that state after notify.delaySec (so a prompt you answer right away
// doesn't buzz your phone), the event is switched on (globally and for that session), and it's
// not quiet hours. Nothing is sent for the states found when coord-dash starts.
// Settings are read at send time, so changes on the Settings page apply at once.
import { zoned } from './time.js';

const WORK = new Set(['working', 'permission']); // a piece of work: from leaving idle until idle again
const RETRIES_MS = [10e3, 30e3, 90e3];
const HISTORY = 30;

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

// Is `when` inside quiet hours from–to (HH:MM, in time zone tz)? A range like 22:00–07:00
// runs past midnight; from = to means no quiet hours.
export function inQuietHours(when, { from, to }, tz) {
  const t = minutes(zoned(when, tz).time);
  const a = minutes(from);
  const b = minutes(to);
  if (a === b) return false;
  return a < b ? t >= a && t < b : t >= a || t < b;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const span = (ms) => {
  const m = Math.round(ms / 60e3);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

// The ntfy message for an event. Titles use only the session name (letters, digits, - and _)
// and fixed words: they travel in an HTTP header. Text from the agent only with notify.details.
export function buildMessage(kind, card, { details = false, link = '', workedMs = 0 } = {}) {
  const n = card.name;
  let title;
  let body;
  let tags;
  let priority = 4;
  if (kind === 'needsYou' && card.state === 'permission') {
    title = `${n} needs permission`;
    tags = 'warning';
    const p = card.permission;
    body = details && p ? clip([...(p.context || []).slice(0, 3), p.question].filter(Boolean).join('\n'), 400) : 'Open coord-dash to answer.';
  } else if (kind === 'needsYou') {
    title = `${n} is waiting for your answer`;
    tags = 'question';
    body = details && card.question ? clip(card.question, 400) : 'Open coord-dash to answer.';
  } else if (kind === 'error') {
    title = `${n} stopped with an error`;
    tags = 'x';
    body = details && card.error ? clip(card.error, 300) : 'Open coord-dash to see what happened.';
  } else if (kind === 'finished') {
    title = `${n} finished`;
    tags = 'white_check_mark';
    priority = 3;
    body = `Worked for ${span(workedMs)}, idle now.`;
  } else {
    title = 'coord-dash test';
    tags = 'bell';
    priority = 3;
    body = 'Notifications work.';
  }
  // needs you: to its question in "Needs you", where it can be answered; else to its terminal
  const page = kind === 'test' ? '/overview' : `${kind === 'needsYou' ? '/overview' : '/'}?focus=${encodeURIComponent(n)}`;
  const click = link ? `${link}${page}` : null;
  return { title, body, tags, priority, click };
}

export class Notifier {
  constructor(cfg, { monitor = null, fetchFn = (...a) => fetch(...a), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    Object.assign(this, { cfg, monitor, fetchFn, now, setTimer, clearTimer });
    this.timers = new Map(); // session → pending check
    this.workStart = new Map(); // session → when its current piece of work started
    this.history = []; // newest first: { time, session, kind, title, status: sent|failed|skipped, note }
    if (monitor) monitor.onChange((card, prev) => this.onChange(card, prev));
  }

  record(entry) {
    this.history.unshift({ time: this.now(), ...entry });
    this.history.length = Math.min(this.history.length, HISTORY);
  }

  onChange(card, prev) {
    const name = card.name;
    if (WORK.has(card.state) && !WORK.has(prev)) this.workStart.set(name, card.since);
    let kind = null;
    let workedMs = 0;
    if (card.state === 'permission' || card.state === 'question') kind = 'needsYou';
    else if (card.state === 'error') kind = 'error';
    else if (card.state === 'idle' && this.workStart.has(name)) {
      workedMs = card.since - this.workStart.get(name);
      if (workedMs >= this.cfg.notify.finishedMinutes * 60e3) kind = 'finished';
    }
    if (!WORK.has(card.state)) this.workStart.delete(name);
    this.clearTimer(this.timers.get(name));
    this.timers.delete(name);
    if (!kind) return;
    const t = this.setTimer(() => {
      this.timers.delete(name);
      this.fire(name, card, kind, workedMs);
    }, this.cfg.notify.delaySec * 1000);
    t?.unref?.();
    this.timers.set(name, t);
  }

  // Why an event would not be sent right now, or null.
  blockedBy(kind, name) {
    const n = this.cfg.notify;
    if (!n.enabled) return 'notifications are off';
    if (!n.server || !n.topic) return 'no ntfy server or topic set';
    if (!n.events[kind]) return 'this event is switched off';
    if (n.sessions[name]?.[kind] === false) return 'switched off for this agent';
    const q = this.cfg.quiet;
    if (q.enabled && inQuietHours(new Date(this.now()), q, this.cfg.timeZone)) {
      const allowed = (kind === 'needsYou' && q.allowNeedsYou) || (kind === 'error' && q.allowError);
      if (!allowed) return 'quiet hours';
    }
    return null;
  }

  async fire(name, card, kind, workedMs) {
    const cur = this.monitor?.cards.get(name);
    if (this.monitor && (!cur || cur.state !== card.state || cur.since !== card.since)) return; // moved on meanwhile
    const msg = buildMessage(kind, cur || card, { details: this.cfg.notify.details, link: this.cfg.notify.link, workedMs });
    const why = this.blockedBy(kind, name);
    if (why) {
      this.record({ session: name, kind, title: msg.title, status: 'skipped', note: why });
      return;
    }
    await this.deliver(name, kind, msg, { still: () => this.blockedBy(kind, name) });
  }

  // An orchestrator run needs a decision, or failed. The caller sends each one only once. Same
  // rules and quiet hours as for an agent; the task's text only with notify.details.
  async run(run, kind) {
    const n = this.cfg.notify;
    const title = run.dev ? `Development: ${{ asks: 'the lead has a question', blocked: 'needs your help', ready: 'the goal is reached' }[run.state] || run.label}` : kind === 'error' ? 'Orchestrator: a run failed' : run.state === 'awaiting_approval' ? 'Orchestrator: a patch waits for your decision' : `Orchestrator: a run is ${run.state}`;
    const msg = {
      title, tags: kind === 'error' ? 'x' : run.state === 'awaiting_approval' ? 'ballot_box_with_check' : 'warning', priority: 4,
      body: n.details ? clip([run.goal.split('\n')[0], run.reason].filter(Boolean).join('\n'), 400) : 'Open coord-dash to look at it.',
      click: n.link ? `${n.link}${run.dev ? '/chat?dev=' : '/orchestrator?run='}${encodeURIComponent(run.id)}` : null,
    };
    const why = this.blockedBy(kind, 'orchestrator');
    if (why) this.record({ session: 'orchestrator', kind, title, status: 'skipped', note: why });
    else await this.deliver('orchestrator', kind, msg, { still: () => this.blockedBy(kind, 'orchestrator') });
  }

  // Send with retries (network errors, 429, 5xx). Returns { ok, error }.
  // still: asked before every attempt; what it says is why not (any more).
  async deliver(session, kind, msg, { retries = RETRIES_MS, still = () => null } = {}) {
    for (let attempt = 0; ; attempt++) {
      const why = still();
      if (why) {
        this.record({ session, kind, title: msg.title, status: 'skipped', note: why });
        return { ok: false, error: why };
      }
      const r = await this.post(msg);
      if (r.ok) {
        this.record({ session, kind, title: msg.title, status: 'sent', note: attempt ? `after ${attempt} retr${attempt === 1 ? 'y' : 'ies'}` : null });
        return r;
      }
      if (!r.retry || attempt >= retries.length) {
        console.warn(`notify: ${msg.title}: ${r.error}`);
        this.record({ session, kind, title: msg.title, status: 'failed', note: r.error });
        return r;
      }
      await new Promise((res) => { const t = this.setTimer(res, retries[attempt]); t?.unref?.(); });
    }
  }

  async post(msg) {
    const n = this.cfg.notify;
    const headers = { 'Content-Type': 'text/plain; charset=utf-8', Title: msg.title, Priority: String(msg.priority), Tags: msg.tags };
    if (msg.click) headers.Click = msg.click;
    if (n.token) headers.Authorization = `Bearer ${n.token}`;
    try {
      const res = await this.fetchFn(`${n.server}/${encodeURIComponent(n.topic)}`, {
        method: 'POST', headers, body: msg.body, signal: AbortSignal.timeout(10000), redirect: 'error',
      });
      try { await res.body?.cancel(); } catch { /* the response may already be closed */ }
      if (res.ok) return { ok: true };
      const retry = res.status === 429 || res.status >= 500;
      const hint = res.status === 401 || res.status === 403 ? ' (the server wants an access token, or the token is wrong)' : '';
      return { ok: false, retry, error: `ntfy answered ${res.status}${hint}` };
    } catch (e) {
      const why = e.name === 'TimeoutError' ? 'no answer within 10 s' : e.cause?.code || e.message;
      return { ok: false, retry: true, error: `cannot reach the ntfy server (${why})` };
    }
  }

  // "Send a test notification" on the Settings page: now, no delay, no rules, no retries.
  async test() {
    const n = this.cfg.notify;
    if (!n.server || !n.topic) return { ok: false, error: 'Set the ntfy server and topic first (and save).' };
    const msg = buildMessage('test', { name: 'coord-dash' }, { link: n.link });
    return this.deliver('coord-dash', 'test', msg, { retries: [] });
  }
}
