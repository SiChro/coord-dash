// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Settings page: drawn from the list of settings the server sends (labels, explanations,
// limits, current and default values). The server checks every value again when saving.
// The sections on the left show the groups of settings that belong to them (section in
// src/settings.js) and the parts of this page with the same data-sec. All fields are always
// there: the search looks through all of them, and one Save button saves whatever was changed.
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return e;
};
const EVENTS = [['needsYou', 'Needs you'], ['error', 'Error'], ['finished', 'Finished']];

const SECTIONS = [
  ['You', [['appearance', 'Appearance', 'M8 1.5a6.5 6.5 0 1 0 0 13c1 0 1.3-.7 1-1.4-.5-1 .2-2 1.3-2h1.7c1.5 0 2.5-1 2.5-2.6 0-3.900-2.900-7-6.500-7zM5 7h.01M8 4.500h.01M11 7h.01'], ['chat', 'Chat', 'M2 3h12v8H7l-3 3v-3H2z'], ['personal', 'About you', 'M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM2.500 14c.5-3 2.800-4 5.500-4s5 1 5.500 4'], ['keys', 'Keyboard', 'M1.500 4h13v8h-13zM4 6.500h.01M6.500 6.500h.01M9 6.500h.01M11.500 6.500h.01M5 9.500h6'], ['notifications', 'Notifications', 'M4 11V7a4 4 0 0 1 8 0v4l1 1H3zM7 14h2']]],
  ['AI', [['workspace', 'Models, knowledge, prompts', 'M2.500 2.500h4.500v4.500h-4.500zM9 2.500h4.500v4.500h-4.500zM2.500 9h4.500v4.500h-4.500zM9 9h4.500v4.500h-4.500z'], ['helper', 'Setup assistant', 'M8 1.500l1.700 4.800 4.800 1.700-4.800 1.700L8 14.500l-1.700-4.800L1.500 8l4.800-1.700z'], ['local', 'Local models', 'M4 4h8v8H4zM6 1.500V4M10 1.500V4M6 12v2.500M10 12v2.500M1.500 6H4M1.500 10H4M12 6h2.500M12 10h2.500'], ['connections', 'Connections', 'M6 10L10 6M7 4l1.500-1.500a3 3 0 0 1 4.500 4.500L11.500 8.500M9 12l-1.500 1.500A3 3 0 0 1 3 9l1.500-1.500'], ['dev', 'Developments', 'M5 4L1.500 8 5 12M11 4l3.500 4-3.500 4M9 3L7 13'], ['nudge', 'Activity timer', 'M8 14.500a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM8 5v3.500l2 1.500M6.500 1h3']]],
  ['Data', [['chats', 'Conversations', 'M2 3h12v3H2zM3 6v7h10V6M6.500 9h3'], ['data', 'Storage', 'M8 6c3.300 0 6-.9 6-2s-2.700-2-6-2-6 .9-6 2 2.700 2 6 2zM2 4v8c0 1.100 2.700 2 6 2s6-.9 6-2V4M2 8c0 1.100 2.700 2 6 2s6-.9 6-2'], ['backup', 'Export and import', 'M5 6L8 3l3 3M8 3v7M2.500 10v3.500h11V10'], ['files', 'Files', 'M2 4h4l1.500 2H14v7H2z'], ['ask', 'Ask the history', 'M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM11 11l3.500 3.500']]],
  ['This machine', [['general', 'General', 'M2 4h7M12 4h2M2 8h2M7 8h7M2 12h6M11 12h3M10.500 2.500v3M5.500 6.500v3M9.500 10.500v3'], ['controls', 'Controls', 'M4 7V5a4 4 0 0 1 8 0v2M3 7h10v7H3z'], ['health', 'Server health', 'M1.500 8H5l2-5 3 10 1.500-5h3'], ['reports', 'Status reports', 'M4 14V2.500h8L10 5.500l2 3H4'], ['actions', 'Recent actions', 'M2 4h12M2 8h12M2 12h8'], ['accounts', 'Accounts', 'M6 7.500a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5zM1.500 13.500c0-2.500 2-4 4.500-4s4.500 1.500 4.500 4M11 3a2.300 2.300 0 0 1 0 4.500M12 9.700c1.600.5 2.500 1.800 2.500 3.800'], ['security', 'Security', 'M8 1.500l5.500 2v4c0 3.500-2.300 6-5.500 7-3.200-1-5.500-3.500-5.500-7v-4z'], ['about', 'About', 'M8 14.500a6.500 6.500 0 1 0 0-13 6.500 6.500 0 0 0 0 13zM8 7.500V11M8 5h.01']]],
];
// Only what this person may use (the server decides again). Parts of the page that are not theirs go.
const { me, may } = CoordDash;
const MINE = { appearance: true, personal: may('chat') || may('start'), chat: may('chat') || may('start') || may('see'), keys: may('chat') || may('start'), workspace: may('chat') || may('start'), chats: true, backup: may('chat'), security: true, helper: me.owner, files: me.owner, notifications: me.owner, reports: me.owner, accounts: me.owner, actions: me.owner };
for (const s of SECTIONS) s[1] = s[1].filter(([id]) => MINE[id] ?? may('settings'));
const NAMES = Object.fromEntries(SECTIONS.flatMap(([, l]) => l.map(([id, t]) => [id, t])));
const KEYS = [['New chat', 'Ctrl Shift O'], ['Search the conversations', 'Ctrl K'], ['Commands, or your prompts', '/ at the beginning of a message'], ['Send', 'Enter, or Ctrl Enter'], ['New line', 'Shift Enter'], ['Go to the message box', 'Shift Esc'], ['Copy the last answer', 'Ctrl Shift ;'], ['Show or hide the list', 'Ctrl .'], ['Rename the chat', 'Ctrl Shift E'], ['Settings', 'Ctrl ,'], ['Close a menu or window', 'Esc']];

