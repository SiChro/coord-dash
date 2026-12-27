// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Overview: one card per session and the "Needs you" inbox, refreshed every 3 s.
// All text from the sessions is inserted as text (textContent), never as HTML.
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return e;
};
let tz;
let waiting = {}; // session → messages waiting to be sent when idle
let controls = { readOnly: false, readOnlySessions: [] };

const clock = (ms, zone = tz) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: zone });
// "5 min", "2 h 10 min", … (never "0 min": under a minute is "under a minute")
function ago(ms, now) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'under a minute';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60 ? `${m % 60} min` : ''}`.trim();
  return `${Math.round(h / 24)} days`;
}
// "in 3 days 21 h", "in 40 min"
function until(ms, now) {
  const m = Math.max(1, Math.round((ms - now) / 60e3));
  if (m < 60) return `in ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `in ${h} h${m % 60 ? ` ${m % 60} min` : ''}`;
  const d = Math.floor(h / 24);
  return `in ${d} day${d === 1 ? '' : 's'}${h % 24 ? ` ${h % 24} h` : ''}`;
}
const dayClock = (ms, now) => {
  const day = (x) => new Date(x).toLocaleDateString('en-CA', { timeZone: tz });
  return `${day(ms) === day(now) ? '' : `${new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz })}, `}${clock(ms)}`;
};
const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const link = (text, href, cls = 'btn') => el('a', { className: cls, href, textContent: text });
const enc = encodeURIComponent;

function detailText(c) {
  if (c.permission) return [...(c.permission.context || []), c.permission.question, ...(c.permission.options || [])].filter(Boolean).join('\n');
  return c.question || c.error || '';
}

const keyed = (key, node) => { node.dataset.key = key; return node; };

// ---- answering in "Needs you": a button per choice of a dialog (the server presses its number,
// if exactly this dialog is still on the agent's screen), or a box for a written answer.
const drafts = CoordDash.drafts; // shared with the message boxes of the Live page
const writing = new Set(); // agents with an answer begun on this page: they stay until it is sent or cleared
const busy = new Set(); // an answer is on its way
const said = new Map(); // agent → { id, text, bad }: what became of the last answer, shown until it asks something else
const isLocked = (name) => controls.readOnly || controls.readOnlySessions.includes(name);
const about = (c) => c.answers?.id || `${c.state} ${c.since}`;

function answerBox(c) {
  const note = said.get(c.name);
  const out = [];
  if (isLocked(c.name)) return [el('p', { className: 'help', textContent: '🔒 Read-only: answering is switched off.' })];
  const a = c.answers;
  if (a) {
    const direct = a.complete ? a.options.filter((o) => o.direct) : [];
    if (direct.length) {
      out.push(el('div', { className: 'answers' }, ...direct.map((o) => {
        const b = el('button', { type: 'button', className: 'answer', disabled: busy.has(c.name) || (note && !note.bad), textContent: `${o.n}. ${o.label}` });
        Object.assign(b.dataset, { n: o.n, id: a.id });
        return b;
      })));
    }
    if (!a.complete) out.push(el('p', { className: 'help', textContent: `No buttons for this question: ${a.problem} Open the agent to read and answer it.` }));
    else if (direct.length < a.options.length) out.push(el('p', { className: 'help', textContent: 'The other choices need the terminal: open the agent.' }));
  } else if (c.canWrite || writing.has(c.name)) {
    const ta = el('textarea', { rows: 2, placeholder: 'Your answer…' });
    ta.setAttribute('aria-label', `Your answer to ${c.name}`);
    out.push(el('form', { className: 'reply-form' }, ta, el('button', { type: 'submit', className: 'primary', disabled: busy.has(c.name), textContent: 'Send' })));
  }
  if (note) out.push(el('p', { className: note.bad ? 'err' : 'help', textContent: note.text }));
  return out;
}

