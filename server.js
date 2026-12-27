#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// coord-dash — watch and message tmux sessions from a browser.
//
// Design (see README):
// - Never attaches a tmux client. Output comes from `tmux capture-pane`, input goes
//   through `tmux send-keys` / `paste-buffer`, and only when the user sends something.
//   A window's size changes only when the user presses Fit (`/api/resize`). Every tmux call
//   goes through src/tmux.js, which refuses anything else (no new/kill/attach).
// - The agent log (src/logger.js) saves what scrolls through each session to text files.
// - The status monitor (src/monitor.js) works out what each session is doing (overview page,
//   "Needs you" inbox) and copies prompts and answers from the transcripts into Replies files.
// - Zero npm dependencies on the server: node:http + tmux. xterm.js is vendored for the UI.
// - Listens only on loopback (behind `tailscale serve`) or a Tailscale address.
// - Password login (scrypt) with an HMAC-signed, HttpOnly, SameSite=Strict cookie,
//   optionally restricted further to Tailscale identities.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, NAME_RE, die, loadConfig } from './src/config.js';
import { tmux, target, listSessions, KEYS, resizeArgs } from './src/tmux.js';
import { Input } from './src/input.js';
import { Watcher } from './src/watcher.js';
import { MIME, SECURITY_HEADERS, send, parseCookies, readBody, readJson, sign, safeEqual, checkPassword } from './src/http.js';
import { Attempts, Logins } from './src/logins.js';
import { Accounts, OWNER } from './src/accounts.js';
import { accountRoutes } from './src/account-routes.js';
import { allowed, allowedAgents, PAGES, pagesOf } from './src/gate.js';
import { PERSONAL, People, RESERVED } from './src/people.js';
import { Helper, helperApi, thinkerOf } from './src/helper.js';
import { LocalModels } from './src/localmodels.js';
import { ClaudeAdapter } from './src/orchestrator/claude.js';
import { CodexAdapter } from './src/orchestrator/codex.js';
import { Sandbox } from './src/orchestrator/sandbox.js';
import { ActionLog } from './src/actions.js';
import { LogStore } from './src/logstore.js';
import { AgentLogger } from './src/logger.js';
import { StatusMonitor } from './src/monitor.js';
import { MODEL_VALUES, Settings, SETTINGS_PATH } from './src/settings.js';
import { Notifier } from './src/notify.js';
import { Files } from './src/files.js';
import { Changes } from './src/changes.js';
import { History, KINDS } from './src/history.js';
import { Health } from './src/health.js';
import { areaRoutes } from './src/area.js';
import { brief } from './src/brief.js';
import { Insight } from './src/insight.js';
import { Library } from './src/library.js';
import { Nudges } from './src/nudge.js';
import { Queue } from './src/queue.js';
import { Shelf } from './src/shelf.js';
import { MAX_FILE, MAX_PHOTO, NEW_CHAT, Photos } from './src/photos.js';
import { Extras } from './src/extras.js';
import { ANSWERS, Reports } from './src/reports.js';
import { Usage } from './src/usage.js';
import { PERIODS, periodOf, summarize, SummaryTimer } from './src/summary.js';
import { Ask, MAX_QUESTION } from './src/ask.js';
import { Environments } from './src/environments.js';
import { Models } from './src/models.js';
import { agentFile } from './src/templates.js';
import { findProgram, PERMISSIONS, placesOf, Sessions } from './src/sessions.js';
import { Chats, MAX_CHAT_TEXT, OWN } from './src/chats.js';
import { DATE_RE } from './src/time.js';
import { Orchestrator } from './src/orchestrator/engine.js';
import { needsYou, orchestratorRoutes } from './src/orchestrator/routes.js';

// Re-exported for the tests.
export { isAllowedHost, normalizeConfig } from './src/config.js';
export { KEYS, keyArgs, SIZE, resizeArgs } from './src/tmux.js';
export { verifyPassword } from './src/http.js';
export { selfContained, MAX_HISTORY } from './src/watcher.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');