let data = null; // last answer of GET /api/settings
const inputs = new Map(); // key → { field, read(): value, setError(msg) }
const resets = new Set(); // keys to put back to their default

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : body instanceof Blob ? { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Coord-Dash': '1' }, body } : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify(body),
  });
  if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, ...j };
}
async function must(path) { const r = await api(path); if (!r.ok) throw new Error(r.error || `HTTP ${r.status}`); return r; }

function showValue(f, v) {
  if (f.type === 'bool') return v ? 'on' : 'off';
  if (f.type === 'choice') return f.options.find(([x]) => x === v)?.[1] || String(v);
  if (['names', 'patterns', 'paths', 'units'].includes(f.type)) return v.length ? v.join(', ') : '(none)';
  if (v === '' || v === null || v === undefined) return '(empty)';
  return `${v}${f.unit ? ` ${f.unit}` : ''}`;
}

const fieldOf = (key) => data.groups.flatMap((g) => g.fields).find((f) => f.key === key);
// the choice for all agents, as ticked on the page now (or saved, while the page is being drawn)
const globalEvent = (e) => inputs.get(`notify.events.${e}`)?.read() ?? fieldOf(`notify.events.${e}`)?.value ?? true;

function control(f) {
  const id = `f-${f.key.replace(/\W/g, '-')}`;
  if (f.type === 'bool') {
    const box = el('input', { type: 'checkbox', id, checked: !!f.value });
    return { node: box, read: () => box.checked };
  }
  if (f.type === 'choice') {
    const box = el('div', { className: 'seg', id }, ...f.options.map(([v, t]) => el('label', { className: f.key === 'ui.accent' ? `ac-${v}` : '' }, el('input', { type: 'radio', name: f.key, value: v, checked: v === f.value }), t)));
    box.setAttribute('role', 'radiogroup');
    box.setAttribute('aria-label', f.label);
    return { node: box, read: () => box.querySelector('input:checked')?.value };
  }
  if (f.type === 'ai') { // filled when it is there: the list comes from the programs themselves
    const box = el('select', { id }, el('option', { value: '', textContent: 'Nobody (switched off)' }), f.value ? el('option', { value: f.value, textContent: f.value.split(':').slice(1).join(':') }) : null);
    box.value = f.value;
    api('/api/models').then((c) => {
      const now = box.value;
      const group = (label, list) => (list.length ? el('optgroup', { label }, ...list.map(([value, textContent]) => el('option', { value, textContent }))) : null);
      const of = (p) => (c[p]?.models || []).filter((m) => !m.older && !m.credits).map((m) => [`${p}:${m.value}`, m.isDefault ? `Default (${m.description.split(' · ')[0]})` : m.label]);
      const groups = [group('Claude Code', of('claude')), group('Codex', of('codex')), group('On this machine (private)', (c.local?.models || []).map((m) => [`local:${m.id}`, m.label]))].filter(Boolean);
      const has = groups.some((g) => [...g.children].some((o) => o.value === now));
      box.replaceChildren(box.firstChild, ...(now && !has ? [el('option', { value: now, textContent: `${now.split(':').slice(1).join(':')} (not on offer now)` })] : []), ...groups);
      box.value = now;
    }, () => {});
    return { node: el('span', { className: 'withunit' }, box, el('a', { href: '/chat?setup', textContent: 'Open the assistant' })), read: () => box.value };
  }
  if (f.type === 'long') {
    const t = el('textarea', { id, value: f.value ?? '', rows: 4, maxLength: f.max });
    return { node: t, read: () => t.value.replace(/\r\n?/g, '\n').trim() };
  }
  if (f.type === 'models') return CoordDash.modelValues(f, data, id);
  if (f.type === 'int' || f.type === 'num') {
    const inp = el('input', { type: 'number', id, value: String(f.value), min: f.min, max: f.max, step: f.step || 1, inputMode: f.type === 'num' ? 'decimal' : 'numeric' });
    return { node: el('span', { className: 'withunit' }, inp, f.unit ? el('span', { className: 'muted', textContent: f.unit }) : null), read: () => inp.value.trim() === '' ? '' : Number(inp.value) };
  }
  if (f.type === 'secret') {
    const inp = el('input', { type: 'password', id, autocomplete: 'off', placeholder: f.isSet ? 'set (type to replace it)' : 'not set' });
    const rm = el('input', { type: 'checkbox' });
    return {
      node: el('span', { className: 'withunit' }, inp, f.isSet ? el('label', { className: 'chk' }, rm, ' remove') : null),
      read: () => (rm.checked ? '' : inp.value === '' ? undefined : inp.value), // undefined: unchanged
    };
  }
  if (f.type === 'paths' || f.type === 'units') {
    const inp = el('input', { type: 'text', id, value: f.value.join(', '), autocomplete: 'off', spellcheck: false, placeholder: f.type === 'paths' ? 'e.g. /mnt/backup' : 'e.g. backup.service, user:nightly.service' });
    return { node: inp, read: () => inp.value.split(',').map((s) => s.trim()).filter(Boolean) };
  }
  if (f.type === 'patterns') {
    const inp = el('input', { type: 'text', id, value: f.value.join(', '), autocomplete: 'off', spellcheck: false, placeholder: 'e.g. *.log, private-*' });
    return { node: inp, read: () => inp.value.split(',').map((s) => s.trim()).filter(Boolean) };
  }
  if (f.type === 'pathmap' || f.type === 'pinmap') {
    // one text box per agent; empty = not set
    const known = [...new Set([...data.sessions, ...Object.keys(f.value)])];
    if (!known.length) return { node: el('p', { className: 'muted', textContent: 'No tmux sessions found yet.' }), read: () => f.value };
    const boxes = new Map();
    const rows = known.map((name) => {
      const v = f.value[name];
      const inp = el('input', {
        type: 'text', autocomplete: 'off', spellcheck: false, title: `${f.label}: ${name}`,
        value: f.type === 'pinmap' ? (v || []).join(', ') : v || '',
        placeholder: f.type === 'pathmap' ? 'found automatically' : 'none',
      });
      boxes.set(name, inp);
      return el('tr', {}, el('td', { textContent: name }), el('td', {}, inp));
    });
    return {
      node: el('table', { className: 'matrix wide', id }, el('tbody', {}, ...rows)),
      read: () => {
        const out = {};
        for (const [name, inp] of boxes) {
          const t = inp.value.trim();
          if (!t) continue;
          out[name] = f.type === 'pinmap' ? t.split(',').map((s) => s.trim()).filter(Boolean) : t;
        }
        return out;
      },
    };
  }
  if (f.type === 'names') {
    const inp = el('input', { type: 'text', id, value: f.value.join(', '), autocomplete: 'off', spellcheck: false });
    return { node: inp, read: () => inp.value.split(',').map((s) => s.trim()).filter(Boolean) };
  }
  if (f.type === 'matrix') {
    const known = [...new Set([...data.sessions, ...Object.keys(f.value)])];
    // Only the boxes you click are an agent's own choice (outlined) and stored; the others
    // follow the switches for all agents above. Clicking back to the same as above follows again.
    const own = new Map();
    const boxes = [];
    const follow = () => {
      for (const { box, id: k, l, name } of boxes) {
        const v = own.get(k);
        box.checked = v ?? globalEvent(k.split('\u0000')[1]);
        box.classList.toggle('own', v !== undefined);
        box.title = `${l} for ${name}${v === undefined ? ' (as set above)' : ' (own choice)'}`;
      }
    };
    const head = el('tr', {}, el('th', { textContent: 'Agent' }), ...EVENTS.map(([, l]) => el('th', { textContent: l })));
    const rows = known.map((name) => el('tr', {}, el('td', { textContent: name }), ...EVENTS.map(([e, l]) => {
      const k = `${name}\u0000${e}`;
      if (f.value[name]?.[e] !== undefined) own.set(k, f.value[name][e]);
      const box = el('input', { type: 'checkbox' });
      box.addEventListener('change', () => {
        if (box.checked === globalEvent(e)) own.delete(k); else own.set(k, box.checked);
        follow();
      });
      boxes.push({ box, id: k, l, name });
      return el('td', {}, box);
    })));
    const table = el('table', { className: 'matrix', id }, el('thead', {}, head), el('tbody', {}, ...rows));
    if (!known.length) return { node: el('p', { className: 'muted', textContent: 'No tmux sessions found yet.' }), read: () => f.value };
    return {
      node: table,
      follow,
      read: () => {
        const out = {};
        for (const [k, v] of own) {
          const [name, e] = k.split('\u0000');
          (out[name] ||= {})[e] = v;
        }
        return out;
      },
    };
  }
  if (f.type === 'team') {
    const v = f.value || { mode: 'auto', workers: [] };
    return { node: el('p', { id }, `${CoordDash.teamLine(v, 1)}. `, el('a', { href: '/chat?new=team', textContent: 'Change it on the Chat page' })), read: () => f.value };
  }
  const type = f.type === 'time' ? 'time' : f.type === 'url' ? 'url' : 'text';
  const inp = el('input', { type, id, value: f.value ?? '', autocomplete: 'off', spellcheck: false });
  if (f.type === 'url') inp.placeholder = 'https://…';
  return { node: inp, read: () => inp.value.trim() };
}