const list = $('inbox-list');
// A button that has just appeared or moved (another question, a line more above it, …) may not be
// the one you were aiming at: taps don't count for a moment, nor if it changed under your finger.
let movedAt = 0;
let places = '';
let pressed = null;
const which = (b) => `${b.closest('.inbox-item').dataset.key} ${b.dataset.id} ${b.dataset.n}`;
function watchPlaces() {
  const now = [...list.querySelectorAll('button.answer')].map((b) => { const r = b.getBoundingClientRect(); return `${which(b)} ${Math.round((r.top + scrollY) / 4)} ${Math.round(r.height / 4)}`; }).join('\n');
  if (now !== places) movedAt = performance.now();
  places = now;
}
setInterval(watchPlaces, 200);
document.addEventListener('pointerdown', (e) => { const b = e.target.closest?.('#inbox-list button.answer'); pressed = b ? which(b) : null; });
document.addEventListener('pointercancel', () => { pressed = null; }); // it became a scroll
async function reply(name, id, fn, done) {
  if (busy.has(name)) return;
  busy.add(name);
  said.delete(name);
  draw();
  try {
    await fn();
    said.set(name, { id, text: done, at: Date.now() });
  } catch (err) {
    said.set(name, { id, bad: true, text: err.message });
  }
  busy.delete(name);
  await refresh();
}
list.addEventListener('click', (e) => {
  const b = e.target.closest('button.answer');
  if (!b || b.disabled) return;
  const name = b.closest('.inbox-item').dataset.key;
  watchPlaces();
  const other = pressed !== null && pressed !== which(b);
  pressed = null;
  if (other || performance.now() - movedAt < 800) {
    said.set(name, { id: b.dataset.id, bad: true, text: 'This list changed just as you tapped, so nothing was sent. Please look again.' });
    draw();
    return;
  }
  const { id } = b.dataset;
  const n = Number(b.dataset.n);
  const c = last.needsYou.find((x) => x.name === name);
  const o = c?.answers?.id === id && c.answers.options.find((x) => x.n === n);
  if (!o) return;
  if (o.lasting && !confirm(`“\u202d${o.label}\u202c”\n\nThis may allow more than this one step. Send it to ${name}?`)) return;
  reply(name, id, () => post('/api/answer', { s: name, id, n }), `Answered: ${n}. ${o.label}`);
});
list.addEventListener('input', (e) => {
  if (e.target.nodeName !== 'TEXTAREA') return;
  const name = e.target.closest('.inbox-item').dataset.key;
  drafts.set(name, e.target.value);
  if (e.target.value.trim()) writing.add(name); else writing.delete(name);
});
list.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = e.target.closest('.inbox-item').dataset.key;
  const ta = e.target.querySelector('textarea');
  const text = ta.value;
  if (!text.trim()) { ta.focus(); return; }
  const c = cards.find((x) => x.name === name);
  const sent = () => {
    const box = [...list.children].find((x) => x.dataset.key === name)?.querySelector('textarea'); // may be a new one by now
    if (drafts.get(name) !== text) return; // you went on writing
    if (box) box.value = '';
    writing.delete(name);
    drafts.set(name, '');
  };
  reply(name, c ? about(c) : '', async () => {
    try { await post('/api/send', { s: name, text, enter: true }); } catch (err) {
      if (err.code === 'typed') sent(); // it is in the agent's own input box now
      else if (err.code) err.message += ' Nothing was sent: open the agent.';
      throw err;
    }
    sent();
  }, 'Sent.');
});

function inboxItem(c, now) {
  return keyed(c.name, el('article', { className: `inbox-item s-${c.state}${pointed === c.name ? ' wanted' : ''}` },
    el('div', { className: 'row' },
      el('strong', { textContent: c.name }),
      el('span', { className: 'chip', textContent: c.label }),
      el('span', { className: 'muted', textContent: `for ${ago(c.since, now)}` }),
      el('span', { className: 'spacer' }),
      link(c.answers || c.canWrite || !c.needsYou ? 'Open →' : 'Answer →', `/?focus=${enc(c.name)}`, c.answers || c.canWrite || !c.needsYou ? 'btn' : 'btn primary')),
    // with buttons below, all of the question, never only the part that fits a small box
    // (always there, if empty then hidden: so the box below stays in place while you type in it)
    el('pre', { className: c.answers ? 'detail full' : 'detail', textContent: c.answers?.text || detailText(c), hidden: !c.answers && !detailText(c) }),
    ...answerBox(c)));
}

// Its task list: what it does now is always visible, all of it after a tap. (A list you opened
// stays open through the refresh.)
const openLists = new Set();
$('cards').addEventListener('toggle', (e) => {
  const name = e.target.closest?.('.card')?.dataset.key;
  if (!name || !e.target.matches('details.tasks')) return;
  if (e.target.open) openLists.add(name); else openLists.delete(name);
}, true);
const TASK = { completed: ['✓', 'done'], in_progress: ['▶', 'in progress'], pending: ['○', 'to do'] };
function taskBox(c) {
  if (!c.tasks) return null;
  const done = c.tasks.filter((t) => t.status === 'completed').length;
  return el('details', { className: 'tasks', open: openLists.has(c.name) },
    el('summary', { textContent: `Tasks: ${done} of ${c.tasks.length} done` }),
    el('ul', {}, ...c.tasks.map((t) => el('li', { className: `t-${t.status}` },
      el('span', { className: 'tmark', textContent: TASK[t.status][0], title: TASK[t.status][1] }),
      el('span', { className: 'visually-hidden', textContent: `${TASK[t.status][1]}: ` }),
      el('span', { textContent: t.status === 'in_progress' ? t.doing : t.text })))));
}

