// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Chat page: developments (their lead), the agents in tmux, and models on this machine, all as
// conversations. Text of AIs and projects is inserted as text or through md.js, never as HTML.
'use strict';
(() => { // names like "top" and "open" already mean something in a browser

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const { data, ...rest } = props;
  const e = Object.assign(document.createElement(tag), rest);
  for (const [k, v] of Object.entries(data || {})) e.dataset[k] = v;
  e.append(...kids.flat(2).filter((k) => k !== null && k !== undefined && k !== false && k !== ''));
  return e;
};
const { drafts, morphChildren } = CoordDash;
const enc = encodeURIComponent;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));
let tz;
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz });
const dayOf = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: tz });
const dayName = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', timeZone: tz });
const when = (ms) => (dayOf(ms) === dayOf(Date.now()) ? time(ms) : `${new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz })}, ${time(ms)}`);
const span = (ms) => { const m = Math.max(0, Math.round(ms / 60e3)); return m < 1 ? 'under a minute' : m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.round(m / 1440)} days`; };

async function call(path, body, opts = {}) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify(body), ...opts } : opts);
  if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
  if (opts.stream && r.ok) return r;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { code: j.code || null, status: r.status });
  return j;
}

// A question with two buttons, or a name to type in → true / the text, or null
// choices: [[value, text]] adds a list to choose from → { text, choice }
function ask({ title, text = '', ok, danger = false, value = null, hint = '', choices = null, lists = null, ticks = null, empty = false }) {
  $('ch-dlg-h').textContent = title;
  $('ch-dlg-text').textContent = text;
  $('ch-dlg-in').hidden = value === null;
  $('ch-dlg-in').value = value || '';
  $('ch-dlg-in').placeholder = hint;
  $('ch-dlg-kind').hidden = !choices;
  $('ch-dlg-kind').replaceChildren(...(choices || []).map(([v, t]) => el('option', { value: v, textContent: t })));
  // lists: [{ name, label, groups: [[title, [[value, text]]]] }]
  $('ch-dlg-lists').hidden = !lists?.length;
  $('ch-dlg-lists').replaceChildren(...(lists || []).map((l) => { const s = el('select', { name: l.name }, new Option(l.none, ''), ...l.groups.map(([t, o]) => el('optgroup', { label: t }, ...o.map(([v, x]) => new Option(x, v))))); return el('label', {}, `${l.label} `, s); }));
  $('ch-dlg-ticks').hidden = !ticks?.length;
  $('ch-dlg-ticks').replaceChildren(el('p', { textContent: 'Your own instructions' }), ...(ticks || []).map(([v, t]) => el('label', { className: 'opt' }, el('input', { type: 'checkbox', value: v }), ` ${t}`)));
  $('ch-dlg-ok').textContent = ok;
  $('ch-dlg-ok').className = danger ? 'warn' : 'primary';
  $('ch-dlg').returnValue = '';
  $('ch-dlg').showModal();
  return new Promise((done) => {
    $('ch-dlg').addEventListener('close', () => done($('ch-dlg').returnValue !== 'ok' ? null : value === null ? true : !$('ch-dlg-in').value.trim() ? (empty ? '' : null) : choices ? { text: $('ch-dlg-in').value.trim(), choice: $('ch-dlg-kind').value, lists: Object.fromEntries([...$('ch-dlg-lists').querySelectorAll('select')].map((s) => [s.name, s.value])), ticks: [...$('ch-dlg-ticks').querySelectorAll(':checked')].map((x) => x.value) } : $('ch-dlg-in').value.trim()), { once: true });
  });
}

// ---- where we are: a new chat, a development, an agent or a chat with a local model
const here = () => {
  if (location.pathname === '/workspace') return { kind: 'work', id: location.search };
  const q = new URLSearchParams(location.search);
  if (q.has('setup')) return { kind: 'setup', id: '' };
  for (const k of ['dev', 'agent', 'chat']) if (q.get(k)) return { kind: k, id: q.get(k) };
  return { kind: 'new', id: q.get('new') || '' };
};
let at = here();
const keyOf = (a) => `${a.kind}:${a.id}`;
// What you chose for a new chat, kept in this browser. model and lead: "claude:opus", "codex:…", "local:…"
const NEW_KEY = 'coord-dash.new';
const fresh = { mode: 'chat', place: '', model: '', lead: '', team: {}, helpers: [], modes: {}, efforts: {}, contexts: {}, use: {}, crew: {}, parallel: 0 }; // no crew, 0: as in Settings
const NO_USE = { assistant: '', instructions: [], knowledge: [] };
// How much the program may do without asking. The first: as it is set up on the machine.
const MODES = {
  claude: [{ value: '', label: 'Usual', about: 'As Claude Code is set up on this machine' }, { value: 'manual', label: 'Ask first', about: 'Asks before it changes files or runs commands' }, { value: 'acceptEdits', label: 'Accept edits', about: 'Changes files by itself, asks before commands' }, { value: 'plan', label: 'Plan only', about: 'Looks and plans, changes nothing' }, { value: 'auto', label: 'Auto', about: 'Works by itself and checks risky steps' }],
  codex: [{ value: '', label: 'Usual', about: 'As Codex is set up on this machine' }, { value: 'read', label: 'Read only', about: 'Looks, and asks before it changes anything' }, { value: 'ask', label: 'Ask first', about: 'Works in the project folder, asks for anything beyond' }, { value: 'auto', label: 'Auto', about: 'Like “Ask first”, but Codex reviews the requests itself' }],
};
try { const v = JSON.parse(localStorage.getItem(NEW_KEY)); for (const k of Object.keys(fresh)) if (typeof v?.[k] === typeof fresh[k] && Array.isArray(v[k]) === Array.isArray(fresh[k])) fresh[k] = v[k]; } catch { /* first time, or private mode */ }
fresh.use = { ...NO_USE, ...fresh.use };
const crewNow = () => (fresh.crew.mode ? fresh.crew : prefs.dev?.team || { mode: 'auto', workers: [], rules: {} });
const parallelNow = () => fresh.parallel || prefs.dev?.parallel || 2;
const keepNew = () => { try { localStorage.setItem(NEW_KEY, JSON.stringify(fresh)); } catch { /* private mode */ } };
const by = (v) => String(v).split(':')[0]; // the program of "codex:gpt-…"
const of = (v) => String(v).slice(by(v).length + 1);
const isPrivate = () => fresh.mode === 'chat' && by(fresh.model) === 'local';
// An agent's draft is shared with the Live page.
const draftName = () => (at.kind === 'agent' ? at.id : at.kind === 'new' ? 'new:' : keyOf(at));

// ---- the lists on the left
let status = { cards: [], needsYou: [], controls: { readOnly: false, readOnlySessions: [] } };
let devs = null; // null: the orchestrator is switched off
const { me, may } = CoordDash;
// with which programs this person may begin a chat
const chatWith = ['claude', 'codex'].filter((p) => me.owner || (may('start') && me.rights.programs.includes(p))).concat(may('chat') ? 'local' : []);
$('ch-setup').hidden = !me.owner;
let info = null; // GET /api/orch
let chats = [];
let models = null; // on this machine
let catalog = null; // GET /api/models: what Claude Code, Codex and this machine offer right now
let mine = []; // chats started here, each in its own tmux session, also ended ones
let places = []; // folders to work in
let canCreate = false;
let lib = { instructions: [], knowledge: [], prompts: [], assistants: [] }; // GET /api/library
let prefs = { ui: { steps: 'folded', times: true, tabTitle: true }, chat: { enter: 'send', follow: true, confirmEnd: true, tips: true, start: 'last', keepDrafts: true }, local: { context: 25600 } }; // Settings
// Models of your own: those on offer, and their picture (or the first letter of their name)
// (of an account with limits: only those that run on a model it may use)
const usable = (x) => me.owner || (by(x.model) === 'local' ? !models?.models || models.models.some((m) => `local:${m.id}` === x.model) : chatWith.includes(by(x.model)));
const ownModels = () => lib.assistants.filter((x) => !x.off && usable(x));
const faceOf = (x) => (x.picture ? el('img', { className: 'face', src: `/api/library/picture?id=${x.id}&v=${x.picture}`, alt: '' }) : el('span', { className: `face f-${x.model.split(':')[0]}`, textContent: x.name[0].toUpperCase(), ariaHidden: 'true' }));
const loadLibrary = async () => { try { lib = await call('/api/library'); } catch { /* the menus show what is known */ } };
const sure = (q) => (prefs.chat.confirmEnd ? ask(q) : true);
const starting = new Map(); // session → { text, at }: its first message, until the session shows up
const BY = { claude: 'Claude Code', codex: 'Codex', local: 'Local model' };
const DOT = { asks: 'question', blocked: 'permission', ready: 'question', working: 'working', ended: 'over' };

const item = (kind, id, title, cls, sub, words = []) => ({
  key: `${kind}:${id}`, title, words: [sub, id, ...words],
  node: (name, tags) => el('a', { className: `ch-item s-${cls}`, href: `/chat?${kind}=${enc(id)}`, draggable: false, data: { key: `${kind}:${id}` } },
    el('span', { className: 'dot' }), el('span', { className: 'ch-name' }, el('span', { textContent: name }), sub || tags ? el('small', { textContent: [sub, tags].filter(Boolean).join(' · ') }) : null)),
});
const org = CoordDash.organise({ el, call, ask, say: (...x) => say(...x), refresh: async (all) => { if (all) { await loadChats(); await view?.load?.().catch(() => {}); } drawList(); if (!view?.dead) view?.draw(); },
  extra(kind, id, title) { // what else can be done with a conversation, whichever is open
    if (kind === 'chat') {
      return [{ text: 'Duplicate', run: async () => { const { id: n } = await call('/api/chats/copy', { id }); await loadChats(); go(`/chat?chat=${n}`); } },
        { text: 'Delete…', danger: true, run: async () => {
          if (!await sure({ title: 'Delete this chat?', text: `“${title}” is deleted for good.`, ok: 'Delete', danger: true })) return;
          await call('/api/chats/delete', { id });
          drafts.set(`chat:${id}`, '');
          await loadChats();
          if (at.kind === 'chat' && at.id === id) { box.value = ''; go('/chat'); }
        } }];
    }
    const m = kind === 'agent' && mine.find((c) => c.session === id);
    if (!m) return [];
    return m.running ? [{ text: 'End…', run: () => endChat(m) }] : [{ text: 'Remove from this list', run: () => forgetChat(m) }];
  } });
org.attach($('ch-list'));
async function endChat(m) {
  if (!await sure({ title: 'End this chat?', text: `“${org.title(`agent:${m.session}`, m.title)}” stops working and its tmux session closes. What was said is kept, and you can continue it later.`, ok: 'End it' })) return;
  await call('/api/started/end', { id: m.id });
  await poll();
}
async function forgetChat(m) {
  await call('/api/started/forget', { id: m.id });
  await lists();
  drawList();
  if (at.kind === 'agent' && at.id === m.session) go('/chat');
}
function drawList() {
  const q = $('ch-find').value.trim();
  const own = new Map(mine.map((c) => [c.session, c]));
  const running = status.cards.filter((c) => c.state !== 'missing').map((c) => { const m = own.get(c.name); return { c, title: m?.title || c.name, sub: m ? `${m.place} · ${c.label}` : c.label, at: m?.created || 0 }; })
    .sort((a, b) => b.at - a.at || a.title.localeCompare(b.title));
  const seen = new Set(running.map((x) => x.c.name));
  const clock = (name) => (status.timers?.[name]?.state === 'waiting' ? ' · ⏱' : '');
  const groups = [
    ['Chats', [...mine.filter((c) => c.running && !seen.has(c.session)).map((c) => ({ c: { name: c.session, state: 'working' }, title: c.title, sub: `${c.place} · Starting` })), ...running].map((x) => item('agent', x.c.name, x.title, x.c.state, x.sub + clock(x.c.name)))],
    ['Developments', (devs || []).map((d) => item('dev', d.id, d.title, d.paused ? 'over' : DOT[d.state], `${d.project} · ${d.label}`))],
    ['Private', chats.map((c) => item('chat', c.id, c.title, 'chat', c.temp ? 'Temporary' : when(c.updated)))],
    ['Ended', mine.filter((c) => !c.running).map((c) => item('agent', c.session, c.title, 'chat', `${c.place} · ${when(c.created)}`)), 8],
  ];
  const out = org.draw(groups, q, keyOf(at));
  if (!out.length) out.push(el('p', { className: 'muted', textContent: q ? 'Nothing found.' : 'No conversations yet.' }));
  morphChildren($('ch-list'), out);
  const pinned = q ? [] : ownModels().filter((x) => x.pinned);
  $('ch-own').hidden = !pinned.length;
  morphChildren($('ch-own'), pinned.map((x) => { const a = el('a', { className: 'ch-item', href: `/chat?new=${x.id}`, title: x.about || '', data: { key: x.id } }, faceOf(x), el('span', { className: 'ch-name' }, el('span', { textContent: x.name }))); if (at.kind === 'new' && at.id === x.id) a.setAttribute('aria-current', 'page'); return a; }));
  if (at.kind === 'setup') $('ch-setup').setAttribute('aria-current', 'page'); else $('ch-setup').removeAttribute('aria-current');
  if (at.kind === 'work') $('ch-ws').setAttribute('aria-current', 'page'); else $('ch-ws').removeAttribute('aria-current');
}
$('ch-find').addEventListener('input', drawList);

function side(open) {
  document.body.classList.toggle('side-open', open);
  $('ch-menu').setAttribute('aria-expanded', String(open));
  $('ch-shade').hidden = !open && !document.body.classList.contains('panel-open');
}
function panel(open) {
  document.body.classList.toggle('panel-open', open);
  $('ch-shade').hidden = !open && !document.body.classList.contains('side-open');
}
$('ch-menu').addEventListener('click', () => hide());
$('ch-shade').addEventListener('click', () => { side(false); panel(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('ch-dlg').open) { side(false); panel(false); } });

function go(url) {
  if (at.kind !== 'work') drafts.set(draftName(), prefs.chat.keepDrafts ? $('ch-text').value : '');
  history.pushState(null, '', url);
  open();
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="/chat"], a[href^="/workspace"]');
  if (a?.hasAttribute('download')) return;
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault();
  if (a.getAttribute('href') === location.pathname + location.search && !view?.dead) { side(false); return; }
  go(a.href);
});
window.addEventListener('popstate', open);

// ---- messages
const opened = new Map(); // foldable parts you opened or closed: kept when the page refreshes
const fold = (k, summary, ...kids) => {
  const d = el('details', { className: 'ch-fold', open: opened.get(k) ?? (/^g\d/.test(k) && prefs.ui.steps === 'open'), data: { key: k, k } }, el('summary', {}, ...[].concat(summary)), ...kids);
  return d;
};
for (const id of ['ch-msgs', 'ch-extra', 'ch-panel', 'ch-under']) $(id).addEventListener('toggle', (e) => { if (e.target.dataset?.k) opened.set(e.target.dataset.k, e.target.open); if (id !== 'ch-panel') watchEnd(); }, true);

const md = (text, textOnly) => { const d = el('div', { className: 'md' }); d.append(CoordDashMd.render(CoordDashMd.parse(text), textOnly ? { textOnly: true } : { noIds: true })); return d; };
// Read aloud, only with a voice of this device: the others send the text to a company.
function voiceFor(text) {
  const l = (window.speechSynthesis?.getVoices() || []).filter((v) => v.localService);
  const lang = /[äöüß]|\b(und|der|die|das|ist|nicht)\b/i.test(text.slice(0, 600)) ? 'de' : 'en';
  return l.find((v) => v.lang.startsWith(lang) && v.default) || l.find((v) => v.lang.startsWith(lang)) || null;
}
window.speechSynthesis?.getVoices(); // the first call only starts loading them
let speaking = null;
function listen(key, b) {
  speechSynthesis.cancel();
  if (speaking) speaking.textContent = 'Listen';
  if (speaking === b) { speaking = null; return; }
  const text = texts.get(key);
  const u = new SpeechSynthesisUtterance(text.replace(/```[\s\S]*?```/g, ' ').replace(/[*_#`>|]/g, ''));
  u.voice = voiceFor(text);
  u.lang = u.voice.lang;
  speaking = b;
  b.textContent = 'Stop';
  u.onend = () => { if (speaking === b) { b.textContent = 'Listen'; speaking = null; } };
  speechSynthesis.speak(u);
}
const texts = new Map(); // key → text of a message, for its Copy button
const drawn = new Map(); // key → { sig, node }: a message that stayed the same is not drawn again
function bubble(key, who, text, { name = '', t = null, plainText = false, extra = [], cls = '', acts = [], own = '' } = {}) {
  texts.set(key, text);
  const m = own && lib.assistants.find((x) => x.id === own);
  const mine = who === 'user';
  const sig = extra.length ? null : JSON.stringify([who, text, name, t && when(t), plainText, cls, acts, m?.picture]);
  if (sig && drawn.get(key)?.sig === sig) return drawn.get(key).node;
  const node = el('article', { className: `msg ${mine ? 'mine' : 'theirs'} ${cls}`, data: { key } },
    mine ? null : el('div', { className: 'mhead' }, m?.picture ? faceOf(m) : el('span', { className: `face f-${who}`, textContent: (name || '?')[0].toUpperCase(), ariaHidden: 'true' }), el('strong', { textContent: name })),
    el('div', { className: 'mbody' }, mine ? el('div', { className: 'mtext', textContent: text }) : md(text, plainText), ...extra),
    el('div', { className: 'mfoot' }, t ? el('span', { className: 'mtime', textContent: when(t) }) : null,
      navigator.clipboard ? el('button', { type: 'button', className: 'linkbtn', textContent: 'Copy', data: { copy: key } }) : null,
      mine || !t || !voiceFor(text) ? null : el('button', { type: 'button', className: 'linkbtn', textContent: 'Listen', data: { listen: key } }),
      ...acts.map(([what, label, n, always]) => el('button', { type: 'button', className: `linkbtn${always ? ' always' : ''}`, textContent: label, data: { do: what, n: String(n) } }))));
  if (sig) { // takes the place of the old one here: morph would move parts of it, and the kept one would lack them
    for (const box of ['ch-msgs', 'ch-extra']) [...$(box).children].find((c) => c.dataset.key === key)?.replaceWith(node);
    drawn.set(key, { sig, node });
  } else drawn.delete(key);
  return node;
}
const note = (key, text, t) => el('p', { className: 'mnote', data: { key } }, el('span', { textContent: text }), t ? ` · ${when(t)}` : '');
function withDays(rows) { // [{ t, node }] → nodes, with a line where a new day begins
  let day = null;
  return rows.flatMap(({ t, node }) => { const d = dayOf(t); const line = d !== day ? el('p', { className: 'mday', data: { key: `day-${d}` } }, el('span', { textContent: dayName(t) })) : null; day = d; return line ? [line, node] : [node]; });
}
$('ch-msgs').addEventListener('click', async (e) => {
  const l = e.target.closest('[data-listen]');
  if (l) { listen(l.dataset.listen, l); return; }
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  try { await navigator.clipboard.writeText(texts.get(b.dataset.copy)); b.textContent = 'Copied'; } catch { b.textContent = 'Not possible here'; }
  setTimeout(() => { b.textContent = 'Copy'; }, 1500);
});