let followers = []; // redraw what follows another setting
function render(groups) {
  if (UI.own()) groups = groups.map((g) => ({ ...g, fields: g.fields.map((f) => (f.key.startsWith('ui.') && UI.own()[f.key.slice(3)] !== undefined ? { ...f, value: UI.own()[f.key.slice(3)] } : f)) }));
  followers = [];
  inputs.clear();
  resets.clear();
  $('groups').replaceChildren(...groups.map((g) => { const s = el('section', { className: 'group' },
    el('h2', { textContent: g.title }),
    g.help ? el('p', { className: 'help', textContent: g.help }) : null,
    ...g.fields.map((f) => {
      const c = control(f);
      if (c.follow) followers.push(c.follow);
      const err = el('p', { className: 'err', role: 'alert' });
      const id = `f-${f.key.replace(/\W/g, '-')}`;
      const label = el('label', { htmlFor: id, textContent: f.label });
      const reset = el('button', { type: 'button', className: 'linkbtn', textContent: 'Back to default' });
      reset.hidden = !f.changed;
      reset.addEventListener('click', () => { resets.add(f.key); reset.textContent = 'Will go back to default when you save'; reset.disabled = true; changed(); });
      const def = ['secret', 'matrix', 'pathmap', 'pinmap', 'models', 'team'].includes(f.type) || (f.type === 'long' && !f.default) || !f.changed ? null : el('span', { className: 'muted', textContent: `Default: ${showValue(f, f.default)}` });
      inputs.set(f.key, { field: f, read: c.read, setError: (m) => { err.textContent = m || ''; } });
      return el('div', { className: `field t-${f.type}` },
        f.type === 'bool' ? el('div', { className: 'boolrow' }, c.node, label) : el('div', {}, label, c.node),
        f.help ? el('p', { className: 'help', textContent: f.help }) : null,
        el('p', { className: 'meta' }, def, ' ', reset),
        err);
    })); s.dataset.sec = g.section; return s; }));
  followers.forEach((fn) => fn());
  show();
}
$('groups').addEventListener('change', () => { followers.forEach((fn) => fn()); changed(); });
$('groups').addEventListener('input', () => changed());

