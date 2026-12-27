// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Agent log: every `log.intervalSec` seconds (default 60), for every tmux session, append the
// lines that scrolled into tmux's history since the last look to that day's log file, and
// rewrite screen.txt with the visible screen. Runs whether or not a browser is open.
//
// Only reads tmux (display-message -p, capture-pane -p). tmux keeps a limited history per
// window (history-limit, often 2000 lines): anything that scrolls past it between two looks is
// gone, which is why the logger looks every minute and says so in the log when it happens.
import { listSessions, target, tmux, SPLIT } from './tmux.js';
import { mark, MARK_RE } from './logstore.js';
import { zoned } from './time.js';

const TAIL = 200; // logged lines remembered per session to line up the next look
const WINDOW = 50; // lines that must match to say "this is where we stopped last time"
const MIN_WINDOW = 5; // fewer is too weak, except when that is all we ever logged
const PEEKS = [300, 3000]; // physical history lines read first; then the whole history

const clean = (l) => l.replace(/\s+$/, '');

// Where does the logged tail end inside `peek` (lines from tmux's history, oldest first)?
// Returns { lines: new lines after it, matched: how many lines fit } or { lines: null } if it
// can't be found; `keep`: only the first `keep` lines of the tail are still what tmux has.
// `complete`: peek starts at the beginning of the history (nothing older exists).
// `expected`: about how many lines are new (how much tmux's history grew), or null if unknown.
//
// The place where the most lines match wins. Output that repeats can match equally well in
// several places: then the one that fits `expected`; without that the earliest (`unsure`: some
// lines may be logged twice, but none are lost).
export function alignNew(tail, peek, complete, expected = null) {
  if (tail.length === 0) return { lines: complete ? peek.slice() : null };
  if (tail.length < WINDOW && !complete) return { lines: null }; // too little to be sure: read everything
  const w = Math.min(tail.length, WINDOW);
  const minW = Math.min(w, MIN_WINDOW);
  // how many lines match, going back from tail[t - 1] and peek[j]
  const matching = (t, j) => {
    let k = 0;
    while (k < t && k <= j && peek[j - k] === tail[t - 1 - k]) k++;
    return k;
  };
  let best = null;
  let same = 0;
  for (let j = peek.length - 1; j >= 0; j--) {
    const k = matching(tail.length, j);
    // fewer than w lines count only where the history itself begins (tmux dropped the older ones)
    if (k < w && !(complete && k === j + 1 && k >= minW)) continue;
    const off = expected === null ? 0 : Math.abs(peek.length - 1 - j - expected);
    same = best && k === best.k ? same + 1 : 1;
    if (!best || k > best.k || (k === best.k && off <= best.off)) best = { j, k, off };
  }
  if (best) return { lines: peek.slice(best.j + 1), matched: best.k, ...(same > 1 && expected === null ? { unsure: true } : {}) };
  // The window grew: tmux took the last lines of its history back onto the screen, so the tail
  // reaches further than the history. Look for the tail without its last lines.
  if (tail.length > WINDOW) {
    for (let drop = 1; drop <= Math.min(tail.length - WINDOW, 150); drop++) {
      for (let j = peek.length - 1; j >= WINDOW - 1; j--) {
        const matched = matching(tail.length - drop, j);
        if (matched < WINDOW) continue;
        const after = peek.slice(j + 1);
        const back = tail.slice(tail.length - drop); // logged already
        let i = 0;
        while (i < after.length && i < back.length && after[i] === back[i]) i++;
        // (nothing new: those lines are still on the screen and will scroll back)
        return { lines: after.slice(i), matched, ...(i < after.length ? { keep: tail.length - drop + i } : {}) };
      }
    }
  }
  return { lines: null };
}

const INFO = '#{pane_id} #{history_size} #{alternate_on} #{session_created}';

// History (joined lines, oldest first) and visible screen of a session, in one tmux call.
// From `-S -n` tmux may start in the middle of a wrapped line, so the first line is dropped
// unless the whole history was read. The last history line is held back: it can be the start
// of a line that wraps onto the visible screen, and is logged complete on the next look.
async function capture(cfg, name, n) {
  const t = target(name);
  const out = await tmux(cfg, [
    'display-message', '-p', '-t', t, INFO, ';',
    'capture-pane', '-p', '-J', '-S', n === Infinity ? '-' : `-${n}`, '-E', '-1', '-t', t, ';',
    'display-message', '-p', '-t', t, SPLIT, ';',
    'capture-pane', '-p', '-J', '-t', t,
  ]);
  const nl = out.indexOf('\n');
  const [paneId, hsStr, alt, created] = out.slice(0, nl).split(' ');
  const hs = Number(hsStr);
  const rest = out.slice(nl + 1);
  const cut = rest.startsWith(`${SPLIT}\n`) ? 0 : rest.indexOf(`\n${SPLIT}\n`) + 1;
  const complete = n === Infinity || n >= hs;
  let hist = hs > 0 ? rest.slice(0, cut).replace(/\n$/, '').split('\n').map(clean) : [];
  if (!complete && hist.length) hist = hist.slice(1);
  const held = hist.length ? hist.pop() : null;
  const screen = rest.slice(cut + SPLIT.length + 1).replace(/\n$/, '').split('\n').map(clean);
  while (screen.length && screen[screen.length - 1] === '') screen.pop();
  return { pane: `${paneId}@${created}`, hs, alt: alt === '1', complete, hist, held, screen };
}

