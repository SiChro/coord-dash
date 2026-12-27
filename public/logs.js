// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Logs page: per session, either the Replies (your prompts and the agent's answers, from the
// Claude Code transcripts) or the screen log (what scrolled through tmux, plus the current
// screen): days, reading, and search across days. All text is inserted as text (textContent),
// never as HTML.
'use strict';

const $ = (id) => document.getElementById(id);
const sel = $('session');
const q = $('q');
const all = $('all');
const days = $('days');
const daySel = $('dayselect');
const text = $('text');
const title = $('viewtitle');
const MARK_RE = /^=== coord-dash · (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?: · (.*))? ===$/;
const CHUNK = 400; // lines per block: big logs stay quick (blocks off screen are skipped by CSS)

let index = { sessions: [], settings: {} };
const kindOf = () => document.querySelector('input[name="kind"]:checked').value;
const kq = () => `kind=${kindOf()}`;
let current = null; // { s, date, line } shown, or { search } for results
let quiet = false; // on while the page itself shows what the address says
const quietly = (fn) => { quiet = true; try { return fn(); } finally { quiet = false; } };

async function get(url, as = 'json') {
  const r = await fetch(url);
  if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw new Error(j.error || `HTTP ${r.status}`);
  }
  return as === 'json' ? r.json() : r.text();
}

const mb = (b) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
// A time in the log's time zone (the one the time stamps in the files use), 24-hour clock.
const clock = (ms) => new Date(ms).toLocaleTimeString([], {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: index.settings.timeZone || undefined,
});
const dayLabel = (d) => {
  const t = new Date(`${d}T12:00:00Z`);
  return `${t.toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' })} ${d}`;
};

function setUrl() {
  const u = new URLSearchParams();
  if (kindOf() !== 'logs') u.set('kind', kindOf());
  if (sel.value) u.set('s', sel.value);
  if (current?.date) u.set('date', current.date);
  if (current?.line) u.set('line', current.line);
  if (current?.search) { u.set('q', current.search); if (all.checked) u.set('all', '1'); }
  const qs = u.toString();
  const to = qs ? `/logs?${qs}` : '/logs';
  if (quiet || to === location.pathname + location.search) history.replaceState(null, '', to);
  else history.pushState(null, '', to); // a step for the browser's Back button (popstate below)
}

// One session's day list: the current screen, then days newest first.
function renderDays() {
  const s = index.sessions.find((x) => x.name === sel.value);
  const items = s ? [
    ...(s.screen ? [{ date: 'screen', label: 'Current screen', sub: clock(s.screen.mtime) }] : []),
    ...s.days.map((d) => ({ date: d.date, label: dayLabel(d.date), sub: mb(d.bytes) })),
  ] : [];
  days.replaceChildren(...items.map((it) => {
    const b = el('button', { type: 'button' }, el('span', { textContent: it.label }), el('small', { textContent: it.sub }));
    b.dataset.date = it.date;
    b.setAttribute('aria-current', String(current?.date === it.date));
    b.addEventListener('click', () => openDay(it.date));
    return b;
  }));
  daySel.replaceChildren(...items.map((it) => new Option(`${it.label} · ${it.sub}`, it.date)));
  if (current?.date) daySel.value = current.date;
  if (!items.length) days.append(el('p', { className: 'muted', textContent: 'Nothing logged for this session yet.' }));
}