// ---- the sections
let now = ''; // the one shown; '' = the list (on a phone), or the first one
const wide = matchMedia('(min-width: 761px)');
function show() {
  const q = $('st-find').value.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const has = (t) => words.every((w) => t.toLowerCase().includes(w));
  now = decodeURIComponent(location.hash.slice(1));
  const moved = { assistants: 'models', workspace: 'models', instructions: 'instructions', knowledge: 'knowledge', prompts: 'prompts' }[now]; // they have a page of their own
  if (moved) { location.replace(`/workspace?tab=${moved}`); return; }
  if (!Object.hasOwn(NAMES, now)) now = wide.matches ? 'appearance' : '';
  let any = false;
  for (const s of document.querySelectorAll('#st-body [data-sec]')) {
    if (!Object.hasOwn(NAMES, s.dataset.sec)) { s.hidden = true; continue; }
    if (!q) { s.hidden = s.dataset.sec !== now; for (const f of s.querySelectorAll('.field')) f.hidden = false; continue; }
    const name = NAMES[s.dataset.sec] || '';
    const fields = [...s.querySelectorAll(':scope > .field')];
    const all = has(`${name} ${s.querySelector('h2')?.textContent || ''} ${s.querySelector('.help')?.textContent || ''}`);
    for (const f of fields) f.hidden = !all && !has(`${name} ${f.textContent}`);
    s.hidden = fields.length ? fields.every((f) => f.hidden) : !all && !has(s.textContent);
    any ||= !s.hidden;
  }
  $('st').classList.toggle('found', !!q);
  $('st').classList.toggle('list', !q && !now);
  $('st-title').textContent = q ? 'Search results' : NAMES[now] || '';
  $('st-none').hidden = !q || any;
  $('st-list').replaceChildren(...SECTIONS.flatMap(([t, l]) => [el('h2', { textContent: t }), ...l.map(([id, name, d]) => {
    const a = el('a', { href: id === 'workspace' ? '/workspace' : `#${id}` });
    const NS = 'http://www.w3.org/2000/svg';
    const i = document.createElementNS(NS, 'svg');
    for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: 16, height: 16, class: 'pi', 'aria-hidden': 'true' })) i.setAttribute(k, v);
    i.append(document.createElementNS(NS, 'path'));
    i.firstChild.setAttribute('d', d);
    a.append(i, name, id === 'workspace' ? el('span', { className: 'muted', textContent: '↗' }) : '');
    if (id === now && !q) a.setAttribute('aria-current', 'page');
    return a;
  })]));
  for (const h of document.querySelectorAll('#st-body [data-sec] > h2')) h.classList.toggle('same', !q && h.textContent === NAMES[now]);
  bar();
  if (!q && now) opened(now);
}
const bar = () => { $('save').closest('.savebar').hidden = !data || (!Object.keys(changes()).length && !document.querySelector('#groups > :not([hidden])')); };
window.addEventListener('hashchange', () => { if ($('st-find').value) $('st-find').value = ''; show(); scrollTo(0, 0); });
wide.addEventListener('change', show);
$('st-find').addEventListener('input', show);
$('st-list').addEventListener('click', (e) => { if (e.target.closest('a') && $('st-find').value) { $('st-find').value = ''; setTimeout(show); } });
$('st-back').addEventListener('click', (e) => { e.preventDefault(); $('st-find').value = ''; history.pushState(null, '', '/settings'); show(); });

