// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Which right each page and each function of the server needs. Asked once for every request after
// the login, before anything else happens. What is not listed here is for the main account only.
// Which agents, projects and models are allowed is checked where they are used (Person in
// src/accounts.js), and a second time here for every request that names an agent (?s=, body.s).
const all = () => true;
const may = (...rights) => (me) => rights.some((r) => me.may(r));
const agents = may('see', 'start');
const typing = may('write', 'start'); // and then only into the agents of this person's list

export const PAGES = {
  '/': agents, '/overview': agents, '/logs': may('history'), '/history': may('history'), '/ask': may('history'),
  '/summary': (me) => me.may('history') && me.all, '/files': may('files'), '/changes': may('files'), '/orchestrator': may('develop'),
  '/chat': all, '/workspace': may('chat', 'start'), '/settings': all,
};

// [path or everything below it (/…), GET, POST]. Not here on purpose: accounts, the list of actions,
// status reports (they hold screens of any agent), notifications (to the main account's phone) and the
// setup assistant (it works with the main account's settings and library).
export const API = [
  ['/api/me/…', all, all],
  ['/api/logout', null, all],
  ['/api/logout-others', null, all],
  ['/api/status', all, null],
  ['/api/sessions', all, null], // names of the agents of this person
  ['/api/settings', all, all], // without the right: only what is personal
  ['/api/shelf/…', all, all],
  ['/api/chats/models', may('chat', 'settings'), null],
  ['/api/chats/…', may('chat'), may('chat')],
  ['/api/library/…', may('chat', 'start'), may('chat', 'start')],
  ['/api/import', null, may('chat')],
  ['/api/export', all, null], // which conversation: checked there
  ['/api/models', may('chat', 'start', 'develop', 'settings'), null],
  ['/api/plus/…', typing, null],
  ['/api/started/…', may('see', 'start', 'develop'), may('start')],
  ['/api/environments', null, may('start')],
  ['/api/stream', agents, null],
  ['/api/streams', agents, agents],
  ['/api/history', agents, null],
  ['/api/talk', agents, null],
  ['/api/queue/…', agents, typing],
  ['/api/nudge', agents, typing],
  ['/api/send', null, typing],
  ['/api/key', null, typing],
  ['/api/answer', null, typing],
  ['/api/mode', null, typing],
  ['/api/photo', null, typing],
  ['/api/attach', null, typing],
  ['/api/resize', null, typing],
  ['/api/health', (me) => me.may('settings') || (me.may('see') && me.all), null],
  ['/api/history/…', may('history'), null],
  ['/api/ask', may('history'), may('history')],
  ['/api/logs', may('history'), null],
  ['/api/log', may('history'), null],
  ['/api/log/search', may('history'), null],
  ['/api/summary', (me) => me.may('history') && me.all, null],
  ['/api/files/…', may('files'), null],
  ['/api/changes/seen', null, null], // one mark for everybody: the main account's
  ['/api/changes/…', may('files'), null],
  ['/api/orch/…', may('develop'), may('develop')],
  ['/api/controls/readonly', null, may('settings')],
  ['/api/insight/…', may('settings'), null],
];
const exact = new Map(API.filter(([p]) => !p.endsWith('/…')).map((r) => [r[0], r]));
const below = API.filter(([p]) => p.endsWith('/…')).map((r) => [r[0].slice(0, -2), r]);

export function ruleFor(method, path) {
  const rule = exact.get(path) || below.find(([p]) => path === p || path.startsWith(`${p}/`))?.[1];
  return (rule && { GET: rule[1], POST: rule[2] }[method]) || null;
}

const FREE = new Set(['/api/me', '/api/me/password', '/api/logout']); // before the first password was changed
export function allowed(me, method, path) {
  if (me.change) return FREE.has(path);
  if (me.owner) return true;
  if (!path.startsWith('/api/')) return Object.hasOwn(PAGES, path) ? method === 'GET' && PAGES[path](me) === true : false;
  return ruleFor(method, path)?.(me) === true;
}

// Requests that name agents: may this person do that with each of them?
const READS = /^\/api\/(history\/.+|ask|logs?|log\/search)$/;
export function allowedAgents(me, method, path, names) {
  if (me.owner || (method === 'GET' && path === '/api/nudge' && names[0] === 'new' && me.may('start'))) return true; // for a chat that does not exist yet
  const ok = READS.test(path) ? 'reads' : method === 'GET' || path === '/api/streams' ? 'sees' : 'writes';
  return [].concat(names).every((n) => me[ok](n));
}
export const pagesOf = (me) => Object.keys(PAGES).filter((p) => allowed(me, 'GET', p));
