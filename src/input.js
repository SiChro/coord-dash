// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The one way anything is typed into a session: messages, keys, and queued messages.
//
// An agent's screen can change between the moment you read it and the moment text arrives: an
// Enter meant for the prompt then approves a permission dialog, or a message meant for Claude
// Code runs as a command because Claude Code has just quit. So, for every input:
// - one at a time per session (two browsers, or the queue and you, never interleave);
// - a fresh look at the screen and the processes right before typing, and again before Enter;
// - if the screen is not a plain prompt, a message is only typed after you confirm (the page
//   asks); a queued message is never typed then, it keeps waiting.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { claudeHome, claudeInstances, matchSessions, processTable } from './claude.js';
import { codexPid } from './codex-sessions.js';
import { screenAnswers } from './answers.js';
import { plain } from './watcher.js';
import { keyArgs, SPLIT, target, tmux } from './tmux.js';
import { isClaudePane, promptBox, screenDialog, screenMenu, screenSessionList, screenWorking, screenMode } from './state.js';

const SEP = '|:|';
const INFO = ['#{pane_id}', '#{pane_pid}', '#{pane_in_mode}', '#{pane_width}', '#{pane_current_command}', '#{pane_current_path}'].join(SEP);
const LONG = 2000; // characters: longer text goes through a paste buffer (tmux limits an argument to ~16 KB)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class InputError extends Error {
  // code: what is in the way (the page asks and sends it back in `confirm`), or 'typed'
  constructor(code, message, extra = {}) {
    super(message);
    Object.assign(this, { code, status: 409, ...extra });
  }
}

export class Input {
  constructor(cfg, { now = Date.now } = {}) {
    this.cfg = cfg;
    this.now = now;
    this.home = claudeHome(cfg);
    this.chain = new Map(); // session → the last input's promise
    this.last = new Map(); // session → when something was last typed from the dashboard
    this.answered = new Map(); // session → { id, at } of the last dialog answered with a button
    this.active = 0;
  }

  // Run fn when every earlier input to this session is done.
  exclusive(name, fn) {
    const run = (this.chain.get(name) || Promise.resolve()).then(async () => {
      this.active++;
      try { return await fn(); } finally { this.active--; }
    });
    const tail = run.catch(() => {});
    this.chain.set(name, tail);
    tail.then(() => { if (this.chain.get(name) === tail) this.chain.delete(name); });
    return run;
  }

  // Wait (at most ms) until nothing is being typed: used when coord-dash stops.
  async settle(ms = 2000) {
    const end = Date.now() + ms;
    while (this.active && Date.now() < end) await sleep(20);
  }

  // Input on behalf of an account: may(session) is asked again right before anything is typed.
  static asking = new AsyncLocalStorage();
  static as(may, fn) { return Input.asking.run(may, fn); }

  // Read-only mode may have been switched on, or the account's right taken away, while an input waited
  // for its turn.
  unlocked(name) {
    const may = Input.asking.getStore();
    if (may && !may(name)) throw Object.assign(new InputError('right', 'Your account may not write to this agent any more: nothing was sent.'), { status: 403 });
    const c = this.cfg.controls;
    if (c.readOnly || c.readOnlySessions.includes(name)) throw Object.assign(new InputError('locked', 'Read-only mode is on: nothing was sent.'), { status: 423 });
  }

  // Only the screen, without finding out which program it is.
  async glance(name) {
    const t = target(name);
    const out = await tmux(this.cfg, ['display-message', '-p', '-t', t, INFO, ';', 'display-message', '-p', '-t', t, SPLIT, ';', 'capture-pane', '-p', '-e', '-J', '-t', t]);
    const nl = out.indexOf('\n');
    const [pane, pid, mode, width, command, ...cwd] = out.slice(0, nl).split(SEP);
    const rest = out.slice(nl + 1);
    const raw = rest.slice(rest.indexOf(`${SPLIT}\n`) + SPLIT.length + 1).replace(/\n$/, '').split('\n');
    const screen = raw.map((l) => plain(l).replace(/\s+$/, ''));
    return { pane, pid: Number(pid), inMode: mode !== '0' && mode !== '', width: Number(width), command, cwd: cwd.join(SEP), screen, raw };
  }

  // What the session shows right now.
  async look(name) {
    const { pid, cwd, ...g } = await this.glance(name);
    const p = { name, panePid: pid, command: g.command, cwd };
    const parent = await processTable();
    const codex = !!codexPid(pid, parent);
    const instance = codex ? { foreground: true } : matchSessions(this.home, [p], parent, claudeInstances(this.home)).get(name).instance;
    const l = { ...g, pid, instance, codex };
    return { ...l, ...judge(l) };
  }