// ---- something was changed: say so, and show the new look at once
const UI = window.CoordDashUi;
function look() {
  const v = {};
  for (const [key, { read }] of inputs) if (key.startsWith('ui.')) v[key.slice(3)] = read();
  if (UI.own()) UI.setOwn(v); else UI.apply(v);
}
function changed() {
  look();
  const n = Object.keys(changes()).length;
  $('saved').textContent = n ? `${n} change${n === 1 ? '' : 's'} not saved yet` : '';
  $('save').closest('.savebar').classList.toggle('dirty', n > 0);
  bar();
}
$('own').checked = !!UI.own();
$('own').addEventListener('change', () => { UI.setOwn($('own').checked ? UI.get() : null); render(data.groups); $('saved').textContent = ''; });

// the same value, whatever the order of the keys
const sorted = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

function changes() {
  const out = {};
  for (const [key, { field, read }] of inputs) {
    if (key.startsWith('ui.') && UI.own()) continue; // kept in this browser
    if (resets.has(key)) { out[key] = null; continue; }
    const v = read();
    if (v === undefined) continue; // a secret left empty: unchanged
    const cur = field.type === 'secret' ? undefined : field.value;
    if (!same(v, cur)) out[key] = v;
  }
  return out;
}

// Leaving with changes that are not saved: the browser asks first.
let leaving = false; // on purpose (log out)
window.addEventListener('beforeunload', (e) => { if (!leaving && data && Object.keys(changes()).length) e.preventDefault(); });

async function load() {
  const d = await api('/api/settings');
  if (!d.ok) throw new Error(d.error || `HTTP ${d.status}`);
  data = d;
  try { data.models = await api('/api/chats/models?all=1'); } catch { data.models = { models: [], problems: [] }; }
  if (!UI.own()) UI.setShared(Object.fromEntries(data.groups.flatMap((g) => g.fields).filter((f) => f.key.startsWith('ui.')).map((f) => [f.key.slice(3), f.value])));
  render(data.groups);
  $('logins').textContent = `Logged in on ${data.logins} browser${data.logins === 1 ? '' : 's'}, this one included. A login lasts 30 days.`;
  renderHistory(data.notifications);
}

function renderHistory(list) {
  // in the dashboard's time zone, like every other time coord-dash shows
  const tz = data?.groups.flatMap((g) => g.fields).find((f) => f.key === 'timeZone')?.value;
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: tz || undefined });
  $('history').replaceChildren(...(list.length ? list.map((h) => el('div', { className: `hist-row h-${h.status}` },
    el('span', { className: 'muted', textContent: clock(h.time) }),
    el('span', { className: 'chip', textContent: h.status === 'sent' ? 'sent' : h.status === 'failed' ? 'failed' : 'not sent' }),
    el('span', { textContent: h.title }),
    h.note ? el('span', { className: 'muted', textContent: `(${h.note})` }) : null))
    : [el('p', { className: 'muted', textContent: 'None yet.' })]));
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  for (const i of inputs.values()) i.setError('');
  const ch = changes();
  if (!Object.keys(ch).length) { $('saved').textContent = 'Nothing changed.'; return; }
  $('save').disabled = true;
  $('saved').textContent = 'Saving…';
  try {
    const r = await api('/api/settings', { changes: ch });
    if (r.errors) {
      for (const [k, m] of Object.entries(r.errors)) inputs.get(k)?.setError(m);
      $('saved').textContent = 'Not saved: please check the fields marked in red.';
      const wrong = document.querySelector('.err:not(:empty)')?.closest('.field');
      const sec = wrong?.closest('[data-sec]').dataset.sec;
      if (sec && sec !== now) location.hash = sec;
      setTimeout(() => wrong?.scrollIntoView({ block: 'center' }), 50);
      return;
    }
    if (!r.ok) throw new Error(r.error || `HTTP ${r.status}`);
    await load();
    $('save').closest('.savebar').classList.remove('dirty');
    const missing = ['server', 'topic'].filter((k) => !fieldOf(`notify.${k}`)?.value);
    const at = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: fieldOf('timeZone')?.value || undefined });
    $('saved').textContent = `Saved ${at}. ${fieldOf('notify.enabled')?.value && missing.length
      ? `But no notifications can be sent yet: the ntfy ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing.` : 'Applies right away.'}`;
  } catch (err) {
    $('saved').textContent = `Not saved: ${err.message}. Your changes are still here, please try again.`;
  } finally {
    $('save').disabled = false;
  }
});
$('undo').addEventListener('click', () => { render(data.groups); UI.apply(); $('saved').textContent = ''; $('save').closest('.savebar').classList.remove('dirty'); });
$('test').addEventListener('click', async () => {
  $('testres').textContent = 'Sending…';
  let r;
  try { r = await api('/api/notify/test', {}); } catch (err) { r = { ok: false, error: err.message }; }
  $('testres').textContent = r.ok ? 'Sent. It should appear on your devices within a few seconds.' : `Not sent: ${r.error}`;
  $('testres').className = r.ok ? 'ok' : 'err';
  try { renderHistory((await api('/api/settings')).notifications); } catch { /* the bar at the top says why */ }
});

