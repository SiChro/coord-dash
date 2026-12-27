// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Changes page: git state of a project (read-only), what changed since you last looked, and a
// diff viewer. All text from the repository is inserted as text (textContent), never as HTML.
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return e;
};
const enc = encodeURIComponent;
let tz;
let roots = [];
let problems = []; // projects whose folder can't be shown

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify(body),
  });
  if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
const rootId = () => $('root').value;
const get = (what, extra = '', root = rootId()) => api(`/api/changes/${what}?root=${enc(root)}${extra}`);
let turn = 0;
const current = (root, n) => root === rootId() && n === turn;
const when = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz });
function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60e3);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// "2026-12-08" (already in the dashboard's time zone) → "Tue, Dec 8", like the other times here
const dayOf = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const fileLink = (p) => el('a', { href: `/files?root=${enc(rootId())}&path=${enc(p)}`, textContent: p, target: '_blank', rel: 'noopener' });

function setUrl(extra = {}) {
  const to = `/changes?${new URLSearchParams({ root: rootId(), ...extra })}`;
  if (quiet || to === location.pathname + location.search) history.replaceState(null, '', to);
  else history.pushState(null, '', to); // a step for the browser's Back button (popstate below)
}
let quiet = false; // on while the page itself shows what the address says
const quietly = (fn) => { quiet = true; try { return fn(); } finally { quiet = false; } };

// The diff section is below the lists: go there, and on Close back to where you were.
let backTo = null;
let shown = 0; // counts what was opened: a slow answer must not replace a newer one
function openDiff(heading) {
  if ($('diff').hidden) backTo = window.scrollY;
  $('diff').hidden = false;
  $('diff-h').textContent = heading;
  $('diff-body').textContent = 'Loading…';
  $('diff').scrollIntoView({ block: 'start' });
  return ++shown;
}
function drawDiff(parts) {
  $('diff-body').replaceChildren(...parts);
  $('diff').scrollIntoView({ block: 'start' }); // again: only now the page is long enough for it
}
function closeDiff() {
  shown++;
  if ($('diff').hidden) return;
  $('diff').hidden = true;
  if (backTo !== null) window.scrollTo(0, backTo);
  backTo = null;
}

function commitRow(c) {
  const b = el('button', { type: 'button', className: 'commit' },
    el('code', { textContent: c.short }),
    el('span', { className: 'subj', textContent: c.subject }),
    ...c.refs.slice(0, 3).map((r) => el('span', { className: 'chip', textContent: r.replace(/^HEAD -> /, '') })),
    el('span', { className: 'muted', textContent: `${c.author} · ${when(c.time)}` }));
  b.addEventListener('click', () => openCommit(c.sha));
  return b;
}

// ---------------------------------------------------------------- sections

async function loadSince(root = rootId(), n = ++turn) {
  let s;
  try { s = await get('since', '', root); } catch (e) { if (current(root, n)) { $('since-body').textContent = e.message; $('since-what').textContent = ''; } return; }
  if (!current(root, n)) return;
  $('since-what').textContent = s.marked
    ? `Since ${when(s.since)}, when you last pressed "Mark as seen" for this project.`
    : 'In the last 24 hours. (Press "Mark as seen" when you have caught up; next time this shows only what is new since then.)';
  const parts = [];
  parts.push(el('p', { className: 'counts', textContent: `${plural(s.commits.length, 'new commit')} · ${plural(s.files.length, 'file')} changed in them · ${plural(s.replies.length, 'message')} between you and the agent` }));
  if (s.commits.length) parts.push(el('h3', { textContent: 'Commits' }), el('div', { className: 'commits' }, ...s.commits.map(commitRow)));
  if (s.files.length) {
    parts.push(el('h3', { textContent: 'Files changed in these commits' }), el('ul', { className: 'flist' }, ...s.files.map((p) => el('li', {}, fileLink(p)))));
  }
  if (s.hiddenFiles) parts.push(el('p', { className: 'muted', textContent: `${plural(s.hiddenFiles, 'protected file')} not listed.` }));
  if (s.replies.length) {
    const root = roots.find((r) => r.id === rootId());
    parts.push(el('h3', { textContent: 'Messages' }), el('div', { className: 'replies' }, ...s.replies.map((r) => el('div', { className: `reply ${r.who}` },
      el('span', { className: 'muted', textContent: `${r.who === 'you' ? 'You' : root?.session || 'Agent'} · ${dayOf(r.date)}, ${r.time}` }),
      el('p', { textContent: r.text })))),
      el('a', { className: 'btn', href: `/logs?kind=replies&s=${enc(root?.session || rootId())}`, textContent: 'All replies →' }));
  }
  $('since-body').replaceChildren(...parts);
}

