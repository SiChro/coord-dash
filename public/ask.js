// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Ask page: a question about the history, answered by a language model on this machine
// (src/ask.js), with the entries it read. The answer is drawn by the Markdown viewer (md.js),
// without links or images: the only links are the numbers, which lead to the History page.
// Questions and answers stay in this browser tab (sessionStorage) and are not kept by coord-dash.
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false && k !== ''));
  return e;
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const KIND = { prompt: 'you wrote', reply: 'reply', command: 'command', test: 'tests', edit: 'file', agent: 'sub-agent', commit: 'commit', attention: 'state', error: 'error' };
const IDEAS = ['What happened last night?', 'Which tests are failing at the moment?', 'What did the agents finish this week?', 'Which decisions did I make yesterday?'];
const KEEP = 'coord-dash.answers';
const MAX_KEPT = 15;
let tz;
let running = null; // the question being answered: { stop }
let kept = [];
try { kept = JSON.parse(sessionStorage.getItem(KEEP) || '[]'); } catch { /* start empty */ }
if (!Array.isArray(kept)) kept = [];

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz });
const when = (ms) => `${new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz })}, ${clock(ms)}`;
const dayName = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const entry = (s) => `/history?${new URLSearchParams({ s: s.session, date: s.day, ev: `e${s.id}` })}`;

function save() {
  kept = kept.slice(0, MAX_KEPT);
  try { sessionStorage.setItem(KEEP, JSON.stringify(kept)); } catch { /* full or private mode: only this page has them */ }
}

// "[3]", "[3, 7]" and "[3-5]" → links to the entries; numbers without an entry are left out.
function cite(box, sources) {
  const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  const texts = [];
  while (walk.nextNode()) if (!walk.currentNode.parentElement.closest('code, pre')) texts.push(walk.currentNode);
  for (const t of texts) {
    const parts = t.data.split(/\[(\d{1,3}(?:\s*[–-]\s*\d{1,3})?(?:\s*[,;]\s*\d{1,3}(?:\s*[–-]\s*\d{1,3})?)*)\]/);
    if (parts.length < 2) continue;
    t.replaceWith(...parts.flatMap((p, i) => {
      if (i % 2 === 0) return p ? [document.createTextNode(p)] : [];
      const list = p.split(/[,;]/).flatMap((x) => {
        const [a, b = a] = x.split(/[–-]/).map(Number);
        return Array.from({ length: Math.max(0, Math.min(b - a + 1, 60)) }, (_, k) => a + k);
      }).map((n) => sources[n - 1]).filter(Boolean);
      if (!list.length && /[\p{L}\p{N}_]$/u.test(parts[i - 1])) return [document.createTextNode(`[${p}]`)]; // "list[99]" is no citation
      return list
        .map((s) => el('a', { className: 'cite', href: entry(s), textContent: String(s.n), title: `${s.session}, ${when(s.time)}: ${s.title}` }));
    }));
  }
}

const source = (s) => el('li', { value: s.n }, el('a', { href: entry(s) }, el('span', { className: 'muted', textContent: `${when(s.time)} · ${s.session} · ${KIND[s.kind] || s.kind} ` }), s.title));

function looked(a) { // what was searched
  const s = a.search;
  if (!s) return '';
  const days = s.since ? `${when(s.since)} to ${when(s.until)}` : s.from || s.to ? (s.from === s.to ? dayName(s.from) : `${s.from ? dayName(s.from) : 'the beginning'} to ${s.to ? dayName(s.to) : 'today'}`) : 'all days';
  return `Searched: ${s.session || 'all agents'}, ${days}${s.words.length ? `, words: ${s.words.join(', ')}` : ''}${s.widened ? ' (then further, because little was found)' : ''}${s.open ? ', and what the agents left open' : ''}`;
}