// Recent actions: plain words for each kind of action.
const ACTION = {
  login: 'logged in', 'logout-others': 'logged out all other browsers', export: 'downloaded a conversation', 'chat-import': 'imported chats', 'library-import': 'loaded a library file',
  'instruction-save': 'saved instructions', 'instruction-delete': 'deleted instructions', 'knowledge-save': 'saved a knowledge base', 'knowledge-delete': 'deleted a knowledge base', 'knowledge-file': 'added a document', 'knowledge-change': 'changed a knowledge base', 'knowledge-reset': 'emptied a knowledge base', 'knowledge-file-delete': 'deleted a document',
  'prompt-save': 'saved a prompt', 'prompt-delete': 'deleted a prompt', 'assistant-save': 'saved an assistant', 'assistant-delete': 'deleted an assistant', 'timer-on': 'switched an activity timer on', 'timer-off': 'switched an activity timer off', nudge: 'woke an idle agent (activity timer)',
  'chat-start': 'started a chat', 'chat-end': 'ended a chat', 'chat-resume': 'continued a chat', 'chat-forget': 'removed a chat from the list', 'chat-trust': 'trusted a folder', chat: 'wrote to a local model', 'chat-delete': 'deleted a private chat', attach: 'sent a file', mode: 'changed the permission mode', 'read-screen': 'copied a terminal', 'environment-create': 'created an environment',
  password: 'changed their password', 'account-create': 'created an account', 'account-change': 'changed an account', 'account-block': 'blocked an account', 'account-password': 'gave an account a new password',
  'account-logout': 'logged an account out', 'account-delete': 'deleted an account', 'login-failed': 'wrong password', logout: 'logged out', send: 'sent a message', key: 'pressed a key',
  fit: 'resized a window (Fit)', settings: 'changed settings', 'notify-test': 'sent a test notification', 'read-file': 'opened a file',
  answer: 'answered with a button', photo: 'sent a photo', download: 'downloaded a file', 'view-image': 'viewed a picture', 'mark-seen': 'marked changes as seen', 'queue-add': 'queued a message',
  'queue-change': 'changed a queued message', 'queue-cancel': 'cancelled a queued message', 'queue-sent': 'queued message sent', 'queue-release': 'released a held or failed message',
  ask: 'asked the history a question', 'status-report': 'reported a wrong status', 'read-only-on': 'turned read-only mode on', 'read-only-off': 'turned read-only mode off', blocked: 'input refused (read-only)',
};
async function loadActions() {
  let j;
  try { j = await api('/api/actions?limit=100'); } catch { return; }
  const when = (iso) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: j.timeZone });
  const detail = (a) => [a.session, a.key, a.chars !== undefined ? `${a.chars} characters` : null, a.path, a.keys?.join(', '), a.choice ? `choice ${a.choice}` : null, a.what, a.cols ? `${a.cols}×${a.rows}` : null]
    .filter((x) => x !== undefined && x !== null && x !== '').join(' · ');
  $('actions').replaceChildren(...(j.actions.length ? [el('table', { className: 'wtable' }, el('tbody', {}, ...j.actions.map((a) => el('tr', {},
    el('td', { className: 'muted', textContent: when(a.time) }),
    el('td', { textContent: ACTION[a.action] || a.action }),
    el('td', { className: 'muted', textContent: detail(a) }),
    el('td', { className: 'muted', textContent: [a.account, a.who].filter(Boolean).join(' · ') })))))]
    : [el('p', { className: 'muted', textContent: 'Nothing yet.' })]));
}

async function loadReports() {
  let j;
  try { j = await api('/api/reports'); } catch { return; }
  const list = (j.reports || []).filter((r) => r.should);
  const when = (ms) => new Date(ms).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: j.timeZone });
  $('reports').replaceChildren(...(list.length ? list.map((r) => {
    const text = JSON.stringify(r, null, 1);
    const copy = el('button', { type: 'button', textContent: 'Copy' });
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select the text below'; box.open = true; }
      setTimeout(() => { copy.textContent = 'Copy'; }, 2000);
    });
    const del = el('button', { type: 'button', textContent: 'Delete' });
    del.addEventListener('click', async () => {
      if (!confirm('Delete this report?')) return;
      try { await api('/api/reports/delete', { id: r.id }); } catch (err) { alert(`Not deleted: ${err.message}`); }
      loadReports();
    });
    const box = el('details', {}, el('summary', { textContent: 'Show what was saved' }), el('pre', { className: 'detail', textContent: text }));
    return el('div', { className: 'report' },
      el('div', { className: 'row' }, el('strong', { textContent: r.session }), el('span', { textContent: `shown as “${r.card.state}”, really “${r.should}”` }),
        el('span', { className: 'muted', textContent: when(r.time) }), el('span', { className: 'spacer' }), copy, del),
      r.note ? el('p', { textContent: r.note }) : null, box);
  }) : [el('p', { className: 'muted', textContent: 'None.' })]));
}

$('logout2').addEventListener('click', async () => {
  await api('/api/logout', {}).catch(() => {});
  leaving = true;
  sessionStorage.clear(); // drafts
  location.href = '/login';
});
$('logout3').addEventListener('click', async () => {
  try { const r = await api('/api/logout-others', {}); $('logout-note').textContent = r.ended ? `${r.ended} other browser${r.ended === 1 ? ' has' : 's have'} to log in again.` : 'No other browser was logged in.'; } catch (e) { $('logout-note').textContent = e.message; }
});

