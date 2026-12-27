// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — accounts: who gets in, what each may do, and what happens when somebody tries more.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import { Accounts, checkRights, hashPassword, NONE, OWNER, PRESETS } from '../src/accounts.js';
import { normalizeConfig } from '../src/config.js';
import { Files } from '../src/files.js';
import { API, PAGES, ruleFor } from '../src/gate.js';
import { History } from '../src/history.js';
import { Input } from '../src/input.js';
import { Nudges } from '../src/nudge.js';
import { Queue } from '../src/queue.js';
import { Settings } from '../src/settings.js';
import { fakeLlm } from './fixtures/fake-llm.mjs';

const MAIN = 'main-account-password';
const OWN = 'a-password-of-my-own';
const SECRET = 'beta-SECRET-4711'; // everything about the agent "beta" holds this word
const tmps = [];
const tmpDir = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-acc-'))); tmps.push(d); return d; };
const ends = [];
after(async () => { for (const e of ends) await e(); for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });

async function start({ now = Date.now, delay = 0 } = {}) {
  const tmp = tmpDir();
  for (const n of ['alpha', 'beta']) { fs.mkdirSync(path.join(tmp, n)); fs.writeFileSync(path.join(tmp, n, 'notes.md'), n === 'beta' ? SECRET : 'alpha text'); }
  const llm = await fakeLlm({ llama: [{ id: 'm1' }, { id: 'm2' }], ...(delay ? { delay, answer: () => Array(40).fill('word ') } : {}) });
  const cfg = normalizeConfig({ stateDir: path.join(tmp, 'state'), tmuxSocket: path.join(tmp, 'none'), timeZone: 'UTC', sessions: ['alpha', 'beta'], ask: { ollama: '', llamaCpp: llm.url }, files: { roots: {} } });
  Object.assign(cfg, { passwordHash: await hashPassword(MAIN), cookieSecret: 'x'.repeat(40), claudeHome: path.join(tmp, 'claude') });
  cfg.files.roots = { alpha: path.join(tmp, 'alpha'), beta: path.join(tmp, 'beta') };
  cfg.local.titles = false;
  const settings = new Settings(cfg, path.join(tmp, 'settings.json'));
  settings.update({ 'you.on': true, 'you.about': 'MAIN-PRIVATE words', 'ui.theme': 'dark' });
  const files = new Files(cfg);
  const history = await new History(cfg, { deny: files.deny }).open();
  const at = Date.now() - 1000;
  if (history.db) {
    for (const s of ['alpha', 'beta']) {
      const day = history.dayOf(at);
      history.db.prepare('INSERT INTO events (session, time, day, kind, title, detail) VALUES (?, ?, ?, ?, ?, ?)').run(s, at, day, 'reply', s === 'beta' ? SECRET : 'alpha said', 'common words');
      history.db.prepare('INSERT INTO snapshots (session, time, day, text) VALUES (?, ?, ?, ?)').run(s, at, day, s === 'beta' ? SECRET : 'alpha screen common');
    }
  }
  const card = (name) => ({ name, state: 'idle', label: name === 'beta' ? SECRET : 'alpha', conversation: null });
  const monitor = { snapshot: () => ({ cards: ['alpha', 'beta', ...typed.started].map(card), needsYou: [card('beta')] }), seen: new Map(['alpha', 'beta'].map((n) => [n, { pane: { screen: [n === 'beta' ? SECRET : 'alpha'], cwd: path.join(tmp, n) } }])), cards: new Map(), asked: () => [], evidence: () => null, tick: async () => {} };
  const typed = { list: [], started: [], dropped: [] };
  const input = { send: async (n, t) => typed.list.push([n, t]), key: async (n, k) => typed.list.push([n, k]), answer: async (n) => typed.list.push([n]), mode: async (n) => typed.list.push([n]), last: new Map() };
  const items = [{ id: 'qa', session: 'alpha', text: 'x', status: 'waiting' }, { id: 'qb', session: 'beta', text: SECRET, status: 'waiting' }];
  const queue = { dropFrom: (id, may) => typed.dropped.push([id, may('alpha')]), list: (s) => items.filter((i) => !s || i.session === s), cancel: (id) => { typed.list.push(['cancel', id]); return items.find((i) => i.id === id); }, release: (id) => items.find((i) => i.id === id), change: (id) => items.find((i) => i.id === id), add: (session, text) => ({ session, text }) };
  const chatsStarted = [{ id: 'sa', session: 'alpha' }, { id: 'sb', session: 'beta', title: SECRET }];
  const places = [{ id: 'pa', name: 'alpha', project: 'proj', folder: path.join(tmp, 'alpha') }, { id: 'pb', name: SECRET, folder: path.join(tmp, 'beta') }];
  const sessions = {
    items: chatsStarted, list: async () => chatsStarted, get: (id) => chatsStarted.find((c) => c.id === id),
    places: async () => [...places],
    start: async (o) => { const c = { id: `n${chatsStarted.length}`, session: `chat-${chatsStarted.length}` }; typed.last = o; typed.started.push(c.session); chatsStarted.push(c); return { ...c, provider: o.provider, model: '' }; },
    end: async (id) => typed.list.push(['end', id]), trust: async () => {}, resume: async () => {}, forget: async () => {},
  };
  const nudges = { list: () => [{ session: 'beta', on: true, text: SECRET }], get: (s) => ({ s }), set: (s) => { typed.list.push(['nudge', s]); return { on: true }; }, writing: () => {} };
  const models = { list: async () => ({ claude: { models: [{ value: 'opus', label: 'Opus' }] }, codex: { models: [] } }) };
  const accounts = new Accounts(cfg, { now });
  const server = createServer(cfg, { settings, files, history: history.db ? history : null, monitor, input, queue, sessions, nudges, models, accounts });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  ends.push(async () => { server.closeAllConnections(); server.close(); llm.close(); history.db?.close(); });

  const client = (cookie = '') => {
    const c = {
      cookie,
      raw: (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o, headers: { cookie: c.cookie, ...o.headers } }),
      async get(p) { const r = await c.raw(p); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* a page */ } return { status: r.status, text, json, headers: r.headers }; },
      async post(p, body = {}) {
        const r = await c.raw(p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify(body) });
        const set = r.headers.get('set-cookie');
        if (set) c.cookie = set.split(';')[0];
        const text = await r.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* lines */ }
        return { status: r.status, text, json };
      },
    };
    return c;
  };
  const main = client();
  assert.equal((await main.post('/api/login', { password: MAIN })).status, 200);
  // a new person, who has already chosen a password
  const person = async (name, rights, more = {}) => {
    const r = await main.post('/api/accounts/create', { name, rights: { ...NONE, ...rights }, ...more });
    assert.equal(r.status, 200, r.text);
    const c = client();
    assert.equal((await c.post('/api/login', { name, password: r.json.password })).json.change, true);
    assert.equal((await c.post('/api/me/password', { old: r.json.password, password: OWN })).status, 200);
    return Object.assign(c, { id: r.json.id, name, first: r.json.password });
  };
  return { places, tmp, cfg, settings, base, client, main, person, accounts, typed, history, server, hasHistory: !!history.db };
}

