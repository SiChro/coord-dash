// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// History page: a day's timeline of what the agents did (from the history database), filters
// by kind, and search across all days. All text is inserted as text (textContent), never HTML.
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return e;
};
const enc = encodeURIComponent;
const GROUPS = [
  ['messages', 'Messages', ['prompt', 'reply'], '💬'],
  ['commands', 'Commands', ['command'], '▶'],
  ['tests', 'Tests', ['test'], '🧪'],
  ['edits', 'File edits', ['edit'], '✏️'],
  ['agents', 'Sub-agents', ['agent'], '🤖'],
  ['commits', 'Commits', ['commit'], '📦'],
  ['attention', 'Needed you / errors', ['attention', 'error'], '⚠️'],
  ['screens', 'Screens', ['screen'], '🖥'],
];
const ICON = { prompt: '🧑', reply: '💬', command: '▶', test: '🧪', edit: '✏️', agent: '🤖', commit: '📦', attention: '⚠️', error: '⛔', screen: '🖥' };
const FKEY = 'coord-dash.history-filters';
let tz;
let days = [];
let shown = new Set(GROUPS.filter((g) => g[0] !== 'screens').map((g) => g[0]));
try { const saved = JSON.parse(localStorage.getItem(FKEY)); if (Array.isArray(saved)) shown = new Set(saved); } catch { /* use the usual filters */ }
let turn = 0;
const current = (n, session) => n === turn && session === who();

async function get(url) {
  const r = await fetch(url);
  if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
const who = () => $('who').value;
const sq = () => (who() ? `&s=${enc(who())}` : '');
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz });
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: tz });
const dayLabel = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const kindShown = (k) => GROUPS.some(([g, , kinds]) => shown.has(g) && kinds.includes(k));

// Every day, hit or search opened is a step for the browser's Back button (popstate below);
// `quiet` is on while the page itself shows what the address says. The state keeps how far down
// the page was scrolled.
let quiet = false;
const quietly = (fn) => { quiet = true; try { return fn(); } finally { quiet = false; } };
function setUrl(extra = {}) {
  const u = new URLSearchParams({ ...(who() ? { s: who() } : {}), ...extra });
  const to = `/history${u.toString() ? `?${u}` : ''}`;
  if (quiet || to === location.pathname + location.search) { history.replaceState(history.state, '', to); return; }
  history.replaceState({ y: window.scrollY }, '');
  history.pushState(null, '', to);
}

function renderFilters() {
  $('filters').replaceChildren(...GROUPS.map(([g, label, , icon]) => {
    const box = el('input', { type: 'checkbox', checked: shown.has(g) });
    box.addEventListener('change', () => {
      if (box.checked) shown.add(g); else shown.delete(g);
      try { localStorage.setItem(FKEY, JSON.stringify([...shown])); } catch { /* keep filters for this page */ }
      applyFilters();
    });
    return el('label', { className: 'fchip' }, box, ` ${icon} ${label}`);
  }));
}

function applyFilters() {
  const rows = [...document.querySelectorAll('#timeline .ev')];
  for (const row of rows) row.hidden = !kindShown(row.dataset.kind);
  $('hnone').hidden = !rows.length || rows.some((r) => !r.hidden);
  $('hnone').textContent = shown.size ? `Nothing of the kinds ticked above (${plural(rows.length, 'other entry', 'other entries')} hidden).`
    : 'Nothing is ticked above, so nothing is shown. Tick what you want to see, for example Messages.';
}

function statusBadge(e) {
  if (!e.status) return null;
  const [st, ...note] = e.status.split('\n');
  return el('span', { className: `chip st-${st}`, textContent: st === 'ok' ? '✓ ok' : st === 'failed' ? '✗ failed' : st === 'running' ? '… no result yet' : st });
}