// Stays at the end while new things arrive, unless you have scrolled up.
const scroller = $('ch-scroll');
let atEnd = true;
let jump = true; // to the end once, also when "Follow the conversation" is off
const toEnd = () => { scroller.scrollTop = scroller.scrollHeight; };
const watchEnd = () => { atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60; $('ch-down').hidden = atEnd; };
scroller.addEventListener('scroll', watchEnd);
$('ch-down').addEventListener('click', toEnd);
new ResizeObserver(() => { if (atEnd && prefs.chat.follow) toEnd(); }).observe(scroller);
function draw(msgs, extra = []) {
  morphChildren($('ch-msgs'), msgs);
  morphChildren($('ch-extra'), extra);
  if (atEnd && (prefs.chat.follow || jump)) { toEnd(); if (msgs.length) jump = false; }
  $('ch-down').hidden = atEnd || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
}
const PAGE = document.title;
function top({ title, sub = '', cls = '', chip = '', acts = [] }) {
  $('ch-title').textContent = title;
  const n = /^\(\d+\) /.exec(document.title)?.[0] || '';
  const tab = `${n}${title && prefs.ui.tabTitle ? `${title} · coord-dash` : PAGE.replace(/^\(\d+\) /, '')}`;
  if (document.title !== tab) document.title = tab;
  $('ch-sub').textContent = sub;
  $('ch-sub').hidden = !sub;
  $('ch-dot').hidden = !cls;
  $('ch-top').className = cls ? `s-${cls}` : '';
  $('ch-chip').hidden = !chip;
  $('ch-chip').textContent = chip;
  morphChildren($('ch-acts'), acts);
}
const UNKNOWN = 'How much is used is not known at the moment, so nothing can be held back yet. It is known after the next answer of an agent if the allowance display is on (setup-claude.js --usage).';
const btn = (what, text, cls = '', more = {}) => el('button', { type: 'button', className: cls, textContent: text, data: { do: what }, ...more });
let said = ''; // what became of the last thing you did
function say(text, bad = false) {
  said = text;
  $('ch-note').hidden = !text;
  $('ch-note').textContent = text;
  $('ch-note').className = bad ? 'err' : 'help';
}
const moreBtn = (title) => el('button', { type: 'button', className: 'ch-dots', textContent: '⋯', ariaLabel: 'More', data: { do: 'more', title, key: 'more' } });
const readOnly = (name = null) => status.controls?.readOnly || (name && status.controls?.readOnlySessions.includes(name));
function composer({ hint, off = '', pick = [], later = false, stop = false }) {
  $('ch-text').placeholder = off || hint;
  $('ch-text').disabled = !!off;
  $('ch-send').disabled = !!off && !stop;
  $('ch-send').textContent = stop ? '■' : '↑';
  $('ch-send').setAttribute('aria-label', stop ? 'Stop' : 'Send');
  $('ch-plus').disabled = !!off || !view?.plus;
  $('ch-later').hidden = !later;
  morphChildren($('ch-pick'), pick);
}

// ---- one kind of conversation each: { load(), draw(), send(text), act(what, target) }
// You can go to another conversation while a request is under way. So nothing here draws, says or
// opens anything unless its own view is still the one shown (view === self).
const views = {};
let view = null;
let serial = 0;

