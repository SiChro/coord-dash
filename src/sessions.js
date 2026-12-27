// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Chats started from the Chat page: Claude Code or Codex, as in a terminal, each in a tmux session of
// its own. So a chat goes on when the page is closed or coord-dash restarts, and logs, Replies and
// History record it like every other session. What was started is kept in <stateDir>/sessions.json:
// after a reboot a chat can be continued from there.
//
// The programs run with the user's own settings and ask for permissions as usual; no question of
// theirs is ever answered here without a click.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NAME_RE } from './config.js';
import { rootProblem } from './paths.js';
import { sessionsNow, startSession } from './tmux.js';
import { effortArgs } from './models.js';
import { MAX_BRIEF } from './brief.js';
import { firstWords } from './title.js';

export const MAX_FIRST = 20000; // characters of a first message
const MAX_RUNNING = 12;
const MIN_FREE = 1.5 * 1024 ** 3; // bytes of memory
const ID_RE = /^[0-9a-f-]{8,64}$/i;
// How much a new chat may do without asking. Never one without any limits. '': as you have set it up.
export const PERMISSIONS = {
  claude: { manual: ['--permission-mode', 'manual'], acceptEdits: ['--permission-mode', 'acceptEdits'], plan: ['--permission-mode', 'plan'], auto: ['--permission-mode', 'auto'] },
  codex: { read: ['--sandbox', 'read-only', '--ask-for-approval', 'on-request'], ask: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'], auto: ['--approve-for-me'] },
};
export const TITLES = { claude: 'Claude Code', codex: 'Codex' };

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

// The program's full path: tmux's own PATH may lack ~/.local/bin.
export function findProgram(name, { env = process.env, home = os.homedir() } = {}) {
  for (const dir of [...String(env.PATH || '').split(':'), path.join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin']) {
    if (!dir.startsWith('/')) continue;
    const f = path.join(dir, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* not here */ }
  }
  return null;
}

// A tmux session name from the first words of a message: "Fix the login page!" → fix-the-login-page
export function sessionName(text, provider, taken) {
  const words = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]+/g) || [];
  let base = '';
  for (const w of words.slice(0, 5)) { if (`${base}-${w}`.length > 28) break; base = base ? `${base}-${w}` : w; }
  if (base.length < 3) base = `${provider}-chat`;
  for (let n = 1; ; n++) { const name = n === 1 ? base : `${base}-${n}`; if (!taken.has(name)) return name; }
}

export class Sessions {
  // models: src/models.js; places(): the folders on offer, [{ id, name, folder }]; input: src/input.js;
  // cardOf(session), screenOf(session): what the status monitor saw last; used(): session names in the History
  constructor(cfg, { models, places, input = null, cardOf = () => null, screenOf = () => null, used = () => [], freeMemory = os.freemem, find = findProgram, now = Date.now }) {
    Object.assign(this, { cfg, models, places, input, cardOf, screenOf, used, freeMemory, find, now });
    this.file = path.join(cfg.stateDir, 'sessions.json');
    this.starts = path.join(path.resolve(cfg.stateDir), 'starts');
    this.briefs = path.join(path.resolve(cfg.stateDir), 'briefs'); // what a chat was told at its start
    this.items = this.load();
    this.chain = Promise.resolve();
    // a first message whose session never opened (a crash) does not stay on disk
    try { for (const n of fs.readdirSync(this.starts)) if (this.now() - fs.statSync(path.join(this.starts, n)).mtimeMs > 600e3) fs.rmSync(path.join(this.starts, n)); } catch { /* none */ }
  }