$('keys').replaceChildren(el('tbody', {}, ...KEYS.map(([what, keys]) => el('tr', {}, el('td', { textContent: what }), el('td', {}, ...(/ /.test(keys) && !/,|at the/.test(keys) ? keys.split(' ') : [keys]).map((k) => el('kbd', { textContent: /Mac/.test(navigator.platform) ? k.replace('Ctrl', '⌘') : k })))))));

// ---- parts that are read when their section is opened
const size = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.ceil(b / 1e3)} kB`);
const done = new Set();
const EFFORT = { low: 'low', medium: 'medium', high: 'high', xhigh: 'extra high', max: 'max', ultra: 'ultra', persistent: 'persistent' };
const opens = {
  accounts: () => CoordDash.accountsPage({ el, api, box: $('accounts') }).load(),
  async connections(fresh = false) {
    const STATE = { ok: ['ready', 'ok'], off: ['not set up', 'off'], problem: ['problem', 'bad'] };
    const [c, m] = await Promise.all([must(`/api/insight/connections${fresh ? '?fresh=1' : ''}`), api(`/api/models${fresh ? '?fresh=1' : ''}`)]);
    $('conns').replaceChildren(el('ul', { className: 'conns' }, ...c.connections.map((x) => el('li', {}, el('span', { className: `cdot c-${STATE[x.state][1]}` }), el('div', {}, el('strong', { textContent: x.title }), el('span', { className: 'muted', textContent: ` ${x.version || ''}` }), el('p', { className: 'help', textContent: x.detail })), el('span', { className: 'chip plain', textContent: STATE[x.state][0] })))));
    $('offer').replaceChildren(...[['claude', 'Claude Code'], ['codex', 'Codex']].map(([p, t]) => el('details', {}, el('summary', { textContent: `${t}: ${(m[p]?.models || []).length} models` }),
      el('table', { className: 'htable' }, el('tbody', {}, ...(m[p]?.models || []).map((x) => el('tr', {}, el('td', {}, el('strong', { textContent: x.label }), x.older ? el('span', { className: 'muted', textContent: ' (older)' }) : null, el('p', { className: 'help', textContent: x.description || '' })), el('td', { className: 'muted', textContent: x.efforts?.length ? `Effort: ${x.efforts.map((e) => EFFORT[e] || e).join(', ')}` : '' }))))))));
  },
  async data() {
    const d = await must('/api/insight/storage');
    const day = (ms) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric', timeZone: d.timeZone });
    const most = Math.max(1, ...d.parts.map((p) => p.bytes));
    $('storage').replaceChildren(el('p', {}, el('strong', { textContent: size(d.total) }), ` in all${d.free === null ? '' : `, ${size(d.free)} free on this disk`}`),
      el('table', { className: 'htable store' }, el('tbody', {}, ...d.parts.filter((p) => p.files).sort((a, b) => b.bytes - a.bytes).map((p) => {
        const m = el('meter', { min: 0, max: most, value: p.bytes });
        return el('tr', {}, el('td', {}, el('strong', { textContent: p.title }), el('p', { className: 'help', textContent: p.about })), el('td', { className: 'num', textContent: size(p.bytes) }), el('td', { className: 'wide-only' }, m), el('td', { className: 'muted wide-only', textContent: p.oldest ? `since ${day(p.oldest)}` : '' }));
      }))));
  },
  async about() {
    const v = await must('/api/insight/version');
    const up = v.uptime / 3600;
    $('about').replaceChildren(...[['Version', v.version], ['Commit', v.commit?.slice(0, 12)], ['Running for', up < 1 ? `${Math.round(up * 60)} minutes` : up < 48 ? `${Math.round(up)} hours` : `${Math.round(up / 24)} days`], ['Node.js', v.node], ['System', v.platform], ['New environments', data?.environments || 'not set up']].filter(([, x]) => x).flatMap(([k, x]) => [el('dt', { textContent: k }), el('dd', { textContent: x })]));
  },
  chats: () => loadShelf(),
};
async function opened(id) {
  if (!opens[id] || done.has(id)) return;
  done.add(id);
  try { await opens[id](); } catch (e) { done.delete(id); const box = $({ accounts: 'accounts', connections: 'conns', data: 'storage', about: 'about', chats: 'archived' }[id]); if (e.message !== 'login required') box.replaceChildren(el('p', { className: 'err', textContent: e.message })); }
}
$('recheck').addEventListener('click', async () => { $('recheck').disabled = true; $('recheck').textContent = 'Checking…'; try { await opens.connections(true); } catch { /* the bar says so */ } $('recheck').disabled = false; $('recheck').textContent = 'Check again'; });

// ---- conversations: archived ones, folders
async function loadShelf() {
  const [s, c, t] = await Promise.all([api('/api/shelf'), api('/api/chats'), api('/api/started').catch(() => ({ sessions: [] }))]);
  const title = (key) => { const id = key.slice(key.indexOf(':') + 1); return s.marks[key].title || (key.startsWith('chat:') ? c.chats.find((x) => x.id === id)?.title : t.sessions?.find((x) => x.session === id)?.title) || id; };
  const archived = Object.keys(s.marks).filter((k) => s.marks[k].archived);
  const save = async (path, body) => { const r = await api(path, body); if (!r.ok) alert(r.error || 'That did not work.'); await loadShelf(); };
  $('archived').replaceChildren(...(archived.length ? archived.map((k) => {
    const back = el('button', { type: 'button', textContent: 'Back into the list' });
    back.addEventListener('click', () => save('/api/shelf/mark', { key: k, changes: { archived: false } }));
    return el('div', { className: 'lrow' }, el('a', { href: `/chat?${k.split(':')[0]}=${encodeURIComponent(k.slice(k.indexOf(':') + 1))}`, textContent: title(k) }), el('span', { className: 'spacer' }), back);
  }) : [el('p', { className: 'muted', textContent: 'None.' })]));
  $('folders').replaceChildren(...s.folders.map((f, i) => {
    const n = Object.values(s.marks).filter((m) => m.folder === f.id).length;
    const name = el('input', { type: 'text', value: f.name, maxLength: 60 });
    name.setAttribute('aria-label', 'Name of the folder');
    name.addEventListener('change', () => save('/api/shelf/folder', { id: f.id, name: name.value }));
    const up = el('button', { type: 'button', textContent: '↑', disabled: i === 0, title: 'Move up' });
    up.addEventListener('click', () => save('/api/shelf/folder-move', { id: f.id, before: s.folders[i - 1].id }));
    const del = el('button', { type: 'button', textContent: 'Delete' });
    del.addEventListener('click', () => { if (confirm(`Delete the folder “${f.name}”? Its conversations stay.`)) save('/api/shelf/folder-delete', { id: f.id }); });
    return el('div', { className: 'lrow' }, name, el('span', { className: 'muted', textContent: `${n} conversation${n === 1 ? '' : 's'}` }), el('span', { className: 'spacer' }), up, del);
  }));
  $('folder-add').onclick = () => { const name = $('folder-new').value.trim(); if (name) { $('folder-new').value = ''; save('/api/shelf/folder', { name }); } };
}

// ---- files out and in
const told = (t, bad = false) => { $('backup-note').textContent = t; $('backup-note').className = bad ? 'err' : 'ok'; };
$('set-out').addEventListener('click', () => {
  const own = Object.fromEntries(data.groups.flatMap((g) => g.fields).filter((f) => f.changed && f.type !== 'secret').map((f) => [f.key, f.value]));
  const a = el('a', { href: URL.createObjectURL(new Blob([`${JSON.stringify({ kind: 'coord-dash settings', version: 1, settings: own }, null, 2)}\n`], { type: 'application/json' })), download: 'coord-dash-settings.json' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});
let picked = null;
for (const [id, what] of [['set-in', 'settings'], ['lib-in', 'library'], ['chat-in', 'chats']]) $(id).addEventListener('click', () => { picked = what; $('pick').value = ''; $('pick').click(); });
$('pick').addEventListener('change', async () => {
  const f = $('pick').files[0];
  if (!f) return;
  told('Reading…');
  try {
    if (picked === 'chats') {
      const r = await api('/api/import', f);
      if (!r.ok) throw new Error(r.error);
      told(`${r.chats} conversation${r.chats === 1 ? '' : 's'} imported. They are under “Private” on the Chat page.`);
      return;
    }
    let j;
    try { j = JSON.parse(await f.text()); } catch { throw new Error('This is not a file of coord-dash.'); }
    if (picked === 'library') {
      const r = await api('/api/library/import', j);
      if (!r.ok) throw new Error(r.error);
      told(`${r.added} added.${r.left.length ? ` Left out: ${r.left.slice(0, 5).join('; ')}` : ''}`);
      return;
    }
    if (j.kind !== 'coord-dash settings' || !j.settings) throw new Error('This is not a settings file of coord-dash.');
    const known = data.groups.flatMap((g) => g.fields);
    const n = Object.keys(j.settings).filter((k) => known.some((x) => x.key === k)).length;
    render(data.groups.map((g) => ({ ...g, fields: g.fields.map((x) => (Object.hasOwn(j.settings, x.key) && x.type !== 'secret' ? { ...x, value: j.settings[x.key] } : x)) })));
    for (const [k, i] of inputs) i.field = known.find((x) => x.key === k); // compared with what is saved now
    changed();
    told(`${n} settings read. Look through them if you like, then press Save.`);
  } catch (e) { told(e.message, true); }
});
$('chat-del').addEventListener('click', async () => {
  const { chats } = await api('/api/chats');
  if (!chats.length) { told('There are no private chats.'); return; }
  if (!confirm(`Delete all ${chats.length} private chats for good? This can’t be undone. Chats with Claude Code and Codex are not touched.`)) return;
  const r = await api('/api/chats/delete-all', {});
  told(r.ok ? `${r.deleted} deleted.` : r.error, !r.ok);
});

load().catch((e) => { $('groups').textContent = e.message; CoordDash.startFailed(); });
if (me.owner) loadActions();
if (me.owner) loadReports();
for (const s of document.querySelectorAll('#st-body section[data-sec]')) if (!Object.hasOwn(NAMES, s.dataset.sec)) s.hidden = true;
if (!me.owner) {
  $('st-title').after(el('p', { className: 'muted', id: 'st-who', textContent: `Logged in as ${me.name}.` }));
  $('own-pw').replaceChildren(CoordDash.passwordForm({ el, api, min: 12, done: () => load().catch(() => {}) }));
}