// Draw log text as blocks of lines; the coord-dash time stamps get their own style.
// hit: 1-based line number to mark and scroll to.
function renderText(body, hit) {
  const lines = body.replace(/\n$/, '').split('\n');
  const frag = document.createDocumentFragment();
  let target = null;
  for (let c = 0; c < lines.length; c += CHUNK) {
    const block = el('div', { className: 'chunk' });
    let run = [];
    const flush = () => { if (run.length) { block.append(`${run.join('\n')}\n`); run = []; } };
    for (let i = c; i < Math.min(lines.length, c + CHUNK); i++) {
      const m = lines[i].match(MARK_RE);
      if (m) {
        flush();
        block.append(el('div', { className: 'mark', textContent: `${m[2]}${m[3] ? ` · ${m[3]}` : ''}` }));
      } else if (i + 1 === hit) {
        flush();
        target = el('mark', { id: 'hit', textContent: `${lines[i]}\n` });
        block.append(target);
      } else run.push(lines[i]);
    }
    flush();
    frag.append(block);
  }
  text.replaceChildren(frag);
  if (target) {
    target.closest('.chunk').style.contentVisibility = 'visible';
    target.scrollIntoView({ block: 'center' });
  } else text.scrollTop = text.scrollHeight; // newest output at the bottom
}

async function openDay(date, hit) {
  const s = sel.value;
  if (!s) return;
  current = { s, date, line: hit };
  title.textContent = `${s} · ${kindOf() === 'replies' ? 'replies · ' : ''}${date === 'screen' ? 'current screen' : dayLabel(date)}`;
  text.textContent = 'Loading…';
  renderDays();
  setUrl();
  const wanted = current; // something else may be opened before the answer is here
  try {
    const body = await get(`/api/log?${kq()}&s=${encodeURIComponent(s)}&date=${encodeURIComponent(date)}`, 'text');
    if (current === wanted) renderText(body, hit);
  } catch (e) {
    if (current === wanted) text.textContent = `Could not load: ${e.message}`;
  }
}

// The hits of one search answer, as buttons that open the place in its day.
const hitButtons = (hits) => hits.map((h) => {
  const where = `${h.session} · ${h.date === 'screen' ? 'current screen' : dayLabel(h.date)}${h.time ? ` ${h.time}` : ''}`;
  const ctx = el('pre', {});
  for (const l of h.before) ctx.append(`${l}\n`);
  ctx.append(el('mark', { textContent: `${h.text}\n` }));
  for (const l of h.after) ctx.append(`${l}\n`);
  const b = el('button', { type: 'button', className: 'hit' }, el('strong', { textContent: where }), ctx);
  b.addEventListener('click', () => {
    sel.value = h.session;
    renderDays();
    openDay(h.date, h.line);
  });
  return b;
});

let searchNo = 0; // a newer search (or opening a day) makes answers still on their way obsolete

async function search() {
  const term = q.value.trim();
  if (term.length < 2) { q.focus(); return; }
  current = { search: term };
  setUrl();
  renderDays();
  title.textContent = `Search: “${term}” ${all.checked ? 'in all sessions' : `in ${sel.value}`}`;
  text.textContent = 'Searching…';
  const mine = ++searchNo;
  const url = `/api/log/search?${kq()}&q=${encodeURIComponent(term)}${all.checked ? '' : `&s=${encodeURIComponent(sel.value)}`}`;
  const head = el('p', { className: 'muted' });
  const more = el('button', { type: 'button', id: 'older', textContent: 'Search older' });
  let next = null;
  let count = 0;
  const step = async () => {
    more.disabled = true;
    more.textContent = 'Searching…';
    let r;
    try {
      r = await get(url + (next ? `&from=${encodeURIComponent(`${next.date}/${next.session}/${next.line || ''}`)}` : ''));
    } catch (e) {
      if (mine !== searchNo || !current?.search) return;
      if (!count && !next) text.textContent = `Search failed: ${e.message}`;
      else { more.disabled = false; more.textContent = `Search failed (${e.message}): try again`; }
      return;
    }
    if (mine !== searchNo || !current?.search) return; // you went somewhere else meanwhile
    if (!next) { text.replaceChildren(head); text.scrollTop = 0; }
    next = r.next;
    count += r.hits.length;
    head.textContent = `${count ? `${count} hit${count === 1 ? '' : 's'}, newest first` : 'No hits'}${next ? ` so far, back to ${dayLabel(next.date)}` : ''}.`;
    more.remove();
    text.append(...hitButtons(r.hits));
    if (next) { more.disabled = false; more.textContent = 'Search older'; text.append(more); }
  };
  await step();
  more.addEventListener('click', step);
}