  load() {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(v) ? v.filter((x) => x && ID_RE.test(x.id) && NAME_RE.test(x.session) && TITLES[x.provider]) : [];
    } catch { return []; }
  }
  save() {
    fs.mkdirSync(this.cfg.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.items, null, 1), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
  get(id) {
    const c = this.items.find((x) => x.id === id);
    if (!c) throw fail('This chat is not known any more.', 404);
    return c;
  }
  // One after the other, so that two chats never get the same name.
  exclusive(fn) {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  // Is the running session of this name still the one opened here? Somebody can have closed it and
  // made another one. `tmux` is missing if coord-dash stopped in the moment of opening it.
  ours(c, now) {
    const which = now.get(c.session);
    if (!which) return false;
    if (!c.tmux && Math.abs(Number(which.split(' ')[1]) * 1000 - c.opened) < 5000) { c.tmux = which; this.save(); }
    return c.tmux === which;
  }

  // The conversation a running Codex chat of ours belongs to, for the status monitor.
  hint(session) {
    const c = this.running?.has(session) && this.items.find((x) => x.session === session);
    return c && c.conversation ? { provider: c.provider, id: c.conversation } : null;
  }

  async list() {
    const now = await sessionsNow(this.cfg);
    const running = new Set(this.items.filter((c) => this.ours(c, now)).map((c) => c.session));
    this.running = running;
    let learned = false;
    for (const c of this.items) {
      // "/clear" and "/new" begin another conversation, and Codex makes its own id: the monitor knows
      const card = running.has(c.session) ? this.cardOf(c.session) : null;
      if (card?.conversation && ID_RE.test(card.conversation) && card.conversation !== c.conversation && (card.provider || 'claude') === c.provider) { c.conversation = card.conversation; learned = true; }
    }
    if (learned) this.save();
    return this.items.map(({ launch, tmux, opened, args, ...c }) => ({ ...c, running: running.has(c.session), asksTrust: running.has(c.session) && c.provider === 'claude' && trustQuestion(this.screenOf(c.session) || [], c.folder) })).reverse();
  }

  check() {
    if (this.cfg.controls.readOnly) throw fail('Read-only mode is on: no new chats.', 423);
    if (this.freeMemory() < MIN_FREE) throw fail('This machine has too little free memory for another chat. End one first.');
  }

  async place(id) {
    const p = (await this.places()).find((x) => x.id === id);
    if (!p) throw fail('Choose a folder from the list.', 400);
    let dir;
    try { dir = fs.statSync(p.folder).isDirectory(); } catch { dir = false; }
    if (!dir) throw fail(`The folder of ${p.name} is not there any more.`);
    return p;
  }

  // c: the chat, on the list already, so that it isn't lost if coord-dash stops right now
  async open(c, args) {
    const { session, folder, provider } = c;
    const now = await sessionsNow(this.cfg);
    if (!now.size) throw fail('tmux is not running on this machine, so there is no place for a chat.', 503);
    if (now.has(session)) throw fail(this.ours(c, now) ? 'This chat is already open.' : `There is another tmux session called ${session} now, so this chat can’t be opened again.`);
    if (this.items.filter((x) => this.ours(x, now)).length >= MAX_RUNNING) throw fail(`${MAX_RUNNING} chats are open already. End one first.`);
    const bin = this.find(provider);
    if (!bin) throw fail(`${TITLES[provider]} is not installed here.`, 503);
    const launch = crypto.randomUUID();
    const file = path.join(this.starts, launch);
    fs.mkdirSync(this.starts, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, [bin, ...args].map((a) => `${a}\0`).join(''), { mode: 0o600, flag: 'wx' });
    try {
      Object.assign(c, { launch, tmux: null, opened: this.now() });
      if (!this.items.includes(c)) this.items.push(c);
      this.save();
      c.tmux = await startSession(this.cfg, session, folder, file);
      this.save();
    } catch (e) {
      const there = await sessionsNow(this.cfg).then((m) => this.ours(c, m), () => true); // it did open, only the answer got lost
      if (there) return;
      fs.rmSync(file, { force: true });
      throw fail(`tmux could not open the session: ${e.message.split('\n')[0]}`, 503);
    }
  }

  // What the chat is told at the start: kept with it, so that it is told the same when it goes on.
  told(c) {
    if (!c.told) return [];
    const file = path.join(this.briefs, `${c.id}.md`);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
    // a JSON string is also a TOML string
    return c.provider === 'claude' ? ['--append-system-prompt-file', file] : ['-c', `developer_instructions=${JSON.stringify(text.toWellFormed())}`];
  }

  // A new chat. brief: { text, folders, names } from src/brief.js. model: '' or a value the program offers right now.
  start({ provider, model = '', place, text, mode = '', dirs = [], effort = '', brief = null }) {
    return this.exclusive(async () => {
      this.check();
      if (!Object.hasOwn(TITLES, provider)) throw fail('Choose Claude Code or Codex.', 400);
      const first = typeof text === 'string' ? text.trim() : '';
      if (!first || first.length > MAX_FIRST) throw fail(`Write a message of at most ${MAX_FIRST} characters.`, 400);
      const p = await this.place(place);
      if (mode && !Object.hasOwn(PERMISSIONS[provider], mode)) throw fail('Choose one of the permission modes on offer.', 400);
      if (!Array.isArray(dirs) || dirs.length > 8) throw fail('At most 8 more folders.', 400);
      const more = [];
      for (const d of new Set(dirs)) more.push((await this.place(d)).folder);
      if (brief && Buffer.byteLength(brief.text) > MAX_BRIEF) throw fail('The chosen instructions are too long.', 400);
      // Codex reads everywhere on its own, and what it is given with --add-dir it may also change
      if (provider === 'claude') more.push(...(brief?.folders || []));
      const args = [...(mode ? PERMISSIONS[provider][mode] : []), ...more.filter((d) => d !== p.folder).flatMap((d) => ['--add-dir', d])];
      const m = await this.models.find(provider, model || (effort && provider === 'claude' ? 'default' : model));
      if (effort && !m?.efforts?.includes(effort)) throw fail('This model does not offer that effort.', 400);
      args.unshift(...effortArgs(provider, effort));
      const taken = new Set([...(await sessionsNow(this.cfg)).keys(), ...this.cfg.sessions, ...this.items.map((c) => c.session), ...this.used()]);
      const session = sessionName(first, provider, taken);
      const conversation = provider === 'claude' ? crypto.randomUUID() : null;
      const choice = m && m.value !== 'default' ? ['--model', m.value] : [];
      const c = {
        id: crypto.randomUUID(), session, title: firstWords(first, 80), provider, model: m?.value || '', modelLabel: m?.label || '',
        folder: p.folder, place: p.name, conversation, args, created: this.now(),
        ...(brief?.text ? { told: brief.names } : {}),
      };
      if (brief?.text) {
        fs.mkdirSync(this.briefs, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(this.briefs, `${c.id}.md`), brief.text, { mode: 0o600, flag: 'wx' });
      }
      try { await this.open(c, [...choice, ...args, ...this.told(c), ...(conversation ? ['--session-id', conversation] : []), '--', first]); } catch (e) {
        this.items = this.items.filter((x) => x !== c);
        this.save();
        fs.rmSync(path.join(this.briefs, `${c.id}.md`), { force: true });
        throw e;
      }
      return c;
    });
  }

  // Open a chat that has ended again, in a session of the same name: its History goes on.
  resume(id) {
    return this.exclusive(async () => {
      this.check();
      const c = this.get(id);
      if (!c.conversation) throw fail('Nothing was said in this chat yet, so there is nothing to continue. Start a new one.');
      if (!(await this.places()).some((p) => p.folder === c.folder)) throw fail(`${c.place} is not there any more.`);
      const args = c.provider === 'claude' ? ['--resume', c.conversation, ...(c.args || []), ...this.told(c)] : ['resume', ...(c.args || []), ...this.told(c), c.conversation];
      const now = await sessionsNow(this.cfg);
      if (this.ours(c, now)) { // the program has quit and only its shell is left?
        const l = await this.input.look(c.session);
        if (l.kind === 'shell' && /^-?bash$/.test(l.command)) await this.end(id);
      }
      await this.open(c, args);
      return c;
    });
  }

  // End a chat started here: ask the program to quit, as with Ctrl+C twice. Its session closes by
  // itself (start-chat.sh); nothing is killed.
  async end(id) {
    const c = this.get(id);
    const still = async () => this.ours(c, await sessionsNow(this.cfg));
    if (!await still()) return c;
    const flag = path.join(this.starts, `${c.launch}.end`);
    fs.mkdirSync(this.starts, { recursive: true, mode: 0o700 });
    fs.writeFileSync(flag, '', { mode: 0o600 });
    try {
      for (let i = 0; i < 4; i++) {
        const l = await this.input.look(c.session);
        if (!await still()) return c;
        if (l.kind === 'shell' && /^-?bash$/.test(l.command)) await this.input.send(c.session, 'exit', true, ['shell']);
        else await this.input.key(c.session, 'C-c C-c', ['copymode']);
        for (let k = 0; k < 10; k++) {
          await new Promise((r) => { setTimeout(r, 200); });
          if (!await still()) return c;
        }
      }
    } finally { fs.rmSync(flag, { force: true }); }
    throw fail('It did not close. Open its terminal to see what it is waiting for.');
  }

  async forget(id) {
    const c = this.get(id);
    if (this.ours(c, await sessionsNow(this.cfg))) throw fail('End this chat first.');
    this.items = this.items.filter((x) => x !== c);
    this.save();
    fs.rmSync(path.join(this.briefs, `${c.id}.md`), { force: true });
  }

  // Claude Code asks once per folder whether you trust it, with "No, exit" chosen. Your click on
  // "I trust this folder" moves to the other choice, looks again, and only then presses Enter.
  async trust(id) {
    const c = this.get(id);
    const where = async () => {
      if (!this.ours(c, await sessionsNow(this.cfg))) throw fail('This chat is not open any more. Nothing was sent.');
      const l = await this.input.look(c.session);
      if (!l.claude || !trustQuestion(l.screen, c.folder)) throw fail('This question is not on the screen any more. Nothing was sent.');
      return l.screen.some((x) => /^\s*❯\s*(?:\d\.\s*)?Yes, I trust this folder\s*$/.test(x));
    };
    if (!await where()) {
      await this.input.key(c.session, 'Down');
      await new Promise((r) => { setTimeout(r, 300); });
      if (!await where()) throw fail('The answer could not be chosen. Please answer in the terminal.');
    }
    await this.input.key(c.session, 'Enter');
  }
}

// The folders a chat can work in: those of the running sessions, of the orchestrator's projects and
// the environments made here. → [{ id, name, folder, project, made }], each folder once. The page only ever
// sends an id back, never a path.
export async function placesOf({ files, environments = null, projects = {}, sessions = [] }) {
  const out = new Map();
  const add = (folder, more) => {
    let real;
    try { real = fs.realpathSync(folder); } catch { return; }
    if (rootProblem(real, files.deny)) return;
    const old = out.get(real);
    if (old) { old.project ||= more.project || null; return; }
    out.set(real, { id: crypto.createHash('sha256').update(real).digest('hex').slice(0, 16), name: more.name || path.basename(real), folder: real, project: more.project || null, made: !!more.made });
  };
  for (const e of environments?.list() || []) if (!e.missing) add(e.folder, { name: e.name, made: true, project: Object.hasOwn(projects, e.name) ? e.name : null });
  for (const [name, p] of Object.entries(projects)) add(p.path, { name, project: name });
  for (const r of await files.roots()) if (!r.problem && r.kind === 'project') add(r.path, {});
  for (const c of sessions) add(c.folder, { name: c.place });
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Is Claude Code's question about this folder on the screen?
export function trustQuestion(screen, folder) {
  const has = (re) => screen.some((l) => re.test(l));
  return has(/trust this folder\?|Is this a project you (created|trust)/i) && has(/^\s*(?:❯\s*)?(?:\d\.\s*)?Yes, I trust this folder\s*$/) && has(/enter to confirm/i)
    && screen.some((l) => l.trim() === folder);
}