export class AgentLogger {
  constructor(cfg, store) {
    this.cfg = cfg;
    this.store = store;
    this.state = new Map(); // session -> { tail, pane, hs, held, screen, altNoted }
    this.timer = null;
    this.busy = false;
    this.warned = new Set();
    this.lastMaintain = 0;
  }

  start() {
    if (!this.cfg.log.enabled || this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.cfg.log.intervalSec * 1000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  warnOnce(key, msg) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(`agent log: ${msg}`);
  }

  async tick(now = () => new Date()) {
    if (this.busy) return;
    this.busy = true;
    try {
      let names = await listSessions(this.cfg); // [] when no tmux server runs: nothing to do
      if (this.cfg.log.sessions.length) names = names.filter((n) => this.cfg.log.sessions.includes(n));
      for (const name of names) {
        try {
          await this.logSession(name, now());
          this.warned.delete(`session:${name}`);
        } catch (e) {
          this.warnOnce(`session:${name}`, `${name}: ${e.message}`);
        }
      }
      if (Date.now() - this.lastMaintain > 3600e3) {
        this.lastMaintain = Date.now();
        try {
          const removed = await this.store.maintain(now());
          if (removed.length) console.log(`agent log: removed ${removed.length} old day(s)`);
        } catch (e) {
          console.warn(`agent log clean-up: ${e.message}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  async logSession(name, when) {
    let st = this.state.get(name);
    if (!st) {
      // after a restart of coord-dash: go on where the files end
      const was = this.store.readState(name);
      const screen = this.store.readScreen(name)?.replace(/\n$/, '').split('\n').slice(1).join('\n') ?? null;
      st = { tail: this.store.tail(name, TAIL), pane: was.pane ?? null, hs: was.hs ?? null, held: was.held ?? null, screen, altNoted: false };
    }
    const { date, time } = zoned(when, this.cfg.timeZone);
    // how much the history grew since; unknown for another window, or when tmux dropped lines
    const grew = (cap) => (st.pane === cap.pane && st.hs !== null && cap.hs >= st.hs ? cap.hs - st.hs : null);
    let cap;
    let found = null;
    for (const n of [...PEEKS, Infinity]) {
      try {
        cap = await capture(this.cfg, name, n);
      } catch (e) {
        if (n === Infinity && cap && e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') break; // a gigantic history: what was read must do
        throw e;
      }
      const expected = grew(cap);
      // repeated output can only be told apart when the place to look for is surely in the peek
      if (!cap.complete && (expected === null || expected + WINDOW > n)) continue;
      found = alignNew(st.tail, cap.hist, cap.complete, expected);
      if (found.lines || cap.complete) break;
    }
    const restarted = st.pane !== null && st.pane !== cap.pane;
    // in another window a few equal lines (a prompt) don't mean it is the same output
    if (restarted && (found?.matched ?? 0) < WINDOW) found = null;
    const { unsure, keep } = found || {};
    found = found?.lines ?? null;

    let note = found && found.length && st.tail.length === 0 ? 'log started (earlier lines from the tmux scrollback)'
      : unsure && found.length ? 'the output before repeats itself: some lines may be here twice' : null;
    let lines = found;
    if (lines === null) {
      // nothing lined up: a new session, a cleared history, or more output than tmux kept
      lines = cap.hist;
      note = st.tail.length === 0 ? 'log started (earlier lines from the tmux scrollback)'
        : restarted ? 'new tmux window (session restarted?): its scrollback follows'
          : 'could not line up with the lines before: some may be missing or repeated';
    }
    // The window we knew is gone, and with it what was on its screen: keep that in the log.
    if (restarted && found === null && st.screen?.trim()) {
      const last = [...(st.held ? [st.held] : []), ...st.screen.split('\n')].map((l) => (MARK_RE.test(l) ? ` ${l}` : l));
      this.store.append(name, date, `${mark(date, time, 'the last screen of the window before')}\n${last.join('\n')}\n`);
      st.screen = null; // written: not again if the next step fails
    }
    if (cap.alt && !st.altNoted && cap.hs === 0) {
      st.altNoted = true;
      this.store.append(name, date, `${mark(date, time, 'full-screen mode: only the visible screen is kept (screen.txt)')}\n`);
    }
    if (!cap.alt) st.altNoted = false;
    if (lines.length) {
      // A line that looks like our own time stamp is indented, so it can't be taken for one.
      const safe = lines.map((l) => (MARK_RE.test(l) ? ` ${l}` : l));
      this.store.append(name, date, `${mark(date, time, note)}\n${safe.join('\n')}\n`);
      st.tail = [...(restarted && found === null ? [] : st.tail.slice(0, keep)), ...lines].slice(-TAIL);
    } else if (restarted && found === null) st.tail = [];
    if (st.pane !== cap.pane || st.hs !== cap.hs || st.held !== cap.held) {
      Object.assign(st, { pane: cap.pane, hs: cap.hs, held: cap.held });
      this.store.writeState(name, { pane: st.pane, hs: st.hs, held: st.held?.slice(0, 10000) ?? null });
    }
    this.state.set(name, st);
    const screen = cap.screen.join('\n');
    if (screen !== st.screen) {
      st.screen = screen;
      this.store.writeScreen(name, `${mark(date, time, `visible screen of ${name}`)}\n${screen}\n`);
    }
  }
}