function draw(a) {
  const sources = a.sources || [];
  const body = el('div', { className: 'answer md' });
  if (a.text) {
    body.append(CoordDashMd.render(CoordDashMd.parse(a.text.replace(/^[\s\S]*<\/think>/, '')), { textOnly: true }));
    cite(body, sources);
  }
  const cited = sources.filter((s) => (a.cited || []).includes(s.n));
  const rest = sources.filter((s) => !cited.includes(s));
  const missed = a.search?.open && a.text && !a.stopped && !a.error ? rest.filter((s) => s.left).slice(-8).reverse() : [];
  const notes = [];
  if (a.nothing) notes.push('Nothing in the history fits this question.');
  if (a.stopped) notes.push('Stopped.');
  if (a.cut) notes.push('The answer was too long and ends early.');
  if (a.ended && a.text && !a.stopped && !a.error && !cited.length) notes.push('The answer names no entry of the history: check it before you rely on it.');
  const box = el('article', { className: 'qa' },
    el('h2', { textContent: a.question }),
    a.who ? el('p', { className: 'muted', textContent: `About ${a.who} only` }) : null,
    body,
    a.error ? el('p', { className: 'err', textContent: a.error }) : null,
    ...notes.map((n) => el('p', { className: 'note', textContent: n })),
    cited.length ? el('div', { className: 'sources' }, el('h3', { textContent: 'From these entries' }), el('ol', {}, ...cited.map(source))) : null,
    a.ended && missed.length ? el('div', { className: 'sources' }, el('h3', { textContent: 'Not mentioned in the answer, perhaps still open' }),
      el('ol', {}, ...missed.map((s) => el('li', { value: s.n }, el('a', { href: entry(s) }, el('span', { className: 'muted', textContent: `${when(s.time)} · ${s.session} ` }), s.left))))) : null,
    a.ended && (rest.length || a.search) ? el('details', { className: 'more' }, el('summary', { textContent: rest.length ? `${plural(rest.length, 'more entry', 'more entries')} read, and what was searched` : 'What was searched' }),
      el('p', { className: 'muted', textContent: looked(a) }), rest.length ? el('ol', {}, ...rest.map(source)) : null) : null,
    a.ended ? el('p', { className: 'muted small', textContent: [when(a.at), a.model, a.seconds ? `${a.seconds} s` : '', 'written by an AI, which can be wrong'].filter(Boolean).join(' · ') }) : null);
  box.dataset.key = String(a.at);
  return box;
}

function show(a) { // one answer; the others stay as they are (opened details, a selection)
  const old = [...$('answers').children].find((x) => x.dataset.key === String(a.at));
  if (old) CoordDash.morphChildren(old, [...draw(a).childNodes]); else $('answers').prepend(draw(a));
  $('ideas').hidden = true;
}

function status(text) { $('ask-status').textContent = text; }

function busy(on) {
  $('go').textContent = on ? 'Stop' : 'Ask';
  $('go').classList.toggle('primary', !on);
}

async function ask(question) {
  const who = $('who').value;
  const a = { at: Date.now(), question, who, text: '', sources: [], cited: [] };
  const stop = new AbortController();
  running = { stop };
  busy(true);
  kept.unshift(a);
  show(a);
  const steps = { plan: 'Working out what to look for…', answer: () => `Reading ${plural(a.sources.length, 'entry', 'entries')}…` };
  status(steps.plan);
  let due = 0;
  const soon = () => { due ||= requestAnimationFrame(() => { due = 0; show(a); }); };
  const on = (e) => {
    if (e.type === 'step') { if (e.model) a.model = `${e.model} (${e.engine})`; status(typeof steps[e.step] === 'function' ? steps[e.step]() : steps[e.step]); }
    else if (e.type === 'search') a.search = e;
    else if (e.type === 'sources') a.sources = e.sources;
    else if (e.type === 'text') { if (!a.text) status('Writing…'); a.text += e.text; soon(); }
    else if (e.type === 'done') { Object.assign(a, { cited: e.cited, cut: e.cut, nothing: !!e.nothing, ended: true }); }
    else if (e.type === 'error') a.error = e.error;
  };
  try {
    const r = await fetch('/api/ask', { method: 'POST', signal: stop.signal, headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify({ question, s: who || undefined }) });
    if (r.status === 401) { CoordDash.drafts.set('/ask', question); CoordDash.login(); return; }
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    const decoder = new TextDecoder();
    const reader = r.body.getReader();
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (rest + decoder.decode(value, { stream: true })).split('\n');
      rest = lines.pop();
      for (const l of lines) if (l) on(JSON.parse(l));
    }
    if (!a.ended && !a.error) a.error = 'The connection broke off before the answer was complete.';
  } catch (e) {
    if (stop.signal.aborted) a.stopped = true;
    else a.error = e instanceof TypeError ? 'The connection broke off before the answer was complete.' : e.message;
  }
  a.ended = true;
  a.seconds = Math.max(1, Math.round((Date.now() - a.at) / 1000));
  running = null;
  busy(false);
  status(a.error ? 'No answer.' : a.stopped ? 'Stopped.' : 'Answered.');
  save();
  show(a);
}

