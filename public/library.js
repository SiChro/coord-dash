// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Settings page: the values of each model on this machine (a setting: saved with the button of the
// page). Models of your own, knowledge, prompts and instructions: public/workspace.js.
'use strict';
(() => {
  const el = (tag, props = {}, ...kids) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...kids.flat(2).filter((k) => k !== null && k !== undefined && k !== false && k !== ''));
    return e;
  };
  const choose = (list, value) => el('select', {}, ...list.map(([v, t]) => el('option', { value: v, textContent: t, selected: v === value })));

  CoordDash.modelValues = (f, data, id) => {
    const V = data.modelValues;
    const known = data.models?.models || [];
    const names = [...new Set([...known.map((m) => m.id), ...Object.keys(f.value)])];
    if (!names.length) return { node: el('p', { className: 'muted', id, textContent: data.models?.problems?.[0] || 'No model server is set up on this machine.' }), read: () => f.value };
    const usual = { context: 'local.context', temperature: 'local.temperature', tokens: 'local.tokens' };
    const all = Object.fromEntries(data.groups.flatMap((g) => g.fields).map((x) => [x.key, x.value]));
    const reads = new Map();
    const node = el('div', { id }, ...names.map((n) => {
      const m = known.find((x) => x.id === n);
      const own = f.value[n] || {};
      const r = {};
      const rows = Object.entries(V).map(([k, v]) => {
        const hint = usual[k] ? `usual: ${all[usual[k]]}` : 'usual';
        let c;
        if (v.type === 'bool') {
          c = choose(k === 'hidden' ? [['', 'No'], ['1', 'Yes']] : [['', 'Usual'], ['1', 'Yes'], ['0', 'No']], own[k] === undefined ? '' : own[k] ? '1' : k === 'hidden' ? '' : '0');
          r[k] = () => (c.value === '' ? undefined : c.value === '1');
        } else if (v.type === 'long') {
          c = el('textarea', { rows: 3, maxLength: v.max, value: own[k] ?? '' });
          r[k] = () => c.value.replace(/\r\n?/g, '\n').trim() || undefined;
        } else if (v.type === 'text') {
          c = el('input', { type: 'text', maxLength: v.max, value: own[k] ?? '', placeholder: k === 'label' ? m?.label || n : '' });
          r[k] = () => c.value.trim() || undefined;
        } else {
          c = el('input', { type: 'number', min: v.min, max: k === 'context' && m?.context ? m.context : v.max, step: v.step || 1, value: own[k] ?? '', placeholder: hint });
          r[k] = () => (c.value.trim() === '' ? undefined : Number(c.value));
        }
        c.setAttribute('aria-label', `${v.label}: ${n}`);
        return el('tr', {}, el('td', {}, v.label, v.help ? el('p', { className: 'help', textContent: v.help }) : null), el('td', {}, c));
      });
      reads.set(n, r);
      return el('details', { className: 'model' }, el('summary', {}, el('strong', { textContent: own.label || m?.label || n }), el('span', { className: 'muted', textContent: ` ${[m ? '' : 'not on offer now', m?.context ? `up to ${Math.round(m.context / 1024)}k context` : '', own.hidden ? 'hidden' : '', Object.keys(own).length ? 'own values' : ''].filter(Boolean).join(' · ')}` })),
        own.label ? el('p', { className: 'help', textContent: n }) : null, el('table', { className: 'mvals' }, el('tbody', {}, ...rows)));
    }));
    return {
      node,
      read: () => Object.fromEntries([...reads].map(([n, r]) => [n, Object.fromEntries(Object.entries(r).map(([k, get]) => [k, get()]).filter(([, v]) => v !== undefined))]).filter(([, v]) => Object.keys(v).length)),
    };
  };
})();