  // Why `l` is not a place to type a message without asking first, or null.
  static obstacle(l, enter, name) {
    if (l.inMode) return new InputError('copymode', `The terminal of ${name} is in tmux's scroll mode (someone scrolled up in it), so text would not reach the agent.`);
    if (l.kind === 'dialog') return new InputError('dialog', `${name} is showing a question right now. Text and Enter would choose an answer, usually "Yes".`, { question: [...l.dialog.context, l.dialog.question, ...l.dialog.options].filter(Boolean).join('\n') });
    if (l.kind === 'menu') return new InputError('dialog', `${name} has a menu open. Text and Enter would pick an entry in it.`);
    if (l.kind === 'sessions') return new InputError('sessions', `${name} shows Claude Code's list of conversations. Text would start a new conversation there.`);
    if (enter && l.kind === 'shell') return new InputError('shell', `Claude Code is not in front in ${name}: this text would run as a command.`);
    return null;
  }

  // Type `text` and press Enter. confirm: codes of obstacles the user has agreed to.
  send(name, text, enter, confirm = []) {
    return this.exclusive(name, async () => {
      let l = await this.look(name);
      let o = Input.obstacle(l, enter, name);
      if (o && !confirm.includes(o.code)) throw o;
      if (o?.code === 'copymode') {
        await tmux(this.cfg, ['send-keys', '-X', '-t', target(name), 'cancel']);
        l = await this.look(name);
        o = Input.obstacle(l, enter, name);
        if (o && !confirm.includes(o.code)) throw o;
      }
      this.unlocked(name);
      await this.type(name, text);
      if (enter) await this.enter(name, l, confirm);
    });
  }

  async type(name, text) {
    this.last.set(name, this.now());
    const t = target(name);
    if (text.includes('\n') || text.length > LONG) {
      // One bracketed paste, so newlines don't submit early. A buffer of its own for every
      // message: with a shared one, two messages at once end up in the wrong session.
      const buf = `coord-dash-${randomUUID()}`;
      await tmux(this.cfg, ['load-buffer', '-b', buf, '-'], text);
      await tmux(this.cfg, ['paste-buffer', '-p', '-d', '-b', buf, '-t', t]);
    } else {
      // tmux takes a ";" at the end of an argument as "next command": escape it
      await tmux(this.cfg, ['send-keys', '-t', t, '-l', '--', text.replace(/;$/, '\\;')]);
    }
  }

  // Enter after typing, unless the screen has changed into something else meanwhile.
  async enter(name, before, confirm = []) {
    await sleep(150); // let the program take in the text first
    const typed = (why) => new InputError('typed', `The text is in ${name}'s input box, but Enter was not pressed: ${why} Look at the agent, then press Enter there or clear the line.`);
    let l;
    try { l = await this.look(name); } catch (e) { throw typed(`the terminal did not answer (${e.message}).`); }
    if (l.pane !== before.pane) throw typed('another window is in front now.');
    if (l.inMode) throw typed('the terminal went into scroll mode.');
    if (l.kind !== before.kind && ['dialog', 'menu', 'sessions', 'shell'].includes(l.kind)) {
      if (!confirm.includes(l.kind === 'menu' ? 'dialog' : l.kind)) throw typed(l.kind === 'shell' ? 'Claude Code has quit.' : 'a question or menu has just appeared.');
    }
    try { this.unlocked(name); } catch { throw typed('write access has changed.'); }
    try { await tmux(this.cfg, ['send-keys', '-t', target(name), 'Enter']); } catch (e) { throw typed(`${e.message}.`); }
    this.last.set(name, this.now());
  }

  // A key from the key bar. Returns false if the key is not on the list.
  key(name, key, confirm = []) {
    const args = keyArgs(key, target(name));
    if (!args) return Promise.resolve(false);
    return this.exclusive(name, async () => {
      const out = await tmux(this.cfg, ['display-message', '-p', '-t', target(name), '#{pane_in_mode}']);
      if (out.trim() !== '0' && out.trim() !== '') {
        if (!confirm.includes('copymode')) throw new InputError('copymode', `The terminal of ${name} is in tmux's scroll mode (someone scrolled up in it), so keys would not reach the agent.`);
        await tmux(this.cfg, ['send-keys', '-X', '-t', target(name), 'cancel']);
      }
      this.unlocked(name);
      await tmux(this.cfg, args);
      this.last.set(name, this.now());
      return true;
    });
  }

  // Another permission mode for a running Claude Code: Shift+Tab, looking at the screen after each
  // press, until it shows the one you chose. Never through a question or a menu.
  mode(name, want) {
    return this.exclusive(name, async () => {
      const open = (why) => new InputError('open', `${why} Please use the terminal of ${name}.`);
      let first = null;
      for (let i = 0; i < 8; i++) {
        const l = await this.look(name);
        if (l.codex || l.kind === 'shell') throw open('The mode can only be switched here for Claude Code.');
        if (l.inMode) throw open('The terminal is in scroll mode.');
        if (l.kind !== 'claude') throw open('It is showing a question or a menu.');
        const now = screenMode(l.screen) || 'manual';
        if (now === want) return want;
        if (i && now === first) throw open('This mode is not on offer there.'); // once around: as it was before
        first ??= now;
        this.unlocked(name);
        this.last.set(name, this.now());
        await tmux(this.cfg, keyArgs('BTab', target(name)));
        for (let k = 0; k < 10; k++) {
          await sleep(120);
          if ((screenMode((await this.glance(name)).screen) || 'manual') !== now) break;
        }
      }
      throw open('The mode did not change.');
    });
  }