// ---- which model answers: chosen here the first time
async function choose(id) {
  const r = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify({ changes: { 'ask.model': id } }) });
  if (r.status === 401) { CoordDash.login(); return; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { status(Object.values(j.errors || {})[0] || j.error || 'Could not save.'); return; }
  await load();
  if (!$('qform').hidden) $('q').focus();
}

function picker(j, lead) {
  const gb = (n) => (n ? ` · ${(n / 1e9).toFixed(1)} GB` : '');
  return [
    lead ? el('p', { textContent: lead }) : null,
    ...j.problems.map((p) => el('p', { className: j.models.length ? 'muted' : 'err', textContent: p })),
    ...j.models.map((m) => {
      const b = el('button', { type: 'button', className: 'model', disabled: m.id === j.model }, el('b', { textContent: m.label }), el('span', { className: 'muted', textContent: ` ${m.engine}${gb(m.size)}${m.loaded ? ' · loaded there now' : ''}${m.id === j.model ? ' · chosen' : ''}` }));
      b.addEventListener('click', () => choose(m.id).catch((e) => status(e.message)));
      return b;
    }),
    j.models.some((m) => m.loaded === false) ? el('p', { className: 'muted', textContent: 'llama.cpp here loads a model when it is needed, perhaps in place of the one loaded now. If other programs use it too, choose the model they use: then nothing has to be swapped.' }) : null,
    j.experts.length ? el('p', { className: 'muted', textContent: `Not offered from Ollama: ${j.experts.join(', ')}. Mixture-of-experts models run with llama.cpp here.` }) : null,
    j.models.length ? null : el('p', { textContent: 'No language model was found. coord-dash can use llama.cpp’s server or Ollama on this machine: see “Ask” in the README.' }),
  ].filter(Boolean);
}

async function load() {
  const r = await fetch('/api/ask');
  if (r.status === 401) { CoordDash.login(); return; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { status(j.error || `HTTP ${r.status}`); $('qform').hidden = $('ideas').hidden = true; return; }
  tz = j.timeZone;
  const mine = j.models.find((m) => m.id === j.model);
  const who = $('who').value;
  $('who').replaceChildren(...(CoordDash.me.rights.all ? [new Option('All agents', '')] : []), ...j.sessions.map((s) => new Option(s, s)));
  $('who').value = j.sessions.includes(who) ? who : CoordDash.me.rights.all ? '' : j.sessions[0] || '';
  $('qform').hidden = !j.model;
  const lead = !j.model ? (j.models.length ? 'Choose the model that answers your questions. Bigger ones answer better, smaller ones faster.' : '') : mine ? '' : 'The chosen model is not available at the moment. Choose another one, or start it again.';
  $('setup').hidden = !!mine;
  $('setup').replaceChildren(...(mine ? [] : picker(j, lead)));
  const change = el('button', { type: 'button', className: 'linkish', textContent: 'Change' });
  change.addEventListener('click', () => { $('setup').hidden = !$('setup').hidden; $('setup').replaceChildren(...picker(j, 'Choose the model that answers your questions.')); });
  $('ask-model').replaceChildren(...(mine ? [`Answers come from ${mine.label} (${mine.engine}). `, CoordDash.may('settings') ? change : ''] : []));
  if (!$('answers').children.length) $('answers').replaceChildren(...kept.map(draw));
  $('ideas').hidden = kept.length > 0 || !mine;
}

$('qform').addEventListener('submit', (e) => {
  e.preventDefault();
  if (running) { running.stop.abort(); return; }
  const q = $('q').value.trim();
  if (q.length < 3) { $('q').focus(); return; }
  $('q').value = '';
  ask(q);
});
$('q').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (!running) $('qform').requestSubmit();
});
$('ideas').replaceChildren(...IDEAS.map((t) => {
  const b = el('button', { type: 'button', textContent: t });
  b.addEventListener('click', () => { if (!running) ask(t); });
  return b;
}));
{ // a question brought along (from the History page, or typed before the login ran out)
  const q = new URLSearchParams(location.search).get('q') || CoordDash.drafts.get('/ask');
  CoordDash.drafts.set('/ask', '');
  if (q) $('q').value = q.slice(0, 1000);
}
load().catch((e) => { status(e.message); CoordDash.startFailed(); });
