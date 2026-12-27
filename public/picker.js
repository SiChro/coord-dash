// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The menu for choosing a model: your own ones with picture and description, then those of each
// program, with a search.
'use strict';
CoordDash.picker = ({ el }) => {
  const menu = el('div', { id: 'ch-models', hidden: true });
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', 'Choose a model');
  const search = el('input', { type: 'search', placeholder: 'Search models', autocomplete: 'off' });
  search.setAttribute('aria-label', 'Search models');
  const list = el('div', { className: 'plist' });
  const foot = el('div', { className: 'pfoot' });
  menu.append(search, list, foot);
  document.body.append(menu);
  let o = null;
  let from = null;
  let rows = [];
  let on = -1;
  function draw() {
    const w = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const groups = o.groups.map(([t, l]) => [t, l.filter((x) => w.every((y) => [t, x.name, x.sub, ...(x.words || [])].join(' ').toLowerCase().includes(y)))]).filter(([, l]) => l.length);
    rows = groups.flatMap(([, l]) => l);
    on = Math.min(on, rows.length - 1);
    let i = -1;
    list.replaceChildren(...groups.flatMap(([t, l]) => [el('div', { className: 'phead', textContent: t }), ...l.map((x) => {
      const n = ++i;
      const b = el('button', { type: 'button', className: `plus-row${n === on ? ' on' : ''}` }, x.face || null, el('span', { className: 'mt' }, el('span', { textContent: x.name }), x.sub ? el('small', { textContent: x.sub }) : null), x.value === o.value ? el('span', { className: 'pe', textContent: '✓' }) : null);
      if (x.value === o.value) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', () => pick(x));
      return b;
    })]), ...(rows.length ? [] : [el('div', { className: 'phead', textContent: 'Nothing found.' })]));
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }
  function pick(x) { const { choose } = o; close(); if (x.value !== undefined) choose(x.value); }
  function close() { if (menu.hidden) return; const back = menu.contains(document.activeElement); menu.hidden = true; from?.setAttribute('aria-expanded', 'false'); if (back) from?.focus(); }
  search.addEventListener('input', () => { on = search.value ? 0 : -1; draw(); });
  menu.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const d = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (d && rows.length) { e.preventDefault(); on = (on + d + rows.length) % rows.length; draw(); } else if (e.key === 'Enter' && e.target === search) { e.preventDefault(); if (rows[on]) pick(rows[on]); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  });
  document.addEventListener('pointerdown', (e) => { if (!menu.contains(e.target) && !from?.contains(e.target)) close(); });
  window.addEventListener('resize', close);
  return {
    close,
    // options: { groups: [[title, [{ value, name, sub, words, face }]]], value, links: [{ href, text }], choose(value) }
    open(anchor, options) {
      if (!menu.hidden && from === anchor) { close(); return; }
      o = options;
      from = anchor;
      search.value = '';
      on = -1;
      foot.replaceChildren(...(o.links || []).map((l) => el('a', { href: l.href, textContent: l.text })));
      foot.querySelectorAll('a').forEach((a) => a.addEventListener('click', close));
      menu.hidden = false;
      const r = anchor.getBoundingClientRect();
      const width = Math.min(400, innerWidth - 16);
      const down = innerHeight - r.bottom > r.top;
      Object.assign(menu.style, { width: `${width}px`, left: `${Math.max(8, Math.min(r.left, innerWidth - width - 8))}px`, maxHeight: `${Math.max(200, Math.min(520, (down ? innerHeight - r.bottom : r.top) - 14))}px`, top: down ? `${r.bottom + 6}px` : 'auto', bottom: down ? 'auto' : `${innerHeight - r.top + 6}px` });
      anchor.setAttribute('aria-expanded', 'true');
      draw();
      list.scrollTop = 0;
      list.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
      if (matchMedia('(pointer: fine)').matches) search.focus();
    },
  };
};