function describeBranch(s) {
  const b = s.branch;
  const out = [el('p', {}, b.head && b.head !== '(detached)' ? el('span', {}, 'On branch ', el('strong', { textContent: b.head })) : el('span', { textContent: `No branch checked out (at commit ${(b.oid || '').slice(0, 8)})` }))];
  if (b.upstream) {
    const fetched = s.lastFetch ? `as of the last fetch, ${ago(s.lastFetch)}` : 'never fetched here';
    const bits = [];
    bits.push(b.ahead ? `${plural(b.ahead, 'commit')} here not yet pushed to ${b.upstream}` : `nothing here that isn't on ${b.upstream}`);
    bits.push(b.behind ? `${plural(b.behind, 'commit')} on ${b.upstream} not here yet` : 'nothing new to pull');
    out.push(el('p', { className: 'help', textContent: `${bits.join('; ')} (${fetched}; coord-dash doesn't fetch).` }));
  } else if (b.head && b.head !== '(detached)') out.push(el('p', { className: 'help', textContent: 'This branch is not connected to a remote branch.' }));
  return out;
}

async function loadSummary(root, n) {
  let s;
  try { s = await get('summary', '', root); } catch (e) {
    if (!current(root, n)) return false;
    $('now-body').textContent = e.message;
    $('log-body').replaceChildren();
    $('wts').hidden = true;
    return false;
  }
  if (!current(root, n)) return false;
  tz = s.timeZone;
  $('cinfo').textContent = s.path;
  const files = s.files;
  const now = [...describeBranch(s)];
  if (files.length) {
    now.push(el('h3', { textContent: `${plural(files.length, 'file')} with changes not committed yet` }));
    now.push(el('ul', { className: 'flist' }, ...files.map((f) => el('li', {},
      f.kind === 'deleted' ? el('span', { textContent: f.path }) : fileLink(f.path),
      f.orig ? el('span', { className: 'muted', textContent: ` (was ${f.orig})` }) : null,
      el('span', { className: 'chip', textContent: f.kind }),
      f.staged && !f.untracked ? el('span', { className: 'chip', textContent: 'staged', title: 'Marked for the next commit' }) : null))));
    const show = el('button', { type: 'button', textContent: 'Show the changes' });
    show.addEventListener('click', openWorking);
    now.push(show);
  } else now.push(el('p', { textContent: 'No uncommitted changes: everything is committed.' }));
  if (s.hiddenFiles) now.push(el('p', { className: 'muted', textContent: `${plural(s.hiddenFiles, 'protected file')} not listed.` }));
  $('now-body').replaceChildren(...now);

  $('wts').hidden = s.worktrees.length < 2;
  $('wts-body').replaceChildren(el('table', { className: 'wtable' }, el('tbody', {}, ...s.worktrees.map((w) => el('tr', {},
    el('td', { textContent: w.path + (w.here ? ' (this one)' : '') }),
    el('td', {}, w.branch ? el('code', { textContent: w.branch }) : el('span', { className: 'muted', textContent: w.detached ? 'no branch' : '' })),
    el('td', { textContent: w.prunable ? 'folder missing' : w.changed === null || w.changed === undefined ? '' : w.changed ? `${plural(w.changed, 'file')} changed` : 'clean' }))))));
  $('log-body').replaceChildren(...(s.commits.length ? s.commits.map(commitRow) : [el('p', { className: 'muted', textContent: 'No commits yet.' })]));
  return true;
}

// ---------------------------------------------------------------- diffs

function diffFiles(files, opts) {
  if (opts.tooBig) return [el('p', { className: 'notice', textContent: 'These changes are too large to show here.' })];
  return files.map((f, i) => {
    const lines = f.text.split('\n');
    const body = el('div', { className: 'difflines' });
    let head = true; // only above the first "@@": a changed line can look like a header
    for (const l of lines) {
      if (l.startsWith('@@')) head = false;
      if (head && /^(diff --git|index |--- |\+\+\+ |similarity|rename |new file|deleted file|old mode|new mode)/.test(l)) continue;
      body.append(el('div', { className: l.startsWith('@@') ? 'dh' : l[0] === '+' ? 'da' : l[0] === '-' ? 'dd' : 'dc', textContent: l || ' ' }));
    }
    if (f.cut) body.append(el('div', { className: 'dh', textContent: '… (long: the rest is not shown)' }));
    const d = el('details', { className: 'dfile', open: i < 15 && lines.length < 800 },
      el('summary', {},
        el('strong', { textContent: f.path }),
        f.oldPath ? el('span', { className: 'muted', textContent: ` (from ${f.oldPath})` }) : null,
        f.binary ? el('span', { className: 'chip', textContent: 'not text' }) : el('span', { className: 'stat' }, el('span', { className: 'plus', textContent: `+${f.additions}` }), ' ', el('span', { className: 'minus', textContent: `−${f.deletions}` }))),
      f.binary ? el('p', { className: 'muted', textContent: 'A file that is not text (e.g. a picture): its contents changed.' }) : body);
    return d;
  });
}