const COOKIE = 'cd_session';
const SESSION_DAYS = 30;
const MAX_STREAMS = 24;
const FOR_MAIN = 8; // of these, kept free for the main account
const MAX_OPEN = 8; // open at the same time for an account other than the main one
const MAX_SHARED = 32; // sessions in one shared stream (/api/streams)
const MAX_TEXT = 20000;
const TALK_KINDS = ['prompt', 'reply', 'command', 'test', 'edit', 'agent', 'commit', 'error'];
const TALK_PAGE = 120;
const ROOT_RE = /^[A-Za-z0-9_-]{1,64}(\.wt\d{1,3})?$/; // a session name, or session.wtN for a worktree

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CHAT_VALUES = Object.fromEntries(OWN.map((k) => [k, MODEL_VALUES[k]])); // what one private chat can have of its own
export function createServer(cfg, {
  logStore = new LogStore(cfg),
  replyStore = new LogStore(cfg, { kind: 'replies', keep: () => ({ keepDays: cfg.replies.keepDays, maxMB: 0 }) }),
  actions = new ActionLog(cfg.stateDir),
  monitor = null,
  settings = new Settings(cfg),
  notifier = null,
  files = new Files(cfg),
  changes = new Changes(cfg, files, replyStore),
  history = null,
  health = new Health(cfg, { sessions: async () => ({ expected: cfg.health.sessions, running: await listSessions(cfg) }) }),
  queue = null,
  input = new Input(cfg),
  reports = new Reports(cfg.stateDir),
  photos = new Photos(cfg),
  extras = null,
  usage = new Usage(cfg, { monitor, history }),
  ask = history ? new Ask(cfg, { history, sessions: () => listSessions(cfg), cards: () => (monitor ? monitor.snapshot().cards : []) }) : null,
  library = new Library(cfg, { denied: (name) => !!files.deny.check('/', [name]) }),
  shelf = new Shelf(cfg),
  chats = new Chats(cfg, { library }),
  nudges = null,
  insight = null,
  models = null,
  sessions = null,
  environments = null,
  addProject = () => {},
  orchestrator = null,
  helper = null,
  accounts = new Accounts(cfg),
  people = new People(cfg, { settings, library, shelf, chats }, { denied: (name) => !!files.deny.check('/', [name]) }),
} = {}) {
  const stores = { logs: logStore, replies: replyStore };
  // The local models as you have set them up: own names, hidden ones left out
  const localModels = async (me, all = false) => {
    const l = await chats.llm.models();
    const own = (id) => (Object.hasOwn(cfg.local.models, id) ? cfg.local.models[id] : {});
    return { ...l, models: l.models.filter((m) => (me.may('settings') && (all || !me.may('chat'))) || me.model(m.id)).filter((m) => all || !own(m.id).hidden || m.id === cfg.ask.model).map((m) => ({ ...m, label: own(m.id).label || m.label, about: own(m.id).about || '', ...(own(m.id).context ? { usual: own(m.id).context } : {}) })) };
  };
  const watchers = new Map();
  let streams = 0;
  const logins = new Logins(cfg.stateDir);
  const attempts = new Attempts();
  let verifying = Promise.resolve(); // one password check at a time
  const shared = new Map(); // id → set(names) of the open shared streams

  function tailscaleOk(req) {
    if (!cfg.allowedTailscaleLogins.length) return true;
    const login = req.headers['tailscale-user-login'];
    return typeof login === 'string' && cfg.allowedTailscaleLogins.includes(login);
  }

  // → who this is (Person), or null
  function authed(req) {
    if (!tailscaleOk(req)) return null;
    const tok = parseCookies(req.headers.cookie)[COOKIE];
    if (!tok) return null;
    const [exp, id, mac] = tok.split('.');
    if (!/^\d+$/.test(exp) || Number(exp) < Date.now() || !id) return null;
    const who = safeEqual(mac, sign(cfg, `${exp}.${id}`)) ? logins.has(id) : null;
    return who ? accounts.person(who) : null;
  }

  // What each account has open (terminals, answers being written). It ends at once when the login ends
  // or the account is changed, blocked or removed; the page then asks again.
  const open = new Map(); // account id → set of responses
  const loginOf = (req) => (parseCookies(req.headers.cookie)[COOKIE] || '').split('.')[1];
  const endOther = (me, req) => { const keep = loginOf(req); for (const res of open.get(me.id) || []) if (res.login !== keep) res.destroy(); };
  function track(me, req, res) {
    res.login = loginOf(req);
    if (!open.has(me.id)) open.set(me.id, new Set());
    const set = open.get(me.id);
    set.add(res);
    res.on('close', () => { set.delete(res); if (!set.size && open.get(me.id) === set) open.delete(me.id); });
  }
  accounts.onChange = (id, { logout = false, gone = false } = {}) => {
    if (logout) logins.others(null, id);
    for (const res of open.get(id) || []) res.destroy();
    const now = accounts.person(id);
    const still = (s) => !!now?.writes(s);
    queue?.dropFrom?.(id, still);
    nudges?.dropFrom?.(id, still);
    if (gone) people.forget(id);
  };

  // CSRF: state-changing requests must be same-origin JSON with a custom header.
  function watcher(name) {
    let w = watchers.get(name);
    if (!w) {
      w = new Watcher(cfg, name, (n) => watchers.delete(n));
      watchers.set(name, w);
    }
    return w;
  }

  // What a Watcher needs of a response, for one session of a shared stream: marks each message
  // with the session's name. writableLength counts only this session's own unsent data, so many
  // full scrollbacks at the start don't look like a client that stopped reading.
  function sharedPart(res, name) {
    let unsent = 0;
    return {
      write(msg) {
        const i = msg.indexOf('\ndata: ') + 7;
        const out = `${msg.slice(0, i)}["${name}",${msg.slice(i).trimEnd()}]\n\n`;
        const size = Buffer.byteLength(out);
        unsent += size;
        return res.write(out, () => { unsent -= size; });
      },
      get writableLength() { return unsent; },
      get destroyed() { return res.destroyed; },
      destroy() { res.destroy(); },
    };
  }

  function sameOrigin(req, { json = true } = {}) {
    if (req.headers['x-coord-dash'] !== '1') return false;
    if (json && !String(req.headers['content-type'] || '').startsWith('application/json')) return false;
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const host = new URL(origin).host;
      return host === req.headers.host || host === req.headers['x-forwarded-host'];
    } catch {
      return false;
    }
  }

  // "Secure" keeps it to HTTPS. Opened as http://localhost on the computer itself, Safari would throw
  // such a cookie away and the login page would come back; there, nothing leaves the computer.
  function cookie(req, value, maxAge) {
    const here = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '') && req.headers['x-forwarded-proto'] !== 'https';
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${cfg.secureCookie && !here ? '; Secure' : ''}`;
  }

  // The links that this person can't use are not in the page, and the page's script knows who it is
  // for. (That is for the eye: the server decides again on every request.)
  function forPerson(html, me) {
    const pages = pagesOf(me);
    return html.replace(/<a href="(\/[a-z]*)"[^>]*>[^<]*(<b>[^<]*<\/b>[^<]*)?<\/a>\s*/g, (a, to) => (Object.hasOwn(PAGES, to) && !pages.includes(to) ? '' : a))
      .replace('</head>', () => `<meta name="coord-dash-me" content="${JSON.stringify({ ...me.view(), pages }).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}">\n</head>`);
  }

  function serveStatic(res, rel, me = null) {
    const file = path.resolve(PUBLIC, `.${rel}`);
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, 'not found');
    const type = MIME[path.extname(file)];
    if (!type) return send(res, 404, 'not found');
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, 'not found');
      send(res, 200, me ? forPerson(data.toString('utf8'), me) : data, { 'Content-Type': type, 'Cache-Control': me ? 'no-store' : 'no-cache' });
    });
  }

  // Read-only mode: for all sessions, or for this one.
  const locked = (name) => cfg.controls.readOnly || cfg.controls.readOnlySessions.includes(name);
  function blocked(req, res, name, what) {
    actions.write(req, { action: 'blocked', session: name, what });
    return send(res, 423, { error: cfg.controls.readOnly ? 'Read-only mode is on: no input to the agents.' : `${name} is read-only.` });
  }

  // Settings of an account other than the main one: look, chat and "about you" are its own; the rest
  // is there with the right to it, and is the same for everybody.
  const groupsFor = (me, mine) => (me.owner ? settings.describe() : [...mine.settings.describe(), ...(me.may('settings') ? settings.describe().filter((g) => !PERSONAL.includes(g.section) && !RESERVED.includes(g.section)) : [])]);
  function updateFor(me, mine, changes) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return { errors: { _: 'Nothing to save.' } };
    const own = {}, shared = {};
    for (const [k, v] of Object.entries(changes)) Object.defineProperty(mine.settings.byKey.has(k) || !me.may('settings') ? own : shared, k, { value: v, enumerable: true });
    const checks = [mine.settings.check(own), settings.check(shared)];
    const reserved = settings.groups.filter((g) => RESERVED.includes(g.section)).flatMap((g) => g.fields.map((f) => f.key));
    for (const k of Object.keys(shared)) if (reserved.includes(k)) return { errors: { [k]: 'Only the main account can change this.' } };
    if (checks.some((c) => c.errors)) return { errors: Object.assign({}, ...checks.map((c) => c.errors)) };
    if (Object.keys(own).length) { const r = mine.settings.update(own); if (r.errors) return r; }
    if (Object.keys(shared).length) { const r = settings.update(shared); if (r.errors) return r; }
    return { saved: Object.keys(changes) };
  }

  const typing = (me, fn) => (me.owner ? fn() : Input.as((s) => !!accounts.person(me.id)?.writes(s), fn));

  // Folders in which this person may start a chat: those of the allowed agents and own environments.
  // An environment somebody else made is only among them once an allowed agent works in it.
  async function placesFor(me) {
    const all = await sessions.places();
    if (me.owner) return all;
    const roots = new Set((await files.roots()).filter((r) => !r.problem && me.listed(r.id.replace(/\.wt\d{1,3}$/, ''))).map((r) => fs.realpathSync(r.path)));
    return all.filter((x) => (x.made ? me.places.has(x.name) : me.all) || roots.has(x.folder));
  }

  const area = areaRoutes(cfg, { people, nudges, insight, sessions, history, orchestrator, actions, sameOrigin, locked, blocked });
  const tried = async (visitor, target, check) => { // a password is checked: not too often, and one at a time
    const attempt = attempts.begin(visitor, target);
    if (!attempt) throw Object.assign(new Error('too many attempts, wait 10 minutes'), { status: 429 });
    const run = verifying.then(check);
    verifying = run.catch(() => {});
    const r = await run;
    if (r) attempt.ok();
    return r;
  };
  const account = accountRoutes(cfg, { endOther, accounts, people, logins, actions, sameOrigin, tried, chosen: async () => ({
    agents: [...new Set([...(await listSessions(cfg)), ...cfg.sessions])].sort(), models: (await chats.llm.models().catch(() => ({ models: [] }))).models.map((m) => ({ id: m.id, label: m.label })), tailscale: cfg.allowedTailscaleLogins.length > 0,
  }) });

  // An answer as it is written: one JSON object per line. Whoever leaves stops it.
  async function streamed(res, events, name) {
    const stop = new AbortController();
    res.on('close', () => stop.abort(new Error('nobody is waiting for the answer any more')));
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/x-ndjson', 'X-Accel-Buffering': 'no' });
    const line = (o) => { if (!res.destroyed) res.write(`${JSON.stringify(o)}\n`); };
    try {
      for await (const e of events(stop.signal)) line(e);
    } catch (e) {
      if (!stop.signal.aborted) {
        console.warn(`${name}: ${e.message}`);
        line({ type: 'error', error: e.status ? e.message : 'That went wrong (details in the log of coord-dash).' });
      }
    }
    res.end();
  }

  function sessionParam(url) {
    const s = url.searchParams.get('s') || '';
    return NAME_RE.test(s) ? s : null;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (!tailscaleOk(req)) return send(res, 403, 'forbidden');

    // ---- public
    if (req.method === 'GET' && p === '/login') return serveStatic(res, '/login.html');
    if (req.method === 'GET' && (p.startsWith('/vendor/') || ['/login.js', '/theme.js', '/style.css', '/icon.svg', '/icon-180.png', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest'].includes(p)))
      return serveStatic(res, p);

    if (req.method === 'POST' && p === '/api/login') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await readJson(req);
      const name = typeof body.name === 'string' ? body.name.slice(0, 200) : '';
      // counted per account and, where known, per Tailscale user, so that nobody can lock out the others;
      // all names that don't exist count as one
      const who = await tried(String(req.headers['tailscale-user-login'] || ''), accounts.target(name), () => accounts.login(name, body.password));
      if (who) {
        const exp = Date.now() + SESSION_DAYS * 86400e3;
        const token = `${exp}.${logins.add(exp, who)}`;
        const me = accounts.person(who);
        console.log(`login ok (${req.headers['tailscale-user-login'] || 'no tailscale identity'}${who === OWNER ? '' : `, ${me?.name}`})`);
        if (who !== OWNER) req.account = me?.name;
        actions.write(req, { action: 'login' });
        return send(res, 200, { ok: true, ...(me?.change ? { change: true } : {}) }, { 'Set-Cookie': cookie(req, `${token}.${sign(cfg, token)}`, SESSION_DAYS * 86400) });
      }
      console.warn(`login failed (${attempts.list.length} in last 10 min)`);
      actions.write(req, { action: 'login-failed' });
      await sleep(1000);
      return send(res, 401, { error: accounts.items.length ? 'wrong name or password' : 'wrong password' });
    }
    // Does the login page need to ask for a name, or is somebody here who still has to choose a password?
    if (req.method === 'GET' && p === '/api/login') return send(res, 200, { names: accounts.items.length > 0, change: authed(req)?.change === true });

    // ---- everything below requires a session
    const me = authed(req);
    if (!me) {
      if (req.method === 'GET' && Object.hasOwn(PAGES, p)) {
        // the login page checks `next` again and then opens the page that was asked for
        return send(res, 302, '', { Location: req.url === '/' ? '/login' : `/login?next=${encodeURIComponent(req.url)}` });
      }
      return send(res, 401, { error: 'login required' });
    }
    if (!me.owner) req.account = me.name; // for the list of actions
    track(me, req, res);

    // ---- may this person do that? (src/gate.js; what is not listed there: only the main account)
    const page = p === '/index.html' ? '/' : p;
    const script = req.method === 'GET' && /^\/[a-z0-9-]+\.js$/.test(p); // the pages' scripts are public code
    if (!script && !allowed(me, req.method, page)) {
      if (req.method === 'GET' && Object.hasOwn(PAGES, page)) return send(res, 302, '', { Location: me.change ? '/login' : '/chat' });
      return send(res, 403, me.change ? { error: 'Choose a password of your own first.', code: 'password' } : { error: 'Your account may not do this.', code: 'right' });
    }
    if (!me.owner && url.searchParams.get('s') && !allowedAgents(me, req.method, p, url.searchParams.get('s').split(','))) return send(res, 403, { error: 'Your account may not do this with that agent.', code: 'right' });
    // The body of a request; if it names agents (s), only those of this person
    const json = async (limit) => {
      const body = await readJson(req, limit);
      if (!me.owner && body.s !== undefined && !allowedAgents(me, req.method, p, body.s)) throw Object.assign(new Error('Your account may not do this with that agent.'), { status: 403 });
      return body;
    };
    const mine = people.of(me);
    const { library, chats } = mine;
    // which agents a list may hold: null = all
    const theirs = me.all ? null : [...new Set([...(me.rights.agents || []), ...me.own])].filter((n) => me.reads(n));

    if (await account(req, res, url, me)) return;

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveStatic(res, '/index.html', me);
    if (req.method === 'GET' && p === '/logs') return serveStatic(res, '/logs.html', me);
    if (req.method === 'GET' && p === '/overview') return serveStatic(res, '/overview.html', me);
    if (req.method === 'GET' && p === '/settings') return serveStatic(res, '/settings.html', me);
    if (req.method === 'GET' && p === '/files') return serveStatic(res, '/files.html', me);
    if (req.method === 'GET' && p === '/changes') return serveStatic(res, '/changes.html', me);
    if (req.method === 'GET' && p === '/history') return serveStatic(res, '/history.html', me);
    if (req.method === 'GET' && ['/chat', '/workspace'].includes(p)) return serveStatic(res, '/chat.html', me);
    if (req.method === 'GET' && p === '/orchestrator') return serveStatic(res, '/orchestrator.html', me);
    if (req.method === 'GET' && p === '/summary') return serveStatic(res, '/summary.html', me);
    if (req.method === 'GET' && p === '/ask') return serveStatic(res, '/ask.html', me);
    if (req.method === 'GET' && ['/app.js', '/accounts.js', '/lib.js', '/logs.js', '/overview.js', '/nav.js', '/settings.js', '/files.js', '/md.js', '/changes.js', '/history.js', '/summary.js', '/ask.js', '/orchestrator.js', '/chat.js', '/plus.js', '/organise.js', '/controls.js', '/team.js', '/library.js', '/workspace.js', '/picker.js', '/helper.js'].includes(p)) return serveStatic(res, p);

    if (p === '/api/orch' || p.startsWith('/api/orch/')) return orchestratorRoutes(req, res, url, { orch: orchestrator, cfg, actions, sameOrigin, files, library, account: me });

    // ---- history (read-only)
    if (req.method === 'GET' && p.startsWith('/api/history/')) {
      const what = p.slice('/api/history/'.length);
      if (!history?.db) return send(res, 503, { error: history?.DatabaseSync ? 'the history can’t be opened at the moment (see the log of coord-dash)' : 'the history is not available (Node.js 22.13 or newer is needed)' });
      const s = url.searchParams.get('s') || '';
      if (s && !NAME_RE.test(s)) return send(res, 400, { error: 'bad session name' });
      if (what === 'days') {
        const days = history.days(s || theirs);
        const { on, fts } = history.stats();
        const stats = me.all ? history.stats() : { on, fts, bytes: 0, events: days.reduce((n, d) => n + d.events, 0), snapshots: days.reduce((n, d) => n + d.snapshots, 0), oldest: days.at(-1)?.day || null };
        return send(res, 200, { days, stats, kinds: KINDS, timeZone: cfg.timeZone, settings: cfg.history });
      }
      if (what === 'day') {
        const day = url.searchParams.get('date') || '';
        if (!DATE_RE.test(day)) return send(res, 400, { error: 'bad date' });
        return send(res, 200, { day, ...history.day(s || theirs, day) });
      }
      if (what === 'search') {
        const q = url.searchParams.get('q') || '';
        if (q.trim().length < 2 || q.length > 200) return send(res, 400, { error: 'search for 2 to 200 characters' });
        return send(res, 200, history.search(q, s || theirs));
      }
      if (what === 'snapshot') {
        const id = Number(url.searchParams.get('id'));
        const r = Number.isInteger(id) && id > 0 ? history.snapshotText(id) : null;
        return r && me.reads(r.session) ? send(res, 200, r) : send(res, 404, { error: 'not found' });
      }
      return send(res, 404, { error: 'not found' });
    }

    // ---- git and work visibility (read-only)
    if (/^\/api\/(changes|files)\//.test(p) && url.searchParams.get('root') && !me.opens(url.searchParams.get('root'))) return send(res, 403, { error: 'Your account may not open this project.', code: 'right' });
    if (p.startsWith('/api/changes/')) {
      const what = p.slice('/api/changes/'.length);
      try {
        if (req.method === 'POST' && what === 'seen') {
          if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
          const body = await json();
          if (typeof body.root !== 'string' || !ROOT_RE.test(body.root)) return send(res, 400, { error: 'bad project' });
          await changes.repo(body.root);
          actions.write(req, { action: 'mark-seen', root: body.root });
          return send(res, 200, { ok: true, since: changes.markSeen(body.root) });
        }
        if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
        const rootId = url.searchParams.get('root') || '';
        if (!ROOT_RE.test(rootId)) return send(res, 400, { error: 'bad project' });
        if (what === 'summary') return send(res, 200, { ...(await changes.summary(rootId)), timeZone: cfg.timeZone });
        if (what === 'working') return send(res, 200, await changes.working(rootId));
        if (what === 'commit') return send(res, 200, await changes.commit(rootId, url.searchParams.get('sha') || ''));
        if (what === 'since') return send(res, 200, await changes.since(rootId));
        return send(res, 404, { error: 'not found' });
      } catch (e) {
        if (e.status) return send(res, e.status, { error: e.message });
        console.warn(`changes ${what}: ${e.message}`); // git's own words stay here: they can quote file contents
        return send(res, 500, { error: 'git could not read this repository (details in the coord-dash log)' });
      }
    }

    // ---- read-only file browser (every path checked by src/paths.js)
    if (req.method === 'GET' && p.startsWith('/api/files/')) {
      const what = p.slice('/api/files/'.length);
      const rootId = url.searchParams.get('root') || '';
      const rel = url.searchParams.get('path') || '';
      try {
        if (what === 'roots') {
          return send(res, 200, { roots: (await files.roots(url.searchParams.get('fresh') === '1')).filter((r) => me.opens(r.id)), timeZone: cfg.timeZone });
        }
        if (!ROOT_RE.test(rootId)) return send(res, 400, { error: 'bad project' });
        if (what === 'list') return send(res, 200, await files.list(rootId, rel));
        if (what === 'pinned') return send(res, 200, await files.pinned(rootId));
        if (what === 'read') {
          const r = await files.read(rootId, rel);
          actions.write(req, { action: 'read-file', root: rootId, path: r.path });
          return send(res, 200, r);
        }
        if (what === 'search') {
          const q = url.searchParams.get('q') || '';
          const mode = url.searchParams.get('mode') === 'content' ? 'content' : 'name';
          if (q.trim().length < 2 || q.length > 200) return send(res, 400, { error: 'search for 2 to 200 characters' });
          return send(res, 200, await files.search(rootId, q, mode));
        }
        if (what === 'raw') {
          const f = await files.raw(rootId, rel);
          const inline = f.image && url.searchParams.get('download') !== '1';
          actions.write(req, { action: inline ? 'view-image' : 'download', root: rootId, path: rel });
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            // whatever the file contains, the browser treats it as a sandboxed document: no scripts
            'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
            'Content-Type': inline ? f.image : 'application/octet-stream',
            'Content-Length': f.size,
            'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
          });
          if (!f.size) { fs.closeSync(f.fd); res.end(); return; }
          pipeline(fs.createReadStream(null, { fd: f.fd, start: 0, end: f.size - 1 }), res, (err) => { if (err) console.warn(`download: ${err.message}`); });
          return;
        }
        return send(res, 404, { error: 'not found' });
      } catch (e) {
        if (e.status) return send(res, e.status, { error: e.message });
        throw e;
      }
    }

    // ---- settings page
    if (req.method === 'POST' && p === '/api/logout-others') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const n = logins.others((parseCookies(req.headers.cookie)[COOKIE] || '').split('.')[1], me.id);
      endOther(me, req);
      actions.write(req, { action: 'logout-others' });
      return send(res, 200, { ended: n });
    }
    if (req.method === 'GET' && p === '/api/settings') {
      if (!me.may('settings')) return send(res, 200, { groups: mine.settings.describe(), sessions: [], notifications: [], modelValues: MODEL_VALUES, logins: logins.count(me.id), environments: null });
      const known = new Set([...(await listSessions(cfg)), ...cfg.sessions, ...Object.keys(cfg.notify.sessions)]);
      return send(res, 200, {
        groups: groupsFor(me, mine),
        sessions: [...known].sort(),
        notifications: me.owner ? notifier ? notifier.history : [] : [],
        modelValues: MODEL_VALUES, logins: logins.count(me.id), environments: cfg.environments.base,
      });
    }
    if (req.method === 'POST' && p === '/api/settings') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await json();
      const r = me.owner ? settings.update(body.changes) : updateFor(me, mine, body.changes);
      if (r.errors) return send(res, 400, { errors: r.errors });
      console.log(`settings changed: ${r.saved.join(', ')}`);
      files.cache.at = 0; // project folders may have changed
      actions.write(req, { action: 'settings', keys: r.saved }); // which settings, never their values
      return send(res, 200, { ok: true, groups: groupsFor(me, mine) });
    }
    if (req.method === 'POST' && p === '/api/notify/test') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      if (!notifier) return send(res, 503, { error: 'notifications are not running' });
      const r = await notifier.test();
      actions.write(req, { action: 'notify-test', ok: r.ok });
      return send(res, r.ok ? 200 : 502, r.ok ? { ok: true } : { error: r.error });
    }

    if (req.method === 'GET' && p === '/api/health') {
      const h = await health.get();
      if (!h) return send(res, 503, { error: 'no reading yet' });
      return send(res, 200, { ...h, usage: usage.items(), timeZone: cfg.timeZone }); // the plan's allowance, for the strip
    }

    // ---- what the agents did in a period (read-only)
    if (req.method === 'GET' && p === '/api/summary') {
      if (!history?.db) return send(res, 503, { error: 'The summary is counted from the history, and the history is not available at the moment.' });
      const period = url.searchParams.get('period') || 'night';
      if (!PERIODS.includes(period)) return send(res, 400, { error: 'unknown period' });
      const now = Date.now();
      return send(res, 200, { now, timeZone: cfg.timeZone, period, nightFrom: cfg.summary.from, historyOn: cfg.history.enabled, ...summarize({ history, monitor, usage, health }, { ...periodOf(period, cfg, now), now }) });
    }

    // ---- questions about the history, answered by a language model on this machine. Reads only.
    if (p === '/api/ask') {
      if (!history?.db) return send(res, 503, { error: 'Questions are answered from the history, and the history is not available at the moment.' });
      if (req.method === 'GET') return send(res, 200, { ...(await ask.llm.models()), model: cfg.ask.model, sessions: history.sessionNames().filter((n) => me.reads(n)), timeZone: cfg.timeZone });
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await json();
      const question = typeof body.question === 'string' ? body.question.replace(/[\x00-\x1f\x7f]+/g, ' ').trim() : '';
      if (question.length < 3 || question.length > MAX_QUESTION) return send(res, 400, { error: `Ask with 3 to ${MAX_QUESTION} characters.` });
      if (body.s && (typeof body.s !== 'string' || !NAME_RE.test(body.s))) return send(res, 400, { error: 'bad session name' });
      if (!body.s && !me.all) return send(res, 400, { error: 'Choose one of the agents first.' });
      if (ask.busy) return send(res, 429, { error: 'Another question is being answered. Try again in a moment.' });
      actions.write(req, { action: 'ask', chars: question.length }); // never the question itself
      await streamed(res, (signal) => ask.answer(question, { session: body.s || null, signal }), 'ask');
      return;
    }

    if (await area(req, res, url, me)) return;

    // ---- the setup assistant (src/helper.js)
    if (p === '/api/helper' || p.startsWith('/api/helper/')) {
      if (!helper) return send(res, 503, { error: 'The setup assistant is not available.' });
      try {
        if (req.method === 'GET' && p === '/api/helper') return send(res, 200, helper.view());
        if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
        if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
        const what = p.slice('/api/helper/'.length);
        const view = await helperApi(helper, what, await json());
        actions.write(req, { action: 'setup-assistant', what }); // never what was said
        return send(res, 200, view);
      } catch (e) {
        if (!e.status) throw e;
        return send(res, e.status, { error: e.message });
      }
    }

    // ---- the Chat page: an agent's conversation, and chats with a model on this machine
    if (req.method === 'GET' && p === '/api/talk') {
      const name = sessionParam(url);
      if (!name) return send(res, 400, { error: 'bad session name' });
      const m = /^(\d{1,15})-(\d{1,15})$/.exec(url.searchParams.get('before') || '');
      const items = history?.db ? history.tail(name, { kinds: TALK_KINDS, before: m ? { time: Number(m[1]), id: Number(m[2]) } : null, limit: TALK_PAGE + 1 }) : [];
      return send(res, 200, { on: !!history?.db, more: items.length > TALK_PAGE, items: items.slice(-TALK_PAGE) });
    }
    if (p === '/api/chats' || p.startsWith('/api/chats/')) {
      const what = p.slice('/api/chats'.length);
      try {
        if (req.method === 'GET') {
          if (what === '') return send(res, 200, { chats: chats.list(), timeZone: cfg.timeZone });
          if (what === '/models') return send(res, 200, { ...(await localModels(me, me.may('settings') && url.searchParams.get('all') === '1')), model: me.model(cfg.ask.model) ? cfg.ask.model : '', values: CHAT_VALUES });
          if (what === '/one') return send(res, 200, { chat: chats.get(url.searchParams.get('id')), busy: chats.busy.has(url.searchParams.get('id')) });
          return send(res, 404, { error: 'not found' });
        }
        if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
        if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
        const body = await json(256 * 1024);
        if (what === '/delete') { chats.remove(body.id); actions.write(req, { action: 'chat-delete' }); return send(res, 200, { ok: true }); }
        if (what === '/rename') {
          if (typeof body.title !== 'string' || !body.title.trim()) return send(res, 400, { error: 'Write a name first.' });
          chats.rename(body.id, body.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim());
          return send(res, 200, { ok: true });
        }
        if (what === '/delete-all') { const n = chats.removeAll(); actions.write(req, { action: 'chat-delete', what: `all (${n})` }); return send(res, 200, { deleted: n }); }
        if (what === '/copy') { const c = chats.get(body.id); people.room(me, Buffer.byteLength(JSON.stringify(c)))(); const id = chats.copy(body.id, Number.isInteger(body.upTo) ? body.upTo : Infinity); return send(res, 200, { id }); }
        if (what === '/controls') return send(res, 200, { own: chats.setControls(body.id, body.own) });
        if (what === '/use') return send(res, 200, { told: chats.setUse(body.id, body.use) });
        if (what !== '/send') return send(res, 404, { error: 'not found' });
        const text = typeof body.text === 'string' ? body.text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim() : '';
        const again = body.again === true;
        if (!again && (!text || text.length > MAX_CHAT_TEXT)) return send(res, 400, { error: `Write a message of at most ${MAX_CHAT_TEXT} characters.` });
        if (typeof body.model !== 'string' || !body.model) return send(res, 400, { error: 'Choose a model first.' });
        if (!me.model(body.model)) return send(res, 403, { error: 'Your account may not use this model.', code: 'right' });
        if (!me.owner && chats.busy.size >= 2) return send(res, 429, { error: 'Two answers are being written for you already. Wait for one of them.' });
        res.on('close', people.room(me, text.length * 2));
        actions.write(req, { action: 'chat', chars: text.length }); // never the text itself
        await streamed(res, (signal) => chats.send({ id: body.id || null, model: body.model, text, context: body.context ?? null, use: body.use ?? null, own: body.own ?? null, temp: body.temp === true, again, from: again ? null : body.from ?? null, signal }), 'chat');
        return;
      } catch (e) {
        if (e.status) return send(res, e.status, { error: e.message });
        throw e;
      }
    }

    // ---- chats with Claude Code or Codex, each in a tmux session of its own (src/sessions.js)
    if (p === '/api/models' && req.method === 'GET') {
      const [{ ...flagship }, local] = await Promise.all([models ? models.list({ fresh: url.searchParams.get('fresh') === '1' }) : {}, localModels(me).catch(() => ({ models: [] }))]);
      for (const id of ['claude', 'codex']) if (!me.program(id) && !me.may('develop') && !me.may('settings')) delete flagship[id];
      return send(res, 200, { ...flagship, local: { ...local, model: me.model(cfg.ask.model) ? cfg.ask.model : '', values: CHAT_VALUES } });
    }
    if (p === '/api/started' || p.startsWith('/api/started/') || p === '/api/environments') {
      if (!sessions) return send(res, 503, { error: 'New chats are not available.' });
      try {
        if (req.method === 'GET' && p === '/api/started') {
          const places = me.may('start') ? await placesFor(me) : [];
          // projects for developments, also those in which this person may not start a chat
          if (me.may('develop')) for (const x of await sessions.places()) if (x.project && !places.some((y) => y.id === x.id)) places.push({ ...x, devOnly: true });
          return send(res, 200, { sessions: (await sessions.list()).filter((c) => me.sees(c.session)), places: places.map(({ id, name, project, made, devOnly }) => ({ id, name, project, made, devOnly })), canCreate: me.may('start') && !!cfg.environments?.base });
        }
        if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
        if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
        const body = await json(256 * 1024);
        if (p === '/api/environments') {
          if (cfg.controls.readOnly) return send(res, 423, { error: 'Read-only mode is on.' });
          const ready = body.agentsFile ? agentFile(body.agentsFile, body.kind) : '';
          if (ready === null) return send(res, 400, { error: 'Choose an AGENTS.md from the list.' });
          const own = Array.isArray(body.instructions) && body.instructions.length ? library.compose({ instructions: body.instructions }).text : '';
          const rules = [ready, own].filter(Boolean).join('\n\n');
          const e = await environments.create({ name: body.name, kind: body.kind, rules });
          actions.write(req, { action: 'environment-create', name: e.name, kind: e.kind });
          addProject(e.name);
          accounts.began(me.id, { place: e.name });
          const place = (await sessions.places()).find((x) => x.made && x.name === e.name);
          return send(res, 200, { place: place && { id: place.id, name: place.name, project: place.project, made: true } });
        }
        const what = p.slice('/api/started/'.length);
        if (what === 'start') {
          if (!me.program(body.provider)) return send(res, 403, { error: 'Your account may not start this program.', code: 'right' });
          const places = new Set((await placesFor(me)).map((x) => x.id));
          if (!places.has(body.place) || (Array.isArray(body.dirs) && !body.dirs.every((d) => places.has(d)))) return send(res, 400, { error: 'Choose a folder from the list.' });
          const text = typeof body.text === 'string' ? body.text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '') : '';
          const c = await sessions.start({ provider: body.provider, model: body.model || '', place: body.place, text, mode: body.mode || '', dirs: body.dirs || [], effort: body.effort || '', brief: brief({ cfg: mine.cfg, library, use: body.use || {} }) });
          accounts.began(me.id, { session: c.session });
          me.own.add(c.session);
          console.log(`new chat: ${c.provider}`);
          actions.write(req, { action: 'chat-start', session: c.session, provider: c.provider, model: c.model, chars: text.length, ...(body.mode ? { mode: body.mode } : {}), ...(body.effort ? { effort: body.effort } : {}) }); // never the text itself
          files.cache.at = 0;
          return send(res, 200, { id: c.id, session: c.session });
        }
        if (!['resume', 'end', 'trust', 'forget'].includes(what)) return send(res, 404, { error: 'not found' });
        const { session } = sessions.get(body.id);
        if (!me.writes(session)) return send(res, 404, { error: 'This chat is not known any more.' });
        if (what !== 'forget' && locked(session)) return blocked(req, res, session, what);
        await typing(me, () => sessions[what](body.id));
        actions.write(req, { action: `chat-${what}`, session });
        return send(res, 200, { ok: true, session });
      } catch (e) {
        if (e.status) return send(res, e.status, { error: e.message });
        throw e;
      }
    }

    if (req.method === 'GET' && p === '/api/status') {
      const snap = monitor ? monitor.snapshot() : { cards: [], needsYou: [] };
      const waiting = {};
      for (const i of queue ? queue.list() : []) if (i.status === 'waiting' && me.sees(i.session)) waiting[i.session] = (waiting[i.session] || 0) + 1;
      const cards = snap.cards.filter((c) => me.sees(c.name)).map((c) => ({ ...c, contextShare: usage.contextOf(c.conversation) }));
      return send(res, 200, {
        prefs: { ui: mine.cfg.ui, chat: mine.cfg.chat, local: { context: cfg.local.context }, dev: cfg.dev }, timers: Object.fromEntries((nudges ? nudges.list() : []).filter((n) => me.sees(n.session)).map(({ session, ...n }) => [session, n])),
        now: Date.now(), timeZone: cfg.timeZone, running: !!monitor, cards, me: me.id, needsYou: snap.needsYou.filter((c) => me.sees(c.name)), usage: me.owner || me.may('start') || me.may('develop') ? usage.get() : { windows: [] },
        controls: { readOnly: cfg.controls.readOnly, readOnlySessions: [...new Set([...cfg.controls.readOnlySessions.filter((n) => me.sees(n)), ...cards.map((c) => c.name).filter((n) => !me.writes(n))])] }, waiting,
        ...(orchestrator && me.may('develop') ? { orchestrator: { needsYou: needsYou(orchestrator) } } : {}),
      });
    }

    // ---- safer controls: read-only switch, "send when idle", recent actions
    if (req.method === 'POST' && p === '/api/controls/readonly') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await json();
      if (typeof body.on !== 'boolean') return send(res, 400, { error: 'on: true or false' });
      const r = settings.update({ 'controls.readOnly': body.on });
      if (r.errors) return send(res, 500, { error: 'could not save' });
      console.log(`read-only mode ${body.on ? 'on' : 'off'}`);
      actions.write(req, { action: body.on ? 'read-only-on' : 'read-only-off' });
      return send(res, 200, { readOnly: cfg.controls.readOnly });
    }
    // "Wrong status?" reports: created when the button is pressed (so the evidence is from that
    // moment), then completed with what it should have been, or deleted on Cancel
    if (p === '/api/reports' || p.startsWith('/api/reports/')) {
      if (req.method === 'GET' && p === '/api/reports') return send(res, 200, { reports: reports.list(), timeZone: cfg.timeZone });
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await json();
      if (p === '/api/reports') {
        const seen = typeof body.s === 'string' && NAME_RE.test(body.s) ? monitor?.evidence(body.s) : null;
        if (!seen) return send(res, 404, { error: 'no such session' });
        const r = reports.add(seen);
        return send(res, 200, { id: r.id, state: r.card.state });
      }
      if (p === '/api/reports/answer') {
        if (!ANSWERS.includes(body.should)) return send(res, 400, { error: 'choose what it should have been' });
        const note = typeof body.note === 'string' ? body.note.slice(0, 2000) : '';
        const r = reports.answer(body.id, body.should, note);
        actions.write(req, { action: 'status-report', session: r.session });
        return send(res, 200, { ok: true });
      }
      if (p === '/api/reports/delete') {
        reports.remove(body.id);
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'not found' });
    }
    if (req.method === 'GET' && p === '/api/actions') {
      const n = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      return send(res, 200, { actions: actions.recent(n), timeZone: cfg.timeZone });
    }
    if (p === '/api/queue' || p.startsWith('/api/queue/')) {
      if (!queue) return send(res, 503, { error: 'not available' });
      if (req.method === 'GET' && p === '/api/queue') {
        const s = url.searchParams.get('s') || '';
        if (s && !NAME_RE.test(s)) return send(res, 400, { error: 'bad session name' });
        return send(res, 200, { items: queue.list(s || null).filter((i) => me.sees(i.session)), idleSec: cfg.controls.idleSec });
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await json();
      const cleanText = (t) => (typeof t === 'string' && t.trim() && t.length <= MAX_TEXT ? t.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '') : null);
      if (p === '/api/queue') {
        const name = typeof body.s === 'string' && NAME_RE.test(body.s) ? body.s : null;
        if (!name) return send(res, 400, { error: 'bad session name' });
        if (locked(name)) return blocked(req, res, name, 'queue');
        const text = cleanText(body.text);
        if (!text) return send(res, 400, { error: 'write a message first' });
        const item = queue.add(name, text, me.owner ? null : me.id);
        actions.write(req, { action: 'queue-add', session: name, chars: text.length });
        return send(res, 200, { item });
      }
      const id = typeof body.id === 'string' ? body.id : '';
      const about = queue.list().find((i) => i.id === id);
      if (about && !me.writes(about.session)) return send(res, 404, { error: 'no such message' });
      if (p === '/api/queue/cancel') {
        const item = queue.cancel(id);
        if (!item) return send(res, 404, { error: 'This message is no longer waiting: it is being typed right now, or was already sent.' });
        actions.write(req, { action: 'queue-cancel', session: item.session });
        return send(res, 200, { item });
      }
      if (p === '/api/queue/release') {
        const it = queue.list().find((i) => i.id === id);
        if (it && locked(it.session)) return blocked(req, res, it.session, 'queue');
        const item = queue.release(id);
        if (!item) return send(res, 404, { error: 'no such held or failed message' });
        actions.write(req, { action: 'queue-release', session: item.session, chars: item.text.length });
        return send(res, 200, { item });
      }
      if (p === '/api/queue/change') {
        const text = cleanText(body.text);
        if (!text) return send(res, 400, { error: 'write a message first' });
        const item = queue.change(id, text, me.owner ? null : me.id);
        if (!item) return send(res, 404, { error: 'no such waiting message' });
        actions.write(req, { action: 'queue-change', session: item.session, chars: text.length });
        return send(res, 200, { item });
      }
      return send(res, 404, { error: 'not found' });
    }

    if (req.method === 'POST' && p === '/api/logout') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      logins.remove(loginOf(req));
      for (const o of open.get(me.id) || []) if (o !== res && o.login === loginOf(req)) o.destroy(); // other tabs of this browser
      actions.write(req, { action: 'logout' });
      return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, '', 0) });
    }

    if (req.method === 'GET' && p === '/api/sessions') {
      return send(res, 200, { configured: cfg.sessions.filter((n) => me.sees(n)), running: (await listSessions(cfg)).filter((n) => me.sees(n)) });
    }

    if (req.method === 'GET' && p === '/api/stream') {
      const name = sessionParam(url);
      if (!name) return send(res, 400, { error: 'bad session name' });
      if (streams >= MAX_STREAMS || (!me.owner && (streams >= MAX_STREAMS - FOR_MAIN || (open.get(me.id)?.size || 0) > MAX_OPEN))) return send(res, 503, { error: 'too many open streams' });
      streams++;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      const w = watcher(name);
      w.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => {
        clearInterval(ping);
        streams--;
        w.remove(res);
      });
      return;
    }

    // One stream for all panels of a page: browsers allow only 6 connections per server, so one
    // stream per panel would block every other request from the sixth panel on. Each message is
    // ["session", {…}]; the first one ("stream") carries the stream's id, and POST changes which
    // sessions it carries, so opening or closing a panel leaves the others undisturbed.
    if (p === '/api/streams' && (req.method === 'GET' || req.method === 'POST')) {
      let names;
      let body;
      if (req.method === 'GET') names = (url.searchParams.get('s') || '').split(',').filter(Boolean);
      else {
        if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
        body = await json();
        names = body.s;
      }
      if (!Array.isArray(names) || names.length > MAX_SHARED || !names.every((n) => typeof n === 'string' && NAME_RE.test(n))) {
        return send(res, 400, { error: 'bad session name' });
      }
      if (req.method === 'POST') {
        const set = shared.get(body.id);
        if (!set || set.who !== me.id) return send(res, 404, { error: 'no such stream' });
        set(names);
        return send(res, 200, { ok: true });
      }
      if (streams >= MAX_STREAMS || (!me.owner && (streams >= MAX_STREAMS - FOR_MAIN || (open.get(me.id)?.size || 0) > MAX_OPEN))) return send(res, 503, { error: 'too many open streams' });
      streams++;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const id = crypto.randomBytes(16).toString('hex');
      res.write(`retry: 2000\n\nevent: stream\ndata: ${JSON.stringify({ id, s: names })}\n\n`);
      const parts = new Map(); // name → what its Watcher writes to
      const set = (want) => {
        for (const [n, part] of parts) if (!want.includes(n)) { parts.delete(n); watchers.get(n)?.remove(part); }
        for (const n of want) {
          if (parts.has(n)) continue;
          const part = sharedPart(res, n);
          parts.set(n, part);
          watcher(n).add(part);
        }
      };
      set.who = me.id;
      shared.set(id, set);
      set(names);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => {
        clearInterval(ping);
        streams--;
        shared.delete(id);
        set([]);
      });
      return;
    }

    if (req.method === 'GET' && p === '/api/history') {
      const name = sessionParam(url);
      if (!name) return send(res, 400, { error: 'bad session name' });
      const lines = Math.min(10000, Math.max(100, Number(url.searchParams.get('lines')) || 3000));
      try {
        const t = target(name);
        const out = await tmux(cfg, ['display-message', '-p', '-t', t, '#{pane_width}', ';', 'capture-pane', '-p', '-e', '-S', `-${lines}`, '-t', t]);
        const nl = out.indexOf('\n');
        return send(res, 200, { cols: Number(out.slice(0, nl)), lines: out.slice(nl + 1).replace(/\n$/, '').split('\n') });
      } catch (e) {
        return send(res, 404, { error: e.message });
      }
    }

    // ---- agent log and replies (read-only); ?kind=replies for the Replies files
    const kindOf = () => {
      const k = url.searchParams.get('kind') || 'logs';
      return Object.hasOwn(stores, k) ? k : null;
    };
    if (req.method === 'GET' && p === '/api/logs') {
      const kind = kindOf();
      if (!kind) return send(res, 400, { error: 'bad kind' });
      const store = stores[kind];
      const sessions = store.sessions().filter((n) => me.reads(n)).map((name) => {
        const days = store.days(name);
        return { name, days, screen: kind === 'logs' ? store.screen(name) : null, bytes: days.reduce((s, d) => s + d.bytes, 0) };
      });
      const { enabled, intervalSec, keepDays, maxMB } = cfg.log;
      return send(res, 200, {
        kind, sessions, totalBytes: sessions.reduce((s, x) => s + x.bytes, 0),
        settings: kind === 'logs' ? { enabled, intervalSec, keepDays, maxMB, timeZone: cfg.timeZone }
          : { enabled: cfg.replies.enabled, keepDays: cfg.replies.keepDays, maxMB: 0, timeZone: cfg.timeZone },
      });
    }

    if (req.method === 'GET' && p === '/api/log') {
      const name = sessionParam(url);
      if (!name) return send(res, 400, { error: 'bad session name' });
      const date = url.searchParams.get('date') || '';
      if (date !== 'screen' && !DATE_RE.test(date)) return send(res, 400, { error: 'bad date' });
      const kind = kindOf();
      if (!kind) return send(res, 400, { error: 'bad kind' });
      const store = stores[kind];
      const text = date === 'screen' ? (kind === 'logs' ? store.readScreen(name) : null) : store.readDay(name, date);
      if (text === null) return send(res, 404, { error: 'no log for that day' });
      return send(res, 200, text, { 'Content-Type': 'text/plain; charset=utf-8' });
    }

    if (req.method === 'GET' && p === '/api/log/search') {
      const q = url.searchParams.get('q') || '';
      if (q.trim().length < 2 || q.length > 200) return send(res, 400, { error: 'search for 2 to 200 characters' });
      const s = url.searchParams.get('s') || '';
      if (s && !NAME_RE.test(s)) return send(res, 400, { error: 'bad session name' });
      const kind = kindOf();
      if (!kind) return send(res, 400, { error: 'bad kind' });
      const store = stores[kind];
      let from = null; // go on with older days: where the search before stopped
      if (url.searchParams.get('from')) {
        const [date, session, line] = url.searchParams.get('from').split('/');
        if (!DATE_RE.test(date) || !NAME_RE.test(session || '') || !/^\d{0,12}$/.test(line || '')) return send(res, 400, { error: 'bad place to go on from' });
        if (!me.reads(session)) return send(res, 403, { error: 'Your account may not do this with that agent.', code: 'right' });
        from = { date, session, line: Number(line) || null };
      }
      const result = await store.search(s ? [s] : store.sessions().filter((n) => me.reads(n)), q, { from });
      return send(res, 200, result);
    }

    if (req.method === 'POST' && p === '/api/resize') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await json();
      const name = typeof body.s === 'string' && NAME_RE.test(body.s) ? body.s : null;
      if (!name) return send(res, 400, { error: 'bad session name' });
      if (locked(name)) return blocked(req, res, name, 'fit');
      const args = resizeArgs(target(name), body.cols, body.rows);
      if (!args) return send(res, 400, { error: 'bad size' });
      try {
        await tmux(cfg, args);
      } catch (e) {
        return send(res, 404, { error: e.message });
      }
      console.log(`fit ${body.cols}x${body.rows} -> ${name}`);
      actions.write(req, { action: 'fit', session: name, cols: body.cols, rows: body.rows });
      setTimeout(() => watchers.get(name)?.tick(), 60); // give the program a moment to redraw (SIGWINCH)
      return send(res, 200, { ok: true });
    }

    // An answer button in "Needs you": choice n of exactly the question that was shown (id)
    if (req.method === 'POST' && p === '/api/answer') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await json();
      const name = typeof body.s === 'string' && NAME_RE.test(body.s) ? body.s : null;
      if (!name) return send(res, 400, { error: 'bad session name' });
      if (!Number.isInteger(body.n) || body.n < 1 || body.n > 9 || typeof body.id !== 'string' || !/^[0-9a-f]{24}$/.test(body.id)) return send(res, 400, { error: 'bad answer' });
      if (locked(name)) return blocked(req, res, name, 'answer');
      const log = (extra) => actions.write(req, { action: 'answer', session: name, choice: body.n, ...extra });
      try {
        await typing(me, () => input.answer(name, body.id, body.n, monitor?.asked(name) || []));
        console.log(`answer ${body.n} -> ${name}`);
        log();
      } catch (e) {
        if (e.code === 'still') log({ unsure: true });
        return send(res, e.status || 404, { error: e.message, code: e.code || null });
      } finally {
        monitor?.tick().catch(() => {}); // the cards show it at once
      }
      return send(res, 200, { ok: true });
    }

    // A photo for an agent: saved outside every project; the page puts its path into the message
    if (req.method === 'POST' && p === '/api/photo') {
      if (!sameOrigin(req, { json: false })) return send(res, 403, { error: 'bad origin' });
      const name = sessionParam(url);
      if (!name || !(await listSessions(cfg)).includes(name)) return send(res, 404, { error: 'no such session' });
      if (locked(name)) return blocked(req, res, name, 'photo');
      const data = await readBody(req, MAX_PHOTO);
      const r = photos.add(name, data);
      actions.write(req, { action: 'photo', session: name, bytes: data.length });
      return send(res, 200, r);
    }

    // Any file for an agent, also for a chat that doesn't exist yet (new=1)
    if (req.method === 'POST' && p === '/api/attach') {
      if (!sameOrigin(req, { json: false })) return send(res, 403, { error: 'bad origin' });
      const name = url.searchParams.get('new') === '1' ? NEW_CHAT : sessionParam(url);
      if (name === NEW_CHAT ? !me.may('start') : !me.writes(name)) return send(res, 403, { error: 'Your account may not do this.', code: 'right' });
      if (!name || (name !== NEW_CHAT && !(await listSessions(cfg)).includes(name))) return send(res, 404, { error: 'no such session' });
      if (locked(name)) return blocked(req, res, name, 'attach');
      try {
        const data = await readBody(req, MAX_FILE);
        const r = photos.addFile(name, url.searchParams.get('name') || '', data);
        actions.write(req, { action: 'attach', session: name, bytes: data.length });
        return send(res, 200, r);
      } catch (e) {
        if (e.status) return send(res, e.status, { error: e.message });
        throw e;
      }
    }

    // ---- the "+" menu: what the program offers in this folder, and the end of a terminal
    if (req.method === 'GET' && (p === '/api/plus' || p === '/api/plus/screen')) {
      const terminals = monitor ? monitor.snapshot().cards.filter((c) => c.state !== 'missing' && me.sees(c.name)).map((c) => ({ name: c.name, label: c.label })) : [];
      if (p === '/api/plus/screen') {
        const name = sessionParam(url);
        const screen = name && monitor?.seen.get(name)?.pane.screen;
        if (!screen || !terminals.some((t) => t.name === name)) return send(res, 404, { error: 'this terminal is not running' });
        actions.write(req, { action: 'read-screen', session: name });
        return send(res, 200, { lines: screen.join('\n').trimEnd().split('\n').slice(-200) });
      }
      const name = sessionParam(url);
      const all = sessions && me.may('start') ? await placesFor(me) : [];
      const chosen = all.find((x) => x.id === url.searchParams.get('place'));
      const card = name ? monitor?.cards.get(name) : null;
      const folder = name ? monitor?.seen.get(name)?.pane.cwd || null : chosen?.folder || null;
      const provider = name ? card?.provider : url.searchParams.get('provider');
      const known = ['claude', 'codex'].includes(provider);
      const [offer, roots] = await Promise.all([known && extras ? extras.list(provider, folder) : { commands: [], plugins: [], error: null }, files.roots()]);
      const root = folder && roots.filter((r) => !r.problem && (folder === r.path || folder.startsWith(`${r.path}/`))).sort((a, b) => b.path.length - a.path.length)[0];
      return send(res, 200, { ...offer, terminals, places: all.map((x) => ({ id: x.id, name: x.name, folder: x.folder })), root: known && root && root.path === folder && me.opens(root.id) ? root.id : null });
    }
    if (req.method === 'POST' && p === '/api/mode') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await json();
      const name = typeof body.s === 'string' && NAME_RE.test(body.s) ? body.s : null;
      if (!name || !(await listSessions(cfg)).includes(name)) return send(res, 404, { error: 'no such session' });
      if (!Object.hasOwn(PERMISSIONS.claude, body.mode)) return send(res, 400, { error: 'Choose one of the permission modes on offer.' });
      if (locked(name)) return blocked(req, res, name, 'mode');
      try { await typing(me, () => input.mode(name, body.mode)); } catch (e) {
        if (e.status) return send(res, e.status, { error: e.message, code: e.code || null });
        throw e;
      } finally { monitor?.tick().catch(() => {}); }
      actions.write(req, { action: 'mode', session: name, mode: body.mode });
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && (p === '/api/send' || p === '/api/key')) {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
      const body = await json();
      const name = typeof body.s === 'string' && NAME_RE.test(body.s) ? body.s : null;
      if (!name) return send(res, 400, { error: 'bad session name' });
      if (locked(name)) return blocked(req, res, name, p === '/api/key' ? 'key' : 'send');
      // what the user has already agreed to, e.g. "send although it shows a question"
      const confirm = Array.isArray(body.confirm) ? body.confirm.filter((c) => ['copymode', 'dialog', 'sessions', 'shell'].includes(c)) : [];
      const agreed = confirm.length ? { confirmed: confirm.join(',') } : {};
      try {
        if (p === '/api/key') {
          if (typeof body.key !== 'string' || !KEYS.has(body.key)) return send(res, 400, { error: 'key not allowed' });
          await typing(me, () => input.key(name, body.key, confirm));
          console.log(`key ${body.key} -> ${name}`);
          actions.write(req, { action: 'key', session: name, key: body.key });
        } else {
          if (typeof body.text !== 'string' || body.text.length > MAX_TEXT) return send(res, 400, { error: 'bad text' });
          // Drop control characters (except newline/tab) so text can't smuggle key sequences.
          const text = body.text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
          const enter = body.enter !== false;
          if (!text) return send(res, 400, { error: 'write a message first' });
          await typing(me, () => input.send(name, text, enter, confirm));
          console.log(`text (${text.length} chars${enter ? ' + Enter' : ''}) -> ${name}`);
          actions.write(req, { action: 'send', session: name, chars: text.length, enter, ...agreed });
        }
      } catch (e) {
        if (e.code === 'typed') actions.write(req, { action: 'send', session: name, chars: String(body.text).length, enter: false });
        if (e.status === 409) return send(res, 409, { error: e.message, code: e.code, question: e.question || null });
        return send(res, e.status || 404, { error: e.message });
      }
      setTimeout(() => watchers.get(name)?.tick(), 120);
      return send(res, 200, { ok: true });
    }

    return send(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'internal error' });
      if (!e.status) console.error(e);
    });
  });
  server.people = people;
  return server;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = loadConfig();
  const logStore = new LogStore(cfg);
  const replyStore = new LogStore(cfg, { kind: 'replies', keep: () => ({ keepDays: cfg.replies.keepDays, maxMB: 0 }) });
  const settings = new Settings(cfg).load(); // settings.json from the Settings page, over config.json
  const files = new Files(cfg);
  const changes = new Changes(cfg, files, replyStore);
  const history = await new History(cfg, { deny: files.deny }).open();
  let sessions = null; // chats started here, below
  const monitor = new StatusMonitor(cfg, cfg.replies.enabled ? replyStore : null, history, { hint: (name) => sessions?.hint(name) });
  const notifier = new Notifier(cfg, { monitor });
  const health = new Health(cfg, { sessions: async () => ({ expected: cfg.health.sessions, running: await listSessions(cfg) }) });
  const actionLog = new ActionLog(cfg.stateDir);
  const photos = new Photos(cfg);
  const input = new Input(cfg);
  const queue = new Queue(cfg, {
    sessionKey: (s) => monitor.seen.get(s)?.pane.panePid || null,
    send: (s, text, begin) => input.queued(s, text, begin),
    lastInput: (s) => input.last.get(s) || 0,
    isLocked: (s) => cfg.controls.readOnly || cfg.controls.readOnlySessions.includes(s),
    cardOf: (s) => monitor.cards.get(s),
    log: (e) => actionLog.write(null, e),
  });
  // "Activity timer": the same careful typing. A message written in the terminal itself counts as yours too.
  const last = (s, kind) => (history.db ? history.tail(s, { kinds: [kind], limit: 1 })[0] : null);
  const nudges = new Nudges(cfg, {
    send: (s, text, begin) => input.queued(s, text, begin),
    sessionKey: (s) => monitor.seen.get(s)?.pane.panePid || null,
    lastInput: (s) => { const p = last(s, 'prompt'); const own = p && (p.detail || p.title).trim() === nudges.items.get(s)?.text.trim(); return Math.max(input.last.get(s) || 0, p && !own ? p.time : 0); },
    lastReply: (s) => { const r = last(s, 'reply'); return r && { time: r.time, text: r.detail || r.title }; },
    waiting: (s) => queue.list(s).some((i) => i.status === 'waiting' && !i.held),
    isLocked: (s) => cfg.controls.readOnly || cfg.controls.readOnlySessions.includes(s),
    cardOf: (s) => monitor.cards.get(s),
    log: (e) => actionLog.write(null, e),
  });
  const library = new Library(cfg, { denied: (name) => !!files.deny.check('/', [name]) });
  library.readAll().catch((e) => console.warn(`knowledge: ${e.message}`)); // the text of PDF and office files from before
  const shelf = new Shelf(cfg);
  const chats = new Chats(cfg, { library, pinned: (id) => !!shelf.marks.get(`chat:${id}`)?.pinned });
  const usage = new Usage(cfg, { monitor, history });
  const summaries = new SummaryTimer(cfg, { notifier, make: (now) => summarize({ history, monitor, usage, health }, { ...periodOf('night', cfg, now), now }) });
  const models = new Models(); // asked from the programs themselves
  models.claude = findProgram('claude') || 'claude'; // tmux and systemd may have a shorter PATH than you
  models.codex = findProgram('codex') || 'codex';
  const extras = new Extras({ claude: models.claude, codex: models.codex });
  // Optional, and never a reason for the rest not to start
  let orchestrator = null;
  if (cfg.orchestrator.enabled) {
    try {
      orchestrator = await new Orchestrator(cfg, {
        deny: files.deny, notify: (run, kind) => notifier.run(run, kind), catalog: models,
        // what the agents' own Claude Code says about the plan: developments leave a part of it to them
        plan: (p) => (p === 'claude' ? usage.get().windows.filter((w) => w.used !== null).map((w) => ({ name: w.label, usedPercent: w.used, resetsAt: w.resetsAt })) : []),
      }).open();
    } catch (e) { cfg.orchestrator.problems.push(`its database can't be opened (${e.message})`); }
  }
  if (cfg.orchestrator.wanted && !orchestrator) console.warn(`orchestrator: off: ${cfg.orchestrator.problems.join('; ')}`);
  // Folders to work in, and new chats
  const environments = new Environments(cfg, { deny: files.deny });
  const addProject = (name) => {
    const entry = orchestrator && !Object.hasOwn(cfg.orchestrator.projects, name) ? environments.project(name) : null;
    if (entry) cfg.orchestrator.projects[name] = { ...entry, made: true };
  };
  for (const e of environments.list()) if (!e.missing) addProject(e.name);
  sessions = new Sessions(cfg, {
    models, input, cardOf: (s) => monitor.cards.get(s), screenOf: (s) => monitor.seen.get(s)?.pane.screen, used: () => history.sessionNames(),
    places: () => placesOf({ files, environments, projects: cfg.orchestrator.enabled ? cfg.orchestrator.projects : {}, sessions: sessions.items }),
  });
  sessions.list().catch(() => {}); // so that running Codex chats are known at once
  const insight = new Insight(cfg, { models, llm: chats.llm, usage, root: ROOT });
  // The setup assistant. Its programs are its own: it also works with the orchestrator switched off.
  const local = new LocalModels(cfg, { llm: chats.llm });
  const catalog = async () => {
    const [f, l] = await Promise.all([models.list({}), chats.llm.models().catch(() => ({ models: [] }))]);
    const title = (m) => (m.label + (m.isDefault ? ` (${m.description.split(' · ')[0]})` : ''));
    return [...['claude', 'codex'].flatMap((id) => (f[id]?.models || []).map((m) => ({ key: `${id}:${m.value}`, label: `${id === 'claude' ? 'Claude' : 'Codex'}: ${title(m)}`, older: m.older, efforts: m.efforts || [] }))),
      ...l.models.map((m) => ({ key: `local:${m.id}`, label: `Local: ${m.label}` }))];
  };
  const sandbox = new Sandbox();
  const helper = new Helper(cfg, {
    settings, library, local, catalog,
    thinker: thinkerOf(cfg, {
      sandbox, adapters: { claude: new ClaudeAdapter({ sandbox }), codex: new CodexAdapter({}) }, llm: chats.llm,
      about: async (key) => { const m = (await catalog().catch(() => [])).find((x) => x.key === key); return { title: m?.label.replace(/^\w+: /, '') || key.split(':').slice(1).join(':'), efforts: m?.efforts }; },
    }),
    onSettings: (saved) => { files.cache.at = 0; console.log(`settings changed by the setup assistant: ${saved.join(', ')}`); },
    log: (what) => actionLog.write(null, { action: 'setup-assistant', what }),
  });
  const server = createServer(cfg, { helper, library, shelf, chats, nudges, insight, models, extras, sessions, environments, addProject, orchestrator, usage, logStore, replyStore, monitor, settings, notifier, files, changes, history, health, queue, input, photos, actions: actionLog });
  if (history.DatabaseSync) {
    const commits = () => history.importCommits(files, changes).catch((e) => console.warn(`history commits: ${e.message}`));
    setTimeout(commits, 10e3).unref();
    setInterval(commits, 300e3).unref();
  }
  const tidy = () => { try { chats.tidy(); server.people.tidy(); } catch (e) { console.warn(`chats: ${e.message}`); } };
  setTimeout(tidy, 60e3).unref();
  setInterval(tidy, 3600e3).unref();
  server.on('error', (e) => die(`cannot listen on ${cfg.host}:${cfg.port}: ${e.code || e.message}${e.code === 'EADDRNOTAVAIL' ? ' (is Tailscale up? check `tailscale ip -4`)' : ''}`));
  server.listen(cfg.port, cfg.host, () => {
    console.log(`coord-dash listening on http://${cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host}:${cfg.port}`);
    console.log(`config ${CONFIG_PATH}; default sessions: ${cfg.sessions.join(', ') || '(none)'}`);
    if (cfg.log.enabled) {
      console.log(`agent log: every ${cfg.log.intervalSec} s to ${path.join(cfg.stateDir, 'logs')} ` +
        `(keep ${cfg.log.keepDays || 'all'} days, max ${cfg.log.maxMB || 'unlimited'} MB, time zone ${cfg.timeZone})`);
      new AgentLogger(cfg, logStore).start();
    } else console.log('agent log: off');
    console.log(`status: every ${cfg.status.intervalSec} s; replies ${cfg.replies.enabled ? `to ${path.join(cfg.stateDir, 'replies')}` : 'off'}`);
    console.log(`settings ${SETTINGS_PATH}; notifications ${cfg.notify.enabled ? `to ${cfg.notify.server}` : 'off'}`);
    monitor.start();
    health.start();
    queue.start();
    nudges.start();
    photos.start();
    usage.start();
    summaries.start();
    helper.start();
    local.resume().catch((e) => console.warn(`downloads: ${e.message}`));
    if (orchestrator) {
      orchestrator.start();
      console.log(`orchestrator: on, for ${Object.keys(cfg.orchestrator.projects).length} project(s)`);
    }
    if (history.db) console.log(`history: ${history.file} (${history.fts ? 'full-text search' : 'plain search'}; keep ${cfg.history.keepDays || 'all'} days, max ${cfg.history.maxMB || 'unlimited'} MB)`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
    clearInterval(queue.timer);
    nudges.stop();
    await Promise.all([helper.shutdown(), input.settle(), orchestrator?.shutdown()]); // finish the message being typed (text and Enter belong together)
    process.exit(0);
  });
}
