// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// How much of the Claude plan's allowance is used: the 5-hour window and the week.
//
// Two sources, both read-only and local; coord-dash never signs in anywhere for this:
// - scripts/claude-usage.mjs, which Claude Code itself runs after each answer once you switched it
//   on (node setup-claude.js --usage), leaves one small file per conversation in <stateDir>/usage/.
//   The newest answer of any agent counts: they share one plan.
// - an agent's transcript says when a limit was reached and until when. That works without setup.
import fs from 'node:fs';
import path from 'node:path';

export const WINDOWS = [
  { id: 'five_hour', label: '5 hours', short: '5 h', ms: 5 * 3600e3 },
  { id: 'seven_day', label: 'Week', short: 'week', ms: 7 * 86400e3 },
];
export const WARN_PCT = 80;
const KEEP_MS = 14 * 86400e3;
const FILE_RE = /^([0-9a-f-]{8,64})\.json$/i;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// The files the script left: [{ id, at, five_hour, seven_day, context }]. Odd ones are skipped.
export function readUsageFiles(dir, now = Date.now()) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    const id = n.match(FILE_RE)?.[1];
    if (!id) continue;
    try {
      const file = path.join(dir, n);
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 10000) continue;
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      const at = num(d.at);
      if (at === null || at > now + 60e3) continue;
      const win = (w) => {
        const used = num(w?.used);
        return used === null ? null : { used: Math.min(100, Math.max(0, used)), resetsAt: num(w.resetsAt) === null ? null : w.resetsAt * 1000 };
      };
      out.push({ id, at, unsure: d.unsure === true, five_hour: win(d.five_hour), seven_day: win(d.seven_day), context: { used: num(d.context?.used), size: num(d.context?.size) } });
    } catch { /* being replaced, or not ours */ }
  }
  return out;
}

// The state of each window now. limits: limits reached according to the transcripts,
// [{ type, resetsAt, time }]. After the end of a window nothing is known (used: null, ended: true)
// until the next answer. `unsure` numbers (from before the display was switched on, so of unknown
// age) only count while there are no others.
export function currentWindows(files, limits, now = Date.now()) {
  return WINDOWS.map((w) => {
    const base = { id: w.id, label: w.label, short: w.short, ms: w.ms, used: null, at: null, unsure: false, resetsAt: null, limited: false, ended: false };
    const all = files.filter((f) => f[w.id]);
    const over = (f) => (f[w.id].resetsAt !== null ? f[w.id].resetsAt <= now : f.at + w.ms <= now);
    const live = all.filter((f) => !over(f));
    const newest = live.filter((f) => !f.unsure).sort((a, b) => b.at - a.at)[0]
      || live.sort((a, b) => (b[w.id].resetsAt || 0) - (a[w.id].resetsAt || 0) || b[w.id].used - a[w.id].used)[0];
    const hit = limits.filter((l) => l.type === w.id && l.resetsAt > now).sort((a, b) => b.time - a.time)[0];
    if (hit && (!newest || newest.unsure || hit.time >= newest.at)) return { ...base, used: 100, at: hit.time, resetsAt: hit.resetsAt, limited: true };
    if (!newest) return all.length ? { ...base, at: Math.max(...all.map((f) => f.at)), ended: true } : base;
    const { used, resetsAt } = newest[w.id];
    return { ...base, used, at: newest.at, unsure: !!newest.unsure, resetsAt, limited: used >= 100 };
  });
}

export class Usage {
  constructor(cfg, { monitor = null, history = null } = {}) {
    Object.assign(this, { cfg, monitor, history });
    this.dir = path.join(cfg.stateDir, 'usage');
    this.cache = null;
    this.timer = null;
    this.lastSweep = 0;
  }

  // { setUp, windows, tokensToday }; read at most every 2 s.
  get(now = Date.now()) {
    if (this.cache && now - this.cache.now < 2000 && now >= this.cache.now) return this.cache;
    const files = readUsageFiles(this.dir, now);
    const cards = this.monitor ? this.monitor.snapshot().cards : [];
    const limits = cards.map((c) => c.limit).filter(Boolean);
    this.contexts = new Map(files.map((f) => [f.id, f.context]));
    this.cache = {
      now, setUp: files.length > 0, warnPct: WARN_PCT, windows: currentWindows(files, limits, now),
      tokensToday: cards.reduce((n, c) => n + (c.outputToday || 0), 0),
    };
    return this.cache;
  }

  // The size of a conversation, as Claude Code reports it: { used (%), size (tokens) } or null.
  contextOf(id, now = Date.now()) {
    this.get(now);
    return (id && this.contexts.get(id)) || null;
  }

  // For the strip under the header, in the form of src/health.js. Never red for the server's sake:
  // only a reached limit is.
  items(now = Date.now()) {
    return this.get(now).windows.filter((w) => w.used !== null).map((w) => ({
      id: `usage:${w.id}`, label: `Claude ${w.short}`, value: `${Math.round(w.used)}%`,
      level: w.limited ? 'bad' : w.used >= WARN_PCT ? 'warn' : 'ok',
      note: w.limited ? 'limit reached' : 'used of the plan’s allowance',
    }));
  }

  // Once a minute: remember the numbers (for the summary), and forget old conversations.
  tick(now = Date.now()) {
    const { windows } = this.get(now);
    try { this.history?.usageSample(windows, now); } catch (e) { console.warn(`usage: ${e.message}`); }
    if (now - this.lastSweep < 3600e3) return;
    this.lastSweep = now;
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return; }
    for (const n of names) {
      if (!FILE_RE.test(n) && !/^[0-9a-f-]{8,64}\.json\.\d+\.tmp$/i.test(n)) continue;
      const file = path.join(this.dir, n);
      try { if (now - fs.lstatSync(file).mtimeMs > KEEP_MS) fs.unlinkSync(file); } catch { /* gone */ }
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 60e3);
    this.timer.unref?.();
  }
}