// ---- what the "+" menu puts into the message
// Into the message of the view it was added in, wherever you are now.
function addTo(v, from, text) {
  const now = view === v && draftName() === from ? box.value : drafts.get(from);
  drafts.set(from, `${now && !/\n$/.test(now) ? `${now}\n` : now}${text}`);
  if (view === v && draftName() === from) fillBox();
}
// Claude Code and Codex open files themselves: they get the path of a copy on the server.
async function attach(v, list, to) {
  const from = draftName();
  for (const f of list) {
    if (f.size > 30 * 1024 * 1024) throw new Error(`“${f.name}” is larger than 30 MB.`);
    const picture = /^image\//.test(f.type) && !/svg/.test(f.type) && to !== 'new=1';
    if (picture) { const { path } = await CoordDash.sendPhoto(to.slice(2) && decodeURIComponent(to.slice(2)), f); addTo(v, from, `Photo: ${path}\n`); continue; }
    const r = await fetch(`/api/attach?${to}&name=${enc(f.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Coord-Dash': '1' }, body: f });
    if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    addTo(v, from, `${/^image\//.test(f.type) ? 'Photo' : 'File'}: ${j.path}\n`);
  }
}
// The others can't open files: a text file goes into the message itself.
async function attachText(v, list) {
  const from = draftName();
  for (const f of list) {
    const text = f.size <= 200 * 1024 ? await f.text() : '';
    if (!text || text.includes('\0') || text.includes('\ufffd')) throw new Error(`“${f.name}” can’t be used here: only text files up to 200 KB. For pictures and other files, start a chat with Claude Code or Codex.`);
    const now = view === v ? box.value : drafts.get(from);
    if (now.length + text.length > 19500) throw new Error(`“${f.name}” is too long for one message (at most 20,000 characters).`);
    addTo(v, from, `File ${f.name}:\n\`\`\`\n${text.replace(/\r\n?/g, '\n')}\n\`\`\`\n`);
  }
}
function insert(text, { alone = false } = {}) {
  if (alone) { // a command stands at the beginning, before what you have written
    const rest = box.value.replace(/^[/$]\S*\s*/, '');
    box.value = text + rest;
    box.selectionStart = box.selectionEnd = text.length;
  } else box.setRangeText(text, box.selectionStart, box.selectionEnd, 'end');
  drafts.set(draftName(), box.value);
  grow();
  box.focus();
}

// -- a new conversation: a chat with Claude Code or Codex (in a tmux session of its own), a private
// one with a model on this machine, or a development that works on its own.
// "Opus · Opus 5.6, for …" → "Opus 5.6"; the default says which one it is
const modelName = (m) => {
  const [exact] = m.description.split(' · ');
  if (m.isDefault && m.value === 'default') return exact && exact !== m.description ? `${exact} (default)` : 'Default model';
  return exact !== m.description && exact.toLowerCase().startsWith(m.label.toLowerCase()) ? exact : m.label;
};
// kinds: which programs; headless: without you there to agree to extra costs
function modelGroups(kinds, headless = false) {
  return kinds.flatMap((p) => {
    if (p === 'local') return [['On this machine (private)', (catalog?.local.models || []).map((m) => [`local:${m.id}`, m.label])]];
    const list = (catalog?.[p]?.models || []).filter((m) => !headless || !m.credits);
    const option = (m) => [`${p}:${m.value}`, `${modelName(m)}${m.credits ? ' · uses credits' : ''}`, m.description];
    return [[BY[p], list.filter((m) => !m.older).map(option)], [`${BY[p]}, older`, list.filter((m) => m.older).map(option)]];
  }).filter(([, l]) => l.length);
}
const pickFrom = (name, label, groups, value) => {
  const option = ([v, t, title]) => { const o = el('option', { value: v, textContent: t, title: title || '' }); if (v === value) o.setAttribute('selected', ''); return o; };
  const s = el('select', { data: { set: name, key: name } }, ...groups.map(([g, l]) => (g ? el('optgroup', { label: g }, ...l.map(option)) : l.map(option))));
  s.setAttribute('aria-label', label);
  return s;
};
// How hard the model thinks, or for a local one how much it reads at once. key: "claude:opus", "local:…"
const EFFORTS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra', persistent: 'Persistent' };
const effortName = (e) => EFFORTS[e] || e[0].toUpperCase() + e.slice(1);
const modelOf = (key) => (by(key) === 'local' ? catalog?.local.models.find((m) => m.id === of(key)) : catalog?.[by(key)]?.models.find((m) => m.value === of(key))) || null;
const CONTEXT = 25600;
const usualContext = (m) => m?.usual || prefs.local.context;
const contextOf = (key) => { const v = fresh.contexts[of(key)] || usualContext(modelOf(key)); const max = modelOf(key)?.context; return max && max < v ? max : v; };
const contextPick = (name, value, max) => {
  const list = [...new Set([8192, 16384, CONTEXT, 32768, 65536, 131072, 262144, value, ...(max ? [max] : [])])].filter((n) => n >= 4096 && (!max || n <= max)).sort((a, b) => a - b);
  const s = pickFrom(name, 'Context', [['', list.map((n) => [String(n), `${n === CONTEXT ? 25 : Math.round(n / 1024)}k context`, 'How much the model can read and write at once. More is slower.'])]], String(value));
  return s;
};
const effortNow = (key) => (modelOf(key)?.efforts?.includes(fresh.efforts[key]) ? fresh.efforts[key] : '');
const effortPick = (name, key) => {
  const m = modelOf(key);
  if (!m) return null;
  if (by(key) === 'local') return contextPick(name, contextOf(key), m.context);
  if (!m.efforts?.length) return null;
  return pickFrom(name, 'Effort', [['', [['', m.effort ? `${effortName(m.effort)} effort (usual)` : 'Usual effort', 'What the program itself chooses'], ...m.efforts.map((e) => [e, `${effortName(e)} effort`])]]], effortNow(key));
};
// Chips of what a chat is told, and choosing it. use: { assistant, instructions, knowledge }
const chip = (what, n, text, title = '') => el('span', { className: 'chip plain', title, data: { key: `${what}${n}` } }, `${text} `, el('button', { type: 'button', className: 'linkish', textContent: '✕', ariaLabel: `Remove ${text}`, data: { do: what, n: String(n) } }));
const useChips = (use) => [
  ...lib.instructions.filter((x) => use.instructions.includes(x.id)).map((x) => chip('no-instructions', x.id, x.name, 'Instructions')),
  ...lib.knowledge.filter((x) => use.knowledge.includes(x.id)).map((x) => chip('no-knowledge', x.id, x.name, 'Knowledge')),
];
function toggleUse(use, kind, id) {
  if (kind === 'assistant') return { ...use, assistant: use.assistant === id ? '' : id };
  return { ...use, [kind]: use[kind].includes(id) ? use[kind].filter((x) => x !== id) : [...use[kind], id].slice(0, 20) };
}
// The window for a team, with the models that are on offer now. o: { value, parallel, lead, save, running }
function teamWindow(o) {
  const kinds = (info?.leads || info?.providers || []).map((l) => l.id);
  CoordDash.teamSheet(el, { ...o, kinds: info.kinds, most: info.limits.runs, groups: modelGroups(kinds, true),
    efforts: (key) => (by(key) === 'local' ? [8192, 16384, CONTEXT, 32768, 65536, 131072].filter((n) => !(modelOf(key)?.context < n)).map((n) => [String(n), `${n === CONTEXT ? 25 : n / 1024}k context`]) : (modelOf(key)?.efforts || []).map((e) => [e, `${effortName(e)} effort`])),
    first: () => kinds.filter((p) => p !== 'local' || o.lead === 'local').map((p) => ({ name: BY[p], key: modelGroups([p], true)[0]?.[1][0]?.[0] })).filter((w) => w.key) });
}
// The button with the model, and its menu. a: the model of your own that is chosen, or null
const picker = CoordDash.picker({ el });
const modelTitle = (key) => { const m = modelOf(key) || (by(key) === 'local' && models?.models.find((x) => x.id === of(key))); return !m ? of(key) || 'Model' : by(key) === 'local' ? m.label : modelName(m); };
const modelBtn = (key, a) => { const b = el('button', { type: 'button', className: 'ch-model', data: { do: 'pick-model', key: 'model', model: a ? `own:${a.id}` : key } }, a ? faceOf(a) : null, el('span', { textContent: a ? a.name : modelTitle(key) }), el('span', { className: 'fold', textContent: '▾', ariaHidden: 'true' })); b.setAttribute('aria-label', `Model: ${a ? a.name : modelTitle(key)}`); b.setAttribute('aria-haspopup', 'dialog'); return b; };
function pickModel(anchor, kinds, value, choose, { plain = false } = {}) { // plain: without your own models
  const own = ownModels().filter((x) => kinds.includes(by(x.model))).map((x) => ({ value: `own:${x.id}`, name: x.name, sub: [x.about, modelTitle(x.model)].filter(Boolean).join(' · '), words: x.tags, face: faceOf(x) }));
  const local = catalog ? null : (models?.models || []).map((m) => [`local:${m.id}`, m.label]);
  const base = (local ? [['On this machine (private)', local]] : modelGroups(kinds)).map(([t, l]) => [t, l.map(([v, name, sub]) => ({ value: v, name, sub: by(v) === 'local' ? '' : sub }))]);
  picker.open(anchor, { groups: [['Your models', plain ? [] : own], ...base], value, choose, links: plain ? [] : [{ href: '/workspace?tab=models&id=new', text: '＋ Create your own model' }, { href: '/workspace?tab=models', text: 'Manage' }] });
}

// -- the workspace: models of your own, knowledge, prompts, instructions (workspace.js)
let workspace = null;
views.work = (search) => {
  const self = {
    slow: true,
    async load() {
      await Promise.all([loadLibrary(), catalog ? null : call('/api/models').then((c) => { catalog = c; }, () => {}), models ? null : loadModels()]);
      if (view !== self) return;
      workspace ||= CoordDash.workspace({ el, call, ask, root: $('ch-work'), go, menu: org.popup, library: () => lib, reload: async () => { await loadLibrary(); drawList(); }, catalog: () => catalog, places: () => places, defs: () => (models?.values ? Object.fromEntries(Object.entries(models.values).filter(([k]) => k !== 'system')) : null), face: faceOf, title: modelTitle });
      await workspace.open(search);
    },
    draw() { if (view === self) top({ title: 'Workspace' }); },
  };
  return self;
};
// -- the setup assistant (helper.js)
views.setup = () => CoordDash.helperView({
  el, call, ask, bubble, note, btn, draw, top, composer, modelBtn, say, now: () => view, toEnd: () => { atEnd = jump = true; }, withDays,
  title: modelTitle, load: async () => { if (!catalog) catalog = await call('/api/models').catch(() => null); },
  pick: (b, value, choose) => pickModel(b, ['claude', 'codex', 'local'], value, choose, { plain: true }),
});
views.new = (wanted) => {
  let timer = null; // an activity timer for this chat
  let own = {}; // values for this private chat
  let temp = false; // this private chat is not kept
  let pre = null;
  let checking = '';
  let loading = true;
  let sendingNow = false;
  let key = uuid();
  const opt = { reserve: null, perDay: null, endless: null };
  const optNow = () => ({ reserve: opt.reserve ?? prefs.dev?.reserve ?? null, perDay: opt.perDay ?? prefs.dev?.perDay ?? null, endless: opt.endless ?? prefs.dev?.endless ?? false });
  let dirs = []; // more folders for this chat
  let began = false;
  // Everything a model of your own brings along; you can still change it before you send.
  function assistant(a) {
    const p = by(a.model);
    fresh.mode = 'chat';
    fresh.model = a.model;
    if (p === 'local') { if (a.context) fresh.contexts[of(a.model)] = a.context; else delete fresh.contexts[of(a.model)]; } else { fresh.efforts[a.model] = a.effort; fresh.modes[p] = a.mode; }
    if (a.place && places.some((x) => x.id === a.place)) fresh.place = a.place;
    fresh.use = { ...NO_USE, assistant: a.id };
    own = p === 'local' ? { ...a.values } : {};
    keepNew();
  }
  const mineNow = () => (fresh.mode === 'chat' && ownModels().find((x) => x.id === fresh.use.assistant)) || null;
  const canDev = () => !!info?.enabled;
  const chatPlaces = () => places.filter((p) => !p.devOnly);
  const devPlaces = () => places.filter((p) => p.project && info?.projects.includes(p.project));
  const place = () => (fresh.mode === 'dev' ? devPlaces() : chatPlaces()).find((p) => p.id === fresh.place) || null;
  const leads = () => (info?.leads || info?.providers || []).map((l) => l.id);
  const listed = () => crewNow().mode !== 'auto';
  const team = () => { // the programs that take part
    const l = by(fresh.lead);
    if (listed()) return [...new Set([l, ...crewNow().workers.map((w) => w.provider)])].filter((p) => p !== 'local' || l === 'local');
    return l === 'local' ? ['local', ...fresh.helpers] : ['claude', 'codex'];
  };
  // Keep what was chosen if it is still on offer; else the first of the same program. A private chat
  // never turns into one that leaves this machine.
  function settle() {
    const fix = (v, groups) => {
      const all = groups.flatMap(([, l]) => l.map(([x]) => x));
      return all.includes(v) ? v : all.find((x) => by(x) === by(v)) || (by(v) === 'local' ? v : all[0] || '');
    };
    if (!canDev() && info) fresh.mode = 'chat';
    if (catalog) {
      fresh.model = fix(fresh.model, modelGroups(chatWith));
      fresh.lead = fix(fresh.lead, modelGroups(leads(), true));
      for (const p of ['claude', 'codex']) fresh.team[p] = fix(`${p}:${fresh.team[p] || ''}`, modelGroups([p], true)).slice(p.length + 1);
    }
    const list = fresh.mode === 'dev' ? devPlaces() : chatPlaces();
    if (list.length && !list.some((p) => p.id === fresh.place)) fresh.place = list[0].id;
  }
  async function check(again = false) {
    pre = null;
    checking = '';
    const p = place();
    if (fresh.mode !== 'dev' || !p) return;
    const want = `${p.project} ${team()}`;
    checking = 'Checking the project and the programs…';
    paint();
    const still = () => fresh.mode === 'dev' && place() && `${place().project} ${team()}` === want;
    try { const r = await call(`/api/orch/preflight?project=${enc(p.project)}&team=${team().join(',')}${again ? '&fresh=1' : ''}`); if (still()) { pre = r; checking = ''; } } catch (e) { if (still()) checking = e.message; }
    paint();
  }
  async function create() {
    const ready = (lib.examples?.instructions || []).filter((x) => x.slug);
    const a = await ask({ title: 'New environment', text: 'An empty project folder on this machine, with its own version history.', value: '', hint: 'Name, e.g. Photo gallery', ok: 'Create', choices: [['js', 'JavaScript or website'], ['python', 'Python'], ['other', 'Something else (chats only)']], lists: ready.length ? [{ name: 'agentsFile', label: 'Rules for the AI (AGENTS.md)', none: 'None', groups: [...new Set(ready.map((x) => x.group))].map((g) => [g, ready.filter((x) => x.group === g).map((x) => [x.slug, x.name])]) }] : null, ticks: lib.instructions.map((x) => [x.id, x.name]) });
    if (!a) { paint(); return; }
    say('Creating the folder…');
    const { place: p } = await call('/api/environments', { name: a.text, kind: a.choice, agentsFile: a.lists.agentsFile || null, instructions: a.ticks });
    await lists();
    fresh.place = p.id;
    if (fresh.mode === 'dev' && !p.project) fresh.mode = 'chat';
    keepNew();
    say(`“${p.name}” is ready.`);
    check();
    paint();
  }
  const sentence = (t) => el('p', { className: 'muted', textContent: t });
  function under() {
    const out = [];
    const down = ['claude', 'codex'].filter((p) => catalog?.[p]?.error).map((p) => catalog[p].error);
    if (down.length) out.push(sentence(down.join(' ')));
    if (fresh.mode === 'chat') {
      const p = by(fresh.model);
      const m = MODES[p]?.find((x) => x.value && x.value === fresh.modes[p]);
      const chips = [...useChips(fresh.use), m ? chip('no-mode', 0, m.label, 'Permission mode') : null, ...(MODES[p] ? dirs : []).map((d, i) => chip('no-dir', i, d.name, 'One more folder')),
        timer && MODES[p] ? chip('no-timer', 0, `⏱ after ${timer.minutes} min`, 'Activity timer') : null, isPrivate() && Object.keys(own).length ? chip('no-values', 0, 'Own values') : null, isPrivate() && temp ? chip('no-temp', 0, 'Temporary', 'Deleted by itself one day after the last message') : null].filter(Boolean);
      if (chips.length) out.push(el('div', { className: 'ch-chips', data: { key: 'chips' } }, ...chips));
      const a = mineNow();
      const cards = a ? (a.starters || []).map((t, i) => ['starter', { id: String(i), text: t }]) : !prefs.chat.tips ? [] : [...ownModels().slice(0, 6).map((x) => ['assistant', x]), ...lib.prompts.slice(0, 4).map((x) => ['prompt', x])];
      if (cards.length) out.push(el('div', { className: 'ch-cards', data: { key: 'cards' } }, ...cards.map(([k, x]) => el('button', { type: 'button', className: k === 'assistant' ? 'faced' : '', data: { do: k, n: x.id, key: `${k}${x.id}` } }, k === 'assistant' ? faceOf(x) : null, k === 'starter' ? el('span', { textContent: x.text }) : el('strong', { textContent: k === 'prompt' ? `/${x.name}` : x.name }), k === 'starter' ? null : el('span', { className: 'muted', textContent: x.about || (k === 'prompt' ? x.text.slice(0, 80) : modelTitle(x.model)) })))));
      out.unshift(sentence(isPrivate() ? fresh.use.knowledge.length ? 'Private: nothing leaves this machine. The model gets the passages of your documents that fit the question.' : 'Private: nothing leaves this machine. This model sees no files.' : fresh.model ? `${BY[by(fresh.model)]} opens in its own tmux session and keeps running when you close this page.` : ''));
      return out;
    }
    if (!devPlaces().length) { out.unshift(sentence('No project is set up for developments yet. Choose “No project yet” above, then “New environment…”. Existing projects are added in the config file.')); return out; }
    const l = by(fresh.lead);
    const others = l === 'local' ? ['claude', 'codex'] : ['claude', 'codex'].filter((p) => p !== l);
    const chips = useChips({ ...fresh.use, assistant: '', knowledge: [] });
    if (chips.length) out.push(el('div', { className: 'ch-chips', data: { key: 'chips' } }, ...chips));
    out.push(el('p', { className: 'ch-crew', data: { key: 'crew' } }, el('span', { className: 'muted', textContent: CoordDash.teamLine(crewNow(), parallelNow()) }), ' ', btn('crew', 'Change…', 'linkish')));
    if (!listed()) out.push(el('div', { className: 'ch-team', data: { key: 'team' } },
      l === 'local' ? el('span', { className: 'muted', textContent: 'Heavy tasks may go to' }) : el('span', { className: 'muted', textContent: 'Works along and reviews:' }),
      ...others.map((p) => {
        const on = l !== 'local' || fresh.helpers.includes(p);
        const s = pickFrom(`team-${p}`, `Model of ${BY[p]}`, modelGroups([p], true), `${p}:${fresh.team[p]}`);
        s.disabled = !on;
        const e = on ? effortPick(`effort-${p}`, `${p}:${fresh.team[p]}`) : null;
        return el('span', { className: 'ch-mate', data: { key: p } }, l === 'local' ? el('label', {}, el('input', { type: 'checkbox', checked: on, data: { set: `help-${p}` } }), ` ${BY[p]}`) : null, s, e);
      })));
    out.push(sentence(l !== 'local' || listed() ? 'Plans the tasks, works through them day and night, and tests each one. You accept the result.'
      : fresh.helpers.length ? `The local model plans and does the work. Only tasks it can’t do itself go to ${fresh.helpers.map((p) => BY[p]).join(' or ')}.` : 'Completely local: nothing is sent to Claude or ChatGPT, and no allowance is used.'));
    if (checking) out.push(sentence(checking));
    if (pre?.problems.length) out.push(el('div', { className: 'notice bad' }, el('strong', { textContent: 'Can’t start yet:' }), el('ul', {}, ...pre.problems.map((t) => el('li', { textContent: t }))), btn('again', 'Check again')));
    else if (pre) {
      const left = Object.values(pre.excluded || {}).reduce((a, b) => a + b, 0);
      out.push(fold('new-options', 'Options',
        sentence(`Works in its own copy of commit ${pre.commit.slice(0, 8)} (“${pre.subject}”), ${plural(pre.files, 'file')}${left ? `, ${left} left out` : ''}. Your project is not changed.${pre.uncommitted ? ` ${plural(pre.uncommitted, 'uncommitted change')} will not be included.` : ''}`),
        team().includes('claude') ? el('label', { className: 'field' }, 'Of Claude Code’s allowance, keep for the other agents (%) ', el('input', { type: 'number', min: 0, max: 90, value: optNow().reserve ?? info.limits.reservePct, data: { set: 'reserve' } })) : null,
        info.usageKnown || !team().includes('claude') ? null : el('p', { className: 'help', textContent: UNKNOWN }),
        team().length > 1 ? el('label', { className: 'field' }, 'Steps of Claude Code and Codex per day (0 = no limit) ', el('input', { type: 'number', min: 0, max: 2000, value: optNow().perDay ?? info.limits.stepsPerDay, data: { set: 'perDay' } })) : null,
        el('label', { className: 'opt' }, el('input', { type: 'checkbox', checked: optNow().endless, data: { set: 'endless' } }), ' When the goal is reached, keep looking for useful improvements'),
        info.quiet.length ? el('p', { className: 'help', textContent: `Nothing new starts ${info.quiet.map((q) => `from ${q.from} to ${q.to}`).join(' and ')}.` }) : null));
    }
    return out;
  }
  function paint() {
    if (view !== self) return;
    settle();
    const s = stream?.from === self ? stream : null;
    top({ title: '' });
    document.body.classList.toggle('talking', !!s);
    if (s) { // the model may have to be loaded first
      draw([], [bubble('live-q', 'user', s.question), waits()]);
      morphChildren($('ch-under'), []);
      composer({ hint: 'Message to the local model', stop: true });
      return;
    }
    const dev = fresh.mode === 'dev';
    const tab = (id, text) => { const b = btn(`mode-${id}`, text); b.dataset.key = id; b.setAttribute('aria-pressed', String(fresh.mode === id)); return b; };
    const a = mineNow();
    draw([el('div', { className: 'ch-hello', data: { key: 'hello' } }, a ? el('div', { className: 'ch-is', data: { key: a.id } }, faceOf(a), el('h2', { textContent: a.name }), a.about ? el('p', { className: 'muted', textContent: a.about }) : null, el('p', { className: 'small' }, el('span', { className: 'muted', textContent: `${modelTitle(a.model)} · ` }), el('a', { href: `/workspace?tab=models&id=${a.id}`, textContent: 'Edit' }))) : el('h2', { data: { key: 'h' }, textContent: dev ? 'What should be built?' : 'What are you working on?' }),
      canDev() ? el('div', { className: 'ch-modes', role: 'group', ariaLabel: 'Kind' }, tab('chat', 'Chat'), tab('dev', 'Development')) : null)]);
    const list = dev ? devPlaces() : chatPlaces();
    const folder = pickFrom('place', 'Environment', [['', list.length ? list.map((p) => [p.id, dev ? p.project : p.name]) : [['', 'No project yet']]], ...canCreate ? [['', [['+', '＋ New environment…']]]] : []], fresh.place);
    const groups = dev ? modelGroups(leads(), true) : modelGroups(chatWith);
    const model = loading ? el('span', { className: 'muted small', data: { key: 'loading' }, textContent: 'Asking for the current models…' }) : !groups.length ? null : dev ? pickFrom('lead', 'Lead', groups, fresh.lead) : modelBtn(fresh.model, a);
    const off = sendingNow ? 'Starting…' : loading ? 'Loading…' : readOnly() ? 'Read-only mode is on' : dev && info?.stopped ? 'The emergency stop is on (Orchestrator page)' : !chatWith.length && !dev ? 'Choose an agent on the left' : !groups.length ? 'No model is available right now'
      : isPrivate() && !(catalog.local.models || []).some((m) => m.id === of(fresh.model)) ? 'This private model is not available right now' : '';
    composer({ hint: dev ? 'Describe the goal. The lead asks if something is unclear.' : a ? `Message to ${a.name}` : 'Ask or describe a task', off, pick: [isPrivate() ? null : folder, model, loading ? null : effortPick('effort', dev ? fresh.lead : fresh.model)].filter(Boolean) });
    morphChildren($('ch-under'), loading ? [] : under());
    // the menus always show what will be used, also after "New environment…" was cancelled or failed
    for (const s of document.querySelectorAll('#ch-pick select, #ch-under select')) {
      const n = s.dataset.set;
      const key = n === 'effort' ? (dev ? fresh.lead : fresh.model) : n.startsWith('effort-') ? `${n.slice(7)}:${fresh.team[n.slice(7)]}` : null;
      const v = key ? (by(key) === 'local' ? String(contextOf(key)) : effortNow(key)) : n.startsWith('team-') ? `${n.slice(5)}:${fresh.team[n.slice(5)]}` : n === 'place' && !list.length ? '' : fresh[n];
      if (v !== undefined && s.value !== v) s.value = v;
    }
  }
  const self = {
    get slow() { return !loading && (!!catalog || !(chatWith.length || may('develop'))); }, // retry if the request failed
    async load() {
      if (!chatWith.length && !may('develop')) { loading = false; return; } // only looks at agents
      const shelf = loadLibrary();
      try { catalog = await call('/api/models?fresh=1'); models = { ...models, ...catalog.local }; } catch (e) { catalog = null; throw e; } finally { loading = false; }
      await shelf;
      fresh.use = { assistant: ownModels().some((x) => x.id === fresh.use.assistant) ? fresh.use.assistant : '', instructions: fresh.use.instructions.filter((i) => lib.instructions.some((x) => x.id === i)), knowledge: fresh.use.knowledge.filter((i) => lib.knowledge.some((x) => x.id === i)) };
      if (!began) { began = true; if (wanted === 'team') { fresh.mode = 'dev'; settle(); paint(); self.act('crew'); return; } const a = ownModels().find((x) => x.id === wanted) || (prefs.chat.start === 'assistant' && !wanted && ownModels()[0]) || (!fresh.use.assistant ? null : by(fresh.model) === 'local' ? ownModels().find((x) => x.id === fresh.use.assistant) : null); if (a) assistant(a); }
      settle();
      check();
    },
    draw: paint,
    files: (list) => (fresh.mode === 'chat' && !isPrivate() ? attach(self, list, 'new=1') : attachText(self, list)),
    plus() {
      const p = by(fresh.model);
      if (fresh.mode === 'dev') return { key: 'plain', provider: null, query: '', dirs: null, mode: null, use: { value: { ...fresh.use, assistant: '', knowledge: [] }, only: 'instructions', toggle: (kind, x) => { fresh.use = toggleUse(fresh.use, kind, x); keepNew(); paint(); } } };
      const use = { value: fresh.use, toggle: (kind, x) => { fresh.use = toggleUse(fresh.use, kind, x); keepNew(); paint(); } };
      if (!MODES[p]) return { key: 'plain', provider: null, query: '', dirs: null, mode: null, use, values: models?.values ? () => CoordDash.valuesSheet(el, { defs: models.values, own, save: (v) => { own = v; paint(); } }) : null, temp: { on: temp, toggle: () => { temp = !temp; paint(); } } };
      return {
        use, timer: { label: timer ? `after ${timer.minutes} min` : 'Off', open: () => timerFor(null, async (v) => { timer = v.on ? v : null; paint(); }, timer) },
        key: `n:${p}:${fresh.place}`, provider: p, query: `provider=${p}&place=${enc(fresh.place)}`,
        dirs: { list: dirs, add: (x) => { dirs = [...dirs, x].slice(0, 8); paint(); } },
        mode: { list: MODES[p], value: fresh.modes[p] || '', set: (v) => { fresh.modes[p] = v; keepNew(); paint(); } },
      };
    },
    set(name, v, t) {
      if (name === 'place') { if (v === '+') { create().catch((e) => { say(e.message, true); paint(); }); return; } fresh.place = v; check(); }
      else if (name === 'model') { if (by(v) === 'own') assistant(lib.assistants.find((x) => x.id === of(v))); else { if (fresh.use.assistant) { fresh.use = { ...fresh.use, assistant: '' }; own = {}; } fresh.model = v; } settle(); }
      else if (name === 'lead') { fresh.lead = v; check(); }
      else if (name === 'effort' || name.startsWith('effort-')) {
        const key = name === 'effort' ? (fresh.mode === 'dev' ? fresh.lead : fresh.model) : `${name.slice(7)}:${fresh.team[name.slice(7)]}`;
        if (by(key) === 'local') fresh.contexts[of(key)] = Number(v); else fresh.efforts[key] = v;
      } else if (name.startsWith('team-')) fresh.team[name.slice(5)] = of(v);
      else if (name.startsWith('help-')) { const p = name.slice(5); fresh.helpers = fresh.helpers.filter((x) => x !== p).concat(t.checked ? [p] : []); check(); }
      else if (name === 'endless') opt.endless = t.checked;
      else opt[name] = v === '' ? null : Number(v);
      keepNew();
      paint();
    },
    act(w, b) {
      if (w === 'pick-model') { pickModel(b, chatWith, fresh.use.assistant ? `own:${fresh.use.assistant}` : fresh.model, (v) => { self.set('model', v); box.focus(); }); return; }
      if (w === 'assistant') { self.set('model', `own:${b.dataset.n}`); box.focus(); return; }
      if (w === 'starter') { insert(mineNow().starters[Number(b.dataset.n)], { alone: true }); return; }
      if (w === 'prompt') { const x = lib.prompts.find((y) => y.id === b.dataset.n); CoordDash.fillPrompt(el, { ...x, done: (t) => insert(t, { alone: true }) }); return; }
      if (['no-instructions', 'no-knowledge'].includes(w)) { fresh.use = toggleUse(fresh.use, w.slice(3), b.dataset.n); keepNew(); paint(); return; }
      if (w === 'crew') { teamWindow({ value: crewNow(), parallel: parallelNow(), lead: by(fresh.lead), standard: !fresh.crew.mode && !!prefs.dev?.team, save: async (t, n, keep) => {
        if (keep) { await call('/api/settings', { changes: { 'dev.team': t, 'dev.parallel': n } }); prefs.dev = { ...prefs.dev, team: t, parallel: n }; fresh.crew = {}; fresh.parallel = 0; } else { fresh.crew = t; fresh.parallel = n; }
        keepNew(); check(); paint(); } }); return; }
      if (w === 'no-timer') { timer = null; paint(); return; }
      if (w === 'no-values') { own = {}; paint(); return; }
      if (w === 'no-temp') { temp = false; paint(); return; }
      if (w === 'no-mode') { delete fresh.modes[by(fresh.model)]; keepNew(); paint(); } else if (w === 'no-dir') { dirs = dirs.filter((_, i) => i !== Number(b.dataset.n)); paint(); } else if (w.startsWith('mode-')) { fresh.mode = w.slice(5); keepNew(); say(''); settle(); check(); paint(); box.focus(); } else if (w === 'again') check(true);
    },
    async send(text) {
      if (isPrivate()) { await streamChat(self, null, of(fresh.model), text, contextOf(fresh.model), { use: fresh.use, own, temp }); return; }
      const p = place();
      if (!p) throw new Error('Choose an environment first.');
      const leave = (url) => {
        drafts.set('new:', '');
        if (view !== self) return; // it is in the list
        box.value = '';
        history.replaceState(null, '', url);
        open();
      };
      if (fresh.mode === 'chat') {
        sendingNow = true;
        try {
          const { session } = await call('/api/started/start', { provider: by(fresh.model), model: of(fresh.model), effort: effortNow(fresh.model), place: p.id, text, mode: fresh.modes[by(fresh.model)] || '', dirs: dirs.map((d) => d.id).filter((d) => d !== p.id), use: fresh.use });
          if (timer) await call('/api/nudge', { s: session, changes: timer }).catch((e) => say(`The activity timer could not be set: ${e.message}`, true));
          starting.set(session, { text, at: Date.now() });
          await lists().catch(() => {});
          leave(`/chat?agent=${enc(session)}`);
        } finally { sendingNow = false; }
        return;
      }
      if (!pre || pre.problems.length) throw new Error(checking || 'The project can’t be used yet, see below.');
      const l = by(fresh.lead);
      const chosen = { ...fresh.team, ...(l === 'local' ? {} : { [l]: of(fresh.lead) }) };
      const options = { ...optNow(), models: Object.fromEntries((listed() ? [l] : team()).map((x) => [x, x === 'local' ? { value: of(fresh.lead), context: Math.max(8192, contextOf(fresh.lead)) } : { value: chosen[x], effort: effortNow(`${x}:${chosen[x]}`) || null }]).filter(([, m]) => m.value && (m.value !== 'default' || m.effort))), ...(l === 'local' && !listed() ? { helpers: fresh.helpers } : {}), team: crewNow(), parallel: parallelNow(), instructions: fresh.use.instructions };
      const { dev } = await call('/api/orch/dev-start', { key, project: p.project, commit: pre.commit, goal: text, lead: l, options });
      key = uuid();
      leave(`/chat?dev=${dev.id}`);
    },
  };
  return self;
};

// -- a development and its lead
const STATE_TEXT = { asks: 'The lead has a question. Answer it below.', ready: 'The lead says the goal is reached. Look at the result and accept it, or write what is still missing.' };
const T_MARK = { done: ['✓', 'done'], doing: ['▶', 'in progress'], todo: ['○', 'to do'], failed: ['✕', 'did not work'], dropped: ['–', 'cancelled'] };
views.dev = (id) => {
  let d = null;
  let diff = null; // the result as shown: { tree, files, diff }
  let accepted = false;
  const named = (w, p) => w?.name || [BY[p] || p, w?.label].filter(Boolean).join(' · ');
  const kindOf = (k) => info?.kinds?.find((x) => x.id === k)?.title || '';
  function card(m, byRun) { // a task that was started
    const end = byRun.get(m.data.run);
    const run = (d.running || []).find((r) => r.id === m.data.run) || null;
    const [mark, cls, text] = run ? ['', 'doing', run.waiting ? `Waits: ${run.waiting}` : `${run.label}${run.activity ? `: ${run.activity}` : ''}`]
      : end?.kind === 'done' ? ['✓', 'done', `${named(m.data.who?.work, end.data.by)} did it, ${named(m.data.who?.review, end.data.reviewer)} reviewed it${end.data.merged ? ', put together with other tasks' : ''}${end.data.tests ? `, ${plural(end.data.tests.passed, 'test')} passed` : ''}, ${plural(end.data.files, 'file')}`]
        : end?.kind === 'again' ? ['↻', 'handed', `Done again: ${end.data.reason || 'it did not fit together with another task'}`] : end?.kind === 'handed' ? ['↪', 'handed', end.text] : end ? ['✕', 'failed', end.data?.reason || end.text] : ['·', 'over', 'Ended'];
    return el('div', { className: `ch-task t-${cls}`, data: { key: `m${m.id}` } },
      el('span', { className: 'tmark', textContent: mark, ariaHidden: 'true' }),
      el('div', {}, el('div', { className: 'row' }, el('strong', { textContent: `${m.data.task}. ${m.text}` }), el('span', { className: 'chip plain', textContent: named(m.data.who?.work, m.data.by) }), kindOf(m.data.kind) ? el('span', { className: 'chip plain', textContent: kindOf(m.data.kind) }) : null),
        el('p', { className: 'muted', textContent: text }),
        end?.kind === 'done' && end.text !== m.text ? fold(`sum-${m.id}`, 'What was done', md(end.text, true)) : null,
        el('p', { className: 'small' }, el('a', { href: `/orchestrator?run=${m.data.run}`, textContent: 'Changes, tests and review' }), ` · ${when(m.time)}`)));
  }
  function thread() {
    const byRun = new Map(d.talk.filter((m) => m.data?.run && m.kind !== 'started').map((m) => [m.data.run, m]));
    const rows = d.talk.flatMap((m) => {
      const key = `m${m.id}`;
      if (m.who === 'user') return [{ t: m.time, node: m.kind === 'accepted' ? note(key, `✓ ${m.text}`, m.time) : bubble(key, 'user', m.text, { t: m.time }) }];
      if (m.who === 'lead') {
        const plan = m.data?.plan || [];
        return [{ t: m.time, node: bubble(key, m.data?.provider || 'lead', m.text, { name: `${BY[m.data?.provider] || 'AI'} · lead`, t: m.time, plainText: true, cls: m.kind === 'question' ? 'asks' : '',
          extra: plan.length ? [fold(`plan-${m.id}`, `Plan: ${plural(plan.length, 'task')}`, el('ol', {}, ...plan.map((t) => el('li', {}, `${t.title} `, el('span', { className: 'chip plain', textContent: [t.name || BY[t.worker], kindOf(t.kind)].filter(Boolean).join(' · ') })))))] : [] }) }];
      }
      if (m.kind === 'started') return [{ t: m.time, node: card(m, byRun) }];
      if (m.data?.run && m.kind !== 'problem') return [];
      return [{ t: m.time, node: m.kind === 'problem' ? el('p', { className: 'notice bad', data: { key } }, m.text) : note(key, m.text, m.time) }];
    });
    return [d.more ? el('p', { className: 'mnote', data: { key: 'more' }, textContent: 'The oldest messages of this development are not shown.' }) : null, ...withDays(rows)].filter(Boolean);
  }
  function result() {
    const files = diff.diff.map((f) => el('details', { className: 'dfile', open: opened.get(`f-${f.path}`) ?? diff.diff.length < 6, data: { key: `f-${f.path}`, k: `f-${f.path}` } },
      el('summary', {}, el('strong', { textContent: CoordDash.plain(f.path) }), el('span', { className: 'stat' }, el('span', { className: 'plus', textContent: `+${f.additions}` }), ' ', el('span', { className: 'minus', textContent: `−${f.deletions}` }))), CoordDash.diffLines(f)));
    return [el('section', { className: 'ch-result', data: { key: 'result' } },
      el('div', { className: 'row' }, el('h2', { textContent: 'Result so far' }), el('span', { className: 'spacer' }), btn('back', '← Conversation')),
      el('p', { className: 'help', textContent: `${plural(diff.tasks, 'finished task')}, ${plural(diff.files.length, 'file')}: the difference between the copy it started from and now. Every task passed the project’s tests and the review.${d.placed ? ` Result ${d.placed} is in your project folder; anything newer is not.` : ' Your project itself does not contain this yet.'}` }),
      diff.files.length ? el('div', { className: 'row' }, btn('accept', d.placeable ? 'Accept and put it into the folder' : 'Accept this result', 'primary', { disabled: accepted || readOnly() })) : el('p', { textContent: 'Nothing is finished yet.' }),
      diff.big ? el('p', { className: 'notice', textContent: 'Too much to show here. After accepting you can download it as a file.' }) : null, ...files)];
  }
  function sidePanel() {
    const n = d.tasks.filter((t) => t.state === 'done').length;
    const use = Object.values(d.used);
    $('ch-panel').hidden = false;
    morphChildren($('ch-panel'), [
      el('div', { className: 'row' }, el('h2', { textContent: `Tasks: ${n} of ${d.tasks.filter((t) => t.state !== 'dropped').length} done` }), el('span', { className: 'spacer' }), btn('close-panel', '✕', 'only-narrow', { ariaLabel: 'Close' })),
      d.tasks.length ? el('progress', { max: Math.max(1, d.tasks.filter((t) => t.state !== 'dropped').length), value: n }) : el('p', { className: 'muted', textContent: 'The lead makes a plan first.' }),
      el('ul', { className: 'ch-tasks' }, ...d.tasks.map((t) => el('li', { className: `t-${t.state}`, data: { key: `t${t.n}` } }, el('span', { className: 'tmark', textContent: T_MARK[t.state][0], title: T_MARK[t.state][1] }),
        fold(`task-${t.n}`, [el('span', { className: 'visually-hidden', textContent: `${T_MARK[t.state][1]}: ` }), t.title], el('p', { className: 'small muted', textContent: `${[t.workerName || BY[t.worker], t.model, t.effort && effortName(t.effort), kindOf(t.kind)].filter(Boolean).join(' · ')}${t.reviewer ? `. Review: ${t.reviewer.name || BY[t.reviewer.provider]}` : ''}${t.finished ? ` · ${when(t.finished)}` : ''}` }), el('div', { className: 'pretext', textContent: `${t.goal}\n\nDone means:\n${t.criteria}` }))))),
      el('div', { className: 'row' }, el('h2', { textContent: 'Team' }), el('span', { className: 'spacer' }), d.final ? null : btn('crew', 'Change…', 'linkish', { disabled: !!readOnly() })),
      el('p', { className: 'small muted', textContent: CoordDash.teamLine(d.options.team, d.options.parallel) }),
      el('h2', { textContent: 'Used so far' }),
      use.length ? el('ul', { className: 'plainlist' }, ...use.map((u) => el('li', { textContent: `${u.title}: ${plural(u.steps, 'step')}${u.tokens ? `, ${u.tokens >= 1e6 ? `${(u.tokens / 1e6).toFixed(1)}M` : `${Math.round(u.tokens / 1000)}k`} tokens` : ''}` }))) : el('p', { className: 'muted', textContent: 'Nothing yet.' }),
      el('h2', { textContent: 'About' }),
      el('ul', { className: 'plainlist' }, ...[`Project ${d.project}, from commit ${d.commit.slice(0, 8)}`, `${BY[d.lead]} leads${d.lead !== 'local' ? '' : d.options.helpers.length ? `, with ${d.options.helpers.map((p) => BY[p]).join(' and ')} for heavy tasks` : ', nothing leaves this machine'}`, ...Object.entries(d.options.models).map(([p, m]) => `${BY[p]}: ${m.label}`), d.options.reserve && (d.lead !== 'local' || d.options.helpers.includes('claude')) ? `Keeps ${d.options.reserve}% of Claude Code’s allowance for others${d.usageKnown ? '' : '. ' + UNKNOWN}` : null, d.options.perDay ? `At most ${d.options.perDay} steps a day` : 'No daily limit', d.options.endless ? 'Goes on improving when the goal is reached' : null, d.options.instructions?.length ? `Instructions: ${d.options.instructions.join(', ')}` : null, `Running for ${span((d.finished || Date.now()) - d.created)}`].filter(Boolean).map((t) => el('li', { textContent: t }))),
      ...d.results.length ? [el('h2', { textContent: 'Accepted results' }), d.placeable && !d.final && d.results.at(-1).n > d.placed ? el('p', {}, btn('place', 'Put the newest into the folder', '', { disabled: !!readOnly() })) : null, el('ul', { className: 'plainlist' }, ...d.results.toReversed().map((r) => el('li', {}, el('a', { href: `/api/orch/dev-patch?id=${d.id}&n=${r.n}`, textContent: `Patch ${r.n}` }), ` (${plural(r.tasks, 'task')}, ${plural(r.files, 'file')}, ${when(r.created)})`))),
        el('p', { className: 'help' }, 'Use it in the project folder with ', el('code', { textContent: `git apply coord-dash-${d.id.slice(0, 8)}-${d.results.at(-1).n}.patch` }), '. A later patch contains the earlier ones: always apply only the newest, to the commit named above.')] : [],
      d.final ? null : el('p', {}, btn('end', 'End this development', 'warn')),
    ].filter(Boolean));
  }
  function paint() {
    if (view !== self || !d) return;
    const held = d.waiting && !d.paused ? `${d.waiting.why}${d.waiting.until ? `, until ${when(d.waiting.until)}` : ''}` : '';
    top({ title: org.title(`dev:${id}`, d.title), cls: d.paused ? 'over' : DOT[d.state], chip: d.label, acts: [
      btn('tasks', 'Tasks', 'only-narrow'),
      d.changed ? btn('result', 'Result') : null,
      d.final ? null : d.paused || d.state === 'blocked' ? btn('continue', 'Continue', 'primary') : d.state === 'working' ? btn('pause', 'Pause') : null, moreBtn(d.title)].filter(Boolean) });
    sidePanel();
    if (diff) draw(result());
    else {
      const extra = [];
      if (d.thinking) extra.push(el('p', { className: 'ch-busy', data: { key: 'busy' } }, el('span', { className: 'spin' }), `${BY[d.lead]} is thinking${d.activity ? `: ${d.activity}` : '…'}`));
      if (held) extra.push(el('p', { className: 'mnote', data: { key: 'held' }, textContent: `Waits: ${held}. It goes on by itself.` }));
      if (d.paused) extra.push(el('p', { className: 'mnote', data: { key: 'paused' }, textContent: 'Paused. Nothing new starts until you press Continue.' }));
      else if (STATE_TEXT[d.state]) extra.push(el('p', { className: 'notice', data: { key: 'state' } }, STATE_TEXT[d.state], d.state === 'ready' && d.changed ? ' ' : '', d.state === 'ready' && d.changed ? btn('result', 'Look at the result', 'primary') : ''));
      draw(thread(), extra);
    }
    composer({ hint: d.state === 'asks' ? 'Your answer to the lead' : 'Write to the lead: a wish, a correction, a question', off: d.final ? 'This development has ended' : readOnly() ? 'Read-only mode is on' : '' });
  }
  const self = {
    plus: () => ({ key: 'plain', provider: null, query: '', dirs: null, mode: null }),
    files: (list) => attachText(self, list),
    async load() { const j = await call(`/api/orch/dev?id=${enc(id)}`); tz = j.timeZone; d = j.dev; },
    draw: paint,
    async send(text) { await call('/api/orch/dev-message', { id, text }); diff = null; if (view === self) atEnd = true; self.load().then(paint, () => {}); },
    async act(w) {
      if (w === 'tasks') { panel(true); return; }
      if (w === 'close-panel') { panel(false); return; }
      if (w === 'crew') {
        if (!catalog) catalog = await call('/api/models');
        teamWindow({ value: d.options.team, parallel: d.options.parallel, lead: d.lead, running: true, save: async (team, parallel) => { await call('/api/orch/dev-team', { id, team, parallel }); await self.load(); paint(); } });
        return;
      }
      if (w === 'back') { diff = null; atEnd = true; paint(); return; }
      if (w === 'result') { diff = await call(`/api/orch/dev-diff?id=${enc(id)}`); accepted = false; if (view !== self) return; panel(false); atEnd = false; paint(); scroller.scrollTop = 0; return; }
      if (w === 'accept') {
        if (!await ask({ title: 'Accept this result?', text: `“${d.title}”: ${plural(diff.tasks, 'task')}, ${plural(diff.files.length, 'file')}. ${d.placeable ? 'It goes into the project folder as a commit, if nothing was changed there meanwhile. Nothing is published.' : 'You can then download it as one patch. Nothing is applied to your project, merged or published.'}`, ok: 'Accept' })) return;
        await call('/api/orch/dev-accept', { id, tree: diff.tree });
        accepted = true;
        let done = 'Accepted. The download is under “Accepted results” in the task panel.';
        if (d.placeable) {
          await self.load();
          try { await call('/api/orch/dev-place', { id, n: d.results.at(-1).n }); done = 'Accepted. It is in the project folder now.'; } catch (e) { await self.load(); paint(); throw new Error(`Accepted, but not put into the folder: ${e.message}`); }
        }
        if (view === self) say(done);
        if (view === self && innerWidth <= 1100) panel(true);
      } else if (w === 'place') {
        await call('/api/orch/dev-place', { id, n: d.results.at(-1).n });
        say('It is in the project folder now.');
      } else if (w === 'end') {
        if (!await ask({ title: 'End this development?', text: `“${d.title}”: what is running stops, and its copy is deleted. What you have accepted can still be downloaded; anything else is lost. This can’t be undone.`, ok: 'End it', danger: true })) return;
        await call('/api/orch/dev-end', { id });
      } else await call(`/api/orch/dev-${w}`, { id });
      await self.load();
      paint();
    },
  };
  return self;
};

// A button that has just appeared or moved may not be the one you were aiming at (as on the Overview).
let movedAt = 0;
let spots = '';
let pressed = null;
const which = (b) => `${b.dataset.id} ${b.dataset.n}`;
function watchPlaces() {
  const now = [...document.querySelectorAll('.ch-ask button.answer')].map((b) => { const r = b.getBoundingClientRect(); return `${which(b)} ${Math.round(r.top / 4)} ${Math.round(r.height / 4)}`; }).join('\n');
  if (now !== spots) movedAt = performance.now();
  spots = now;
}
setInterval(watchPlaces, 200);
document.addEventListener('pointerdown', (e) => { const b = e.target.closest?.('.ch-ask button.answer'); pressed = b ? which(b) : null; });
document.addEventListener('pointercancel', () => { pressed = null; }); // it became a scroll

// -- an agent in tmux: its conversation from the History, live state from the status monitor
const EDIT = /^(Edited|Wrote) /;
// The activity timer of a session, or for a chat that is about to start (session null)
async function timerFor(session, save, set = null) {
  const now = session ? await call(`/api/nudge?s=${enc(session)}`) : { ...await call('/api/nudge?s=new'), ...set };
  CoordDash.timerSheet(el, { now, name: session ? org.title(`agent:${session}`, mine.find((c) => c.session === session)?.title || session) : 'the agent', save });
}
const TIMER = { done: 'Activity timer: stopped, the agent says everything is done.', failed: 'Activity timer: stopped after a problem. Look at the agent, then switch it on again.' };
const timerText = (t) => TIMER[t.state] || (t.state === 'limit' ? `Activity timer: stopped after ${plural(t.max, 'message')}. It goes on when you write something.` : `Activity timer: writes to it after ${t.minutes} min without activity${t.sent ? `, ${t.sent}${t.max ? ` of ${t.max}` : ''} sent` : ''}.`);
views.agent = (name) => {
  const items = new Map();
  let more = false;
  let first = true;
  let on = true;
  let queue = [];
  let sent = []; // { text, at }: on the way, until it shows up in the conversation
  let answering = false; // an answer is on its way
  const all = () => [...items.values()].sort((a, b) => a.time - b.time || a.id - b.id);
  const card = () => status.cards.find((c) => c.name === name);
  const own = () => mine.find((c) => c.session === name); // started from this page
  const who = () => own()?.provider || card()?.provider || 'agent';
  function steps(group) {
    const n = (k) => group.filter((x) => (Array.isArray(k) ? k.includes(x.kind) : x.kind === k)).length;
    const bad = group.filter((x) => x.status === 'failed').length;
    const say2 = [n('edit') && plural(n('edit'), 'change'), n('command') && plural(n('command'), 'command'), n('test') && plural(n('test'), 'test run'), n('agent') && plural(n('agent'), 'sub-agent'), n('commit') && plural(n('commit'), 'commit')].filter(Boolean).join(', ');
    return fold(`g${group[0].id}`, [el('span', { textContent: say2 }), bad ? el('span', { className: 'chip r-failed', textContent: `${bad} failed` }) : null],
      el('ul', { className: 'ch-steps' }, ...group.map((x) => el('li', { className: x.status === 'failed' ? 'bad' : '' }, el('span', { className: 'muted', textContent: `${time(x.time)} ` }), x.kind === 'edit' ? x.title : x.title, x.status && !['ok', 'running'].includes(x.status) ? el('span', { className: 'chip', textContent: x.status }) : null,
        x.detail && !EDIT.test(x.title) && x.kind !== 'commit' ? el('code', { textContent: x.detail.slice(0, 600) }) : null))));
  }
  function thread() {
    const rows = [];
    let group = null;
    for (const x of all()) {
      if (['prompt', 'reply', 'error'].includes(x.kind)) {
        group = null;
        const text = x.detail || x.title;
        rows.push({ t: x.time, node: x.kind === 'error' ? el('p', { className: 'notice bad', data: { key: `e${x.id}` } }, text) : bubble(`e${x.id}`, x.kind === 'prompt' ? 'user' : who(), text, { name: own()?.told?.assistant || BY[who()] || name, own: own()?.told?.id, t: x.time, acts: x.kind === 'prompt' ? [['reuse', 'Use again', `e${x.id}`]] : [['quote', 'Quote', `e${x.id}`]] }) });
      } else if (prefs.ui.steps === 'hidden') continue;
      else if (group) group.list.push(x);
      else { group = { t: x.time, list: [x] }; rows.push(group); }
    }
    return withDays(rows.map((r) => (r.list ? { t: r.t, node: steps(r.list) } : r)));
  }
  function answers(c) {
    const a = c.answers;
    if (!a) {
      const p = c.permission;
      const text = p ? [...(p.context || []), p.question, ...(p.options || [])].filter(Boolean).join('\n') : c.question || c.error || '';
      // a question that is already the last reply is not shown twice
      if (!text || (!p && all().at(-1)?.detail?.includes(text.trim()))) return [];
      return [el('div', { className: 'ch-ask', data: { key: 'ask' } }, el('pre', { className: 'detail full', textContent: text }), p ? el('p', { className: 'help' }, 'To answer, ', el('a', { href: `/?focus=${enc(name)}`, textContent: 'open the terminal' }), '.') : null)];
    }
    const direct = a.complete ? a.options.filter((o) => o.direct) : [];
    return [el('div', { className: 'ch-ask', data: { key: `ask-${a.id}` } }, el('pre', { className: 'detail full', textContent: a.text }),
      el('div', { className: 'answers' }, ...direct.map((o) => el('button', { type: 'button', className: 'answer', textContent: `${o.n}. ${o.label}`, disabled: answering || !!readOnly(name), data: { do: 'answer', n: o.n, id: a.id } }))),
      !a.complete || direct.length < a.options.length ? el('p', { className: 'help' }, `${a.complete ? 'The other choices need the terminal' : a.problem}: `, el('a', { href: `/?focus=${enc(name)}`, textContent: 'open it' }), '.') : null)];
  }
  function paint() {
    if (view !== self) return;
    if (first) return; // still loading
    const c = card();
    const m = own();
    const first1 = starting.get(name);
    const here1 = c && c.state !== 'missing';
    if (first1 && (all().some((x) => x.kind === 'prompt') || Date.now() - first1.at > 120e3)) starting.delete(name);
    const opening = !here1 && (m?.running || (first1 && Date.now() - first1.at < 20e3));
    const timer = status.timers?.[name];
    top({ title: org.title(`agent:${name}`, m?.title || name), sub: m ? [m.told?.assistant || '', BY[m.provider], m.modelLabel && m.model !== 'default' ? m.modelLabel : '', m.place].filter(Boolean).join(' · ') : '', cls: here1 ? c.state : opening ? 'working' : 'over', chip: here1 ? c.label : opening ? 'Starting' : m ? 'Ended' : 'not running',
      acts: [c?.tasks?.length ? btn('tasks', 'Tasks', 'only-narrow') : null, here1 || opening ? el('a', { className: 'btn', href: `/?focus=${enc(name)}`, textContent: 'Terminal' }) : null, here1 && MODES[who()] ? btn('timer', timer ? `⏱ ${timer.minutes} min` : '⏱', timer?.state === 'waiting' ? 'on' : '', { title: 'Activity timer: wakes the agent when it has gone idle', ariaLabel: `Activity timer: ${timer ? timerText(timer) : 'off'}` }) : null, moreBtn(name)].filter(Boolean) });
    const list = all();
    sent = sent.filter((s) => Date.now() - s.at < 90e3 && !list.some((x) => x.kind === 'prompt' && x.time > s.at - 5000 && (x.detail || x.title).trim() === s.text.trim()));
    const msgs = thread();
    const toldNow = m?.told && [...(m.told.instructions || []), ...(m.told.knowledge || [])];
    if (!more && toldNow?.length) msgs.unshift(el('p', { className: 'mnote', data: { key: 'told' }, textContent: `Told at the start: ${toldNow.join(' · ')}` }));
    if (more) msgs.unshift(el('p', { className: 'mnote', data: { key: 'more' } }, btn('earlier', 'Show earlier messages')));
    if (!on) msgs.unshift(el('p', { className: 'notice', textContent: 'The History is not available, so earlier messages can’t be shown.' }));
    else if (!list.length && !first1) msgs.push(el('p', { className: 'mnote', data: { key: 'none' }, textContent: 'Nothing recorded from this agent yet.' }));
    const extra = [...starting.has(name) ? [bubble('first', 'user', first1.text, { cls: here1 ? '' : 'pending' })] : [], ...sent.map((s) => bubble(`s${s.at}`, 'user', s.text, { cls: 'pending' })),
      ...queue.map((q) => el('div', { className: 'msg mine pending', data: { key: `q${q.id}` } }, el('div', { className: 'mbody' }, el('div', { className: 'mtext', textContent: q.text })), el('div', { className: 'mfoot' }, `${q.status === 'waiting' ? 'Sent when idle' : 'Not sent'} · `, el('button', { type: 'button', className: 'linkbtn', textContent: 'Cancel', data: { do: 'unqueue', id: q.id } })))) ];
    if (opening) extra.push(el('p', { className: 'ch-busy', data: { key: 'busy' } }, el('span', { className: 'spin' }), `${BY[m?.provider] || 'It'} is starting…`));
    else if (m && !here1) extra.push(el('div', { className: 'ch-ask over', data: { key: 'over' } }, el('p', { textContent: 'This chat has ended. Everything said is kept.' }), el('div', { className: 'row' }, btn('continue-chat', 'Continue', 'primary', { disabled: !!readOnly(name) }), btn('forget-chat', 'Remove from this list'))));
    else if (m && c.state === 'no-claude') extra.push(el('div', { className: 'ch-ask over', data: { key: 'over' } }, el('p', { textContent: `${BY[m.provider]} has quit. Everything said is kept.` }), el('div', { className: 'row' }, btn('continue-chat', 'Continue', 'primary', { disabled: !!readOnly(name) }))));
    if (m?.asksTrust) extra.push(el('div', { className: 'ch-ask', data: { key: 'trust' } }, el('p', { textContent: `Claude Code asks once per folder: do you trust the files in “${m.place}”? It can then read, change and run them, within your usual permissions.` }), el('div', { className: 'row' }, btn('trust-chat', 'I trust this folder', 'primary', { disabled: !!readOnly(name) }), el('a', { className: 'btn', href: `/?focus=${enc(name)}`, textContent: 'Terminal' }))));
    else if (c?.state === 'menu') extra.push(el('p', { className: 'notice', data: { key: 'menu' } }, 'It shows a menu and waits for a choice. ', el('a', { href: `/?focus=${enc(name)}`, textContent: 'Open the terminal' }), '.'));
    if (c?.state === 'working') {
      const doing = c.tasks?.find((t) => t.status === 'in_progress');
      extra.push(el('p', { className: 'ch-busy', data: { key: 'busy' } }, el('span', { className: 'spin' }), `${BY[who()] || name} is working for ${span(Date.now() - c.since)}${doing ? `: ${doing.doing}` : ''}`));
    }
    if (c && ['permission', 'question', 'error'].includes(c.state)) extra.push(...answers(c));
    if (timer && here1) extra.push(el('p', { className: 'mnote', data: { key: 'timer' } }, el('span', { textContent: timerText(timer) }), ' ', btn('timer', 'Change', 'linkbtn')));
    draw(msgs, extra);
    watchPlaces();
    $('ch-panel').hidden = !c?.tasks?.length;
    if (c?.tasks?.length) {
      const mark = { completed: ['✓', 'done'], in_progress: ['▶', 'doing'], pending: ['○', 'todo'] };
      morphChildren($('ch-panel'), [el('div', { className: 'row' }, el('h2', { textContent: `Tasks: ${c.tasks.filter((t) => t.status === 'completed').length} of ${c.tasks.length} done` }), el('span', { className: 'spacer' }), btn('close-panel', '✕', 'only-narrow', { ariaLabel: 'Close' })),
        el('ul', { className: 'ch-tasks' }, ...c.tasks.map((t) => el('li', { className: `t-${mark[t.status][1]}` }, el('span', { className: 'tmark', textContent: mark[t.status][0] }), el('span', { textContent: t.text }))))]);
    }
    const dialog = !!c?.answers || !!c?.permission;
    composer({
      hint: `Message to ${m ? m.told?.assistant || BY[m.provider] : name}`, off: opening ? 'Starting…' : !here1 ? 'This chat is not running' : c.state === 'menu' ? 'Answer the question first' : c.state === 'no-claude' && m ? 'The program has quit' : readOnly(name) ? 'Read-only: input is switched off' : dialog ? 'Answer the question above first' : '',
      later: c?.state === 'working',
    });
  }
  // The newest page: when it doesn't reach back to what is already here (the page was asleep), what is
  // older goes, so that no hole is left; "Show earlier" brings it back.
  const newest = (j) => {
    if (first) more = j.more;
    else if (j.more && items.size && !j.items.some((x) => items.has(x.id))) { items.clear(); more = true; }
    take(j);
  };
  const take = (j) => { on = j.on; for (const x of j.items) items.set(x.id, x); };
  const self = {
    async load() {
      const [j, q] = await Promise.all([call(`/api/talk?s=${enc(name)}`), call(`/api/queue?s=${enc(name)}`).catch(() => ({ items: [] }))]);
      newest(j);
      first = false;
      queue = q.items.filter((x) => ['waiting', 'held', 'failed'].includes(x.status));
    },
    draw: paint,
    async send(text) {
      try { await call('/api/send', { s: name, text, enter: true }); } catch (e) {
        if (e.code && e.code !== 'typed') e.message += ' Nothing was sent: use the terminal (button at the top).';
        throw e;
      }
      sent.push({ text, at: Date.now() });
      if (view === self) atEnd = true;
      paint();
    },
    async later(text) { await call('/api/queue', { s: name, text }); self.load().then(paint, () => {}); },
    async act(w, b) {
      if (w === 'tasks') panel(true);
      else if (w === 'close-panel') panel(false);
      else if (w === 'timer') await timerFor(name, async (v) => { await call('/api/nudge', { s: name, changes: v }); await poll(); });
      else if (w.endsWith('-chat')) {
        const m = own();
        const what = { 'continue-chat': 'resume', 'trust-chat': 'trust' }[w];
        if (w === 'forget-chat') { await forgetChat(m); return; }
        b.disabled = true;
        try { await call(`/api/started/${what}`, { id: m.id }); } finally { b.disabled = false; }
        await poll();
      } else if (w === 'unqueue') { await call('/api/queue/cancel', { id: b.dataset.id }); await self.load(); paint(); }
      else if (w === 'earlier') {
        const f = all()[0];
        const j = await call(`/api/talk?s=${enc(name)}&before=${f.time}-${f.id}`);
        if (view !== self || all()[0]?.id !== f.id) return;
        const low = scroller.scrollHeight - scroller.scrollTop;
        take(j);
        more = j.more;
        atEnd = false;
        paint();
        scroller.scrollTop = scroller.scrollHeight - low;
      } else if (w === 'answer') {
        const c = card();
        const n = Number(b.dataset.n);
        const o = c?.answers?.id === b.dataset.id && c.answers.options.find((x) => x.n === n);
        if (answering) return;
        watchPlaces();
        const other = pressed !== null && pressed !== which(b);
        pressed = null;
        if (!o || other || performance.now() - movedAt < 800) throw new Error('The question changed just as you tapped, so nothing was sent. Please look again.');
        if (o.lasting && !await ask({ title: `Send “${o.label}”?`, text: `This may allow more than this one step. It goes to ${name}.`, ok: 'Send' })) return;
        if (answering) return;
        answering = true;
        paint();
        try {
          await call('/api/answer', { s: name, id: c.answers.id, n });
          if (view === self) say(`Answered: ${n}. ${o.label}`);
        } finally { answering = false; paint(); }
        await poll();
      }
    },
    files: (list) => attach(self, list, `s=${enc(name)}`),
    plus() {
      const c = card();
      const p = who();
      return {
        key: `s:${name}:${p}`, provider: BY[p] ? p : null, query: `s=${enc(name)}`,
        timer: MODES[p] ? { label: status.timers?.[name] ? `after ${status.timers[name].minutes} min` : 'Off', open: () => timerFor(name, async (v) => { await call('/api/nudge', { s: name, changes: v }); await poll(); }) } : null,
        texts: true,
        dirs: p === 'claude' ? { list: [], add: (x) => insert(`/add-dir ${x.folder}`, { alone: true }) } : p === 'codex' ? { list: [], add: (x) => insert(`Also look at the folder ${x.folder}\n`) } : null,
        mode: p === 'claude' ? { list: MODES.claude.slice(1), value: c?.mode || '', set: async (v) => {
          say('Switching the permission mode…');
          try { await call('/api/mode', { s: name, mode: v }); await poll(); if (view === self) say(`Permission mode: ${MODES.claude.find((m) => m.value === v).label}.`); } catch (e) { if (view === self) say(e.message, true); }
        } } : null,
        efforts: p === 'claude' ? ['low', 'medium', 'high', 'xhigh', 'max'].map((e) => ({ label: effortName(e), pick: () => insert(`/effort ${e}`, { alone: true }) })) : null,
      };
    },
  };
  return self;
};

// -- a chat with a model on this machine
let stream = null; // the answer being written: { id, from, text, question, abort, model }
const waits = () => el('p', { className: 'ch-busy', data: { key: 'busy' } }, el('span', { className: 'spin' }), 'The model reads… (the first answer takes longer while it is loaded)');
// more: { use, own } for a new chat, { again } for another answer, { from } to replace a message and what came after
async function streamChat(from, id, model, text, context = null, more = {}) {
  if (stream) throw new Error('An answer is being written. Stop it first.');
  const s = stream = { id, from, text: '', question: text, abort: new AbortController(), model, more };
  let frame = 0;
  const redraw = () => { frame ||= requestAnimationFrame(() => { frame = 0; if (at.kind === 'chat' && at.id === s.id) view.draw(); }); };
  view.draw();
  try {
    const r = await call('/api/chats/send', { id, model, text, context, ...more }, { stream: true, signal: s.abort.signal });
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = '';
    let over = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (rest + value).split('\n');
      rest = lines.pop();
      for (const l of lines) {
        const e = JSON.parse(l);
        if (e.type === 'chat') {
          s.id = e.chat.id;
          s.kept = true; // the question is stored: it is not given back
          if (!id && view === from) { // what you have gone on writing comes along
            drafts.set(`chat:${s.id}`, box.value);
            box.value = '';
            drafts.set('new:', '');
            history.replaceState(null, '', `/chat?chat=${s.id}`);
            open();
          }
        } else if (e.type === 'text') s.text += e.text;
        else if (e.type === 'done') over = true;
        else if (e.type === 'error') throw new Error(e.error);
      }
      redraw();
    }
    if (!over) throw new Error('The answer broke off.');
    if (!id) for (const ms of [3000, 15000]) setTimeout(() => loadChats().then(async () => { const v = view; if (at.kind === 'chat' && at.id === s.id && !stream) { await v.load(); if (view === v) v.draw(); } drawList(); }).catch(() => {}), ms); // the model has given it a title
  } catch (e) {
    if (e.name !== 'AbortError') throw Object.assign(e, { kept: s.kept, chat: s.id });
  } finally {
    stream = null;
    if (view === from && at.kind === 'new') view.draw();
    const v = view;
    for (let i = 0; i < 10 && view === v && at.kind === 'chat' && at.id === s.id && !stream; i++) {
      await v.load().catch(() => {});
      if (view === v) v.draw();
      if (v.slow) break;
      await new Promise((ok) => { setTimeout(ok, 200); }); // after Stop the server still saves what was written
    }
    loadChats();
    if (s.text) announce(chats.find((c) => c.id === s.id)?.title || 'Private chat', s.text);
  }
}
views.chat = (id) => {
  let chat = null;
  let model = null;
  let context = null;
  let editing = null; // the message that is being written anew
  const shown = new Map(); // message → which of its answers
  const live = () => (stream?.id === id ? stream : null);
  const modelNow = () => model || (models && !models.models.some((m) => m.id === chat.model) ? models.model || models.models[0]?.id : null) || chat.model;
  const ownNow = () => lib.assistants.find((x) => x.id === chat.use?.assistant) || null;
  // Another model from now on. One of your own also brings its background, values and context.
  async function change(v) {
    const a = by(v) === 'own' ? lib.assistants.find((x) => x.id === of(v)) : null;
    if (a || chat.use?.assistant) {
      await call('/api/chats/use', { id, use: a ? { ...NO_USE, assistant: a.id } : { ...NO_USE, ...chat.use, assistant: '', instructions: [], knowledge: [] } });
      await call('/api/chats/controls', { id, own: a?.values || {} });
    }
    model = a ? of(a.model) : of(v);
    context = a?.context || null;
    await self.load();
    self.draw();
  }
  let busy = true;
  const room = () => models?.models.find((m) => m.id === (model || chat.model))?.context || null;
  const roomNow = () => Math.min(context || chat.context || usualContext(models?.models.find((m) => m.id === (model || chat.model))), room() || Infinity);
  const self = {
    plus: () => ({ key: 'plain', provider: null, query: '', dirs: null, mode: null, use: { value: { ...NO_USE, ...chat?.use }, toggle: async (kind, x) => { try { await call('/api/chats/use', { id, use: toggleUse({ ...NO_USE, ...chat.use }, kind, x) }); await self.load(); self.draw(); } catch (e) { say(e.message, true); } } }, values: models?.values ? () => self.act('values') : null }),
    files: (list) => attachText(self, list),
    get slow() { return !busy; }, // read again only while an answer is being written elsewhere, or saved after Stop
    async load() { if (!live() || !chat) ({ chat, busy } = await call(`/api/chats/one?id=${enc(id)}`)); },
    draw() {
      if (view !== self || !chat) return;
      const s = live();
      top({ title: chat.title, sub: [chat.told?.assistant, ...(chat.told?.instructions || []), ...(chat.told?.knowledge || [])].filter(Boolean).join(' · '), chip: '', acts: [models?.values ? btn('values', Object.keys(chat.own || {}).length ? 'Values •' : 'Values', '', { title: 'Instructions, temperature and more, for this chat only' }) : null, moreBtn(chat.title)].filter(Boolean) });
      const said = s?.more.from !== undefined ? chat.messages.slice(0, s.more.from) : s?.more.again && chat.messages.at(-1)?.role !== 'user' ? chat.messages.slice(0, -1) : chat.messages;
      const rows = said.map((m0, i) => {
        const all = [...(m0.versions || []), m0];
        const n = Math.min(shown.get(i) ?? all.length - 1, all.length - 1);
        const m = all[n];
        const acts = s ? [] : m0.role === 'user' ? [['edit', 'Edit', i]] : [...all.length > 1 ? [['older', `‹ ${n + 1} of ${all.length} ›`, i, true]] : [], ...i === said.length - 1 ? [...m0.cut ? [['goon', 'Go on', i, true]] : [], ['another', 'Another answer', i]] : [], ['quote', 'Quote', `c${i}`], ['branch', 'Continue in a copy', i]];
        const extra = [m.cut ? el('p', { className: 'muted small', textContent: '(not complete)' }) : null, m.sources?.length ? fold(`src${i}-${n}`, `From ${plural(m.sources.length, 'document')}`, el('ul', { className: 'plainlist' }, ...m.sources.map((x) => el('li', { textContent: `${x.base}: ${x.file}` })))) : null].filter(Boolean);
        return { t: m0.time, node: bubble(`c${i}`, m0.role === 'user' ? 'user' : 'local', m.text, { name: m.model || '', own: m.by, t: m.time, plainText: true, extra, acts }) };
      });
      const extra = [];
      if (s) {
        if (!s.more.again && (said.at(-1)?.text !== s.question || said.at(-1)?.role !== 'user')) extra.push(bubble('live-q', 'user', s.question));
        extra.push(s.text ? bubble('live-a', 'local', s.text, { name: chat.told?.assistant || models?.models.find((m) => m.id === s.model)?.label || 'Local model', own: chat.told?.id, plainText: true })
          : waits());
      }
      draw(withDays(rows), extra);
      composer({ hint: 'Message to the local model', off: models && !models.models.length ? (models.problems?.[0] || 'No local model is available') : '', pick: [editing !== null ? chip('no-edit', 0, 'Editing: replaces the message and what came after') : null, modelBtn(`local:${modelNow()}`, ownNow()), contextPick('context', roomNow(), room())].filter(Boolean), stop: !!s });
    },
    set(n, v) { if (n === 'context') context = Number(v); self.draw(); },
    async send(text) {
      atEnd = jump = true;
      const from = editing;
      editing = null;
      try { await streamChat(self, id, modelNow(), text, roomNow(), from === null ? {} : { from }); } catch (e) { if (!e.kept) editing = from; throw e; }
      shown.clear();
    },
    async act(w, b) {
      const n = Number(b?.dataset.n);
      if (w === 'values') CoordDash.valuesSheet(el, { defs: models.values, own: chat.own || {}, save: async (own) => { await call('/api/chats/controls', { id, own }); await self.load(); self.draw(); } });
      else if (w === 'older') { const all = (chat.messages[n].versions?.length || 0) + 1; shown.set(n, ((shown.get(n) ?? all - 1) + 1) % all); self.draw(); }
      else if (w === 'edit') { editing = n; box.value = chat.messages[n].text; drafts.set(draftName(), box.value); grow(); self.draw(); box.focus(); }
      else if (w === 'no-edit') { editing = null; box.value = ''; drafts.set(draftName(), ''); grow(); self.draw(); }
      else if (w === 'another') { shown.clear(); atEnd = jump = true; await streamChat(self, id, modelNow(), '', roomNow(), { again: true }); }
      else if (w === 'pick-model') pickModel(b, ['local'], chat.use?.assistant ? `own:${chat.use.assistant}` : `local:${modelNow()}`, (v) => change(v).catch((e) => say(e.message, true)));
      else if (w === 'goon') { atEnd = jump = true; await streamChat(self, id, modelNow(), 'Go on exactly where you stopped.', roomNow(), {}); }
      else if (w === 'branch') { const { id: c } = await call('/api/chats/copy', { id, upTo: n + 1 }); await loadChats(); go(`/chat?chat=${c}`); }
    },
  };
  return self;
};

// ---- the message box
const box = $('ch-text');
function grow() { box.style.height = 'auto'; box.style.height = `${Math.min(box.scrollHeight + 2, innerHeight * 0.4)}px`; }
let toldAt = 0;
let toldTo = null;
// The activity timer of this agent waits while you write.
function writing() {
  if (at.kind !== 'agent' || !box.value.trim() || (toldTo === at.id && Date.now() - toldAt < 20e3)) return;
  toldTo = at.id; toldAt = Date.now();
  call('/api/nudge', { s: at.id, writing: true }).catch(() => {});
}
box.addEventListener('input', () => { grow(); writing(); drafts.set(draftName(), box.value); if (said) say(''); });
box.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  // on a phone Enter makes a new line, there is a button for sending
  if (e.metaKey || e.ctrlKey || (matchMedia('(pointer: fine)').matches && e.shiftKey === (prefs.chat.enter === 'newline'))) { e.preventDefault(); $('ch-form').requestSubmit(); }
});
const fillBox = () => { box.value = drafts.get(draftName()); grow(); };
const streaming = () => stream && (stream.from === view || (at.kind === 'chat' && stream.id === at.id));
const sending = new Set(); // names of drafts on their way
// The text stays in the box until it has arrived. Only a question to a local model leaves it at
// once, because its answer takes long; it comes back if it could not be stored.
async function submit(how) {
  if (prefs.chat.notify && window.Notification?.permission === 'default') Notification.requestPermission().catch(() => {});
  const text = box.value;
  const v = view;
  const from = draftName();
  if (!text.trim() || sending.has(from) || box.disabled) { box.focus(); return; }
  if (streaming()) { say('The answer is still being written. Your text stays here: send it afterwards, or press ■ first.'); return; }
  const quick = at.kind === 'chat' || (at.kind === 'new' && isPrivate());
  say('');
  if (quick) { box.value = ''; drafts.set(from, ''); grow(); } else { sending.add(from); box.readOnly = true; drafts.set(from, text); }
  let arrived = true;
  try { await v[how](text); } catch (e) {
    arrived = e.code === 'typed'; // it is in the agent's own input box
    if (quick && !e.kept) { // before what you have written since
      const now = view === v ? box.value : drafts.get(from);
      drafts.set(from, now.trim() ? `${text}\n${now}` : text);
      if (draftName() === from) fillBox();
    }
    if (view === v || (e.chat && at.kind === 'chat' && at.id === e.chat)) say(e.message, true);
  }
  if (quick) return;
  sending.delete(from);
  if (arrived && drafts.get(from) === text) drafts.set(from, '');
  if (draftName() === from) { box.readOnly = false; fillBox(); }
}
$('ch-plusmenu').addEventListener('pick', () => $('ch-file').click());
const plusMenu = CoordDash.plus({
  el, button: $('ch-plus'), menu: $('ch-plusmenu'), box, say, insert, library: () => lib, context: () => (box.disabled ? null : view?.plus?.() || null),
  // The last answers of other chats. What was said to the model on this machine stays with it.
  chats: () => {
    const mine1 = at.kind === 'chat' || (at.kind === 'new' && isPrivate());
    const last = (l, k) => l.filter((x) => x.kind === k).at(-1);
    return [
      ...status.cards.filter((c) => c.state !== 'missing' && !(at.kind === 'agent' && at.id === c.name)).map((c) => ({ title: mine.find((m) => m.session === c.name)?.title || c.name, sub: BY[c.provider] || '', read: async () => { const x = last((await call(`/api/talk?s=${enc(c.name)}`)).items, 'reply'); return x && (x.detail || x.title); } })),
      ...mine.filter((m) => !status.cards.some((c) => c.name === m.session && c.state !== 'missing')).map((m) => ({ title: m.title, sub: `${BY[m.provider]}, ended`, read: async () => { const x = last((await call(`/api/talk?s=${enc(m.session)}`)).items, 'reply'); return x && (x.detail || x.title); } })),
      ...mine1 ? chats.filter((c) => !(at.kind === 'chat' && at.id === c.id)).map((c) => ({ title: c.title, sub: 'Private', read: async () => (await call(`/api/chats/one?id=${enc(c.id)}`)).chat.messages.findLast((m) => m.role !== 'user')?.text })) : [],
    ];
  },
});
$('ch-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.submitter && view?.busy?.()) { view.act('stop').catch((x) => say(x.message, true)); return; }
  if (e.submitter && streaming()) { stream.abort.abort(); return; } // the button says Stop; Enter never stops
  submit('send');
});
$('ch-later').addEventListener('click', () => submit('later'));
$('ch-pick').addEventListener('change', (e) => { if (e.target.dataset.set) view.set?.(e.target.dataset.set, e.target.value, e.target); });
for (const id of ['ch-msgs', 'ch-under']) $(id).addEventListener('change', (e) => { if (e.target.dataset.set) view.set?.(e.target.dataset.set, e.target.value, e.target); });
$('ch-file').addEventListener('change', async (e) => {
  const v = view;
  const tell = (...x) => { if (view === v) say(...x); };
  try { say('Adding…'); await v.files?.([...e.target.files]); tell('Added. Write what you want to know, then send it.'); } catch (err) { tell(`Not added: ${err.message}`, true); }
  e.target.value = '';
});
$('ch').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-do]');
  if (!b || b.disabled) return;
  const v = view;
  const w = b.dataset.do;
  if (w === 'more') { org.open(keyOf(at), b.dataset.title, b); return; }
  if (w === 'quote') { insert(`${texts.get(b.dataset.n).slice(0, 6000).split('\n').map((l) => `> ${l}`).join('\n')}\n\n`); return; }
  if (w === 'reuse') { insert(texts.get(b.dataset.n)); return; }
  try { await v.act(w, b); } catch (err) { if (view === v) say(err.message, true); }
});

