// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The summary: what every agent did in a period (for example overnight), what waits for you, how
// much of the plan's allowance it took, and whether something is wrong with the server. Counted
// from the history (src/history.js); nothing is written by an AI and nothing is sent anywhere,
// except the short notification below if you switch it on.
import fs from 'node:fs';
import path from 'node:path';
import { addDays, instantOf, zoned } from './time.js';

export const PERIODS = ['night', 'day', 'yesterday', 'week'];

// { from, to } in ms. night: since the evening (summary.from) before; day: the last 24 hours;
// yesterday: that calendar day; week: the last 7 days.
export function periodOf(name, cfg, now = Date.now()) {
  const tz = cfg.timeZone;
  const today = zoned(new Date(now), tz).date;
  if (name === 'day') return { from: now - 86400e3, to: now };
  if (name === 'week') return { from: now - 7 * 86400e3, to: now };
  if (name === 'yesterday') return { from: instantOf(addDays(today, -1), '00:00', tz), to: instantOf(today, '00:00', tz) };
  const evening = instantOf(today, cfg.summary.from, tz);
  return { from: evening <= now ? evening : instantOf(addDays(today, -1), cfg.summary.from, tz), to: now };
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

// How long an agent worked within the period, without waiting for your permission.
export function workedMs(pieces, from, to) {
  const inside = (a, b) => Math.max(0, Math.min(b, to) - Math.max(a, from));
  return pieces.reduce((ms, w) => ms + Math.max(0, inside(w.from, w.to) - w.pauses.reduce((p, [a, b]) => p + inside(a, b), 0)), 0);
}

// One agent's events of the period, counted. events: rows of the history, oldest first.
export function countAgent(events) {
  const a = { prompts: 0, replies: 0, commands: 0, tests: 0, testsFailed: 0, lastTest: null, files: 0, subagents: 0, commits: [], commitCount: 0, errors: 0, lastError: null, asked: 0, lastReply: null };
  const files = new Set();
  for (const e of events) {
    if (e.kind === 'prompt') a.prompts++;
    else if (e.kind === 'reply') { a.replies++; a.lastReply = { id: e.id, time: e.time }; } else if (e.kind === 'command') a.commands++;
    else if (e.kind === 'agent') a.subagents++;
    else if (e.kind === 'edit') { if (e.status !== 'failed' && e.status !== 'not run') files.add(e.title.replace(/^(Wrote|Edited) /, '')); } else if (e.kind === 'error') { a.errors++; a.lastError = { time: e.time, text: e.title }; } else if (e.kind === 'commit') {
      a.commitCount++;
      a.commits = [...a.commits, { time: e.time, title: e.title, sha: e.ref }].slice(-20);
    } else if (e.kind === 'test') {
      if (e.status === 'not run') continue;
      a.tests++;
      if (e.status === 'failed') a.testsFailed++;
      if (e.status === 'ok' || e.status === 'failed') a.lastTest = { time: e.time, ok: e.status === 'ok' };
    } else if (e.kind === 'attention' && (e.title === 'Needed permission' || e.title === 'Waited for your answer')) a.asked++;
  }
  a.files = files.size;
  return a;
}

export function summarize({ history, monitor = null, usage = null, health = null }, { from, to, now = Date.now() }) {
  const cards = new Map((monitor?.snapshot().cards || []).map((c) => [c.name, c]));
  const bySession = new Map();
  for (const e of history.between(from, to)) {
    if (!bySession.has(e.session)) bySession.set(e.session, []);
    bySession.get(e.session).push(e);
  }
  const current = now - to < 60e3; // up to now: then what is going on at the moment counts too
  const work = history.workBetween(from, to, now);
  const agents = [];
  const quiet = [];
  for (const name of new Set([...cards.keys(), ...bySession.keys(), ...work.keys()])) {
    const c = cards.get(name);
    const events = bySession.get(name) || [];
    const a = { ...countAgent(events), workedMs: workedMs(work.get(name) || [], from, to) };
    if (a.lastReply) a.lastReply.text = clip(history.detail(a.lastReply.id) || '', 1500);
    const state = c ? { state: c.state, label: c.label, since: c.since, needsYou: c.needsYou, question: (c.permission ? [...(c.permission.context || []), c.permission.question].filter(Boolean).join('\n') : c.question || c.error) || null } : null;
    const done = c?.tasks ? { done: c.tasks.filter((t) => t.status === 'completed').length, total: c.tasks.length } : null;
    if (!events.length && !a.workedMs && !(current && c?.needsYou) && !(current && c?.state === 'missing')) { quiet.push(name); continue; }
    agents.push({ name, now: state, tasks: done, ...a });
  }
  const rank = (a) => (current && a.now?.needsYou ? 0 : current && a.now?.state === 'missing' ? 1 : 2);
  agents.sort((x, y) => rank(x) - rank(y) || y.workedMs - x.workedMs || y.replies - x.replies || (x.name < y.name ? -1 : 1));
  const sum = (k) => agents.reduce((n, a) => n + a[k], 0);
  return {
    from, to, current, counted: !!history.on, agents, quiet: quiet.sort(),
    totals: { workedMs: sum('workedMs'), commits: sum('commitCount'), files: sum('files'), tests: sum('tests'), testsFailed: sum('testsFailed'), errors: sum('errors') },
    usage: history.usageBetween(from, to), windows: current ? usage?.get(now).windows || [] : [],
    server: current ? (health?.last?.items || []).filter((i) => i.level === 'bad' || i.level === 'warn').map(({ label, value, level, note }) => ({ label, value, level, note })) : [],
  };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const span = (ms) => { const m = Math.round(ms / 60e3); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ''}`.trim(); };

// The notification: names and counts only, never text from the agents.
export function summaryMessage(s, { link = '' } = {}) {
  const waiting = s.agents.filter((a) => a.now?.needsYou);
  const worked = s.agents.filter((a) => a.workedMs >= 60e3).sort((x, y) => y.workedMs - x.workedMs);
  const names = (list, f = (a) => a.name) => list.slice(0, 5).map(f).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '');
  const failing = s.agents.filter((a) => a.lastTest && !a.lastTest.ok);
  const bad = s.server.filter((i) => i.level === 'bad');
  const lines = [
    waiting.length ? `${waiting.length === 1 ? 'Needs' : 'Need'} you: ${names(waiting)}` : 'Nobody is waiting for you.',
    s.counted === false ? 'What the agents did was not counted: the history is switched off or not available.' : worked.length ? `Worked: ${names(worked, (a) => `${a.name} (${span(a.workedMs)})`)}` : 'No agent worked.',
    [s.totals.commits ? plural(s.totals.commits, 'commit') : null, s.totals.files ? `${plural(s.totals.files, 'file')} changed` : null, s.totals.errors ? plural(s.totals.errors, 'error') : null].filter(Boolean).join(', '),
    failing.length ? `Last test run failed: ${names(failing)}` : '',
    bad.length ? `Server: ${bad.slice(0, 4).map((i) => `${i.label} ${i.value}`).join(', ')}` : '',
  ];
  return { title: 'Morning summary', body: lines.filter(Boolean).join('\n'), tags: 'sunrise', priority: waiting.length || bad.length ? 4 : 3, click: link ? `${link}/summary` : null };
}

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const LATE_MIN = 120; // coord-dash was off at the time: still send it up to this much later

// Sends it once a day at summary.time. Quiet hours don't hold it back: the time was chosen for it.
export class SummaryTimer {
  constructor(cfg, { notifier, make }) {
    Object.assign(this, { cfg, notifier, make });
    this.file = path.join(cfg.stateDir, 'summary-sent.json');
    this.last = null; // { day, time, sent }: when it was last due; sent: false = not wanted then
    this.setting = null;
    this.timer = null;
  }

  // In a file, so that a restart doesn't send it again.
  remember(last) {
    this.last = last;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.file, JSON.stringify(last), { mode: 0o600 });
    } catch { /* kept in memory */ }
  }

  async tick(now = Date.now()) {
    const { date, time: clock } = zoned(new Date(now), this.cfg.timeZone);
    const { time } = this.cfg.summary;
    if (!this.last) { try { this.last = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { this.last = {}; } }
    const n = this.cfg.notify;
    const wanted = !!(this.cfg.summary.notify && n.enabled && n.server && n.topic);
    const setting = `${wanted} ${time}`;
    const justSet = this.setting !== null && this.setting !== setting;
    this.setting = setting;
    let day = date;
    let late = minutes(clock) - minutes(time);
    if (late < 0 && late + 1440 <= LATE_MIN) { day = addDays(date, -1); late += 1440; } // yesterday's, after midnight
    if (late < 0 || (this.last.day === day && (this.last.sent || this.last.time === time))) return null;
    // switched on, or set to a time, that had passed already: from tomorrow
    if (!wanted || late > LATE_MIN || (justSet && late > 0)) { this.remember({ day, time, sent: false }); return null; }
    const msg = summaryMessage(this.make(now), { link: n.link }); // if this fails: again at the next tick
    this.remember({ day, time, sent: true });
    return this.notifier.deliver('all agents', 'summary', msg);
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch((e) => console.warn(`summary: ${e.message}`)); }, 20e3);
    this.timer.unref?.();
  }
}