  // An answer button in "Needs you": press the number of a choice, if the dialog on the screen is
  // still exactly the one the button was shown for (id, see src/answers.js). Only the number, never
  // Enter: if that doesn't answer it, nothing else is tried and you are told.
  // asked: the questions its transcript is waiting with (src/monitor.js)
  answer(name, id, n, asked = []) {
    return this.exclusive(name, async () => {
      const l = await this.look(name);
      if (l.codex) throw new InputError('open', `Please answer in the terminal: open ${name}.`);
      if (l.inMode) throw new InputError('copymode', `The terminal of ${name} is in tmux's scroll mode, so an answer would not reach the agent. Open it to answer.`);
      const a = l.dialog && screenAnswers(l.screen, l.width, asked);
      if (!a) throw new InputError('gone', `${name} is not asking this any more. Nothing was sent.`);
      const changed = () => new InputError('changed', `${name} is asking something else now. Nothing was sent: please read it again.`);
      if (a.id !== id) throw changed();
      const last = this.answered.get(name);
      if (last?.id === id && this.now() - last.at < 3000) throw new InputError('twice', `You have just answered this. If ${name} asks the same again, wait a moment and answer again.`);
      const option = a.options.find((o) => o.n === n);
      if (!a.complete || !option?.direct) throw new InputError('open', `This can only be answered in the terminal: open ${name}.`);
      // looking at the processes takes a while: once more only the screen, so that just a few
      // milliseconds are left in which somebody else could answer at the terminal
      const g = await this.glance(name);
      if (g.pane !== l.pane || g.inMode || screenAnswers(g.screen, g.width)?.id !== id) throw changed();
      this.unlocked(name);
      this.answered.set(name, { id, at: this.now() });
      this.last.set(name, this.now());
      await tmux(this.cfg, ['send-keys', '-t', target(name), '-l', '--', String(n)]);
      for (let i = 0; i < 12; i++) {
        await sleep(150);
        const now = await this.glance(name);
        if (screenAnswers(now.screen, now.width)?.id !== id) return option;
      }
      throw new InputError('still', `“${n}” was pressed, but ${name} still shows the question (or the same one again). Open it to check.`);
    });
  }

  // A queued message, typed only with proof that the agent is waiting at an empty prompt:
  // Claude Code itself in front, not busy, no dialog, menu or draft, and the same twice in a row.
  // stillWanted: checked at the last moment (cancelled, read-only). Returns null when sent, or the
  // reason it has to wait.
  queued(name, text, stillWanted = () => true) {
    return this.exclusive(name, async () => {
      const first = await this.look(name);
      let why = Input.notReady(first);
      if (why) return why;
      await sleep(300);
      const second = await this.look(name);
      why = Input.notReady(second);
      if (why) return why;
      if (second.pane !== first.pane || second.screen.join('\n') !== first.screen.join('\n')) return 'its screen is still changing';
      if (!stillWanted(second)) return 'no longer wanted';
      await this.type(name, text);
      await this.enter(name, second);
      return null;
    });
  }

  static notReady(l) {
    if (l.inMode) return 'its terminal is in scroll mode';
    if (!l.claude || l.kind === 'shell') return 'Claude Code is not in front';
    if (!l.instance && l.command === 'node') return 'Claude Code could not be recognised';
    if (l.kind === 'dialog') return 'it is showing a question';
    if (l.kind === 'menu' || l.kind === 'sessions') return 'a menu is open';
    if (l.working || l.instance?.status === 'busy') return 'it is working';
    if (!l.box) return 'its input box is not visible';
    if (l.box.text) return 'there is unsent text in its input box';
    return null;
  }
}

// kind: dialog | menu | sessions | shell (anything but Claude Code) | claude
function judge(l) {
  const claude = isClaudePane(l.command, l.instance);
  const base = { claude, working: false, box: null, dialog: null };
  if (!claude) return { ...base, kind: 'shell' };
  const dialog = screenDialog(l.screen);
  if (dialog) return { ...base, kind: 'dialog', dialog };
  if (screenSessionList(l.screen)) return { ...base, kind: 'sessions' };
  if (screenMenu(l.screen)) return { ...base, kind: 'menu' };
  return { ...base, kind: 'claude', working: screenWorking(l.screen), box: promptBox(l.raw) };
}
