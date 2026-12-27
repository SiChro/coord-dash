// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Live view: one poller per watched session, shared by all browser tabs.
import { snapshot } from './tmux.js';

const PEEK = 60; // history lines read on every poll to find what scrolled off since the last one
export const MAX_HISTORY = 3000; // scrollback lines kept per session and sent to new viewers

// capture-pane -e only emits colour changes, so a line can depend on the lines before it.
// Prefix every line with the attributes active at its start so lines can be sent separately.
const SGR = /\x1b\[([0-9;:]*)m/g;
export function selfContained(lines) {
  let state = [];
  return lines.map((l) => {
    const out = `\x1b[0m${state.join('')}${l}`;
    for (const m of l.matchAll(SGR)) {
      if (m[1] === '' || m[1] === '0') state = [];
      else if (m[1].startsWith('0;')) state = [m[0]];
      else if (state.push(m[0]) > 24) state.shift();
    }
    return out;
  });
}
export const plain = (l) => l.replace(/\x1b\[[0-9;:]*m/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

const MAX_BACKLOG = 1024 * 1024; // bytes waiting for a browser that has stopped reading

export function sse(res, event, data) {
  // a sleeping phone or a stalled connection: drop it, the page reconnects and gets the current screen
  if (res.writableLength > MAX_BACKLOG) { res.destroy(); return; }
  res.write(`event: ${event}\ndata: ${data}\n\n`);
}

// One poller per watched session, shared by all browser tabs, stopped when nobody watches.
// It keeps the session's scrollback and sends viewers only the lines that are new since the
// last poll; a new viewer (or anything it can't line up) gets the full history ("reset").
export class Watcher {
  constructor(cfg, name, onEmpty) {
    Object.assign(this, { cfg, name, onEmpty, clients: new Set(), timer: null, busy: false });
    this.clear();
  }
  clear() {
    Object.assign(this, { key: null, hs: 0, history: [], screen: null, screenJson: null, gone: null });
  }
  add(res) {
    this.clients.add(res);
    if (this.screen) sse(res, 'screen', JSON.stringify({ ...this.screen, reset: true, hist: this.history }));
    else if (this.gone) sse(res, 'gone', this.gone);
    if (!this.timer) {
      this.tick();
      this.timer = setInterval(() => this.tick(), this.cfg.pollMs);
    }
  }
  remove(res) {
    this.clients.delete(res);
    if (this.clients.size === 0) {
      clearInterval(this.timer);
      this.onEmpty(this.name);
    }
  }
  // Which of the peeked history lines are new? Returns them, or null if they can't be lined up.
  newLines(snap) {
    const peek = snap.hist;
    const peekPlain = peek.map(plain);
    const tail = this.history.slice(-PEEK).map(plain);
    const guess = snap.hs - this.hs;
    const tries = guess >= 0 && guess <= peek.length ? [guess] : [];
    for (let d = 0; d <= peek.length; d++) if (d !== guess) tries.push(d);
    for (const d of tries) {
      const overlap = peek.length - d;
      if (overlap === 0) {
        if (this.history.length === 0 && snap.hs === peek.length) return selfContained(peek);
        continue;
      }
      const w = Math.min(overlap, 30, tail.length);
      if (w === 0) continue;
      let ok = true;
      for (let i = 1; i <= w && ok; i++) ok = peekPlain[overlap - i] === tail[tail.length - i];
      if (ok) return selfContained(peek).slice(overlap);
    }
    return null;
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      let snap = await snapshot(this.cfg, this.name, PEEK);
      const key = `${snap.pane} ${snap.screen.cols}`;
      let hist = key === this.key ? this.newLines(snap) : null;
      const reset = hist === null;
      if (reset) {
        snap = await snapshot(this.cfg, this.name, MAX_HISTORY);
        hist = this.history = selfContained(snap.hist);
        this.key = `${snap.pane} ${snap.screen.cols}`;
      } else if (hist.length) {
        this.history.push(...hist);
        if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
      }
      this.hs = snap.hs;
      this.gone = null;
      const screenJson = JSON.stringify(snap.screen);
      if (reset || hist.length || screenJson !== this.screenJson) {
        this.screen = snap.screen;
        this.screenJson = screenJson;
        const data = JSON.stringify({ ...snap.screen, reset, hist });
        for (const c of this.clients) sse(c, 'screen', data);
      }
    } catch {
      if (!this.gone) {
        this.clear();
        this.gone = JSON.stringify({ error: `tmux session "${this.name}" not found` });
        for (const c of this.clients) sse(c, 'gone', this.gone);
      }
    } finally {
      this.busy = false;
    }
  }
}
