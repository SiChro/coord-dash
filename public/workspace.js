// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The workspace on the Chat page: models of your own, knowledge, prompts and instructions. A list for
// each, and a page for each item. What you have written on a page stays there while you look at
// something else, until you save it. What people wrote is inserted as text, never as HTML.
'use strict';
CoordDash.workspace = ({ el, call, ask, root, go, menu, library, reload, catalog, places, defs, face, title }) => {
  const enc = encodeURIComponent;
  const plural = (n, w) => `${n.toLocaleString('en')} ${w}${n === 1 ? '' : 's'}`;
  const size = (b) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.ceil(b / 1e3))} kB`);
  const day = (ms) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
  const button = (text, run, cls = '', more = {}) => { const b = el('button', { type: 'button', textContent: text, className: cls, ...more }); b.addEventListener('click', () => Promise.resolve(run(b)).catch((e) => told(e.message, true))); return b; };
  const dots = (label, items) => button('⋯', (b) => menu(items(), b), 'ws-dots', { ariaLabel: label, title: 'More' });
  const line = (value = '', placeholder = '', maxLength = 80) => el('input', { type: 'text', value, placeholder, maxLength, autocomplete: 'off' });
  const area = (value = '', rows = 12, maxLength = 60000) => el('textarea', { value, rows, maxLength, spellcheck: false });
  const choose = (groups, value) => {
    const opt = ([v, t]) => el('option', { value: v, textContent: t, selected: v === value });
    return el('select', {}, ...groups.map(([g, l]) => (g ? el('optgroup', { label: g }, ...l.map(opt)) : l.map(opt))));
  };
  const PROGRAM = { claude: 'Claude Code', codex: 'Codex', local: 'On this machine (private)' };
  const EFFORT = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra', persistent: 'Persistent' };
  const MODES = { claude: [['', 'Usual'], ['manual', 'Ask first'], ['acceptEdits', 'Accept edits'], ['plan', 'Plan only'], ['auto', 'Auto']], codex: [['', 'Usual'], ['read', 'Read only'], ['ask', 'Ask first'], ['auto', 'Auto']] };
  const TABS = [
    ['models', 'Models', 'assistants', 'model', 'A model of your own is one of the models with its own name, picture, background and knowledge. You pick it like any other model when you start a chat.'],
    ['knowledge', 'Knowledge', 'knowledge', 'knowledge base', 'Documents a chat can look things up in. Attach them to a model of your own, or type # in a message.'],
    ['prompts', 'Prompts', 'prompts', 'prompt', 'Texts you need again and again. Type / and the name in a message.'],
    ['instructions', 'Instructions', 'instructions', 'instruction', 'Ready-made rules for new chats, like an AGENTS.md or CLAUDE.md file. Add them to a model, a new chat or a development.'],
  ];
  const url = (tab, id = '') => `/workspace?tab=${tab}${id ? `&id=${enc(id)}` : ''}`;
  const modelId = (p, m) => `${p}:${m.value ?? m.id}`;
  const baseName = (key) => { const p = key.split(':')[0]; const m = (catalog()?.[p]?.models || []).find((x) => modelId(p, x) === key); return m ? title(key) : key.slice(p.length + 1); };

  const note = el('p', { id: 'ws-note' });
  note.setAttribute('role', 'status');
  const told = (text, bad = false) => { note.textContent = text; note.className = bad ? 'err' : 'ok'; note.hidden = !text; };
  async function raw(path, blob) {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Coord-Dash': '1' }, body: blob });
    if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  // ---- pages with unsaved text are kept until they are saved or thrown away
  const kept = new Map(); // "models:<id>" → node
  window.addEventListener('beforeunload', (e) => { if (kept.size) e.preventDefault(); });
  let where = { tab: 'models', id: '' };
  // rows: nodes of the form; save() → may throw; also: [text, what to do afterwards]
  function editor(tab, id, title, rows, save, also = null) {
    const key = `${tab}:${id}`;
    const err = el('p', { className: 'err' });
    err.setAttribute('role', 'alert');
    const state = el('span', { className: 'muted small' });
    const buttons = [el('button', { type: 'submit', className: 'primary', textContent: id === 'new' ? 'Create' : 'Save', value: '' }), also ? el('button', { type: 'submit', textContent: also[0], value: 'also' }) : null].filter(Boolean);
    const leave = button('Cancel', async () => {
      if (kept.has(key) && !await ask({ title: 'Leave without saving?', text: 'Your changes on this page are lost.', ok: 'Leave', danger: true })) return;
      kept.delete(key);
      go(url(tab));
    });
    const f = el('form', { className: 'ws-form', noValidate: true }, el('a', { className: 'ws-back', href: url(tab), textContent: `‹ ${TABS.find(([t]) => t === tab)[1]}` }), title ? el('h2', { textContent: title }) : null, ...rows,
      el('div', { className: 'ws-foot' }, err, state, el('span', { className: 'spacer' }), leave, ...buttons.reverse()));
    f.change = () => { kept.set(key, f); state.textContent = 'Not saved yet'; };
    f.addEventListener('input', f.change);
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      for (const b of buttons) b.disabled = true;
      err.textContent = '';
      try {
        const saved = await save();
        kept.delete(key);
        await reload();
        if (where.tab === tab && where.id === id) { go(e.submitter?.value === 'also' ? also[1](saved) : url(tab)); if (e.submitter?.value !== 'also') told('Saved.'); }
      } catch (x) { err.textContent = x.message; }
      for (const b of buttons) b.disabled = false;
    });
    return f;
  }
  let fields = 0;
  const field = (label, node, help = '') => { node.id ||= `ws-f${++fields}`; return el('div', { className: 'ws-field' }, el('label', { htmlFor: node.id, textContent: label }), help ? el('p', { className: 'help', textContent: help }) : null, node); };
  // A line that opens: its name on the left, what is set on the right
  function part(label, body, sum, help = '') {
    const s = el('span', { className: 'muted ws-sum' });
    const d = el('details', { className: 'ws-part' }, el('summary', {}, el('span', { textContent: label }), s), help ? el('p', { className: 'help', textContent: help }) : null, body);
    d.refresh = () => { s.textContent = sum(); };
    d.refresh();
    d.addEventListener('input', d.refresh);
    return d;
  }
  const toggle = (label, on, run) => { const i = el('input', { type: 'checkbox', checked: on }); i.setAttribute('role', 'switch'); i.setAttribute('aria-label', label); i.addEventListener('change', () => Promise.resolve(run(i.checked)).catch((e) => { i.checked = !i.checked; told(e.message, true); })); return el('label', { className: 'switch', title: label }, i, el('span')); };
  const failed = (e) => { root.querySelector('#ws-page').replaceChildren(el('p', { className: 'notice bad', textContent: e.message })); };

  // ---- a model of your own
  // A picture from a file → { show: data URL, blob }, square and small
  async function picture(blob) {
    let bmp;
    try { bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch { throw new Error('This browser can’t open that picture. Try a JPEG or PNG.'); }
    const s = Math.min(bmp.width, bmp.height);
    const c = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
    c.getContext('2d').drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, 256, 256);
    bmp.close();
    return { show: c.toDataURL('image/png'), blob: await new Promise((ok) => { c.toBlob(ok, 'image/png'); }) };
  }
  const fromData = (u) => { const [head, body] = String(u).split(','); return new Blob([Uint8Array.from(atob(body), (x) => x.charCodeAt(0))], { type: /data:([^;]+)/.exec(head)?.[1] }); };
  const fields2 = (x) => ({ name: x.name, about: x.about, model: x.model, effort: x.effort, mode: x.mode, context: x.context, values: x.values || {}, place: x.place, text: x.text, instructions: x.instructions, knowledge: x.knowledge, full: x.full || [], starters: x.starters || [], tags: x.tags || [], pinned: !!x.pinned, off: !!x.off });
  const saveModel = async (x, changes = {}) => { const { id } = await call('/api/library/assistant', { ...fields2(x), id: x.id || null, ...changes }); return id; };
  let ready = null; // a model that was read from a file, for the page of a new one

  function modelPage(id) {
    const lib = library();
    const x = id === 'new' ? { name: '', about: '', model: '', text: '', instructions: [], knowledge: [], ...ready } : lib.assistants.find((y) => y.id === id);
    const begun = id === 'new' && !!ready;
    ready = null;
    if (!x) throw new Error('This model does not exist any more.');
    const cat = catalog() || {};
    const groups = ['claude', 'codex', 'local'].map((p) => [PROGRAM[p], (cat[p]?.models || []).map((m) => [modelId(p, m), `${title(modelId(p, m))}${m.older ? ' (older)' : ''}`])]).filter(([, l]) => l.length);
    if (x.model && !groups.some(([, l]) => l.some(([v]) => v === x.model))) groups.push(['Not on offer now', [[x.model, x.model.slice(x.model.indexOf(':') + 1)]]]);
    if (begun && !x.model) groups.unshift(['', [['', 'Choose a base model…']]]); // never one that nobody chose
    const name = line(x.name, 'Name of the model');
    name.className = 'ws-name';
    name.setAttribute('aria-label', 'Name');
    const about = line(x.about, 'Short description', 300);
    about.className = 'ws-about';
    about.setAttribute('aria-label', 'Description');
    const model = choose(groups, x.model);
    const tags = line((x.tags || []).join(', '), 'e.g. house, letters', 330);
    const text = area(x.text, 14);
    text.placeholder = 'Write who it is, what it knows and how it answers. For example: “You are … You speak …”';

    // its picture
    let pic = x.show ? { show: x.show, blob: x.blob } : undefined; // undefined: as it is; null: none
    const file = el('input', { type: 'file', accept: 'image/*', hidden: true });
    const faceBox = el('button', { type: 'button', className: 'ws-face', title: 'Choose a picture', ariaLabel: 'Choose a picture' });
    const noPic = button('Remove picture', () => { pic = null; paintFace(); form.change(); }, 'linkbtn');
    const paintFace = () => {
      const has = pic ? pic.show : pic === undefined && x.picture ? `/api/library/picture?id=${x.id}&v=${x.picture}` : null;
      faceBox.replaceChildren(has ? el('img', { src: has, alt: '' }) : el('span', { textContent: (name.value.trim() || '+')[0].toUpperCase() }));
      noPic.hidden = !has;
    };
    faceBox.addEventListener('click', () => file.click());
    file.addEventListener('change', async () => { const f = file.files[0]; file.value = ''; if (!f) return; try { pic = await picture(f); paintFace(); form.change(); } catch (e) { told(e.message, true); } });
    name.addEventListener('input', () => { if (!faceBox.querySelector('img')) paintFace(); });

    // what depends on the base model
    const now = { effort: x.effort || '', mode: x.mode || '', context: x.context || null, place: x.place || '' };
    const values = { ...x.values };
    const more = el('div', { className: 'ws-adv' });
    const redraw = () => {
      const p = model.value.split(':')[0];
      const m = (cat[p]?.models || []).find((y) => modelId(p, y) === model.value);
      const pick = (label, help, list, key) => {
        const s = choose([['', list]], now[key] === null ? '' : String(now[key]));
        if (s.value !== String(now[key] ?? '')) { s.selectedIndex = 0; now[key] = key === 'context' ? null : ''; }
        s.addEventListener('change', () => { now[key] = key === 'context' ? Number(s.value) || null : s.value; });
        return el('label', {}, el('span', {}, label, help ? el('small', { textContent: help }) : null), s);
      };
      const value = ([k, d]) => {
        let c;
        if (d.type === 'bool') c = choose([['', [['', 'Usual'], ['1', 'Yes'], ['0', 'No']]]], values[k] === undefined ? '' : values[k] ? '1' : '0');
        else c = el('input', { type: 'number', min: d.min, max: d.max, step: d.step || 1, value: values[k] ?? '', placeholder: 'usual' });
        c.addEventListener('input', () => { if (c.value === '') delete values[k]; else values[k] = d.type === 'bool' ? c.value === '1' : Number(c.value); });
        return el('label', {}, el('span', {}, d.label, d.help ? el('small', { textContent: d.help }) : null), c);
      };
      more.replaceChildren(...(p === 'local'
        ? [pick('Context', 'How much it can read and write at once. More is slower.', [['', 'Usual'], ...[8192, 16384, 25600, 32768, 65536, 131072, 262144].filter((n) => !m?.context || n <= m.context).map((n) => [String(n), `${n === 25600 ? 25 : n / 1024}k`])], 'context'), ...Object.entries(defs() || {}).filter(([k, d]) => k !== 'context' && ['bool', 'int', 'num'].includes(d.type)).map(value)]
        : [m?.efforts?.length ? pick('Effort', 'How hard it thinks.', [['', 'Usual'], ...m.efforts.map((e) => [e, EFFORT[e] || e])], 'effort') : null, pick('Permission mode', 'What it may do without asking.', MODES[p] || [['', 'Usual']], 'mode'), pick('Works in', 'The folder it opens in.', [['', 'What I choose each time'], ...places().map((y) => [y.id, y.name])], 'place')].filter(Boolean)));
    };
    const changed = () => { const local = model.value.startsWith('local:'); return local ? [now.context, ...Object.values(values)].filter((v) => v !== null && v !== undefined).length : [now.effort, now.mode, now.place].filter(Boolean).length; };
    const advanced = part('Settings', more, () => (changed() ? `${changed()} changed` : 'Usual'));
    model.addEventListener('change', () => { redraw(); advanced.refresh(); });
    redraw();
    advanced.refresh();

    const starters = area((x.starters || []).join('\n'), 5, 8100);
    const starterList = () => starters.value.split('\n').map((t) => t.trim()).filter(Boolean);
    const tick = (list, chosen, none, extra = () => null) => {
      const rows = list.map((y) => { const box = el('input', { type: 'checkbox', checked: chosen.includes(y.id) }); const ext = extra(y, box); return { y, box, ext, node: el('div', { className: 'ws-tick' }, el('label', {}, box, el('span', {}, y.name, y.about ? el('small', { textContent: y.about }) : null)), ext?.node) }; });
      return { rows, node: el('div', { className: 'ws-ticks' }, ...(rows.length ? rows.map((r) => r.node) : [none])), read: () => rows.filter((r) => r.box.checked).map((r) => r.y.id) };
    };
    const letters = (b) => b.files.reduce((n, f) => n + (f.text ? f.size : f.chars || 0), 0);
    const kno = tick(lib.knowledge, x.knowledge || [], el('p', { className: 'muted' }, 'No knowledge yet. ', el('a', { href: url('knowledge', 'new'), textContent: 'Create a knowledge base' })), (b, box) => {
      const full = el('input', { type: 'checkbox', checked: (x.full || []).includes(b.id) });
      const l = el('label', { className: 'muted small', title: 'It always knows every word of these documents. Good for a character or a few pages of background. Switched off, it looks up what fits the question.' }, full, ` Always in full (${plural(letters(b), 'character')})`);
      const show = () => { l.hidden = !box.checked; if (!box.checked) full.checked = false; };
      box.addEventListener('change', show);
      show();
      return { node: l, on: () => full.checked };
    });
    const ins = tick(lib.instructions, x.instructions || [], el('p', { className: 'muted' }, 'None yet. ', el('a', { href: url('instructions', 'new'), textContent: 'Write some' })));
    const names = (list, chosen) => list.filter((y) => chosen.includes(y.id)).map((y) => y.name).join(', ') || 'None';

    const form = editor('models', id, '', [
      el('div', { className: 'ws-who' }, el('div', { className: 'ws-pic' }, faceBox, noPic, file), el('div', { className: 'ws-names' }, name, about)),
      el('div', { className: 'ws-two' }, field('Base model', model), field('Tags', tags)),
      field('System prompt', text, 'What it is told before every conversation. These words are filled in: {{CURRENT_DATE}}, {{CURRENT_TIME}}, {{CURRENT_WEEKDAY}}, {{USER_NAME}}.'),
      part('Knowledge', kno.node, () => names(lib.knowledge, kno.read())),
      part('Suggestions on the start page', starters, () => (starterList().length ? plural(starterList().length, 'suggestion') : 'None'), 'One per line. A click on one writes it into the message.'),
      part('Ready-made instructions', ins.node, () => names(lib.instructions, ins.read())),
      advanced,
    ], async () => {
      if (!model.value) throw new Error('Choose a base model.');
      const local = model.value.startsWith('local:');
      const allowed = Object.keys(defs() || {});
      const saved = await saveModel({ ...x, id: id === 'new' ? null : id }, { name: name.value, about: about.value, model: model.value, text: text.value, effort: local ? '' : now.effort, mode: local ? '' : now.mode, place: local ? '' : now.place, context: local ? now.context : null, values: local ? Object.fromEntries(Object.entries(values).filter(([k]) => !allowed.length || allowed.includes(k))) : {},
        instructions: ins.read(), knowledge: kno.read(), full: kno.rows.filter((r) => r.box.checked && r.ext.on()).map((r) => r.y.id), starters: starterList(), tags: tags.value.split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean) });
      if (pic !== undefined) await raw(`/api/library/picture?id=${saved}`, pic ? pic.blob : new Blob([]));
      return saved;
    }, ['Save and chat', (saved) => `/chat?new=${saved}`]);
    paintFace();
    if (begun) form.change();
    return form;
  }
  // A file of coord-dash, or an export of another chat program that keeps models in the same way
  function readModels(j) {
    const lib = library();
    const all = ['claude', 'codex', 'local'].flatMap((p) => (catalog()?.[p]?.models || []).map((m) => modelId(p, m)));
    const plain = (t) => t.toLowerCase().replace(/[^a-z0-9]/g, '');
    const base = (want) => {
      const w = String(want || '').toLowerCase();
      const names = (k) => { const id = k.slice(k.indexOf(':') + 1).replace(/^llama\.cpp:/, ''); return [id, baseName(k)].map(plain).filter(Boolean); }; // "sonnet" is meant by "claude-sonnet-5"
      return !w ? '' : all.find((k) => k.toLowerCase() === w) || all.find((k) => names(k).includes(plain(w))) || all.find((k) => names(k).some((n) => n.length > 3 && plain(w).includes(n))) || '';
    };
    const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
    return (j.kind === 'coord-dash model' ? [j] : [].concat(j)).slice(0, 100).flatMap((m) => {
      if (m?.kind === 'coord-dash model' && m.model) return [{ ...m.model, id: null, model: base(m.model.model), instructions: lib.instructions.filter((i) => (m.instructions || []).includes(i.name)).map((i) => i.id), knowledge: [], full: [], pinned: false, off: false, data: m.picture }];
      const o = m?.info?.meta ? m.info : m; // { name, base_model_id, params: { system, … }, meta: { … } }
      if (!o?.meta || !o.name) return [];
      const p = o.params || {};
      const values = Object.fromEntries([['temperature', p.temperature], ['topP', p.top_p], ['topK', p.top_k], ['minP', p.min_p], ['seed', p.seed], ['tokens', p.max_tokens]].filter(([, v]) => typeof v === 'number'));
      return [{ name: text(o.name, 80), about: text(o.meta.description, 300), model: base(o.base_model_id), text: text(p.system, 60000), values, instructions: [], knowledge: [], full: [], starters: (o.meta.suggestion_prompts || []).map((s) => text(s?.content, 1000)).filter(Boolean).slice(0, 8), tags: (o.meta.tags || []).map((t) => text(t?.name, 30)).filter(Boolean).slice(0, 10), data: o.meta.profile_image_url }];
    });
  }
  async function importModels(f) {
    let j;
    try { j = JSON.parse(await f.text()); } catch { throw new Error('This file can’t be read. Choose a model file (.json).'); }
    const list = readModels(j);
    if (!list.length) throw new Error('There is no model in this file.');
    for (const x of list) { if (/^data:image\/(png|jpeg|webp);base64,/.test(x.data || '')) { try { Object.assign(x, await picture(fromData(x.data))); } catch { /* without a picture */ } } delete x.data; }
    if (list.length === 1) { [ready] = list; kept.delete('models:new'); go(url('models', 'new')); told(ready ? '' : 'Look through it, then press Create.'); return; }
    const first = ['claude', 'codex', 'local'].flatMap((p) => (catalog()?.[p]?.models || []).slice(0, 1).map((m) => modelId(p, m)))[0];
    const bad = [];
    let n = 0;
    for (const { show, blob, ...x } of list) { try { const id = await saveModel(x, { model: x.model || first, off: !x.model }); if (blob) await raw(`/api/library/picture?id=${id}`, blob); n++; if (!x.model) bad.push(`${x.name}: its base model is not here. Choose another one, then switch it on`); } catch (e) { bad.push(`${x.name}: ${e.message}`); } }
    await reload();
    draw();
    told(`${plural(n, 'model')} added.${bad.length ? ` ${bad.join('; ')}.` : ''}`, bad.length > 0);
  }
  async function exportModel(x) {
    const lib = library();
    const { id, updated, picture: has, knowledge, full, instructions, pinned, off, place, ...m } = x;
    let data;
    if (has) { const b = await (await fetch(`/api/library/picture?id=${x.id}`)).blob(); data = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(b); }); }
    const out = { kind: 'coord-dash model', version: 1, model: m, instructions: lib.instructions.filter((i) => instructions.includes(i.id)).map((i) => i.name), ...(data ? { picture: data } : {}) };
    const href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }));
    const a = el('a', { href, download: `${x.name.replace(/[^\p{L}\p{N} _-]/gu, '').trim() || 'model'}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10e3);
  }
  async function remove(tab, x) {
    const [, , , one] = TABS.find(([t]) => t === tab);
    const extra = tab === 'knowledge' && x.files.length ? ` and ${plural(x.files.length, 'document')} in it` : '';
    if (!await ask({ title: `Delete “${x.name}”?`, text: `It is deleted for good${extra ? `,${extra.replace(' and', ' with the')}` : ''}. Chats that already use it keep what they were told.`, ok: 'Delete', danger: true })) return;
    await call(`/api/library/${{ models: 'assistant', knowledge: 'knowledge', prompts: 'prompt', instructions: 'instruction' }[tab]}-delete`, { id: x.id });
    for (const k of kept.keys()) if (k === `${tab}:${x.id}`) kept.delete(k);
    await reload();
    if (where.id) go(url(tab)); else draw();
    told(`The ${one} “${x.name}” is deleted.`);
  }
  const set = async (x, changes) => { await saveModel(x, changes); await reload(); draw(); };

  // ---- the lists
  let q = '';
  let tag = '';
  let sorted = 'name';
  function listPage(tab) {
    const [, title, kind, one, help] = TABS.find(([t]) => t === tab);
    const lib = library();
    const all = lib[kind];
    const find = el('input', { type: 'search', placeholder: `Search ${title.toLowerCase()}`, value: q, className: 'ws-find' });
    find.setAttribute('aria-label', find.placeholder);
    const box = el('div', { className: tab === 'models' ? 'ws-cards' : 'ws-list' });
    const fill = () => {
      const w = q.toLowerCase().split(/\s+/).filter(Boolean);
      const list = all.filter((x) => (!tag || tab !== 'models' || x.tags?.includes(tag)) && w.every((y) => [x.name, x.about, x.text, ...(x.tags || []), ...(x.files || []).map((f) => f.name)].join(' ').toLowerCase().includes(y)));
      if (sorted === 'updated') list.sort((a, b) => b.updated - a.updated);
      box.replaceChildren(...list.map(tab === 'models' ? modelCard : (x) => rowOf(tab, x)), ...(list.length ? [] : [el('p', { className: 'muted ws-none', textContent: all.length ? 'Nothing found.' : tab === 'models' ? 'No models of your own yet.' : `No ${title.toLowerCase()} yet.` })]));
    };
    find.addEventListener('input', () => { q = find.value; fill(); });
    const tags = [...new Set(tab === 'models' ? all.flatMap((x) => x.tags || []) : [])].sort();
    if (!tags.includes(tag)) tag = '';
    const byTag = choose([['', [['', 'All tags'], ...tags.map((t) => [t, t])]]], tag);
    byTag.setAttribute('aria-label', 'Tag');
    byTag.addEventListener('change', () => { tag = byTag.value; fill(); });
    const order = choose([['', [['name', 'By name'], ['updated', 'Newest first']]]], sorted);
    order.setAttribute('aria-label', 'Order');
    order.addEventListener('change', () => { sorted = order.value; fill(); });
    const file = el('input', { type: 'file', accept: '.json,application/json', hidden: true });
    file.addEventListener('change', async () => { const f = file.files[0]; file.value = ''; if (f) await importModels(f).catch((e) => told(e.message, true)); });
    fill();
    const left = (lib.examples?.[kind] || []).filter((x) => !all.some((y) => y.name.toLowerCase() === x.name.toLowerCase()));
    return el('div', {}, el('p', { className: 'help ws-help', textContent: help }),
      el('div', { className: 'ws-bar' }, find, tags.length ? byTag : null, all.length > 3 ? order : null, el('span', { className: 'spacer' }), tab === 'models' ? button('Import…', () => file.click()) : null, file, el('a', { className: 'btn primary', href: url(tab, 'new'), textContent: `＋ New ${one}` })),
      box, ...(left.length ? examples(left, tab) : []));
  }
  // Ready-made ones to look at and keep. Those with a group are sorted by it.
  function examples(list, tab) {
    const rowFor = (x) => {
      const b = button('', () => { ready = x; kept.delete(`${tab}:new`); go(url(tab, 'new')); }, 'ws-row', { ariaLabel: `Look at ${x.name}` });
      b.append(el('strong', { textContent: x.name }), el('span', { className: 'muted', textContent: x.about }));
      return b;
    };
    const groups = [...new Set(list.map((x) => x.group || ''))];
    return [el('div', { className: 'ws-ex' }, tab === 'instructions' ? el('p', { className: 'help', textContent: 'Ready-made: open one to read it, change what you like, then create it. The ones for projects are complete AGENTS.md files; you can also choose them when you make a new environment.' }) : null,
      ...groups.flatMap((g) => [el('h3', { textContent: g || 'Examples to begin with' }), ...list.filter((x) => (x.group || '') === g).map(rowFor)]))];
  }
  const copyName = (x, n = 2) => { const l = library().assistants.map((y) => y.name.toLowerCase()); let name = `${x.name} (copy)`.slice(0, 80); while (l.includes(name.toLowerCase())) name = `${x.name.slice(0, 68)} (copy ${n++})`; return name; };
  function modelCard(x) {
    const lib = library();
    const kno = lib.knowledge.filter((b) => x.knowledge.includes(b.id)).map((b) => b.name);
    return el('div', { className: `ws-card${x.off ? ' off' : ''}` },
      el('a', { className: 'ws-open', href: url('models', x.id), ariaLabel: `Edit ${x.name}` }, face(x), el('span', { className: 'ws-text' }, el('strong', { textContent: x.name }), el('span', { className: 'muted', textContent: x.about || 'No description' }), el('small', { className: 'muted', textContent: [baseName(x.model), kno.length ? kno.join(', ') : '', ...(x.tags || []).map((t) => `#${t}`)].filter(Boolean).join(' · ') }))),
      el('div', { className: 'ws-acts' }, x.off ? null : el('a', { className: 'btn', href: `/chat?new=${x.id}`, textContent: 'Chat' }),
        dots(`Options of ${x.name}`, () => [
          { text: 'Edit', run: () => go(url('models', x.id)) },
          { text: x.pinned ? 'Take out of the sidebar' : 'Keep in the sidebar', run: () => set(x, { pinned: !x.pinned }) },
          { text: 'Duplicate', run: async () => { const id = await saveModel(x, { id: null, name: copyName(x), pinned: false }); if (x.picture) await raw(`/api/library/picture?id=${id}`, await (await fetch(`/api/library/picture?id=${x.id}`)).blob()); await reload(); draw(); } },
          { text: 'Export', run: () => exportModel(x) }, '-',
          { text: 'Delete…', danger: true, run: () => remove('models', x) }]),
        toggle(`${x.name} is on offer`, !x.off, (on) => set(x, { off: !on }))));
  }
  function rowOf(tab, x) {
    const sub = tab === 'knowledge' ? `${plural(x.files.length, 'document')} · ${size(x.files.reduce((n, f) => n + f.size, 0))} · ${day(x.updated)}` : tab === 'instructions' ? `${plural(x.chars, 'character')} · ${day(x.updated)}` : day(x.updated);
    return el('div', { className: 'ws-item' }, el('a', { className: 'ws-row', href: url(tab, x.id) }, el('strong', { textContent: tab === 'prompts' ? `/${x.name}` : x.name }), el('span', { className: 'muted', textContent: x.about || (tab === 'prompts' ? x.text.slice(0, 120) : '') }), el('small', { className: 'muted', textContent: sub })),
      dots(`Options of ${x.name}`, () => [{ text: tab === 'knowledge' ? 'Open' : 'Edit', run: () => go(url(tab, x.id)) },
        tab === 'knowledge' ? null : { text: 'Duplicate', run: async () => { ready = { ...(tab === 'instructions' ? await call(`/api/library/instruction?id=${enc(x.id)}`) : x), name: tab === 'prompts' ? `${x.name}-2`.slice(0, 40) : `${x.name} (copy)`.slice(0, 80) }; kept.delete(`${tab}:new`); go(url(tab, 'new')); } }, '-',
        { text: 'Delete…', danger: true, run: () => remove(tab, x) }]));
  }

  // ---- a prompt, instructions
  async function textPage(tab, id) {
    const lib = library();
    const given = ready;
    ready = null;
    const x = id === 'new' ? { name: '', about: '', text: '', ...given } : tab === 'prompts' ? lib.prompts.find((y) => y.id === id) : await call(`/api/library/instruction?id=${enc(id)}`);
    if (!x) throw new Error('This prompt does not exist any more.');
    const name = line(x.name, tab === 'prompts' ? 'e.g. summary' : 'e.g. Careful with a server', tab === 'prompts' ? 41 : 80);
    const about = line(x.about, 'What it is for', 300);
    const text = area(x.text, 18, tab === 'prompts' ? 20000 : 60000);
    const file = el('input', { type: 'file', accept: '.md,.txt,text/plain,text/markdown', hidden: true });
    file.addEventListener('change', async () => { const f = file.files[0]; file.value = ''; if (!f) return; text.value = (await f.text()).slice(0, 60000); if (!name.value) name.value = f.name.replace(/\.\w+$/, '').slice(0, 80); form.change(); });
    const form = editor(tab, id, id === 'new' ? (tab === 'prompts' ? 'New prompt' : 'New instructions') : x.name, [
      el('div', { className: 'ws-two' }, field('Name', name, tab === 'prompts' ? 'One word: you call it with /name.' : ''), field('Description', about, tab === 'prompts' ? 'Shown in the menu.' : '')),
      field('Text', text, tab === 'prompts' ? 'A word in double curly brackets, like {{topic}}, is asked for each time.' : 'Write it as you would tell a new colleague. Markdown is fine.'),
      tab === 'instructions' ? el('div', {}, button('Take the text from a file…', () => file.click()), ' ', button('Download as AGENTS.md', () => {
        const a = el('a', { href: URL.createObjectURL(new Blob([`${text.value.trim()}\n`], { type: 'text/markdown' })), download: 'AGENTS.md' });
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10e3);
      }), file) : null],
    async () => (await call(`/api/library/${tab === 'prompts' ? 'prompt' : 'instruction'}`, { id: id === 'new' ? null : id, name: name.value.trim().replace(tab === 'prompts' ? /^\// : /^$/, ''), about: about.value, text: text.value })).id);
    if (given) form.change();
    return form;
  }

  // ---- a knowledge base
  const shownDirs = new Set(); // "<base>/<folder>": opened
  function basePage(id) {
    if (id === 'new') {
      const name = line('', 'e.g. House manuals');
      const about = line('', 'What is in it', 300);
      const form = editor('knowledge', 'new', 'New knowledge base', [field('Name', name), field('Description', about, 'The AI reads this too, to know when it is worth looking there.')], async () => (await call('/api/library/knowledge', { id: null, name: name.value, about: about.value })).id, null);
      return form;
    }
    let base = library().knowledge.find((b) => b.id === id);
    if (!base) throw new Error('This knowledge base does not exist any more.');
    let open = null; // the document shown on the right
    const drafts = new Map(); // document id → unsaved editor values
    let words = '';
    let hits = [];
    const list = el('div', { className: 'ws-files' });
    const view = el('div', { className: 'ws-view' });
    const split = el('div', { className: 'ws-split' }, list, view);
    const again = async () => { await reload(); const b = library().knowledge.find((y) => y.id === id); if (b) base = b; paint(); };
    const nameOf = (f) => f.from || f.name;
    const inDir = (d) => base.files.filter((f) => (f.dir || '') === d);
    const under = (d) => base.files.filter((f) => (f.dir || '') === d || (f.dir || '').startsWith(`${d}/`));
    const dirs = () => [...(base.dirs || [])].sort((a, b) => a.localeCompare(b));

    async function add(files) { // [{ file, dir }]
      const use = files.filter(({ file, dir }) => ![...dir.split('/'), file.name].some((p) => p.startsWith('.') || p === 'node_modules'));
      const bad = [];
      let n = 0;
      let same = 0;
      for (const [i, { file, dir }] of use.entries()) {
        told(`Adding ${i + 1} of ${use.length}: ${file.name}`);
        try {
          if (file.size > 30 * 1024 * 1024) throw new Error('larger than 30 MB');
          const r = await raw(`/api/library/upload?base=${enc(id)}&name=${enc(file.name)}&dir=${enc(dir)}${dir ? '&replace=1' : ''}`, file);
          if (r.same) same++; else n++;
          if (r.problem) bad.push(`${file.name}: added, but its text can’t be read (${r.problem})`);
        } catch (e) { bad.push(`${file.name}: ${e.message}`); }
        if (i % 10 === 9) await again();
        if (dir) shownDirs.add(`${id}/${dir.split('/')[0]}`);
      }
      await again();
      told(`${plural(n, 'document')} added.${same ? ` ${same} unchanged.` : ''}${bad.length ? ` Not everything worked: ${bad.slice(0, 6).join('; ')}${bad.length > 6 ? ` and ${bad.length - 6} more` : ''}` : ''}`, bad.length > 0);
      // a folder that was added before: what is not in it any more
      const top = new Set(use.map(({ dir }) => dir.split('/')[0]).filter(Boolean));
      const now = new Set(use.map(({ file, dir }) => `${dir}/${file.name}`.toLowerCase()));
      const old = base.files.filter((f) => f.dir && top.has(f.dir.split('/')[0]) && !now.has(`${f.dir}/${nameOf(f)}`.toLowerCase()));
      if (old.length && await ask({ title: `Remove ${plural(old.length, 'older document')}?`, text: `Not in the folder you just added: ${old.slice(0, 8).map(nameOf).join(', ')}${old.length > 8 ? ' …' : ''}`, ok: 'Remove', danger: true })) {
        for (const f of old) await call('/api/library/file-delete', { base: id, id: f.id });
        await again();
      }
    }
    const files = el('input', { type: 'file', multiple: true, hidden: true });
    files.addEventListener('change', () => { const l = [...files.files].map((file) => ({ file, dir: '' })); files.value = ''; add(l).catch((e) => told(e.message, true)); });
    const folder = el('input', { type: 'file', multiple: true, hidden: true });
    folder.webkitdirectory = true;
    folder.addEventListener('change', () => { const l = [...folder.files].map((file) => ({ file, dir: (file.webkitRelativePath || '').split('/').slice(0, -1).join('/') })); folder.value = ''; add(l).catch((e) => told(e.message, true)); });
    async function dropped(dt) {
      const out = [];
      const walk = async (e, dir) => {
        if (e.isFile) out.push({ file: await new Promise((ok, no) => { e.file(ok, no); }), dir });
        else if (e.isDirectory) { const r = e.createReader(); for (;;) { const l = await new Promise((ok, no) => { r.readEntries(ok, no); }); if (!l.length) break; for (const x of l) await walk(x, dir ? `${dir}/${e.name}` : e.name); } }
      };
      const plain = [...dt.files];
      const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
      if (!entries.length) return plain.map((file) => ({ file, dir: '' }));
      for (const e of entries) await walk(e, '');
      return out;
    }
    const newDir = async (up = '') => { const n = await ask({ title: 'New folder', value: '', hint: 'Name', ok: 'Create' }); if (!n) return; const dir = up ? `${up}/${n}` : n; await call('/api/library/folder', { base: id, dir }); shownDirs.add(`${id}/${up}`); await again(); };
    const addMenu = () => [
      { text: 'Upload files…', run: () => files.click() },
      { text: 'Upload a folder…', run: () => folder.click() },
      { text: 'Write a text…', run: () => { open = drafts.get('') || { new: true }; paint(); } },
      { text: 'New folder…', run: () => newDir() },
      ...(base.files.length || base.dirs?.length ? ['-', { text: 'Remove all documents…', danger: true, run: async () => { if (!await ask({ title: 'Remove all documents?', text: `${plural(base.files.length, 'document')} in “${base.name}” will be deleted for good. The knowledge base itself stays.`, ok: 'Remove all', danger: true })) return; await call('/api/library/knowledge-reset', { id }); open = null; await again(); } }] : [])];
    const moveMenu = (now, run, not = null) => [{ text: 'Not in a folder', on: !now, run: () => run('') }, ...dirs().filter((d) => !not || (d !== not && !d.startsWith(`${not}/`))).map((d) => ({ text: d, on: d === now, run: () => run(d) })), { text: 'New folder…', run: async () => { const n = await ask({ title: 'New folder', value: '', hint: 'Name', ok: 'Move there' }); if (n) await run(n); } }];
    const fileMenu = (f, b) => [
      { text: 'Rename…', run: async () => { const n = await ask({ title: 'Name of this document', value: nameOf(f), ok: 'Save' }); if (n) { await call('/api/library/file-move', { base: id, id: f.id, name: n }); await again(); } } },
      { text: 'Move to', more: true, run: () => menu(moveMenu(f.dir || '', async (dir) => { await call('/api/library/file-move', { base: id, id: f.id, dir }); if (dir) shownDirs.add(`${id}/${dir}`); await again(); }), b) },
      { text: 'Download', run: () => { const a = el('a', { href: `/api/library/original?base=${enc(id)}&id=${enc(f.id)}`, download: '' }); document.body.append(a); a.click(); a.remove(); } }, '-',
      { text: 'Remove…', danger: true, run: async () => { if (!await ask({ title: `Remove “${nameOf(f)}”?`, text: 'The copy in this knowledge base is deleted for good.', ok: 'Remove', danger: true })) return; await call('/api/library/file-delete', { base: id, id: f.id }); if (open?.id === f.id) open = null; await again(); } }];
    const dirMenu = (d, b) => { const n = under(d).length; return [
      { text: 'New folder in it…', run: () => newDir(d) },
      { text: 'Rename…', run: async () => { const t = await ask({ title: 'Name of this folder', value: d.split('/').at(-1), ok: 'Save' }); if (t) { const to = [...d.split('/').slice(0, -1), t].join('/'); await call('/api/library/folder', { base: id, dir: d, to }); shownDirs.add(`${id}/${to}`); await again(); } } },
      { text: 'Move to', more: true, run: () => menu(moveMenu(d.split('/').slice(0, -1).join('/'), async (to) => { await call('/api/library/folder', { base: id, dir: d, to: [to, d.split('/').at(-1)].filter(Boolean).join('/') }); await again(); }, d), b) }, '-',
      { text: n ? 'Remove the folder, keep its documents' : 'Remove the folder', run: async () => { await call('/api/library/folder', { base: id, dir: d, to: '' }); await again(); } },
      ...(n ? [{ text: `Delete it with ${plural(n, 'document')}…`, danger: true, run: async () => { if (!await ask({ title: `Delete “${d}”?`, text: `The folder and ${plural(n, 'document')} in it are deleted for good.`, ok: 'Delete', danger: true })) return; await call('/api/library/folder', { base: id, dir: d, erase: true }); open = null; await again(); } }] : [])]; };

    const ICON = { dir: 'M2 4.500h4l1.500 1.500H14v7H2z', file: 'M4 2h5l3 3v9H4zM9 2v3h3' };
    const icon = (n) => { const NS = 'http://www.w3.org/2000/svg'; const s = document.createElementNS(NS, 'svg'); for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: 16, height: 16, class: 'pi', 'aria-hidden': 'true' })) s.setAttribute(k, v); const p = document.createElementNS(NS, 'path'); p.setAttribute('d', ICON[n]); s.append(p); return s; };
    const MOVE = 'application/x-coord-dash-file';
    const fileRow = (f, deep, sub = '') => {
      const b = el('button', { type: 'button', className: 'ws-file', title: nameOf(f) }, icon('file'), el('span', { className: 'ws-fname' }, nameOf(f), sub ? el('small', { className: 'muted', textContent: sub }) : null), f.problem ? el('span', { title: f.problem, textContent: '⚠' }) : null, el('small', { className: 'muted', textContent: size(f.size) }));
      b.style.paddingLeft = `${10 + deep * 16}px`;
      if (open?.id === f.id) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', () => { open = drafts.get(f.id) || f; paint(); });
      const r = el('div', { className: 'ws-frow', draggable: true }, b, dots(`Options of ${nameOf(f)}`, () => fileMenu(f, r.lastChild)));
      r.addEventListener('dragstart', (e) => { e.dataTransfer.setData(MOVE, f.id); e.dataTransfer.effectAllowed = 'move'; });
      return r;
    };
    function tree(dir = '', deep = 0) {
      const here = dirs().filter((d) => (dir ? d.startsWith(`${dir}/`) && !d.slice(dir.length + 1).includes('/') : !d.includes('/')));
      return [...here.flatMap((d) => {
        const on = shownDirs.has(`${id}/${d}`);
        const b = el('button', { type: 'button', className: 'ws-file dir' }, el('span', { className: 'fold', textContent: on ? '▾' : '▸' }), icon('dir'), el('span', { className: 'ws-fname', textContent: d.split('/').at(-1) }), el('small', { className: 'muted', textContent: String(under(d).length) }));
        b.style.paddingLeft = `${10 + deep * 16}px`;
        b.setAttribute('aria-expanded', String(on));
        b.addEventListener('click', () => { if (on) shownDirs.delete(`${id}/${d}`); else shownDirs.add(`${id}/${d}`); paint(); });
        const r = el('div', { className: 'ws-frow' }, b, dots(`Options of the folder ${d}`, () => dirMenu(d, r.lastChild)));
        r.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes(MOVE)) { e.preventDefault(); r.classList.add('over'); } });
        r.addEventListener('dragleave', () => r.classList.remove('over'));
        r.addEventListener('drop', (e) => { const x = e.dataTransfer.getData(MOVE); if (!x) return; e.preventDefault(); e.stopPropagation(); call('/api/library/file-move', { base: id, id: x, dir: d }).then(again).catch((y) => told(y.message, true)); });
        return [r, ...(on ? tree(d, deep + 1) : [])];
      }), ...inDir(dir).map((f) => fileRow(f, deep))];
    }
    let serial = 0;
    const find = el('input', { type: 'search', placeholder: 'Search the documents', className: 'ws-find' });
    find.setAttribute('aria-label', find.placeholder);
    find.addEventListener('input', async () => {
      words = find.value.trim();
      const n = ++serial;
      hits = [];
      paintList();
      if (words.length < 2) return;
      await new Promise((ok) => { setTimeout(ok, 250); });
      if (n !== serial) return;
      try { const r = await call(`/api/library/find?base=${enc(id)}&q=${enc(words)}`); if (n === serial) { hits = r.found; paintList(); } } catch (e) { told(e.message, true); }
    });
    function paintList() {
      if (words) {
        const w = words.toLowerCase();
        const byName = base.files.filter((f) => `${f.dir || ''}/${nameOf(f)}`.toLowerCase().includes(w));
        const seen = new Map(hits.map((h) => [h.id, h]));
        const inText = base.files.filter((f) => seen.has(f.id));
        list.replaceChildren(...(byName.length ? [el('h3', { textContent: 'By name' }), ...byName.map((f) => fileRow(f, 0, f.dir || ''))] : []), ...(inText.length ? [el('h3', { textContent: 'In the text' }), ...inText.map((f) => fileRow(f, 0, seen.get(f.id).text.replace(/\s+/g, ' ').slice(0, 140)))] : []), ...(byName.length || inText.length ? [] : [el('p', { className: 'muted ws-none', textContent: 'Nothing found.' })]));
        return;
      }
      const t = tree();
      list.replaceChildren(...(t.length ? t : [el('div', { className: 'ws-empty' }, el('p', { textContent: 'No documents yet.' }), el('p', { className: 'muted', textContent: 'Drop files or a folder here, or use “Add”. PDF, Word, PowerPoint, Excel, web pages and all kinds of text can be read.' }))]));
    }
    let loaded = 0;
    async function paintView() {
      split.classList.toggle('one', !!open);
      const n = ++loaded;
      const shut = button('‹ All documents', () => { open = null; paint(); }, 'linkbtn ws-shut');
      if (!open) { view.replaceChildren(el('p', { className: 'muted ws-none', textContent: base.files.length ? 'Choose a document on the left.' : '' })); return; }
      if (open.new || open.edit !== undefined) {
        const f = open;
        const draft = f.id || '';
        const name = line(f.new ? f.draftName || '' : nameOf(f), 'Name, e.g. House rules');
        name.disabled = !open.new;
        name.setAttribute('aria-label', 'Name');
        const text = area(open.edit || '', 20, 400000);
        text.setAttribute('aria-label', 'Text');
        const key = `knowledge:${id}`;
        const changed = () => { f.edit = text.value; f.draftName = name.value; drafts.set(draft, f); kept.set(key, page); };
        text.addEventListener('input', changed);
        name.addEventListener('input', changed);
        const forget = () => { drafts.delete(draft); if (!drafts.size) kept.delete(key); };
        view.replaceChildren(shut, name, text, el('div', { className: 'row' }, button('Save', async () => { const r = await call('/api/library/file-text', { base: id, id: f.new ? null : f.id, name: name.value.trim(), text: text.value }); forget(); await reload(); base = library().knowledge.find((b) => b.id === id) || base; if (open === f) open = base.files.find((x) => x.id === r.id) || null; paint(); told('Saved.'); }, 'primary'), button('Cancel', () => { forget(); open = f.new ? null : base.files.find((x) => x.id === f.id) || null; paint(); })));
        if (open.new) name.focus();
        return;
      }
      const f = open;
      const src = `/api/library/original?base=${enc(id)}&id=${enc(f.id)}`;
      const head = el('div', { className: 'ws-vhead' }, el('strong', { textContent: nameOf(f) }), el('span', { className: 'spacer' }));
      const body = el('div', { className: 'ws-body' }, el('p', { className: 'muted', textContent: 'Loading…' }));
      view.replaceChildren(shut, head, body);
      const load = el('a', { className: 'btn', href: src, download: '', textContent: 'Download' });
      if (/\.(png|jpe?g|webp|gif)$/i.test(f.name)) { body.replaceChildren(el('img', { src: `${src}&show=1`, alt: nameOf(f) }), el('p', { className: 'help', textContent: 'Claude Code and Codex can look at pictures; a model on this machine can’t.' })); head.append(load); return; }
      if (!f.text && !f.chars) { body.replaceChildren(el('p', { className: 'help', textContent: f.problem ? `Its text can’t be read: ${f.problem} Claude Code and Codex still get the file itself.` : 'Only Claude Code and Codex can open this kind of file.' })); head.append(load); return; }
      try {
        const { text } = await call(`/api/library/file?base=${enc(id)}&id=${enc(f.id)}`);
        if (n !== loaded) return;
        const nice = /\.(md|markdown)$/i.test(f.name);
        const plain = () => el('pre', { className: 'ws-plain', textContent: text });
        const show = (md) => { const d = el('div', { className: 'md' }); if (md) d.append(CoordDashMd.render(CoordDashMd.parse(text), { textOnly: true })); body.replaceChildren(md ? d : plain()); };
        show(nice);
        if (nice) { let on = true; const b = button('As text', () => { on = !on; b.textContent = on ? 'As text' : 'Formatted'; show(on); }); head.append(b); }
        if (f.chars) body.prepend(el('p', { className: 'help', textContent: 'This is the text that was read out of the file. The model gets this.' }));
        if (f.text) head.append(button('Edit', () => { open = { ...f, edit: text }; paintView(); }));
        head.append(load);
      } catch (e) { if (n === loaded) body.replaceChildren(el('p', { className: 'err', textContent: e.message })); }
    }
    const count = el('small', { className: 'muted' });
    let drawn = null;
    function paint() {
      count.textContent = `${plural(base.files.length, 'document')} · ${size(base.files.reduce((n, f) => n + f.size, 0))}`;
      if (open?.id && open.edit === undefined) open = base.files.find((f) => f.id === open.id) || null;
      paintList();
      const key = open ? JSON.stringify(open) : '';
      if (key !== drawn) { drawn = key; paintView(); }
    }
    const change = async (changes) => { await call('/api/library/knowledge', { id, name: base.name, about: base.about, ...changes }); await again(); told('Saved.'); };
    const name = line(base.name, 'Name');
    name.className = 'ws-name';
    name.setAttribute('aria-label', 'Name');
    name.addEventListener('change', () => change({ name: name.value }).catch((e) => { told(e.message, true); name.value = base.name; }));
    const about = line(base.about, 'Short description. The AI reads it, to know when it is worth looking here.', 300);
    about.className = 'ws-about';
    about.setAttribute('aria-label', 'Description');
    about.addEventListener('change', () => change({ about: about.value }).catch((e) => told(e.message, true)));
    const page = el('div', { className: 'ws-base' }, el('a', { className: 'ws-back', href: url('knowledge'), textContent: '‹ Knowledge' }),
      el('div', { className: 'ws-names' }, name, about),
      el('div', { className: 'ws-bar' }, find, count, el('span', { className: 'spacer' }), button('＋ Add', (b) => menu(addMenu(), b), 'primary'), dots('More', () => [{ text: 'New model with this knowledge', run: () => { ready = { knowledge: [id] }; kept.delete('models:new'); go(url('models', 'new')); } }, '-', { text: 'Delete this knowledge base…', danger: true, run: () => remove('knowledge', base) }])),
      split, files, folder);
    split.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes(MOVE)) { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) split.classList.add('over'); } });
    split.addEventListener('dragleave', (e) => { if (!split.contains(e.relatedTarget)) split.classList.remove('over'); });
    split.addEventListener('drop', (e) => {
      e.preventDefault();
      split.classList.remove('over');
      const x = e.dataTransfer.getData(MOVE);
      (x ? call('/api/library/file-move', { base: id, id: x, dir: '' }).then(again) : dropped(e.dataTransfer).then(add)).catch((y) => told(y.message, true));
    });
    paint();
    return page;
  }

  // ---- what is shown
  let turn = 0;
  async function draw() {
    const { tab, id } = where;
    const n = ++turn;
    const lib = library();
    root.querySelector('#ws-tabs').replaceChildren(...TABS.map(([t, title, kind]) => { const a = el('a', { href: url(t) }, title, el('span', { className: 'muted', textContent: String(lib[kind].length) })); if (t === tab) a.setAttribute('aria-current', 'page'); return a; }));
    const old = kept.get(`${tab}:${id}`);
    let page = old;
    try { page ||= !id ? listPage(tab) : tab === 'models' ? modelPage(id) : tab === 'knowledge' ? basePage(id) : await textPage(tab, id); } catch (e) { if (n === turn) failed(e); return; }
    if (n === turn) root.querySelector('#ws-page').replaceChildren(page);
  }
  root.replaceChildren(el('nav', { id: 'ws-tabs', ariaLabel: 'Workspace' }), note, el('div', { id: 'ws-page' }));
  return {
    open(search) {
      const p = new URLSearchParams(search);
      const tab = TABS.some(([t]) => t === p.get('tab')) ? p.get('tab') : 'models';
      if (tab !== where.tab) { q = ''; tag = ''; }
      where = { tab, id: p.get('id') || '' };
      told('');
      root.scrollTop = 0;
      return draw();
    },
  };
};