// ---- opening and refreshing
async function loadChats() { if (!may('chat')) return; try { const j = await call('/api/chats'); tz ||= j.timeZone; ({ chats } = j); drawList(); } catch { /* the bar at the top says so */ } }
async function loadModels() { if (!may('chat')) { models = { models: [], problems: [] }; return; } try { models = await call('/api/chats/models'); } catch (e) { models = { models: [], problems: [e.message] }; } }
async function lists() {
  const [s, o, m] = await Promise.all([call('/api/status'), may('develop') ? call('/api/orch') : { enabled: false }, may('see') || may('start') || may('develop') ? call('/api/started').catch(() => ({ sessions: [], places: [], canCreate: false })) : { sessions: [], places: [], canCreate: false }]);
  mine = m.sessions;
  places = m.places;
  canCreate = m.canCreate;
  news(s);
  status = s;
  if (s.prefs) prefs = s.prefs;
  document.body.dataset.times = String(prefs.ui.times);
  tz = s.timeZone;
  info = o;
  devs = o.enabled ? (await call('/api/orch/devs')).devs : null;
}
// An answer is ready: a sound, a notification of the browser (Settings, Chat)
let audio = null;
function announce(title, text) {
  if (prefs.chat.sound) {
    try {
      audio ||= new AudioContext();
      for (const [f, t] of [[660, 0], [880, 0.12]]) { const o = audio.createOscillator(); const g = audio.createGain(); o.frequency.value = f; g.gain.setValueAtTime(0.0001, audio.currentTime + t); g.gain.exponentialRampToValueAtTime(0.12, audio.currentTime + t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + t + 0.25); o.connect(g).connect(audio.destination); o.start(audio.currentTime + t); o.stop(audio.currentTime + t + 0.3); }
    } catch { /* no sound here */ }
  }
  if (prefs.chat.notify && document.hidden && window.Notification?.permission === 'granted') { try { new Notification(title, { body: String(text).slice(0, 200), icon: '/icon-192.png' }); } catch { /* only from a service worker on some phones */ } }
}
function news(next) {
  for (const c of next.cards) {
    const old = status.cards.find((x) => x.name === c.name);
    if (old?.state === 'working' && ['idle', 'question', 'permission', 'error'].includes(c.state)) announce(org.title(`agent:${c.name}`, mine.find((m) => m.session === c.name)?.title || c.name), c.label);
  }
}
let polling = null;
async function poll() {
  if (polling) return polling;
  polling = (async () => {
    const v = view;
    try {
      await Promise.all([lists(), v.slow ? null : v.load()]);
      if (view === v) v.draw();
      drawList();
    } catch (e) { if (view === v && e.message !== 'login required' && !/reach/.test(e.message)) say(e.message, true); }
  })().finally(() => { polling = null; });
  return polling;
}
async function open() {
  org.close();
  for (const d of document.querySelectorAll('dialog.mid')) d.close();
  if ($('ch-dlg').open) $('ch-dlg').close(''); // it asked about the conversation you have left
  at = here();
  const n = ++serial;
  side(false);
  panel(false);
  $('ch-panel').hidden = true;
  document.body.classList.remove('talking');
  for (const id of ['ch-panel', 'ch-msgs', 'ch-extra', 'ch-under']) $(id).replaceChildren();
  drawn.clear();
  texts.clear();
  document.body.dataset.kind = at.kind;
  say('');
  atEnd = at.kind !== 'new';
  jump = true;
  view = views[at.kind](at.id);
  const v = view;
  top({ title: at.kind === 'agent' ? at.id : at.kind === 'new' ? '' : '…' });
  composer({ hint: '', off: 'Loading…' });
  picker.close();
  $('ch-work').hidden = at.kind !== 'work';
  view.draw();
  fillBox();
  box.readOnly = sending.has(draftName());
  drawList();
  try { await v.load(); } catch (e) {
    if (n !== serial) return;
    if ([400, 404].includes(e.status)) {
      top({ title: 'Not found' });
      draw([el('p', { className: 'notice bad' }, e.message)]);
      composer({ hint: '', off: 'Choose a conversation on the left' });
      view = { dead: true, slow: true, load: async () => {}, draw() {}, act() {} };
    } else say(`This could not be loaded, coord-dash tries again: ${e.message}`, true); // by the next refresh
    return;
  }
  if (n !== serial) return;
  v.draw();
  if (at.kind !== 'work' && matchMedia('(pointer: fine)').matches) box.focus();
}
(async () => {
  try { await Promise.all([lists(), loadChats(), loadLibrary(), org.load().catch(() => {})]); } catch { CoordDash.startFailed(); return; }
  const later = at.kind === 'new' ? null : loadModels(); // a new chat asks for them itself
  await open();
  await later;
  view.draw();
  setInterval(() => { if (!document.hidden) poll(); }, 3000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { poll(); org.load().then(drawList, () => {}); } });
})();

