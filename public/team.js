// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Chat page: the team of a development. Who may do its tasks, who does which kind, and how many at once.
'use strict';
(() => {
  const MODES = [
    ['auto', 'The lead decides', 'It chooses the program and model that fit each task.'],
    ['pick', 'The lead picks from my list', 'You say who is in the team and what each is good for. The lead chooses one for every task.'],
    ['rules', 'My rules decide', 'You say who does which kind of task. The lead only says of which kind a task is.'],
  ];
  const PARALLEL = ['One after the other', 'Two at once', 'Three at once', 'Four at once'];
  const of = (v) => v.slice(v.indexOf(':') + 1);
  const by = (v) => v.split(':')[0];
  const sentence = (s) => s[0].toUpperCase() + s.slice(1);

  // value: { mode, workers, rules }; groups: [[program, [[key, name]]]]; efforts(key) → [[value, text]];
  // first() → workers to begin with; most: how many tasks the machine allows at once; save(team, parallel)
  CoordDash.teamSheet = (el, { value, parallel, most, kinds, groups, efforts, first, save, running = false, standard = false }) => {
    let mode = value.mode;
    let workers = value.workers.map((w) => ({ ...w, key: `${w.provider}:${w.model || 'default'}` }));
    const rules = structuredClone(value.rules || {});
    const err = el('p', { className: 'err' });
    err.setAttribute('role', 'alert');
    const body = el('div');
    const dlg = el('dialog', { className: 'wide team' });
    dlg.setAttribute('aria-label', 'Who does what');
    const labelled = (n, text) => { n.setAttribute('aria-label', text); return n; };
    const select = (options, now, change) => {
      const n = el('select', {}, ...options.map(([v, t]) => el('option', { value: v, textContent: t, selected: v === now })));
      n.addEventListener('change', () => change(n.value));
      return n;
    };
    const freeId = () => { let n = 1; while (workers.some((w) => w.id === `w${n}`)) n++; return `w${n}`; };
    const add = (w) => workers.push({ id: freeId(), name: '', effort: null, context: null, about: '', ...w });

    function row(w) {
      const who = w.name || 'new worker';
      const known = groups.some(([, l]) => l.some(([k]) => k === w.key));
      const model = labelled(el('select', {}, ...(known ? [] : [el('option', { value: w.key, textContent: `${w.label || of(w.key)} (not offered now)`, selected: true })]),
        ...groups.map(([g, l]) => el('optgroup', { label: g }, ...l.map(([k, t]) => el('option', { value: k, textContent: t, selected: k === w.key }))))), `Model of ${who}`);
      model.addEventListener('change', () => { w.key = model.value; w.effort = null; w.context = null; draw(); });
      const list = efforts(w.key);
      const local = by(w.key) === 'local';
      const effort = list.length ? labelled(select([['', local ? 'Usual context' : 'Usual effort'], ...list], String((local ? w.context : w.effort) ?? ''), (v) => { if (local) w.context = v ? Number(v) : null; else w.effort = v || null; }), `${local ? 'Context' : 'Effort'} of ${who}`) : el('span');
      const name = labelled(el('input', { type: 'text', value: w.name, maxLength: 40, placeholder: 'Name' }), 'Name');
      name.addEventListener('input', () => { w.name = name.value; });
      name.addEventListener('change', () => draw()); // the lists below show the new name
      const about = labelled(el('input', { type: 'text', value: w.about, maxLength: 200, placeholder: 'Good for … (the lead reads this)' }), `What ${who} is good for`);
      about.addEventListener('input', () => { w.about = about.value; });
      const off = labelled(el('button', { type: 'button', className: 'linkish', textContent: '✕' }), `Remove ${who}`);
      off.addEventListener('click', () => { workers = workers.filter((x) => x !== w); for (const k of Object.keys(rules)) rules[k] = rules[k].filter((id) => id !== w.id); draw(); });
      return el('div', { className: 'tworker' }, name, model, effort, off, about);
    }
    function rule(k) {
      const now = rules[k.id] || [];
      const names = workers.map((w) => [w.id, w.name || 'without a name']);
      const set = (i, v) => { const next = [...now]; if (v) next[i] = v; else next.length = i; rules[k.id] = [...new Set(next.filter(Boolean))]; draw(); };
      const none = k.id === 'review' ? 'Automatic: another program' : 'The lead decides';
      return el('div', { className: 'trule' }, el('div', {}, el('strong', { textContent: k.title }), el('span', { className: 'help', textContent: k.about })),
        labelled(select([['', none], ...names], now[0] || '', (v) => set(0, v)), k.title),
        now[0] && workers.length > 1 ? labelled(select([['', 'and nobody else'], ...names.filter(([id]) => id !== now[0]).map(([id, n]) => [id, `else ${n}`])], now[1] || '', (v) => set(1, v)), `${k.title}, if the first can’t`) : el('span'));
    }
    function draw() {
      const at = document.activeElement?.getAttribute?.('aria-label');
      const parts = [el('div', { className: 'ticks tmodes', role: 'radiogroup' }, ...MODES.map(([v, t, about]) => {
        const r = el('input', { type: 'radio', name: 'team-mode', value: v, checked: v === mode });
        r.addEventListener('change', () => { mode = v; if (v !== 'auto' && !workers.length) for (const w of first()) add(w); draw(); });
        return el('label', {}, r, el('span', {}, el('strong', { textContent: t }), el('span', { className: 'help', textContent: about })));
      }))];
      if (mode !== 'auto') {
        const more = el('button', { type: 'button', textContent: '+ Add a worker', disabled: workers.length >= 12 });
        more.addEventListener('click', () => { add({ key: groups[0]?.[1][0]?.[0] || 'claude:default' }); draw(); [...body.querySelectorAll('.tworker')].at(-1)?.querySelector('input')?.focus(); });
        parts.push(el('h3', { textContent: 'The team' }), el('p', { className: 'help', textContent: 'Several workers may use the same subscription, with other models or effort.' }), ...workers.map(row), more,
          el('h3', { textContent: mode === 'rules' ? 'Who does what' : 'Who reviews' }), ...kinds.filter((k) => mode === 'rules' || k.id === 'review').map(rule));
      }
      const how = labelled(select(PARALLEL.map((t, i) => [String(i + 1), t]), String(parallel), (v) => { parallel = Number(v); draw(); }), 'How many tasks at once');
      parts.push(el('h3', { textContent: 'Tasks at the same time' }), how, el('p', { className: 'help', textContent: parallel > most ? `This machine allows ${most === 1 ? 'one step' : `${most} steps`} at a time (limits.runs in the config file), so that is what happens.` : 'Only tasks that don’t build on each other run side by side. Their results are put together and tested as a whole.' }));
      body.replaceChildren(...parts);
      if (at) [...body.querySelectorAll('[aria-label]')].find((n) => n.getAttribute('aria-label') === at)?.focus();
    }
    const keep = el('input', { type: 'checkbox', checked: standard });
    const ok = el('button', { type: 'submit', className: 'primary', textContent: running ? 'Use it from the next task on' : 'Use this' });
    const back = el('button', { type: 'button', textContent: 'Back' });
    back.addEventListener('click', () => dlg.close());
    const form = el('form', { noValidate: true }, el('h2', { textContent: 'Who does what' }), body, running ? null : el('label', { className: 'opt tkeep' }, keep, ' My standard for new developments, on all devices'), err, el('div', { className: 'row' }, ok, back));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      ok.disabled = true;
      try {
        const names = workers.map((w) => w.name.trim().toLowerCase());
        if (mode !== 'auto' && !workers.length) throw new Error('Add at least one worker, or let the lead decide.');
        if (mode !== 'auto' && names.includes('')) throw new Error('Every worker needs a name.');
        if (new Set(names).size !== names.length) throw new Error('Two workers have the same name.');
        await save({ mode, rules: Object.fromEntries(Object.entries(rules).filter(([, r]) => r.length)),
          workers: workers.map((w) => ({ id: w.id, name: w.name.trim(), provider: by(w.key), model: of(w.key), effort: w.effort, context: w.context, about: w.about.trim() })) }, parallel, keep.checked);
        dlg.close();
      } catch (x) { err.textContent = sentence(x.message); } finally { ok.disabled = false; }
    });
    dlg.addEventListener('close', () => dlg.remove());
    dlg.append(form);
    document.body.append(dlg);
    draw();
    dlg.showModal();
    return dlg;
  };

  CoordDash.teamLine = ({ mode, workers }, parallel) => `${mode === 'auto' ? 'The lead decides who does what' : `${mode === 'pick' ? 'The lead picks from' : 'By your rules:'} ${workers.map((w) => w.name).join(', ')}`}${parallel > 1 ? ` · up to ${parallel} tasks at once` : ''}`;
})();