// How much of the plan's allowance is used (src/usage.js).
function allowance(u, now) {
  const known = u.windows.filter((w) => w.used !== null || w.ended);
  const rows = known.map((w) => {
    if (w.ended) {
      return keyed(w.id, el('div', { className: 'allow' }, el('div', { className: 'row' }, el('strong', { textContent: w.label })),
        el('p', { className: 'help', textContent: `Has started again since the last numbers (${dayClock(w.at, now)}). New ones come with an agent’s next answer.` })));
    }
    const used = Math.round(w.used);
    const facts = [];
    if (w.limited) facts.push(w.resetsAt ? `Limit reached: the agents can go on ${dayClock(w.resetsAt, now)} (${until(w.resetsAt, now)}).` : 'Limit reached.');
    else {
      if (w.resetsAt) facts.push(`Starts again ${dayClock(w.resetsAt, now)} (${until(w.resetsAt, now)}).`);
      if (w.id === 'seven_day' && w.resetsAt) facts.push(`${Math.round(100 - Math.min(100, Math.max(0, ((w.resetsAt - now) / w.ms) * 100)))}% of the week is over.`);
    }
    facts.push(w.unsure ? 'From before the display was switched on, so it may be old; the next answer brings new numbers.' : `As of ${dayClock(w.at, now)}.`);
    const bar = el('progress', { max: 100, value: used });
    bar.setAttribute('aria-label', `${w.label}: ${used}% used`);
    return keyed(w.id, el('div', { className: `allow${w.limited ? ' lvl-bad' : w.used >= u.warnPct ? ' lvl-warn' : ''}` },
      el('div', { className: 'row' }, el('strong', { textContent: w.label }), el('span', { className: 'spacer' }), el('span', { textContent: `${w.limited || w.used >= u.warnPct ? '⚠ ' : ''}${used}% used, ${100 - used}% left` })),
      bar, el('p', { className: 'help', textContent: facts.join(' ') })));
  });
  if (!u.setUp) {
    if (CoordDash.me.owner) rows.push(el('p', { className: 'help' }, 'Claude Code only tells coord-dash how much of your plan is used after you switch that on once. In coord-dash’s folder on this machine, ',
      el('code', { textContent: 'node setup-claude.js' }), ' shows what it would change, and ', el('code', { textContent: 'node setup-claude.js --usage' }), ' switches it on.'));
  } else if (!known.length) rows.push(el('p', { className: 'help', textContent: 'Switched on, but no numbers yet: they come with an agent’s next answer (only with a Claude subscription, not with an API key).' }));
  if (u.tokensToday) rows.push(el('p', { className: 'help', textContent: `Written by the agents today: ${tokens(u.tokensToday)} tokens.` }));
  return rows;
}

// A run of the orchestrator that waits for you
function runItem(r, now) {
  const calm = ['awaiting_approval', 'ready', 'asks'].includes(r.state);
  return keyed(`run-${r.id}`, el('article', { className: `inbox-item s-${calm ? 'question' : 'permission'}` },
    el('div', { className: 'row' },
      el('strong', { textContent: r.project }),
      el('span', { className: 'chip', textContent: r.label }),
      el('span', { className: 'muted', textContent: `${r.dev === true ? 'Development' : 'Orchestrator'} · for ${ago(r.since, now)}` }),
      el('span', { className: 'spacer' }),
      link(r.state === 'asks' ? 'Answer →' : calm ? 'Decide →' : 'Look →', r.dev === true ? `/chat?dev=${enc(r.id)}` : `/orchestrator?run=${enc(r.id)}`, 'btn primary')),
    el('pre', { className: 'detail', textContent: [r.goal, r.reason].filter(Boolean).join('\n') })));
}

