// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Files page: read-only view of each session's project folder. Folders open lazily; Markdown is
// drawn by public/md.js, other text with line numbers, images as images, anything else can be
// downloaded. All file text is inserted as text (textContent), never as HTML.
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return e;
};
const enc = encodeURIComponent;
const CHUNK = 500; // lines per block in the text view (blocks off screen are skipped by CSS)

let roots = [];
let tz;
let current = null; // { root, path, kind, text } of the open file, or { root, path, dir: true }
let showSource = false;

async function get(url) {
  const r = await fetch(url);
  if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
const rootId = () => $('root').value;
const api = (what, params) => get(`/api/files/${what}?root=${enc(rootId())}${Object.entries(params || {}).map(([k, v]) => `&${k}=${enc(v)}`).join('')}`);
const rawUrl = (p, download) => `/api/files/raw?root=${enc(rootId())}&path=${enc(p)}${download ? '&download=1' : ''}`;
const size = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);
const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23', timeZone: tz });

function setUrl() {
  const u = new URLSearchParams({ root: rootId() });
  if (current?.path) u.set('path', current.path);
  if (current?.search) { u.set('q', current.search.q); u.set('mode', current.search.mode); }
  const to = `/files?${u}`;
  if (quiet || to === location.pathname + location.search) history.replaceState(null, '', to);
  else history.pushState(null, '', to); // a step for the browser's Back button (popstate below)
}
let quiet = false; // on while the page itself shows what the address says
const quietly = (fn) => { quiet = true; try { return fn(); } finally { quiet = false; } };
// On a phone the file list covers half the screen: fold it when something is shown below it.
function foldList() { if (matchMedia('(max-width: 600px)').matches) $('sidebox').open = false; }

