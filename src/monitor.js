// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Status monitor: every `status.intervalSec` seconds (default 5), for every tmux session (and
// every configured one that is missing), work out what it is doing (src/state.js) and keep a
// card for the overview page and the "Needs you" inbox. It also has your prompts and the
// agents' answers copied from the transcripts into the Replies files and the history
// (src/import.js), so they outlive Claude Code's own clean-up of old transcripts.
//
// Read-only: one tmux call per session (display-message -p, capture-pane -p), `ps` for the
// process tree, Claude Code's status files and transcripts.
import fs from 'node:fs';
import { listSessions, target, tmux, SPLIT } from './tmux.js';
import { claudeHome, claudeInstances, matchSessions, processTable, tasksOf } from './claude.js';
import { TranscriptReader } from './transcripts.js';
import { CodexSummary } from './codex-transcripts.js';
import { codexHome, matchCodexSessions } from './codex-sessions.js';
import { detectState, LABELS, NEEDS_YOU, screenBackground, screenDialog, screenMode } from './state.js';
import { TranscriptImport } from './import.js';
import { screenAnswers } from './answers.js';
import { zoned } from './time.js';

// Fields are separated by visible text: tmux 3.8 prints "_" for a tab in a format.
const SEP = '|:|';
const INFO = ['#{pane_pid}', '#{pane_current_command}', '#{pane_current_path}', '#{window_activity}', '#{alternate_on}', '#{pane_width}'].join(SEP);
const SUMMARY_BYTES = 4 * 1024 * 1024; // for the summary, read this much of the end of a transcript
const CHUNKS_PER_TICK = 6;