function card(c, now) {
  const facts = el('dl', {});
  const fact = (k, v) => { if (v !== null && v !== undefined && v !== '') facts.append(el('dt', { textContent: k }), el('dd', { textContent: v })); };
  fact('Last activity', c.lastActivity ? `${clock(c.lastActivity)} (${ago(c.lastActivity, now)} ago)` : null);
  fact(c.task?.from === 'tasks' ? 'Current task' : 'Last prompt', c.task?.text);
  fact('Background tasks', c.background === null || c.background === undefined ? null : String(c.background));
  const share = c.contextShare;
  fact('Context', c.context ? `${tokens(c.context)}${share?.size ? ` of ${tokens(share.size)}` : ''} tokens${share?.size ? ` (${Math.round((c.context / share.size) * 100)}%)` : ''}` : null);
  fact('Plan limit', c.state === 'error' && c.limit?.resetsAt > now ? `reached; goes on ${dayClock(c.limit.resetsAt, now)} (${until(c.limit.resetsAt, now)})` : null);
  fact('Output today', c.outputToday ? `${tokens(c.outputToday)} tokens` : null);
  fact('Claude Code', [c.version, c.title ? `“${c.title}”` : null].filter(Boolean).join(' · ') || null);
  fact('Waiting to send', waiting[c.name] ? `${waiting[c.name]} message${waiting[c.name] === 1 ? '' : 's'} (when idle)` : null);
  const locked = isLocked(c.name);
  return keyed(c.name, el('article', { className: `card s-${c.state}` },
    el('div', { className: 'row' },
      el('span', { className: 'dot' }),
      el('strong', { className: 'cname', textContent: c.name }),
      el('span', { className: 'chip', textContent: c.label }),
      el('span', { className: 'muted', textContent: `for ${ago(c.since, now)}` }),
      locked ? el('span', { className: 'chip', textContent: '🔒 read-only', title: 'No input from the dashboard' }) : null),
    el('p', { className: 'reason muted', textContent: `${c.reason}${c.catchingUp ? ' · still reading the transcript' : ''}${
      c.how === 'shared-folder' ? ' · transcript unknown: another session works in the same folder' : ''}` },
    ' ', !CoordDash.me.owner ? '' : el('button', { type: 'button', className: 'linkbtn wrong', textContent: 'Wrong?', title: 'Report that this status is wrong' })),
    // the question or prompt itself is in "Needs you" above; an error is short enough to repeat
    c.error ? el('pre', { className: 'detail', textContent: c.error }) : null,
    facts,
    taskBox(c),
    c.state === 'missing' ? null : el('div', { className: 'row actions' },
      link('Open', `/?focus=${enc(c.name)}`),
      link('Replies', `/logs?kind=replies&s=${enc(c.name)}`),
      link('History', `/history?s=${enc(c.name)}`),
      link('Changes', `/changes?root=${enc(c.name)}`),
      link('Files', `/files?root=${enc(c.name)}`),
      link('Log', `/logs?s=${enc(c.name)}`))));
}

// ---- "Wrong status?": keep what coord-dash saw, and what it should have said. The dialog is
// outside the cards, which are refreshed every 3 s.
const STATES = [['working', 'Working'], ['permission', 'Needs permission'], ['question', 'Waiting for my answer'], ['idle', 'Idle (finished, asks nothing)'],
  ['error', 'Stopped with an error'], ['sessions', 'Shows its list of conversations'], ['no-claude', 'Claude is not running'], ['other', 'Something else']];
let report = null; // { id } of the report being filled in
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify(body) });
  if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { code: j.code || null });
  return j;
}
let cards = []; // as shown last
$('cards').addEventListener('click', async (e) => {
  if (!e.target.closest('.wrong')) return;
  const c = cards.find((x) => x.name === e.target.closest('.card').dataset.key);
  if (!c) return;
  try { report = await post('/api/reports', { s: c.name }); } catch (e) { alert(`Could not save a report: ${e.message}`); return; }
  $('wrong-what').textContent = `coord-dash says “${c.name}” is: ${c.label} (${c.reason}).`;
  $('wrong-opts').replaceChildren($('wrong-opts').querySelector('legend'), ...STATES.filter(([k]) => k !== c.state).map(([k, l]) =>
    el('label', { className: 'opt' }, el('input', { type: 'radio', name: 'should', value: k }), ` ${l}`)));
  $('wrong-note').value = '';
  $('wrong-err').textContent = '';
  $('wrong').showModal();
});
$('wrong-save').addEventListener('click', async (e) => {
  e.preventDefault();
  const should = document.querySelector('#wrong-opts input:checked')?.value;
  if (!should) { $('wrong-err').textContent = 'Please choose one of the lines above.'; return; }
  try {
    await post('/api/reports/answer', { id: report.id, should, note: $('wrong-note').value });
    report = null;
    $('wrong').close();
  } catch (err) { $('wrong-err').textContent = `Not saved: ${err.message}`; }
});
$('wrong-cancel').addEventListener('click', () => $('wrong').close());
$('wrong').addEventListener('close', () => { // cancelled (also with Esc): forget the evidence again
  if (report) post('/api/reports/delete', { id: report.id }).catch(() => {});
  report = null;
});