// ---- keys (listed on the Settings page)
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]') || e.isComposing) return;
  const k = e.key.toLowerCase();
  const mod = e.metaKey || e.ctrlKey;
  const press = (sel, key = '') => { const b = [...$('ch-msgs').querySelectorAll(sel)].at(-1); if (b) b.click(); return key || !!b; };
  const does = !mod && e.shiftKey && k === 'escape' ? () => box.focus()
    : mod && e.shiftKey && k === 'o' ? () => go('/chat')
      : mod && !e.shiftKey && k === 'k' ? () => { if (innerWidth <= 760) side(true); else document.body.classList.remove('side-off'); $('ch-find').focus(); $('ch-find').select(); }
        : mod && e.shiftKey && e.code === 'Semicolon' ? () => press('.theirs [data-copy]')
          : mod && e.shiftKey && k === 'e' && !['new', 'work', 'setup'].includes(at.kind) ? () => org.rename(keyOf(at), $('ch-title').textContent).catch((x) => say(x.message, true))
            : mod && !e.shiftKey && k === '.' ? () => hide()
              : mod && !e.shiftKey && k === ',' ? () => { location.href = '/settings'; } : null;
  if (does) { e.preventDefault(); does(); }
});
const hide = () => { if (innerWidth <= 760) side(!document.body.classList.contains('side-open')); else document.body.classList.toggle('side-off'); };
})();