async function openWorking() {
  setUrl({ view: 'working' });
  const n = openDiff('Uncommitted changes');
  let w;
  try { w = await get('working'); } catch (e) { if (n === shown) $('diff-body').textContent = e.message; return; }
  if (n !== shown) return;
  const parts = [el('p', { className: 'help', textContent: 'Compared with the last commit. Green lines are new, red lines were removed.' }), ...diffFiles(w.files, w)];
  if (w.more) parts.push(el('p', { className: 'muted', textContent: `${plural(w.more, 'more file')} not shown.` }));
  if (w.untracked.length) parts.push(el('h3', { textContent: 'New files, not in git yet' }), el('ul', { className: 'flist' }, ...w.untracked.map((p) => el('li', {}, fileLink(p)))));
  if (w.hiddenFiles) parts.push(el('p', { className: 'muted', textContent: `${plural(w.hiddenFiles, 'protected file')} not shown.` }));
  drawDiff(parts);
}

async function openCommit(sha) {
  setUrl({ sha });
  const n = openDiff(`Commit ${sha.slice(0, 8)}`);
  let c;
  try { c = await get('commit', `&sha=${enc(sha)}`); } catch (e) { if (n === shown) $('diff-body').textContent = e.message; return; }
  if (n !== shown) return;
  $('diff-h').textContent = `Commit ${c.sha.slice(0, 8)}`;
  const parts = [
    el('pre', { className: 'cmsg', textContent: c.message }),
    el('p', { className: 'muted', textContent: `${c.author} · ${when(c.time)}${c.parents.length > 1 ? ' · a merge: shown against its first parent' : ''}` }),
    ...diffFiles(c.files, c),
  ];
  if (c.hiddenFiles) parts.push(el('p', { className: 'muted', textContent: `${plural(c.hiddenFiles, 'protected file')} not shown.` }));
  drawDiff(parts);
}

// ---------------------------------------------------------------- page

// A project asked for (by a link) that isn't in the list: say so, never show another one.
function choose(id) {
  if (!id || $('root').value === id) return;
  if (![...$('root').options].some((o) => o.value === id)) $('root').append(new Option(`${id} – not available`, id));
  $('root').value = id;
}

async function loadAll() {
  const root = rootId();
  const n = ++turn;
  if (!roots.some((r) => r.id === rootId())) {
    const bad = problems.find((r) => r.id === rootId());
    $('now-body').textContent = bad ? `The folder of ${bad.session} can't be shown: ${bad.problem}.`
      : `No project folder for “${rootId()}”: it is not running, or has no folder of its own. Choose another project above.`;
    $('cinfo').textContent = '';
    $('wts').hidden = $('since').hidden = $('log-body').closest('section').hidden = true;
    return;
  }
  $('log-body').closest('section').hidden = false;
  const ok = await loadSummary(root, n);
  if (!current(root, n)) return;
  $('since').hidden = !ok;
  if (ok) await loadSince(root, n);
}

$('root').addEventListener('change', () => { closeDiff(); setUrl(); loadAll(); });
$('refresh').addEventListener('click', loadAll);
$('diffclose').addEventListener('click', () => { closeDiff(); setUrl(); });
$('markseen').addEventListener('click', async () => {
  const root = rootId();
  const n = turn;
  try { await api('/api/changes/seen', { root }); } catch (e) { if (current(root, n)) alert(e.message); return; }
  if (current(root, n)) await loadSince(root);
});

// The diff the address asks for, or none.
function showDiff(want) {
  if (!roots.some((r) => r.id === rootId())) closeDiff();
  else if (want.get('sha')) quietly(() => openCommit(want.get('sha')));
  else if (want.get('view') === 'working') quietly(openWorking);
  else closeDiff();
}
window.addEventListener('popstate', async () => {
  const want = new URLSearchParams(location.search);
  const id = want.get('root');
  if (id && id !== rootId()) {
    closeDiff();
    choose(id);
    const n = shown;
    await loadAll();
    if (n !== shown) return; // you opened something while it was loading: leave it open
  }
  showDiff(want);
});

(async () => {
  const want = new URLSearchParams(location.search);
  let j;
  try { j = await api('/api/files/roots'); } catch (e) { $('now-body').textContent = e.message; CoordDash.startFailed(); return; }
  problems = j.roots.filter((r) => r.problem);
  roots = j.roots.filter((r) => !r.problem);
  tz = j.timeZone;
  if (!roots.length && !want.get('root')) { $('now-body').textContent = 'No project folders found.'; return; }
  $('root').replaceChildren(...roots.map((r) => new Option(`${r.session}${r.kind === 'worktree' ? ` (worktree ${r.path.split('/').pop()})` : ''}`, r.id)));
  choose(want.get('root'));
  quietly(() => setUrl(want.get('sha') ? { sha: want.get('sha') } : want.get('view') === 'working' ? { view: 'working' } : {}));
  const n = shown;
  await loadAll();
  if (n === shown) showDiff(want); // else you opened something while it was loading: leave it open
})();