async function refresh() {
  let j;
  try {
    const r = await fetch('/api/status');
    if (r.status === 401) { CoordDash.login(); return; }
    j = await r.json();
  } catch {
    return; // the bar at the top says so (nav.js)
  }
  tz = j.timeZone;
  waiting = j.waiting || {};
  controls = j.controls || controls;
  last = j;
  cards = j.cards;
  draw();
}

let last = null; // the status shown
const filled = new WeakSet(); // the boxes that have their draft
let pointed = null; // the agent a notification was about
let wanted = new URLSearchParams(location.search).get('focus'); // from a notification: show this agent's question
function draw() {
  const j = last;
  const now = j.now;
  // an answer you have begun stays, also when the agent goes on without it
  const runs = j.orchestrator?.needsYou || [];
  const items = [...j.needsYou, ...j.cards.filter((c) => !c.needsYou && writing.has(c.name))];
  for (const [name, s] of said) {
    const c = cards.find((x) => x.name === name);
    // it asks something else now, or (after a while) the same thing again
    if (!busy.has(name) && (!c || about(c) !== s.id || (!s.bad && Date.now() - s.at > 8000))) said.delete(name);
  }
  // in place: reading a long question, selecting text or a slow tap must survive the refresh
  CoordDash.morphChildren(list, [...items.map((c) => inboxItem(c, now)), ...runs.map((r) => runItem(r, now))]);
  for (const it of list.children) { // a box that is new on the page gets back what you had written
    const ta = it.querySelector('textarea');
    if (ta && !filled.has(ta)) { filled.add(ta); ta.value = drafts.get(it.dataset.key); if (ta.value.trim()) writing.add(it.dataset.key); }
  }
  const note = $('inbox-note');
  if (wanted) {
    const it = [...list.children].find((x) => x.dataset.key === wanted);
    if (it) { pointed = wanted; it.classList.add('wanted'); it.scrollIntoView({ block: 'nearest' }); } else {
      note.textContent = /^[A-Za-z0-9_-]{1,64}$/.test(wanted) ? `${wanted} is not waiting for you any more.` : '';
      note.hidden = !note.textContent;
    }
    wanted = null;
    history.replaceState(null, '', location.pathname);
  }
  $('inbox').hidden = items.length + runs.length === 0 && note.hidden;
  watchPlaces();
  CoordDash.morphChildren($('cards'), (j.cards.length ? j.cards.map((c) => card(c, now))
    : [el('p', { className: 'muted', textContent: j.running ? 'No tmux sessions found.' : 'The status monitor is not running.' })]));
  const plan = j.usage ? allowance(j.usage, now) : [];
  $('allowance').hidden = !plan.length;
  CoordDash.morphChildren($('allowance-body'), plan);
  $('ovinfo').textContent = `Updated ${clock(now)} · times in ${tz}`;
}

// Server health in detail (the strip under the header shows the short version).
async function server() {
  if (!CoordDash.may('settings') && !(CoordDash.may('see') && CoordDash.me.rights.all)) { $('server').hidden = true; return; }
  let h;
  try {
    const r = await fetch('/api/health');
    if (!r.ok) return;
    h = await r.json();
  } catch { return; }
  const days = Math.floor(h.uptime / 86400);
  const rows = h.items.map((i) => el('tr', { className: `lvl-${i.level}` },
    el('td', {}, el('span', { className: 'dot' })),
    el('td', { textContent: i.label }),
    el('td', { className: 'hv', textContent: i.value }),
    el('td', { className: 'muted', textContent: i.note || '' })));
  $('server-body').replaceChildren(
    el('table', { className: 'htable' }, el('tbody', {}, ...rows)),
    el('p', { className: 'muted', textContent: `${h.host} · running for ${days ? `${days} days` : `${Math.round(h.uptime / 3600)} h`} · coord-dash uses ${Math.round(h.self.rss / 1048576)} MB · checked ${clock(h.time, h.timeZone)} · limits on the Settings page` }));
  if (location.hash === '#server' && !server.scrolled) { server.scrolled = true; $('server').scrollIntoView(); } // from the strip
}

refresh();
server();
setInterval(() => { if (!document.hidden) refresh(); }, 3000);
setInterval(() => { if (!document.hidden) server(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