function row(e, { showWho, showDay } = {}) {
  const kind = e.type === 'snapshot' ? 'screen' : e.kind;
  const head = el('span', { className: 'evhead' },
    el('span', { className: 'evtime', textContent: `${showDay ? `${e.day} ` : ''}${clock(e.time)}` }),
    showWho ? el('span', { className: 'chip', textContent: e.session }) : null,
    el('span', { className: 'evicon', textContent: ICON[kind] || '•', title: kind }),
    el('span', { className: 'evtitle', textContent: kind === 'screen' ? 'Screen' : e.title }),
    statusBadge(e));
  const r = el('details', { className: `ev k-${kind}`, id: `${e.type === 'snapshot' ? 's' : 'e'}${e.id}` }, el('summary', {}, head));
  r.dataset.kind = kind;
  r.addEventListener('toggle', async () => {
    if (!r.open || r.dataset.loaded) return;
    r.dataset.loaded = '1';
    let text = e.detail;
    if (kind === 'screen') {
      try { text = (await get(`/api/history/snapshot?id=${e.id}`)).text; } catch (err) { text = err.message; }
    }
    const kids = [];
    if (e.snip) kids.push(el('p', { className: 'muted', textContent: e.snip }));
    if (text) kids.push(el('pre', { className: kind === 'screen' ? 'screenshot' : '', textContent: text }));
    if (kind === 'commit' && e.ref) kids.push(el('a', { className: 'btn', href: `/changes?root=${enc(e.session)}&sha=${enc(e.ref)}`, textContent: 'Show the commit →' }));
    if (kind === 'reply' || kind === 'prompt') kids.push(el('a', { className: 'btn', href: `/logs?kind=replies&s=${enc(e.session)}&date=${enc(e.day || $('date').value)}`, textContent: 'In the replies →' }));
    if (!kids.length) kids.push(el('p', { className: 'muted', textContent: 'No more details.' }));
    r.append(el('div', { className: 'evbody' }, ...kids));
  });
  return r;
}

function summary(events, snaps) {
  const n = (k) => events.filter((e) => e.kind === k).length;
  const failed = events.filter((e) => e.kind === 'test' && e.status?.startsWith('failed')).length;
  const parts = [
    plural(n('prompt'), 'prompt'), plural(n('reply'), 'reply', 'replies'), plural(n('command'), 'command'),
    `${plural(n('test'), 'test run')}${failed ? ` (${failed} failed)` : ''}`, plural(n('edit'), 'file edit'),
    plural(n('commit'), 'commit'), plural(n('attention') + n('error'), 'time it needed you or stopped', 'times it needed you or stopped'),
    plural(snaps.length, 'screen'),
  ];
  return parts.filter((x) => !x.startsWith('0 ')).join(' · ') || 'nothing recorded';
}

async function openDay(date, focus) {
  const n = ++turn;
  const session = who();
  $('date').value = date;
  $('hq').value = '';
  setUrl({ date, ...(focus ? { ev: focus } : {}) });
  $('hnone').hidden = true;
  $('timeline').textContent = 'Loading…';
  let d;
  try { d = await get(`/api/history/day?date=${enc(date)}${sq()}`); } catch (e) { if (current(n, session)) $('timeline').textContent = e.message; return; }
  if (!current(n, session)) return;
  const items = [...d.events.map((e) => ({ ...e, type: 'event' })), ...d.snapshots.map((s) => ({ ...s, type: 'snapshot' }))].sort((a, b) => a.time - b.time || a.id - b.id);
  $('hsum').textContent = `${dayLabel(date)}: ${summary(d.events, d.snapshots)}`;
  $('timeline').replaceChildren(...(items.length ? items.map((e) => row(e, { showWho: !who() })) : [el('p', { className: 'muted', textContent: 'Nothing recorded on this day.' })]));
  applyFilters();
  navButtons();
  if (focus) {
    const r = $(focus);
    if (r) { r.hidden = false; r.open = true; r.classList.add('focus'); r.scrollIntoView({ block: 'center' }); }
  } else window.scrollTo(0, 0);
}

function navButtons() {
  const d = $('date').value;
  $('prev').disabled = !days.some((x) => x.day < d);
  $('next').disabled = !days.some((x) => x.day > d);
}