async function pane(cfg, name) {
  const t = target(name);
  const out = await tmux(cfg, ['display-message', '-p', '-t', t, INFO, ';', 'display-message', '-p', '-t', t, SPLIT, ';', 'capture-pane', '-p', '-J', '-t', t]);
  const nl = out.indexOf('\n');
  const [pid, command, cwd, activity, alt, width] = out.slice(0, nl).split(SEP);
  const rest = out.slice(nl + 1);
  const screen = rest.slice(rest.indexOf(`${SPLIT}\n`) + SPLIT.length + 1).replace(/\n$/, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  return { name, panePid: Number(pid), command, cwd, activity: Number(activity) * 1000 || null, alt: alt === '1', width: Number(width), screen };
}

export class StatusMonitor {
  constructor(cfg, replies = null, history = null, { hint = () => null, codexDetails } = {}) {
    this.cfg = cfg;
    this.history = history; // src/history.js, or null
    this.home = claudeHome(cfg);
    this.hint = hint;
    this.codexDetails = codexDetails;
    this.replies = replies; // LogStore for the Replies files, or null
    this.import = new TranscriptImport(cfg, replies, history);
    this.readers = new Map(); // tmux session → { file, reader }
    this.cards = new Map(); // tmux session → card
    this.seen = new Map(); // tmux session → what the last decision was based on (for evidence())
    this.timer = null;
    this.busy = false;
    this.lastMaintain = 0;
    this.listeners = new Set();
    if (history) this.onChange((card, prev) => history.attention(card, prev));
  }

  start() {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.cfg.status.intervalSec * 1000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  // Called with (card, previous state) whenever a session's state changes (for Phase 4).
  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // The questions an agent's transcript says it is waiting with right now: [{ question, options }].
  asked(name) {
    return this.seen.get(name)?.summary?.asked() || [];
  }

  reader(name, file) {
    let r = this.readers.get(name);
    if (r?.file === file) return r.reader;
    if (!file) {
      this.readers.delete(name);
      return null;
    }
    let size = 0;
    try { size = fs.statSync(file).size; } catch { /* gone */ }
    const reader = new TranscriptReader(file, {
      from: Math.max(0, size - SUMMARY_BYTES),
      Summary: file.split('/').pop().startsWith('rollout-') ? CodexSummary : undefined,
      dayOf: (ms) => zoned(new Date(ms), this.cfg.timeZone).date,
    });
    this.readers.set(name, { file, reader });
    return reader;
  }

  async tick(now = Date.now()) {
    if (this.busy) return;
    this.busy = true;
    try {
      const running = await listSessions(this.cfg, { strict: true });
      const panes = [];
      for (const name of running) {
        try { panes.push(await pane(this.cfg, name)); } catch { /* closed meanwhile: the next look tells */ }
      }
      const parent = await processTable();
      const instances = claudeInstances(this.home);
      const matches = matchSessions(this.home, panes, parent, instances);
      const codex = await matchCodexSessions(codexHome(this.cfg), panes, parent, { hint: this.hint, details: this.codexDetails, now });
      const live = new Map(); // transcript → session
      const seen = new Set();
      for (const p of panes) {
        seen.add(p.name);
        // one session's trouble (an unreadable transcript, …) must not freeze the others' status
        try {
          try { this.history?.snapshot(p.name, p.screen, now); } catch (e) { console.warn(`history: ${e.message}`); }
          const m = codex.get(p.name) || matches.get(p.name);
          const provider = codex.has(p.name) ? 'codex' : m.instance || /^(claude|\d+\.\d+\.\d+)$/.test(p.command) ? 'claude' : null;
          if (m.transcript && !live.has(m.transcript)) live.set(m.transcript, p.name);
          const reader = this.reader(p.name, m.transcript);
          if (reader) {
            for (let i = 0; i < CHUNKS_PER_TICK && reader.update() && !reader.caughtUp; i++) await new Promise((r) => setImmediate(r));
          }
          const summary = reader ? reader.summary : null; // only when we know whose transcript it is
          const st = detectState({ running: true, pane: p, claude: m, screen: p.screen, summary, now });
          this.seen.set(p.name, { at: now, pane: p, match: m, summary });
          const asked = this.asked(p.name);
          const tasks = (m.instance && tasksOf(this.home, m.instance.sessionId)) || summary?.taskList() || [];
          this.update(p.name, st, now, {
            provider,
            how: m.how,
            catchingUp: reader ? !reader.caughtUp : false,
            lastActivity: Math.max(p.activity || 0, summary?.lastTime || 0) || null,
            lastRecord: summary?.lastTime || null,
            promptAt: summary?.lastPrompt?.time || null,
            task: summary?.currentTask(tasks) || null,
            tasks: tasks.length ? tasks : null,
            conversation: m.instance?.sessionId || null,
            limit: summary?.limit || null,
            // for "Needs you": the choices of a dialog on the screen, or else room for a written answer
            answers: provider !== 'codex' && NEEDS_YOU.has(st.state) ? screenAnswers(p.screen, p.width, asked) : null,
            canWrite: provider !== 'codex' && ['question', 'error'].includes(st.state) && !screenDialog(p.screen),
            background: screenBackground(p.screen),
            mode: provider === 'claude' ? screenMode(p.screen) : null,
            context: summary?.context ?? null,
            rateLimits: summary?.rateLimits ?? null,
            outputToday: summary && summary.outputToday.day === zoned(new Date(now), this.cfg.timeZone).date ? summary.outputToday.tokens : null,
            version: m.instance?.version || summary?.version || null,
            title: m.instance?.name || null,
            command: p.command,
            fullScreen: p.alt,
          });
        } catch (e) {
          console.warn(`status ${p.name}: ${e.message}`);
          this.update(p.name, { state: 'unknown', reason: `could not be checked: ${e.message}` }, now, { command: p.command });
        }
      }
      for (const name of this.cfg.sessions) {
        if (seen.has(name) || running.includes(name)) continue;
        seen.add(name);
        this.update(name, detectState({ running: false }), now, {});
      }
      for (const name of [...this.cards.keys()]) {
        if (!seen.has(name) && !running.includes(name)) { this.cards.delete(name); this.readers.delete(name); this.seen.delete(name); }
      }
      try {
        this.history?.lookedAt([...this.cards.values()].filter((c) => c.state === 'working' || c.state === 'permission').map((c) => c.name), new Set([...seen, ...running]), now);
      } catch (e) { console.warn(`history: ${e.message}`); }
      await this.import.step(live, { panes, instances });
      if (now - this.lastMaintain > 3600e3) {
        this.lastMaintain = now;
        this.maintaining = this.maintain(now); // in small steps beside the next looks
      }
    } catch (e) {
      console.warn(`status: ${e.message}`);
    } finally {
      this.busy = false;
    }
  }

  async maintain(now) {
    try { await this.replies?.maintain(new Date(now)); } catch (e) { console.warn(`replies clean-up: ${e.message}`); }
    try { await this.history?.maintain(now); } catch (e) { console.warn(`history clean-up: ${e.message}`); }
  }

  update(name, st, now, extra) {
    const prev = this.cards.get(name);
    const changed = !prev || prev.state !== st.state;
    const card = {
      name,
      state: st.state,
      label: LABELS[st.state],
      reason: st.reason,
      since: changed ? now : prev.since,
      needsYou: NEEDS_YOU.has(st.state),
      question: st.question || null,
      permission: st.permission || null,
      error: st.error || null,
      checkedAt: now,
      provider: null,
      ...extra,
    };
    this.cards.set(name, card);
    if (!prev) { try { this.history?.resume(card); } catch (e) { console.warn(`history: ${e.message}`); } }
    if (changed && prev) for (const fn of this.listeners) { try { fn(card, prev.state); } catch (e) { console.warn(e); } }
  }

  // What the current card of a session is based on, for a "Wrong status?" report. null if the
  // session is not known.
  evidence(name) {
    const card = this.cards.get(name);
    if (!card) return null;
    const s = this.seen.get(name);
    const t = s?.summary;
    return {
      session: name,
      card: { state: card.state, reason: card.reason, since: card.since, question: card.question, permission: card.permission, error: card.error },
      claude: s ? { version: card.version, how: s.match.how, status: s.match.instance?.status ?? null, statusAt: s.match.instance?.statusAt ?? null } : null,
      pane: s ? { command: s.pane.command, fullScreen: s.pane.alt, seenAt: s.at } : null,
      transcript: t ? {
        lastRecord: t.lastTime, turnEnded: t.turnEnded, interrupted: t.interrupted, error: t.error?.text ?? null,
        pendingTools: [...t.pending.values()].map((x) => x.name), lastReplyEnd: t.lastReply ? t.lastReply.text.slice(-600) : null,
      } : null,
      screen: s ? s.pane.screen : [],
    };
  }

  // For the API: cards in tmux order (configured missing ones last) and the inbox, oldest first.
  snapshot() {
    const cards = [...this.cards.values()];
    const needsYou = cards.filter((c) => c.needsYou).sort((a, b) => a.since - b.since);
    return { cards, needsYou };
  }
}
