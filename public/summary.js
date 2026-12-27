// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Summary page: what every agent did in a period, who needs you, how much of the plan's allowance
// it took, and problems with the server (src/summary.js counts it from the history).
// All text from the sessions is inserted as text, or drawn by the Markdown viewer (md.js).
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false && k !== ''));
  return e;
};
const enc = encodeURIComponent;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const span = (ms) => { const m = Math.round(ms / 60e3); return m < 1 ? 'under a minute' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`; };
const PERIODS = ['night', 'day', 'yesterday', 'week'];
let tz;
let period = new URLSearchParams(location.search).get('period');
if (!PERIODS.includes(period)) period = 'night';
let loadedAt = 0;
let nightFrom = null;

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz });
const dayOf = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: tz });
const when = (ms) => `${new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz })}, ${clock(ms)}`;
const link = (text, href, cls = 'btn') => el('a', { className: cls, href, textContent: text });

function buttons() {
  const label = { night: `Since last evening${nightFrom ? ` (${nightFrom})` : ''}`, day: 'Last 24 hours', yesterday: 'Yesterday', week: 'Last 7 days' };
  $('periods').replaceChildren(...PERIODS.map((p) => {
    const b = el('button', { type: 'button', textContent: label[p] });
    b.dataset.period = p;
    b.setAttribute('aria-pressed', String(p === period));
    return b;
  }));
}

function lead(s) { // the lines at the top: what matters first
  const waiting = s.agents.filter((a) => s.current && a.now?.needsYou);
  const worked = s.agents.filter((a) => a.workedMs >= 60e3);
  const t = s.totals;
  const items = [];
  const add = (level, ...kids) => items.push(el('li', { className: `lvl-${level}` }, el('span', { className: 'dot' }), el('span', {}, ...kids)));
  if (s.current) {
    if (waiting.length) add('warn', `${waiting.length === 1 ? '1 agent needs' : `${waiting.length} agents need`} you: ${waiting.map((a) => a.name).join(', ')}. `, link('Answer →', '/overview#inbox', 'inlink'));
    else add('ok', 'Nobody is waiting for you.');
  }
  const total = [plural(t.commits, 'commit'), `${plural(t.files, 'file')} changed`, plural(t.tests, 'test run')].filter((x) => !x.startsWith('0 ')).join(', ');
  add('ok', worked.length ? `${plural(worked.length, 'agent')} worked, ${span(t.workedMs)} in total${total ? `: ${total}` : ''}.` : `No agent worked for longer than a minute${total ? ` (${total})` : ''}.`);
  const failing = s.agents.filter((a) => a.lastTest && !a.lastTest.ok);
  if (failing.length) add('bad', `The last test run failed: ${failing.map((a) => a.name).join(', ')}.`);
  if (t.errors) add('warn', `${plural(t.errors, 'error')}: ${s.agents.filter((a) => a.errors).map((a) => a.name).join(', ')}.`);
  for (const i of s.server) add(i.level, `Server: ${i.label} ${i.value}${i.note ? ` (${i.note})` : ''}.`);
  if (s.usage) add('ok', `Weekly Claude allowance: ${Math.round(s.usage.used)} points used in this period, ${s.usage.reset ? 'a new week has begun, ' : ''}${s.usage.end === null ? 'no numbers of it yet' : `now at ${Math.round(s.usage.end)}%`}.`);
  return el('ul', { className: 'lead' }, ...items);
}

function agent(a, s) {
  const facts = [
    a.workedMs >= 60e3 ? `worked ${span(a.workedMs)}` : null,
    a.prompts ? `${plural(a.prompts, 'message')} from you` : null,
    a.replies ? plural(a.replies, 'reply', 'replies') : null,
    a.files ? `${plural(a.files, 'file')} changed` : null,
    a.commands ? plural(a.commands, 'command') : null,
    a.tests ? `${plural(a.tests, 'test run')}${a.testsFailed ? ` (${a.testsFailed} failed${a.lastTest?.ok ? ', the last one passed' : ''})` : ''}` : null,
    a.subagents ? plural(a.subagents, 'sub-agent') : null,
    a.asked ? `asked you ${a.asked === 1 ? 'once' : `${a.asked} times`}` : null,
  ].filter(Boolean).join(' · ');
  const reply = a.lastReply?.text ? el('details', { className: 'lastreply' },
    el('summary', {}, `Last reply, ${s.to - s.from > 26 * 3600e3 || dayOf(a.lastReply.time) !== dayOf(s.to - 1) ? when(a.lastReply.time) : clock(a.lastReply.time)}`),
    el('div', { className: 'md' }, CoordDashMd.render(CoordDashMd.parse(a.lastReply.text), { link: () => null, image: () => null })),
    link('In the replies →', `/logs?kind=replies&s=${enc(a.name)}&date=${enc(dayOf(a.lastReply.time))}`)) : null;
  if (reply && s.agents.length <= 4) reply.open = true;
  const more = a.commitCount - a.commits.length;
  return el('article', { className: `card${s.current && a.now ? ` s-${a.now.state}` : ''}` },
    el('div', { className: 'row' },
      el('strong', { className: 'cname', textContent: a.name }),
      s.current && a.now ? el('span', { className: 'chip', textContent: `now: ${a.now.label}` }) : null,
      s.current && a.tasks ? el('span', { className: 'muted', textContent: `tasks ${a.tasks.done} of ${a.tasks.total} done` }) : null,
      el('span', { className: 'spacer' }),
      el('span', { className: 'two' }, link('History', `/history?s=${enc(a.name)}&date=${enc(dayOf(s.to - 1))}`), link('Open', `/?focus=${enc(a.name)}`))),
    el('p', { className: 'sfacts', textContent: facts ? `${facts[0].toUpperCase()}${facts.slice(1)}` : 'Nothing new in this period.' }),
    s.current && a.now?.needsYou && a.now.question ? el('pre', { className: 'detail', textContent: a.now.question }) : null,
    a.lastTest && !a.lastTest.ok ? el('p', { className: 'err', textContent: `The last test run failed (${when(a.lastTest.time)}).` }) : null,
    a.lastError ? el('p', { className: 'err', textContent: `${a.errors > 1 ? `${a.errors} errors, the last one` : 'Error'} ${when(a.lastError.time)}: ${a.lastError.text}` }) : null,
    a.commits.length ? el('ul', { className: 'commits' }, ...[...a.commits].reverse().map((c) => el('li', {}, el('a', { href: `/changes?root=${enc(a.name)}&sha=${enc(c.sha)}`, textContent: c.title }))), more > 0 ? el('li', { className: 'muted', textContent: `and ${more} more` }) : null) : null,
    reply);
}

let turn = 0;
async function load() {
  const mine = ++turn;
  buttons();
  $('sm-body').setAttribute('aria-busy', 'true');
  let s;
  try {
    const r = await fetch(`/api/summary?period=${enc(period)}`);
    if (r.status === 401) { CoordDash.login(); return; }
    s = await r.json();
    if (!r.ok) throw new Error(s.error || `HTTP ${r.status}`);
  } catch (e) {
    if (mine !== turn) return;
    $('sm-when').textContent = e.message;
    if (!loadedAt) CoordDash.startFailed(); else $('sm-body').replaceChildren();
    return;
  } finally { if (mine === turn) $('sm-body').removeAttribute('aria-busy'); }
  if (mine !== turn) return; // another period was chosen meanwhile
  loadedAt = Date.now();
  tz = s.timeZone;
  nightFrom = s.nightFrom;
  buttons();
  $('sm-when').textContent = `${when(s.from)} to ${s.current ? `now (${clock(s.to)})` : when(s.to)} · times in ${tz}${s.historyOn ? '' : ' · the history is switched off, so nothing new is counted'}`;
  $('sm-body').replaceChildren(lead(s), ...s.agents.map((a) => agent(a, s)),
    ...(s.quiet.length ? [el('p', { className: 'muted', textContent: `Nothing happened: ${s.quiet.join(', ')}` })] : []));
}

$('periods').addEventListener('click', (e) => {
  const p = e.target.closest('button')?.dataset.period;
  if (!p || p === period) return;
  period = p;
  history.replaceState(null, '', p === 'night' ? '/summary' : `/summary?period=${p}`);
  load().then(() => $('periods').querySelector('[aria-pressed="true"]')?.focus());
});
$('again').addEventListener('click', load);
// opened again on the phone after a while: count again
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - loadedAt > 60e3) load(); });
load();