// (documents and the search in them: test/doctext.test.js, test/library.test.js)
const src = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('concurrent creation keeps the account limit', async () => {
  const cfg = { stateDir: tmpDir() };
  const a = new Accounts(cfg);
  const { id } = await a.create({ name: 'First', rights: {} });
  a.save(Array.from({ length: 49 }, (_, i) => ({ ...a.get(id), id: `${id.slice(0, -12)}${String(i).padStart(12, '0')}`, name: `Person ${i}` })));
  const results = await Promise.allSettled(['Next One', 'Next Two'].map((name) => a.create({ name, rights: {} })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.find((r) => r.status === 'rejected').reason.status, 409);
  assert.equal(a.items.length, 50);
  assert.equal(JSON.parse(fs.readFileSync(a.file, 'utf8')).accounts.length, 50);
});

describe('accounts', () => {
  let x;
  before(async () => { x = await start(); });

  test('every function of the server is in the list of rights, or known to be for the main account only', () => {
    const only = ['/api/actions', '/api/accounts', '/api/accounts/create', '/api/accounts/save', '/api/accounts/password', '/api/accounts/logout', '/api/accounts/delete', '/api/changes/seen', '/api/login', '/api/notify/test', '/api/reports', '/api/reports/answer', '/api/reports/delete', '/api/helper'];
    const found = new Set(['server.js', 'src/area.js', 'src/account-routes.js'].flatMap((f) => [...src(f).matchAll(/'(\/api\/[a-z/-]+?)\/?'/g)].map((m) => m[1])));
    assert.ok(found.size > 60, `${found.size}`);
    for (const p of found) assert.ok(ruleFor('GET', p) || ruleFor('POST', p) || only.includes(p), `${p} is not in src/gate.js`);
    for (const p of only) assert.ok(!ruleFor('GET', p) && !ruleFor('POST', p), p);
    for (const p of [...src('server.js').matchAll(/serveStatic\(res, '\/([a-z]+)\.html'/g)].map((m) => m[1])) assert.ok(['login', 'index'].includes(p) || Object.hasOwn(PAGES, `/${p}`), p);
  });

  test('without any right only the own look and password are left', async () => {
    const c = await x.person('Nobody', {});
    for (const [rule, get, post] of API) {
      const p = rule.replace('/…', '');
      const free = ['/api/me', '/api/logout', '/api/logout-others', '/api/status', '/api/sessions', '/api/settings', '/api/shelf', '/api/export'].includes(p);
      if (free) continue;
      for (const q of ['', '?s=beta', '?root=beta', '?s=alpha']) assert.equal((await c.get(p + q)).status, 403, `GET ${p}${q}${get ? '' : ' (no such)'}`);
      assert.equal((await c.post(p, { s: 'beta', id: 'qb', text: 'x' })).status, 403, `POST ${p}${post ? '' : ' (no such)'}`);
    }
    for (const p of ['/api/actions', '/api/accounts', '/api/unknown', '/api/reports', '/api/helper', '/api/history/day', '/api/library/all', '/api/chats/models', '/api/orch/state', '/api/files/roots', '/api/streams?s=beta']) assert.equal((await c.get(p)).status, 403, p);
    for (const p of ['create', 'save', 'password', 'logout', 'delete']) assert.equal((await c.post(`/api/accounts/${p}`, { id: c.id, rights: PRESETS.full })).status, 403, p);
    assert.equal((await c.get('/api/export?key=agent:beta')).status, 404);
    assert.equal((await c.get('/api/export?key=all')).status, 403);
    for (const p of Object.keys(PAGES)) {
      const r = await c.get(p);
      if (['/chat', '/settings'].includes(p)) assert.equal(r.status, 200, p); else assert.deepEqual([r.status, r.headers.get('location')], [302, '/chat'], p);
    }
    for (const p of ['/api/status', '/api/sessions', '/api/settings', '/settings']) assert.doesNotMatch((await c.get(p)).text, new RegExp(`${SECRET}|MAIN-PRIVATE|"beta"`), p);
    assert.deepEqual(x.typed.list, []);
  });

  test('an account for one agent never gets to see, read or type into another one', async () => {
    const c = await x.person('One Agent', { chat: true, models: 'all', see: true, write: true, history: true, files: true, start: true, programs: ['claude'], agents: ['alpha'] });
    const see = ['/api/status', '/api/sessions', '/api/started', '/api/queue', '/api/files/roots', '/api/plus?s=alpha', '/api/logs', '/api/logs?kind=replies', '/api/settings', ...(x.hasHistory ? ['/api/history/days', `/api/history/day?date=${x.history.dayOf(Date.now() - 1000)}`, '/api/history/search?q=common', `/api/history/search?q=SECRET`, '/api/ask', '/api/talk?s=alpha'] : [])];
    for (const p of see) { const r = await c.get(p); assert.equal(r.status, 200, `${p} ${r.text}`); assert.doesNotMatch(r.text, new RegExp(`${SECRET}|"beta"|/beta`), p); }
    assert.match((await c.get('/api/status')).text, /alpha/);
    if (x.hasHistory) {
      assert.equal((await c.get('/api/history/search?q=common')).json.hits.length, 2);
      const ids = x.history.db.prepare('SELECT id, session FROM snapshots').all();
      for (const s of ids) assert.equal((await c.get(`/api/history/snapshot?id=${s.id}`)).status, s.session === 'alpha' ? 200 : 404);
    }
    for (const p of ['/api/stream?s=beta', '/api/streams?s=alpha,beta', '/api/history?s=beta', '/api/talk?s=beta', '/api/plus/screen?s=beta', '/api/plus?s=beta', '/api/queue?s=beta', '/api/nudge?s=beta', '/api/history/days?s=beta', '/api/history/search?q=common&s=beta', '/api/log?s=beta&date=screen', '/api/log/search?q=common&s=beta', '/api/log/search?q=common&from=2026-01-01/beta/1',
      '/api/files/list?root=beta', '/api/files/read?root=beta&path=notes.md', '/api/files/raw?root=beta.wt1&path=notes.md', '/api/changes/summary?root=beta', '/api/summary', '/api/health', '/api/actions', '/api/orch', '/api/helper', '/api/insight/storage', '/api/reports']) {
      assert.equal((await c.get(p)).status, 403, p);
    }
    assert.equal((await c.get('/api/files/read?root=alpha&path=notes.md')).status, 200);
    x.typed.list.length = 0;
    for (const [p, b] of [['/api/send', { s: 'beta', text: 'x' }], ['/api/key', { s: 'beta', key: 'Enter' }], ['/api/answer', { s: 'beta', n: 1, id: 'a'.repeat(24) }], ['/api/mode', { s: 'beta', mode: 'plan' }], ['/api/resize', { s: 'beta', cols: 80, rows: 24 }], ['/api/queue', { s: 'beta', text: 'x' }], ['/api/nudge', { s: 'beta', changes: { on: true } }], ['/api/ask', { s: 'beta', question: 'what is it' }], ['/api/streams', { id: 'x', s: ['alpha', 'beta'] }], ['/api/send', { s: ['beta'], text: 'x' }],
      ['/api/controls/readonly', { on: true }], ['/api/changes/seen', { root: 'alpha' }], ['/api/notify/test', {}]]) assert.equal((await c.post(p, b)).status, 403, p);
    for (const [p, b] of [['/api/queue/cancel', { id: 'qb' }], ['/api/queue/release', { id: 'qb' }], ['/api/queue/change', { id: 'qb', text: 'x' }], ['/api/started/end', { id: 'sb' }], ['/api/started/resume', { id: 'sb' }], ['/api/started/trust', { id: 'sb' }]]) assert.equal((await c.post(p, b)).status, 404, p);
    if (x.hasHistory) assert.equal((await c.post('/api/ask', { question: 'what does beta do' })).status, 400, 'an agent must be chosen');
    const photo = (s) => c.raw(`/api/attach?s=${s}&name=a.txt`, { method: 'POST', headers: { 'X-Coord-Dash': '1' }, body: 'x' }).then((r) => r.status);
    assert.equal(await photo('beta'), 403);
    assert.deepEqual(x.typed.list, []);
    assert.equal((await c.post('/api/send', { s: 'alpha', text: 'hello' })).status, 200);
    assert.deepEqual(x.typed.list, [['alpha', 'hello']]);

    // new chats: only with the allowed program, in an allowed folder; what this person began is theirs
    assert.equal((await c.post('/api/started/start', { provider: 'codex', place: 'pa', text: 'x' })).status, 403);
    assert.equal((await c.post('/api/started/start', { provider: 'claude', place: 'pb', text: 'x' })).status, 400);
    assert.equal((await c.post('/api/started/start', { provider: 'claude', place: 'pa', dirs: ['pb'], text: 'x' })).status, 400);
    assert.equal((await c.get('/api/plus?provider=claude&place=pb')).json.places.length, 1);
    const n = (await c.post('/api/started/start', { provider: 'claude', place: 'pa', text: 'x' })).json;
    assert.ok(n.session);
    assert.doesNotMatch(x.typed.last.brief.text, /MAIN-PRIVATE/);
    assert.match((await c.get('/api/status')).text, new RegExp(n.session));
    assert.equal((await c.post('/api/send', { s: n.session, text: 'more' })).status, 200);
    const other = await x.person('Other Starter', { start: true, programs: ['claude'], agents: [] });
    assert.doesNotMatch((await other.get('/api/started')).text, new RegExp(n.session));
    assert.equal((await other.post('/api/send', { s: n.session, text: 'x' })).status, 403);
    assert.equal((await other.post('/api/started/end', { id: n.id })).status, 404);
  });

  test('seeing is not typing, and one stream can\'t be changed by somebody else', async () => {
    const c = await x.person('Looks Only', { see: true, agents: 'all' });
    x.typed.list.length = 0;
    for (const p of ['/api/send', '/api/key', '/api/queue', '/api/answer', '/api/nudge']) assert.equal((await c.post(p, { s: 'alpha', text: 'x', key: 'Enter' })).status, 403, p);
    assert.deepEqual(x.typed.list, []);
    const stop = new AbortController();
    const r = await x.main.raw('/api/streams?s=beta', { signal: stop.signal });
    const { id } = JSON.parse(/data: (.*)/.exec(Buffer.from((await r.body.getReader().read()).value).toString())?.[1] || /data: (.*)/.exec('')?.[1] || '{}');
    if (id) assert.equal((await c.post('/api/streams', { id, s: ['alpha'] })).status, 404);
    stop.abort();
  });

  test('chats, knowledge and look belong to each person alone', async () => {
    const a = await x.person('Anna', PRESETS.chat);
    const b = await x.person('Ben', PRESETS.chat);
    const line = async (c, model = 'llama.cpp:m1') => (await c.post('/api/chats/send', { model, text: 'my private question' })).text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const chat = (await line(a)).find((l) => l.type === 'chat').chat.id;
    const mains = (await line(x.main)).find((l) => l.type === 'chat').chat.id;
    assert.equal((await a.get(`/api/chats/one?id=${chat}`)).status, 200);
    for (const c of [b, x.main]) assert.equal((await c.get(`/api/chats/one?id=${chat}`)).status, 404);
    assert.equal((await a.get(`/api/chats/one?id=${mains}`)).status, 404);
    assert.equal((await b.post('/api/chats/delete', { id: chat })).status, 404);
    assert.equal((await b.get(`/api/export?key=chat:${chat}`)).status, 404);
    assert.equal((await b.get('/api/chats')).json.chats.length, 0);
    const base = (await a.post('/api/library/knowledge', { name: 'Mine' })).json.id;
    assert.equal((await b.get(`/api/library/find?base=${base}&q=x`)).status === 200 && (await b.get(`/api/library/find?base=${base}&q=x`)).json.found.length > 0, false);
    for (const c of [b, x.main]) assert.doesNotMatch((await c.get('/api/library')).text, /"Mine"/);
    assert.equal((await a.post('/api/settings', { changes: { 'ui.theme': 'light', 'you.on': true, 'you.about': 'I am Anna' } })).status, 200);
    assert.deepEqual([x.cfg.ui.theme, x.cfg.you.about], ['dark', 'MAIN-PRIVATE words']);
    assert.equal((await a.get('/api/status')).json.prefs.ui.theme, 'light');
    assert.equal((await b.get('/api/status')).json.prefs.ui.theme, x.settings.base['ui.theme']);
    assert.equal((await a.post('/api/settings', { changes: { 'controls.readOnly': true } })).status, 400);
    assert.equal(x.cfg.controls.readOnly, false);
  });

  test('shared settings need the right, and never show what the main account wrote about itself', async () => {
    const c = await x.person('Settings Person', { settings: true });
    const r = await c.get('/api/settings');
    assert.doesNotMatch(r.text, /MAIN-PRIVATE/);
    assert.match(r.text, /controls\.readOnly/);
    assert.equal((await c.post('/api/settings', { changes: { 'ui.theme': 'light', 'local.tokens': 1234, 'you.about': 'me' } })).status, 200);
    assert.deepEqual([x.cfg.ui.theme, x.cfg.local.tokens, x.cfg.you.about], ['dark', 1234, 'MAIN-PRIVATE words']);
    assert.equal((await c.post('/api/settings', { changes: { 'ui.theme': 'dark', 'local.tokens': -5 } })).status, 400);
    assert.equal((await c.get('/api/status')).json.prefs.ui.theme, 'light', 'all or nothing');
    // what would open other people's agents and files, or goes to the main account's phone
    assert.doesNotMatch(r.text, /files\.roots|notify\.|helper\.model/);
    const both = await x.person('Settings And Files', { settings: true, files: true, agents: ['alpha'] });
    for (const changes of [{ 'files.roots': { alpha: path.join(x.tmp, 'beta') } }, { 'files.deny': [] }, { 'files.deny': null }, { 'helper.model': 'local:x' }, { 'notify.url': 'http://x' }]) assert.equal((await both.post('/api/settings', { changes })).status, 400, JSON.stringify(changes));
    assert.doesNotMatch((await both.get('/api/files/read?root=alpha&path=notes.md')).text, new RegExp(SECRET));
    for (const p of ['/api/reports', '/api/helper']) assert.equal((await both.get(p)).status, 403, p);
  });

  test('Settings can read model catalogues without being allowed to chat', async () => {
    const c = await x.person('Models In Settings', { settings: true });
    x.settings.update({ 'local.models': { 'llama.cpp:m2': { hidden: true } } });
    try {
      const local = await c.get('/api/chats/models?all=1');
      assert.equal(local.status, 200);
      assert.deepEqual(local.json.models.map((m) => m.id).sort(), ['llama.cpp:m1', 'llama.cpp:m2']);
      const all = await c.get('/api/models');
      assert.equal(all.status, 200);
      assert.ok(all.json.claude.models.length);
      assert.ok(all.json.local.models.some((m) => m.id === 'llama.cpp:m1'));
      for (const p of ['/api/chats', '/api/chats/one?id=x']) assert.equal((await c.get(p)).status, 403, p);
      for (const p of ['/api/chats/models', '/api/chats/send', '/api/started/start']) assert.equal((await c.post(p, { model: 'llama.cpp:m1', text: 'hello' })).status, 403, p);
    } finally { x.settings.update({ 'local.models': {} }); }
  });

  test('nothing gets around the limit for storage', async () => {
    const c = await x.person('Hoarder', PRESETS.chat, { maxMB: 10 });
    const used = () => x.server.people.used(c.id) / 1024 / 1024;
    const big = JSON.stringify([{ title: 'Big', messages: [{ role: 'user', content: 'x'.repeat(4 * 1024 * 1024) }, { role: 'assistant', content: 'y' }] }]);
    assert.equal((await c.raw('/api/import', { method: 'POST', headers: { 'X-Coord-Dash': '1' }, body: big })).status, 200);
    const { id } = (await c.get('/api/chats')).json.chats[0];
    const copies = await Promise.all(Array.from({ length: 6 }, () => c.post('/api/chats/copy', { id })));
    assert.equal(copies.filter((r) => r.status === 200).length, 1);
    const base = (await c.post('/api/library/knowledge', { name: 'K' })).json?.id;
    const stream = () => new ReadableStream({ start(k) { k.enqueue(new Uint8Array(3e6)); k.close(); } });
    assert.equal((await c.raw(`/api/library/upload?base=${base}&name=a.txt`, { method: 'POST', headers: { 'X-Coord-Dash': '1' }, body: stream(), duplex: 'half' })).status, 411);
    const ups = await Promise.all(Array.from({ length: 6 }, (_, i) => c.raw(`/api/library/upload?base=${base}&name=b${i}.txt`, { method: 'POST', headers: { 'X-Coord-Dash': '1' }, body: 'a'.repeat(1.5e6) }).then((r) => r.status)));
    assert.equal(ups.filter((s) => s === 200).length, 1, ups.join());
    assert.ok(used() <= 10.2, `${used()}`);
    assert.equal((await c.post('/api/chats/delete', { id })).status, 200, 'deleting always works');
  });

  test('a deleted account stays deleted, also while an answer is being written', async () => {
    const y = await start({ delay: 60 });
    const c = await y.person('Quick', PRESETS.chat);
    const r = await c.raw('/api/chats/send', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify({ model: 'llama.cpp:m1', text: 'long one' }) });
    const reader = r.body.getReader();
    await reader.read();
    await reader.read();
    assert.equal((await y.main.post('/api/accounts/delete', { id: c.id, name: 'Quick' })).status, 200);
    await reader.read().catch(() => {});
    await new Promise((ok) => setTimeout(ok, 600));
    assert.equal(fs.existsSync(path.join(y.cfg.stateDir, 'people', c.id)), false);
  });

  test('what an account left to be typed is not typed any more once it may not', async () => {
    const c = await x.person('Sender', { see: true, write: true, agents: ['alpha'] });
    x.typed.dropped.length = 0;
    await x.main.post('/api/accounts/save', { id: c.id, rights: { ...NONE, see: true, agents: ['alpha'] } });
    assert.deepEqual(x.typed.dropped, [[c.id, false]]);
    const cfg = { stateDir: tmpDir(), timeZone: 'UTC', nudge: x.cfg.nudge, controls: x.cfg.controls, status: x.cfg.status };
    const q = new Queue(cfg, { send: async () => null });
    const [mine, theirs, kept] = [q.add('alpha', 'a'), q.add('alpha', 'b', 'id1'), q.add('gamma', 'c', 'id1')];
    q.dropFrom('id1', (s) => s === 'gamma');
    assert.deepEqual([mine, theirs, kept].map((i) => q.list().find((j) => j.id === i.id).status), ['waiting', 'cancelled', 'waiting']);
    const n = new Nudges(cfg, { send: async () => null });
    n.set('alpha', { on: true }, 'id1');
    n.set('beta', { on: true });
    n.dropFrom('id1', () => false);
    assert.deepEqual([n.get('alpha').on, n.get('beta').on], [false, true]);
  });

  test('a message that was still waiting its turn is not typed once the right is gone', async () => {
    const cfg = { controls: { readOnly: false, readOnlySessions: [] } };
    const i = new Input(cfg);
    let may = true;
    const typed = [];
    i.look = async () => ({ kind: 'claude', box: { text: '' } });
    i.type = async (n, t) => typed.push(t);
    i.enter = async () => {};
    let go;
    i.exclusive('alpha', () => new Promise((ok) => { go = ok; }));
    const waiting = Input.as(() => may, () => i.send('alpha', 'too late', true));
    const main = i.send('alpha', 'from the main account', true);
    may = false;
    await new Promise((ok) => setTimeout(ok, 5));
    go();
    await assert.rejects(waiting, (e) => e.status === 403);
    await main;
    assert.deepEqual(typed, ['from the main account']);
  });

  test('environments of others are not on offer, even with all agents', async () => {
    const c = await x.person('Everywhere', { see: true, start: true, programs: ['claude'], agents: 'all' });
    x.places.push({ id: 'pz', name: 'theirs', made: true, folder: path.join(x.tmp, 'theirs') });
    try {
      assert.ok(!(await c.get('/api/started')).json.places.some((p) => p.id === 'pz'));
      assert.equal((await c.post('/api/started/start', { provider: 'claude', place: 'pz', text: 'x' })).status, 400);
      assert.ok((await x.main.get('/api/started')).json.places.some((p) => p.id === 'pz'));
    } finally { x.places.pop(); }
  });

  test('streams: some are kept for the main account, and they end with the login they belong to', async () => {
    const y = await start();
    const people = [];
    for (const n of ['Eins', 'Zwei', 'Drei']) people.push(await y.person(n, { see: true, agents: 'all' }));
    const opened = [];
    for (const p of people) for (let i = 0; i < 8; i++) opened.push(await p.raw('/api/streams?s=alpha'));
    assert.ok(opened.some((r) => r.status === 503));
    const main = await y.main.raw('/api/streams?s=alpha');
    assert.equal(main.status, 200);
    for (const r of [...opened, main]) await r.body.cancel();
    const p = people[0];
    const second = y.client();
    await second.post('/api/login', { name: p.name, password: OWN });
    await new Promise((ok) => setTimeout(ok, 100));
    const r = await second.raw('/api/streams?s=alpha');
    assert.equal(r.status, 200);
    const reader = r.body.getReader();
    const ended = (async () => { try { for (;;) if ((await reader.read()).done) return true; } catch { return true; } })();
    await p.post('/api/logout-others');
    assert.equal(await Promise.race([ended, new Promise((ok) => setTimeout(ok, 3000, false))]), true);
    const third = await p.raw('/api/streams?s=alpha');
    const last = third.body.getReader();
    const over = (async () => { try { for (;;) if ((await last.read()).done) return true; } catch { return true; } })();
    assert.equal((await p.post('/api/logout')).status, 200, 'the answer to logging out still arrives');
    assert.equal(await Promise.race([over, new Promise((ok) => setTimeout(ok, 3000, false))]), true);
  });

  test('developments: the projects are listed, but no chat can be started in them', async () => {
    const c = await x.person('Developer', { develop: true });
    const { places } = (await c.get('/api/started')).json;
    assert.deepEqual(places.map((p) => [p.project, p.devOnly]), [['proj', true]]);
    assert.equal((await c.post('/api/started/start', { provider: 'claude', place: 'pa', text: 'x' })).status, 403);
    const s = await x.person('New Timer', { start: true, programs: ['claude'], agents: [] });
    assert.equal((await s.get('/api/nudge?s=new')).status, 200);
  });

  test('only the allowed models, a limit for storage, and two answers at a time', async () => {
    const c = await x.person('Small', { chat: true, models: ['llama.cpp:m2'] }, { maxMB: 10 });
    assert.deepEqual((await c.get('/api/chats/models')).json.models.map((m) => m.id), ['llama.cpp:m2']);
    const all = (await c.get('/api/models')).json;
    assert.deepEqual([all.claude, all.codex, all.local.models.length], [undefined, undefined, 1]);
    assert.equal((await c.post('/api/chats/send', { model: 'llama.cpp:m1', text: 'x' })).status, 403);
    assert.equal((await c.post('/api/chats/send', { model: 'llama.cpp:m2', text: 'x' })).status, 200);
    const base = (await c.post('/api/library/knowledge', { name: 'K' })).json.id;
    const put = (mb) => c.raw(`/api/library/upload?base=${base}&name=f${mb}.txt`, { method: 'POST', headers: { 'X-Coord-Dash': '1' }, body: 'a'.repeat(mb * 1024 * 1024) }).then((r) => r.status);
    assert.equal(await put(4), 200);
    assert.equal(await put(7), 413);
  });

  test('a first password must be changed before anything else, and is good for a week', async () => {
    let t = Date.now();
    const y = await start({ now: () => t });
    const { id, password } = (await y.main.post('/api/accounts/create', { name: 'Zoé Müller', rights: PRESETS.full })).json;
    const c = y.client();
    assert.equal((await c.post('/api/login', { name: ' zoé müller ', password })).status, 200);
    for (const p of ['/api/status', '/api/chats', '/api/files/roots', '/api/me/x']) assert.equal((await c.get(p)).status, 403, p);
    assert.equal((await c.get('/chat')).headers.get('location'), '/login');
    assert.equal((await c.get('/api/me')).json.change, true);
    for (const [old, next, status] of [[password, 'short', 400], ['wrong', OWN, 403], [password, password, 400]]) assert.equal((await c.post('/api/me/password', { old, password: next })).status, status);
    assert.equal((await c.post('/api/me/password', { old: password, password: OWN })).status, 200);
    assert.equal((await c.get('/api/chats')).status, 200);
    assert.equal((await y.client().post('/api/login', { name: 'Zoé Müller', password })).status, 401, 'the first one is over');
    const { password: second } = (await y.main.post('/api/accounts/password', { id })).json;
    assert.equal((await c.get('/api/status')).status, 401, 'a new first password ends all logins');
    t += 8 * 86400e3;
    assert.equal((await y.client().post('/api/login', { name: 'Zoé Müller', password: second })).status, 401);
    assert.equal(y.accounts.list()[0].expired, true);
    const { password: third } = (await y.main.post('/api/accounts/password', { id })).json;
    const late = y.client();
    assert.equal((await late.post('/api/login', { name: 'Zoé Müller', password: third })).status, 200);
    t += 8 * 86400e3;
    assert.equal((await late.post('/api/me/password', { old: third, password: `${OWN}2` })).status, 401, 'too late to choose one');
    const kept = fs.readFileSync(y.accounts.file, 'utf8');
    assert.ok(!kept.includes(second) && !kept.includes(OWN));
    assert.equal(fs.statSync(y.accounts.file).mode & 0o777, 0o600);
  });

  test('blocking, less rights and removing work at once, also for what is open', async () => {
    const c = await x.person('Carl', { see: true, chat: true, models: 'all', agents: 'all' });
    const stream = async () => {
      const r = await c.raw('/api/streams?s=alpha');
      assert.equal(r.status, 200);
      const reader = r.body.getReader();
      await reader.read();
      return { ended: (async () => { try { for (;;) if ((await reader.read()).done) return true; } catch { return true; } })() }; // in an object, or awaiting this would wait for the end
    };
    const first = await stream();
    assert.equal((await x.main.post('/api/accounts/save', { id: c.id, rights: { ...NONE, chat: true, models: 'all' } })).status, 200);
    assert.equal(await first.ended, true);
    assert.equal((await c.get('/api/streams?s=alpha')).status, 403);
    assert.equal((await c.get('/api/chats')).status, 200, 'still logged in');
    await c.post('/api/library/knowledge', { name: 'Kept' });
    await x.main.post('/api/accounts/save', { id: c.id, blocked: true });
    assert.equal((await c.get('/api/chats')).status, 401);
    assert.equal((await x.client().post('/api/login', { name: 'Carl', password: OWN })).status, 401);
    await x.main.post('/api/accounts/save', { id: c.id, blocked: false });
    assert.equal((await c.get('/api/chats')).status, 401, 'an old login does not come back');
    assert.equal((await c.post('/api/login', { name: 'Carl', password: OWN })).status, 200);
    assert.match((await c.get('/api/library')).text, /Kept/);
    const dir = path.join(x.cfg.stateDir, 'people', c.id);
    assert.ok(fs.existsSync(dir));
    assert.equal((await x.main.post('/api/accounts/delete', { id: c.id, name: 'Karl' })).status, 400);
    assert.equal((await x.main.post('/api/accounts/delete', { id: c.id, name: 'Carl' })).status, 200);
    assert.ok(!fs.existsSync(dir));
    assert.equal((await c.get('/api/me')).status, 401);
  });

  test('the login page: names only when there are accounts, and the same answer for every mistake', async () => {
    const y = await start();
    assert.equal((await y.client().get('/api/login')).json.names, false);
    const p = await y.person('Dora', PRESETS.chat);
    assert.equal((await y.client().get('/api/login')).json.names, true);
    const [a, b] = await Promise.all([y.client().post('/api/login', { name: 'Dora', password: 'nope' }), y.client().post('/api/login', { name: 'Nobody', password: 'nope' })]);
    assert.deepEqual([a.status, a.text], [b.status, b.text]);
    for (const name of ['', 'Admin', 'coord-dash', undefined]) assert.equal((await y.client().post('/api/login', { name, password: MAIN })).status, 200, String(name));
    assert.equal((await y.client().post('/api/login', { name: 'Dora', password: MAIN })).status, 401);
    assert.equal((await y.client().post('/api/login', { password: OWN })).status, 401);
    // others can't be locked out: attempts count per name
    for (let i = 0; i < 10; i++) y.client().post('/api/login', { name: 'Dora', password: `n${i}` }).catch(() => {});
    await new Promise((ok) => setTimeout(ok, 900));
    assert.equal((await y.client().post('/api/login', { password: MAIN })).status, 200);
    const { attempts } = await import('../src/logins.js').then(({ Attempts }) => ({ attempts: new Attempts() }));
    for (let i = 0; i < 10; i++) assert.ok(attempts.begin('', y.accounts.target(`x${i}`)));
    assert.equal(attempts.begin('', y.accounts.target('x11')), null, 'names that do not exist count as one');
    attempts.begin('', 'own').ok();
    assert.equal(attempts.begin('', 'nobody'), null, 'an own login does not take back the others');
    for (let i = 0; i < 80; i++) attempts.begin('', `acc${i}`);
    assert.equal(attempts.begin('', 'acc99'), null);
    assert.ok(attempts.begin('', OWNER), 'the main account is not locked out by that');
    attempts.list = [];
    for (let i = 0; i < 20; i++) attempts.begin('visitor', `t${i}`);
    assert.equal(attempts.begin('visitor', 't99'), null);
    // logging out the other browsers is only about the own ones
    assert.equal((await y.main.post('/api/logout-others')).status, 200);
    assert.equal((await p.get('/api/me')).status, 200);
    await p.post('/api/logout-others');
    assert.equal((await y.main.get('/api/me')).json.owner, true);
    const actions = (await y.main.get('/api/actions')).json.actions;
    assert.ok(actions.some((l) => l.account === 'Dora' && l.action === 'password'));
    assert.ok(actions.some((l) => l.action === 'account-create' && l.what === 'Dora' && !l.account));
  });

  test('pages hold only the links of this person, and say who it is without a way to inject anything', async () => {
    const c = await x.person('Link Test', { see: true, agents: 'all' });
    const page = (await c.get('/overview')).text;
    assert.match(page, /<a href="\/overview"/);
    for (const p of ['/logs', '/files', '/changes', '/history', '/summary']) assert.ok(!page.includes(`<a href="${p}"`), p);
    assert.match(page, /<meta name="coord-dash-me" content="\{&quot;id&quot;/);
    const main = (await x.main.get('/overview')).text;
    for (const p of ['/logs', '/files', '/changes', '/history']) assert.ok(main.includes(`<a href="${p}"`), p);
  });

  test('rights are exactly the known ones; a damaged file lets nobody in but the main account', async () => {
    for (const bad of [null, [], { admin: true }, { chat: 'yes' }, { chat: 1 }, { agents: 'none' }, { agents: ['../x'] }, { agents: [1] }, { programs: ['bash'] }, { start: true }, JSON.parse('{"__proto__":{"chat":true},"x":1}')]) assert.throws(() => checkRights(bad), { status: 400 }, JSON.stringify(bad));
    assert.equal(checkRights({ write: true }).see, true);
    assert.deepEqual(checkRights({}), { ...NONE });
    const cfg = { stateDir: tmpDir(), passwordHash: await hashPassword(MAIN) };
    const a = new Accounts(cfg);
    const { id, password } = await a.create({ name: 'Eve', rights: PRESETS.full });
    for (const name of ['', 'x', 'admin', 'Owner', 'EVE', 'a\nb', 'a'.repeat(41), '<b>x</b>']) await assert.rejects(a.create({ name, rights: PRESETS.chat }), (e) => [400, 409].includes(e.status), name);
    assert.equal(await new Accounts(cfg).login('eve', password), id);
    const text = JSON.parse(fs.readFileSync(a.file, 'utf8'));
    text.accounts[0].rights.root = true;
    fs.writeFileSync(a.file, JSON.stringify(text));
    const warn = console.warn;
    console.warn = () => {};
    const b = new Accounts(cfg);
    console.warn = warn;
    assert.equal(await b.login('Eve', password), null);
    assert.equal(b.person(id), null);
    assert.equal(await b.login('', MAIN), OWNER);
    assert.equal(fs.readdirSync(cfg.stateDir).filter((f) => f.includes('.damaged-')).length, 1);
  });
});