// "a/b/../c.md" relative to the folder of `from` → "a/c.md" (or null if it leaves the project)
function join(from, rel) {
  const parts = from.split('/').slice(0, -1);
  for (const p of rel.split('/')) {
    if (p === '' || p === '.') continue;
    if (p === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(p);
  }
  return parts.join('/');
}

// ---------------------------------------------------------------- tree

function treeItem(entry, parentRel) {
  const rel = parentRel ? `${parentRel}/${entry.name}` : entry.name;
  const row = el('button', { type: 'button', className: `trow ${entry.type}`, title: rel },
    el('span', { className: 'ticon', textContent: entry.type === 'dir' ? '▸' : '·' }),
    el('span', { className: 'tname', textContent: entry.name + (entry.link ? ' ↪' : '') }));
  row.dataset.path = rel;
  const li = el('li', {}, row);
  if (entry.type === 'dir') {
    row.addEventListener('click', () => toggleDir(li, rel));
  } else {
    row.addEventListener('click', () => openFile(rel));
  }
  return li;
}

async function fillDir(container, rel) {
  let l;
  try { l = await api('list', { path: rel }); } catch (e) { container.replaceChildren(el('li', { className: 'muted', textContent: e.message })); return null; }
  const items = l.entries.map((e) => treeItem(e, l.path));
  if (l.hidden) items.push(el('li', { className: 'muted hiddennote', textContent: `${l.hidden} item${l.hidden === 1 ? '' : 's'} not shown (protected)` }));
  if (!items.length) items.push(el('li', { className: 'muted', textContent: '(empty)' }));
  container.replaceChildren(...items);
  return l;
}

async function toggleDir(li, rel) {
  const open = li.classList.toggle('open');
  li.querySelector('.ticon').textContent = open ? '▾' : '▸';
  if (!open) { li.querySelector('ul')?.remove(); return; }
  const ul = el('ul');
  li.append(ul);
  await fillDir(ul, rel);
}

// Open the folders on the way to `rel` in the tree and mark it.
async function reveal(rel) {
  const parts = rel.split('/');
  let ul = $('tree').querySelector('ul');
  for (let i = 0; i < parts.length - 1 && ul; i++) {
    const p = parts.slice(0, i + 1).join('/');
    const row = [...ul.children].map((li) => li.querySelector(':scope > .trow')).find((b) => b?.dataset.path === p);
    if (!row) return;
    const li = row.parentElement;
    if (!li.classList.contains('open')) await toggleDir(li, p);
    ul = li.querySelector('ul');
  }
  for (const b of $('tree').querySelectorAll('.trow.current')) b.classList.remove('current');
  $('tree').querySelector(`.trow[data-path="${CSS.escape(rel)}"]`)?.classList.add('current');
}

// ---------------------------------------------------------------- viewer

function crumbs(rel) {
  const parts = rel ? rel.split('/') : [];
  const root = roots.find((r) => r.id === rootId());
  const items = [el('button', { type: 'button', className: 'linkbtn', textContent: root?.session || rootId(), onclick: () => openDir('') })];
  parts.forEach((p, i) => {
    items.push(el('span', { className: 'muted', textContent: ' / ' }));
    const sub = parts.slice(0, i + 1).join('/');
    items.push(i < parts.length - 1 ? el('button', { type: 'button', className: 'linkbtn', textContent: p, onclick: () => openDir(sub) }) : el('strong', { textContent: p }));
  });
  $('crumbs').replaceChildren(...items);
}

function textView(text, mark) {
  const lines = text.replace(/\n$/, '').split('\n');
  const box = el('div', { className: 'codeview' });
  let target = null;
  for (let c = 0; c < lines.length; c += CHUNK) {
    const block = el('div', { className: 'chunk' });
    for (let i = c; i < Math.min(lines.length, c + CHUNK); i++) {
      const row = el('div', { className: 'ln' }, el('span', { className: 'n', textContent: String(i + 1) }), el('span', { className: 'l', textContent: lines[i] || '​' }));
      if (i + 1 === mark) { row.classList.add('hit'); target = row; }
      block.append(row);
    }
    box.append(block);
  }
  if (target) requestAnimationFrame(() => { target.closest('.chunk').style.contentVisibility = 'visible'; target.scrollIntoView({ block: 'center' }); });
  return box;
}

function markdownView(text, rel) {
  const decode = (p) => { try { return decodeURIComponent(p); } catch { return p; } };
  const box = el('article', { className: 'md' });
  box.append(CoordDashMd.render(CoordDashMd.parse(text), {
    link: (href) => {
      if (href.startsWith('#')) return { href, onclick: (e) => { e.preventDefault(); box.querySelector(`#${CSS.escape(decode(href.slice(1)))}`)?.scrollIntoView(); } };
      const [p, frag] = href.split('#');
      const target = join(rel, decode(p));
      if (target === null) return null;
      return { href: `/files?root=${enc(rootId())}&path=${enc(target)}`, onclick: (e) => { e.preventDefault(); openFile(target, { frag }); } };
    },
    image: (src) => { const t = join(rel, decode(src)); return t === null ? null : rawUrl(t); },
  }));
  return box;
}

function showFile(f, { line, frag } = {}) {
  const body = $('fbody');
  $('srctoggle').hidden = f.kind !== 'markdown';
  $('srctoggle').textContent = showSource ? 'Show formatted' : 'Show source';
  $('dl').hidden = false;
  $('dl').href = rawUrl(f.path, true);
  $('finfo').textContent = `${size(f.size)} · changed ${when(f.mtime)}`;
  const note = f.truncated ? el('p', { className: 'notice', textContent: `Only the first part is shown (the file is ${size(f.size)}). Download it to see everything.` }) : null;
  if (f.kind === 'image') body.replaceChildren(el('img', { className: 'preview', src: rawUrl(f.path), alt: f.path }));
  else if (f.kind === 'binary') body.replaceChildren(el('p', { className: 'notice', textContent: `This file isn't text (${size(f.size)}). Use Download to open it on your device.` }));
  else if (f.kind === 'markdown' && !showSource && !line) {
    body.replaceChildren(...[note, markdownView(f.text, f.path)].filter(Boolean));
    if (frag) requestAnimationFrame(() => body.querySelector(`#${CSS.escape(frag)}`)?.scrollIntoView());
  } else body.replaceChildren(...[note, textView(f.text, line)].filter(Boolean));
  if (!line) body.scrollTop = 0;
}

async function openFile(rel, opts = {}) {
  current = { root: rootId(), path: rel };
  crumbs(rel);
  $('fbody').textContent = 'Loading…';
  setUrl();
  reveal(rel);
  foldList();
  const wanted = current; // something else may be opened before the answer is here
  try {
    const f = await api('read', { path: rel });
    if (current !== wanted) return;
    current = { ...current, ...f };
    showFile(f, opts);
  } catch (e) {
    if (current !== wanted) return;
    $('fbody').replaceChildren(el('p', { className: 'notice', textContent: `Can't show this file: ${e.message}` }));
    $('finfo').textContent = '';
    $('dl').hidden = true;
  }
}

async function openDir(rel) {
  current = { root: rootId(), path: rel, dir: true };
  crumbs(rel);
  setUrl();
  $('srctoggle').hidden = true;
  $('dl').hidden = true;
  $('finfo').textContent = '';
  const ul = el('ul', { className: 'dirlist' });
  $('fbody').replaceChildren(ul);
  const l = await fillDir(ul, rel);
  if (l && rel) reveal(rel);
}

// ---------------------------------------------------------------- search, pins, projects

async function search() {
  const q = $('fq').value.trim();
  if (q.length < 2) { $('fq').focus(); return; }
  const mode = document.querySelector('input[name="mode"]:checked').value;
  const wanted = current = { root: rootId(), search: { q, mode } };
  setUrl();
  foldList();
  crumbs('');
  $('finfo').textContent = '';
  $('dl').hidden = true;
  $('srctoggle').hidden = true;
  $('fbody').textContent = 'Searching…';
  let r;
  try { r = await api('search', { q, mode }); } catch (e) { if (current === wanted) $('fbody').textContent = `Search failed: ${e.message}`; return; }
  if (current !== wanted) return;
  const head = el('p', { className: 'muted', textContent: `${r.hits.length ? `${r.hits.length} hit${r.hits.length === 1 ? '' : 's'}` : 'No hits'} for “${q}” in ${mode === 'name' ? 'file names' : 'file contents'}`
    + `${r.truncated ? ' (stopped early: try more specific words)' : ''}${r.skipped.length ? `. Not searched: ${r.skipped.join(', ')}` : ''}.` });
  const list = r.hits.map((h) => {
    const b = el('button', { type: 'button', className: 'hit' },
      el('strong', { textContent: h.line ? `${h.path}:${h.line}` : h.path + (h.type === 'dir' ? '/' : '') }),
      h.text ? el('code', { textContent: h.text }) : null);
    b.addEventListener('click', () => (h.type === 'dir' ? openDir(h.path) : openFile(h.path, { line: h.line })));
    return b;
  });
  $('fbody').replaceChildren(head, ...list);
}

async function loadPins() {
  let p;
  try { p = await api('pinned'); } catch { $('pins').replaceChildren(); return; }
  $('pins').replaceChildren(...(p.pins.length ? [el('h3', { textContent: '📌 Pinned' }), ...p.pins.map((x) => {
    const b = el('button', { type: 'button', className: 'trow file pin', title: x.path },
      el('span', { className: 'tname', textContent: x.path }),
      el('small', { className: 'muted', textContent: when(x.mtime) }));
    b.addEventListener('click', () => openFile(x.path));
    return b;
  })] : []));
}

async function loadRoot() {
  const r = roots.find((x) => x.id === rootId());
  $('tree').replaceChildren();
  $('pins').replaceChildren();
  if (!r) {
    $('crumbs').replaceChildren();
    $('fbody').textContent = rootId() ? `No project folder for “${rootId()}”: it is not running, or has no folder of its own. Choose another project above.`
      : 'No project folders found: no tmux sessions are running.';
    return false;
  }
  if (r.problem) {
    $('fbody').replaceChildren(el('p', { className: 'notice', textContent: `The folder of ${r.session} (${r.path}) can't be shown: ${r.problem}. Choose a project folder for it under Settings → Files.` }));
    return false;
  }
  const ul = el('ul');
  $('tree').append(ul);
  await Promise.all([fillDir(ul, ''), loadPins()]);
  return true;
}

$('root').addEventListener('change', async () => { current = null; setUrl(); if (await loadRoot()) openDir(''); });
$('fbar').addEventListener('submit', (e) => { e.preventDefault(); search(); });
for (const r of document.querySelectorAll('input[name="mode"]')) r.addEventListener('change', () => { $('fq').placeholder = r.value === 'content' ? 'Search inside files…' : 'Search file names…'; });
$('srctoggle').addEventListener('click', () => { showSource = !showSource; if (current?.text !== undefined) showFile(current); });

// A project asked for (by a link) that isn't in the list: say so, never show another one.
function choose(id) {
  if (!id || $('root').value === id) return;
  if (![...$('root').options].some((o) => o.value === id)) $('root').append(new Option(`${id} – not available`, id));
  $('root').value = id;
}
// Show what the address says (start of the page, Back and Forward).
async function show(want) {
  if (want.get('q')) {
    $('fq').value = want.get('q');
    document.querySelector(`input[name="mode"][value="${want.get('mode') === 'content' ? 'content' : 'name'}"]`).checked = true;
    quietly(search);
  } else if (want.get('path')) {
    const p = want.get('path');
    const wanted = current = { root: rootId(), path: p };
    let f;
    try { f = await api('read', { path: p }); } catch { if (current === wanted) quietly(() => openDir(p)); return; }
    if (current !== wanted) return;
    current = { ...wanted, ...f };
    crumbs(p);
    quietly(setUrl);
    reveal(p);
    foldList();
    showFile(f);
  } else quietly(() => openDir(''));
}
window.addEventListener('popstate', async () => {
  const want = new URLSearchParams(location.search);
  const id = want.get('root');
  if (id && id !== rootId()) {
    choose(id);
    current = null;
    if (!(await loadRoot())) return;
  }
  show(want);
});

(async () => {
  const want = new URLSearchParams(location.search);
  let j;
  try { j = await get('/api/files/roots'); } catch (e) { $('fbody').textContent = e.message; CoordDash.startFailed(); return; }
  roots = j.roots;
  tz = j.timeZone;
  $('root').replaceChildren(...roots.map((r) => new Option(`${r.session}${r.kind === 'worktree' ? ` (worktree ${r.path.split('/').pop()})` : ''}${r.problem ? ' – not available' : ''}`, r.id)));
  choose(want.get('root'));
  if (await loadRoot()) show(want);
})();