function renderInfo() {
  const st = index.settings;
  if (index.kind === 'replies') {
    $('info').textContent = !st.enabled ? 'Replies are switched off in the config file.'
      : `Your prompts and the agents' answers, copied from the Claude Code transcripts · kept ${st.keepDays ? `${st.keepDays} days` : 'forever'}` +
        ` · now ${mb(index.totalBytes || 0)} · times in ${st.timeZone}`;
    return;
  }
  $('info').textContent = !st.enabled ? 'The agent log is switched off in the config file.'
    : `Saved every ${st.intervalSec} s · kept ${st.keepDays ? `${st.keepDays} days` : 'forever'}` +
      `${st.maxMB ? `, at most ${st.maxMB >= 1024 ? `${(st.maxMB / 1024).toFixed(1)} GB` : `${st.maxMB} MB`}` : ''}` +
      ` · now ${mb(index.totalBytes || 0)} (older days compressed) · times in ${st.timeZone}`;
}

async function load(name) {
  index = await get(`/api/logs?${kq()}`);
  const keep = name || sel.value;
  sel.replaceChildren(...index.sessions.map((s) => new Option(s.name, s.name)));
  if (!index.sessions.length) sel.append(new Option('(no logs yet)', ''));
  if (keep) { // asked for by a link, but nothing is saved for it: say so, never show another one
    if (!index.sessions.some((s) => s.name === keep)) sel.append(new Option(keep, keep));
    sel.value = keep;
  }
  renderInfo();
}

// Show the newest day of the selected session (screen log: the current screen if no day yet).
async function tryLoad(name) {
  try { await load(name); return true; } catch (e) { text.textContent = `Could not load: ${e.message}`; return false; }
}
function openNewest() {
  const s = index.sessions.find((x) => x.name === sel.value);
  renderDays();
  if (s) openDay(s.days[0]?.date || (s.screen ? 'screen' : ''));
  else {
    current = null;
    title.textContent = sel.value;
    text.textContent = index.kind === 'replies'
      ? `No replies yet for ${sel.value || 'any session'}. coord-dash copies them from the Claude Code transcript while it runs.`
      : `Nothing logged yet${sel.value ? ` for ${sel.value}` : ''}. coord-dash saves each session’s output every minute.`;
    setUrl();
  }
}
sel.addEventListener('change', openNewest);
for (const r of document.querySelectorAll('input[name="kind"]')) {
  r.addEventListener('change', async () => {
    q.placeholder = kindOf() === 'replies' ? 'Search the replies…' : 'Search the logs…';
    const keep = current?.search;
    if (!(await tryLoad())) return;
    if (keep) search();
    else openNewest();
  });
}
daySel.addEventListener('change', () => openDay(daySel.value));
$('find').addEventListener('submit', (e) => { e.preventDefault(); search(); });
$('reload').addEventListener('click', async () => {
  if (!(await tryLoad())) return;
  if (current?.search) search();
  else if (current?.date) openDay(current.date, current.line);
  else openNewest();
});

// Show what the address says (start of the page, Back and Forward).
async function show() {
  const want = new URLSearchParams(location.search);
  const kind = want.get('kind') === 'replies' ? 'replies' : 'logs';
  document.querySelector(`input[name="kind"][value="${kind}"]`).checked = true;
  q.placeholder = kind === 'replies' ? 'Search the replies…' : 'Search the logs…';
  if (!(await tryLoad(want.get('s')))) return false;
  if (want.get('q')) {
    q.value = want.get('q');
    all.checked = want.get('all') === '1';
    quietly(search);
  } else if (want.get('date') && index.sessions.some((x) => x.name === sel.value)) {
    quietly(() => openDay(want.get('date'), Number(want.get('line')) || undefined));
  } else quietly(openNewest);
  return true;
}
window.addEventListener('popstate', show);
(async () => { if (!(await show())) CoordDash.startFailed(); })();