async function search() {
  const q = $('hq').value.trim();
  if (q.length < 2) { $('hq').focus(); return; }
  const n = ++turn;
  const session = who();
  setUrl({ q });
  $('hnone').hidden = true;
  $('timeline').textContent = 'Searching…';
  let r;
  try { r = await get(`/api/history/search?q=${enc(q)}${sq()}`); } catch (e) { if (current(n, session)) $('timeline').textContent = e.message; return; }
  if (!current(n, session)) return;
  $('hsum').textContent = `${r.hits.length ? plural(r.hits.length, 'hit') : 'No hits'} for “${q}”, newest first${r.hits.length >= 200 ? ' (the first 200)' : ''}.`;
  $('timeline').replaceChildren(...r.hits.map((h) => {
    const b = row(h, { showWho: !who(), showDay: true });
    b.hidden = false;
    b.querySelector('summary').addEventListener('click', (ev) => { ev.preventDefault(); openDay(h.day, `${h.type === 'snapshot' ? 's' : 'e'}${h.id}`); });
    return b;
  }));
}

async function loadDays() {
  const n = ++turn;
  const session = who();
  let j;
  try { j = await get(`/api/history/days?x=1${sq()}`); } catch (e) { if (current(n, session)) throw e; return null; }
  if (!current(n, session)) return null;
  days = j.days;
  tz = j.timeZone;
  const st = j.stats;
  $('hinfo').textContent = !st.on ? 'The history is switched off.'
    : `${st.events} events and ${st.snapshots} screens since ${st.oldest || 'today'} · ${(st.bytes / 1048576).toFixed(1)} MB · kept ${j.settings.keepDays ? `${j.settings.keepDays} days` : 'forever'} · screen every ${j.settings.snapshotMinutes || '–'} min · times in ${tz}${st.fts ? '' : ' · plain search'}`;
  return j;
}

$('date').addEventListener('change', () => $('date').value && openDay($('date').value));
$('prev').addEventListener('click', () => { const d = days.find((x) => x.day < $('date').value); if (d) openDay(d.day); });
$('next').addEventListener('click', () => { const d = [...days].reverse().find((x) => x.day > $('date').value); if (d) openDay(d.day); });
$('today').addEventListener('click', () => openDay(today()));
$('who').addEventListener('change', async () => {
  try { if (!await loadDays()) return; } catch (e) { $('timeline').textContent = e.message; return; }
  openDay($('date').value || today());
});
$('hbar').addEventListener('submit', (e) => { e.preventDefault(); search(); });

// Show what the address says (start of the page, Back and Forward). ev: the entry to open.
function show(want) {
  if (want.get('q')) { $('hq').value = want.get('q'); return quietly(search); }
  const ev = want.get('ev');
  return quietly(() => openDay(want.get('date') || today(), /^[es]\d+$/.test(ev || '') ? ev : undefined));
}
window.addEventListener('popstate', async (e) => {
  const want = new URLSearchParams(location.search);
  if (who() !== (want.get('s') || '')) {
    $('who').value = want.get('s') || '';
    try { if (!await loadDays()) return; } catch (err) { $('timeline').textContent = err.message; return; }
  }
  const here = location.href;
  await show(want);
  if (e.state?.y && location.href === here) window.scrollTo(0, e.state.y);
});

(async () => {
  const want = new URLSearchParams(location.search);
  renderFilters();
  let names = [];
  try { const s = await get('/api/sessions'); names = [...new Set([...s.running, ...s.configured])].sort(); } catch { /* login redirect */ }
  $('who').replaceChildren(new Option('All agents', ''), ...names.map((n) => new Option(n, n)));
  if (want.get('s')) { if (!names.includes(want.get('s'))) $('who').append(new Option(want.get('s'), want.get('s'))); $('who').value = want.get('s'); }
  try { if (!await loadDays()) return; } catch (e) { $('timeline').textContent = e.message; CoordDash.startFailed(); return; }
  show(want);
})();
