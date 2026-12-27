// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The list on the left of the Chat page as you arrange it: pinned, folders, tags, archived, own
// names; and the "⋯" menu of a conversation. Only marks (src/shelf.js): nothing here touches an
// agent, except the actions the page itself hands in as extra(kind, id).
'use strict';
CoordDash.organise = ({ el, call, ask, say, refresh, extra }) => {
  let shelf = { folders: [], marks: {} };
  const mark = (key) => shelf.marks[key] || {};
  const enc = encodeURIComponent;
  const load = async () => { shelf = await call('/api/shelf'); };
  async function change(path, body) {
    try { await call(path, body); await load(); } catch (e) { say(e.message, true); }
    refresh();
  }
  const set = (key, changes) => change('/api/shelf/mark', { key, changes });
  // names of folders you closed: also kept for the other devices (open of the folder)
  const toggle = (f) => { f.open = !f.open; refresh(); call('/api/shelf/folder', { id: f.id, name: f.name, open: f.open }).catch(() => {}); };

  // groups: [[title, [{ key, node(title), title, words }]]] → nodes of the list
  function draw(groups, q, current) {
    const all = groups.flatMap(([, l]) => l);
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const fits = (x) => { const m = mark(x.key); const t = [m.title, x.title, ...x.words, ...(m.tags || []).map((y) => `#${y}`)].join(' ').toLowerCase(); return words.every((w) => t.includes(w)); };
    const row = (x) => {
      const m = mark(x.key);
      const a = x.node(m.title || x.title, (m.tags || []).map((t) => `#${t}`).join(' '));
      if (x.key === current) a.setAttribute('aria-current', 'page');
      const more = el('button', { type: 'button', className: 'ch-more', textContent: '⋯', data: { more: x.key } });
      more.setAttribute('aria-label', `Options of ${m.title || x.title}`);
      return el('div', { className: 'ch-row', draggable: true, data: { key: `r-${x.key}`, drag: x.key } }, a, more);
    };
    const head = (t, key = t, data = {}) => el('h2', { textContent: t, data: { key: `h-${key}`, ...data } });
    if (words.length) {
      const hits = all.filter(fits);
      const old = hits.filter((x) => mark(x.key).archived);
      return [...groups.flatMap(([t, l]) => { const h = l.filter((x) => hits.includes(x) && !mark(x.key).archived); return h.length ? [head(t), ...h.map(row)] : []; }), ...old.length ? [head('Archived'), ...old.map(row)] : []];
    }
    const shown = all.filter((x) => !mark(x.key).archived);
    const pinned = shown.filter((x) => mark(x.key).pinned);
    const inFolder = (f) => shown.filter((x) => !mark(x.key).pinned && mark(x.key).folder === f.id);
    return [
      ...pinned.length ? [head('Pinned', 'pin', { drop: 'pin' }), ...pinned.map(row)] : [],
      ...shelf.folders.flatMap((f) => {
        const l = inFolder(f);
        const h = el('button', { type: 'button', className: 'ch-folder', data: { key: `f-${f.id}`, folder: f.id, drop: f.id } }, el('span', { className: 'fold', textContent: f.open ? '▾' : '▸' }), el('span', { className: 'ch-fname', textContent: f.name }), el('span', { className: 'muted', textContent: l.length ? String(l.length) : '' }));
        h.setAttribute('aria-expanded', String(f.open));
        return [h, ...f.open ? l.map((x) => { const r = row(x); r.classList.add('in'); return r; }) : []];
      }),
      ...groups.flatMap(([t, l, most = Infinity]) => { const r = l.filter((x) => shown.includes(x) && !mark(x.key).pinned && !shelf.folders.some((f) => f.id === mark(x.key).folder)).slice(0, most); return r.length ? [head(t, t, { drop: 'none' }), ...r.map(row)] : []; }),
    ];
  }

  // -- the menu of one conversation
  const menu = el('div', { id: 'ch-menu2', hidden: true });
  menu.setAttribute('role', 'menu');
  document.body.append(menu);
  let from = null;
  function close() { if (menu.hidden) return; const back = menu.contains(document.activeElement); menu.hidden = true; if (back) from?.focus(); }
  function show(items, anchor) {
    menu.replaceChildren(...items.filter(Boolean).map((x) => {
      if (x === '-') return el('hr');
      const b = el('button', { type: 'button', className: x.danger ? 'danger' : '' }, el('span', { textContent: x.text }), x.on ? el('span', { textContent: '✓' }) : x.more ? el('span', { className: 'muted', textContent: '›' }) : null);
      b.setAttribute('role', 'menuitem');
      b.addEventListener('click', async () => { if (!x.more) close(); try { await x.run(); } catch (e) { say(e.message, true); } });
      return b;
    }));
    menu.hidden = false;
    const r = anchor.getBoundingClientRect();
    const h = menu.offsetHeight;
    menu.style.left = `${Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, r.bottom + h + 12 > innerHeight ? Math.max(8, Math.min(r.top - h - 4, innerHeight - h - 8)) : r.bottom + 4)}px`;
    menu.querySelector('button')?.focus({ preventScroll: true });
  }
  const download = (key, as) => { const a = el('a', { href: `/api/export?key=${enc(key)}&as=${as}`, download: '' }); document.body.append(a); a.click(); a.remove(); };
  function open(key, title, anchor) {
    from = anchor;
    const m = mark(key);
    const i = key.indexOf(':');
    const folders = () => show([
      { text: '‹ Back', more: true, run: () => open(key, title, anchor) }, '-',
      ...shelf.folders.map((f) => ({ text: f.name, on: m.folder === f.id, run: () => set(key, { folder: f.id }) })),
      m.folder ? { text: 'No folder', run: () => set(key, { folder: null }) } : null,
      { text: 'New folder…', run: async () => { const name = await ask({ title: 'New folder', value: '', hint: 'Name', ok: 'Create' }); if (name) { const { id } = await call('/api/shelf/folder', { name, open: true }); await set(key, { folder: id }); } } },
    ], anchor);
    show([
      { text: 'Rename…', run: () => rename(key, title) },
      { text: m.pinned ? 'Unpin' : 'Pin', run: () => set(key, { pinned: !m.pinned }) },
      { text: 'Move to folder', more: true, run: folders },
      { text: 'Tags…', run: async () => { const t = await ask({ title: 'Tags', text: 'Up to 10 words, separated by commas. The search finds them, also with # in front.', value: (m.tags || []).join(', '), hint: 'e.g. house, important', ok: 'Save', empty: true }); if (t !== null) await set(key, { tags: [...new Map(t.split(',').map((x) => x.trim().replace(/^#/, '')).filter(Boolean).map((x) => [x.toLowerCase(), x])).values()] }); } },
      '-',
      { text: 'Download as text (Markdown)', run: () => download(key, 'md') },
      { text: 'Download as data (JSON)', run: () => download(key, 'json') },
      '-',
      ...extra(key.slice(0, i), key.slice(i + 1), title),
      { text: m.archived ? 'Back into the list' : 'Archive', run: () => set(key, { archived: !m.archived }) },
    ], anchor);
  }
  async function rename(key, title) {
    const t = await ask({ title: 'Name of this chat', value: mark(key).title || title, ok: 'Save' });
    if (!t) return;
    if (key.startsWith('chat:')) { await call('/api/chats/rename', { id: key.slice(5), title: t }); await refresh(true); } else await set(key, { title: t });
  }
  document.addEventListener('pointerdown', (e) => { if (!menu.contains(e.target) && !e.target.closest?.('[data-more], [data-do="more"]') && !from?.contains(e.target)) close(); });
  menu.addEventListener('keydown', (e) => {
    const l = [...menu.querySelectorAll('button')];
    const d = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (d) { e.preventDefault(); l[(l.indexOf(document.activeElement) + d + l.length) % l.length].focus(); } else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); close(); }
  });
  window.addEventListener('resize', close);

  // -- clicks and dragging in the list
  function attach(list) {
    const TYPE = 'application/x-coord-dash';
    list.addEventListener('click', (e) => {
      const b = e.target.closest('[data-more]');
      if (b) { e.preventDefault(); if (!menu.hidden && from === b) close(); else open(b.dataset.more, b.parentElement.querySelector('.ch-name > span')?.textContent || '', b); return; }
      const f = e.target.closest('[data-folder]');
      if (f) toggle(shelf.folders.find((x) => x.id === f.dataset.folder));
    });
    list.addEventListener('scroll', close);
    list.addEventListener('dragstart', (e) => { const r = e.target.closest?.('[data-drag]'); if (r) { e.dataTransfer.setData(TYPE, r.dataset.drag); e.dataTransfer.effectAllowed = 'move'; } });
    const over = (e) => { const t = e.dataTransfer.types.includes(TYPE) && e.target.closest?.('[data-drop]'); for (const x of list.querySelectorAll('.over')) if (x !== t) x.classList.remove('over'); return t || null; };
    list.addEventListener('dragover', (e) => { const t = over(e); if (t) { e.preventDefault(); t.classList.add('over'); } });
    list.addEventListener('dragleave', (e) => { if (!list.contains(e.relatedTarget)) over({ dataTransfer: { types: [] } }); });
    list.addEventListener('drop', (e) => {
      const t = over(e);
      if (!t) return;
      e.preventDefault();
      t.classList.remove('over');
      const key = e.dataTransfer.getData(TYPE);
      const d = t.dataset.drop;
      if (key) set(key, d === 'pin' ? { pinned: true } : d === 'none' ? { folder: null, pinned: false } : { folder: d, pinned: false });
    });
  }
  // a menu of the page's own: items as for show(); the same button closes it
  const popup = (items, anchor) => { if (!menu.hidden && from === anchor && !menu.contains(document.activeElement)) { close(); return; } from = anchor; show(items, anchor); };
  return { load, draw, open, rename, attach, close, popup, mark, title: (key, t) => mark(key).title || t };
};
