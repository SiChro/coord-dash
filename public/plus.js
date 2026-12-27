// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The "+" menu of the message box: files and photos, folders, the terminal, other chats, slash
// commands, plugins and the permission mode. It only ever writes into the message box, or changes
// what the person chose; nothing is sent by it.
// CoordDash.plus({ el, button, menu, box, context, chats, say, insert }):
//   context() → null, or { key, provider, query, files(list), dirs: { list, add(place) } | null, mode: { list, value, set(v) } | null }
//   chats() → [{ title, sub, read() → text }] ; insert(text, { alone }) puts text into the message
(() => {
  const { morphChildren } = window.CoordDash;
  const PATHS = {
    clip: 'M13.5 7.5l-5.6 5.6a3.2 3.2 0 0 1-4.5-4.5l6-6a2.1 2.1 0 0 1 3 3l-5.9 5.9a1 1 0 0 1-1.5-1.5l5.2-5.2', folder: 'M2 4.5h4l1.5 1.5H14v7H2z', file: 'M4 2h5l3 3v9H4zM9 2v3h3',
    terminal: 'M2 3h12v10H2zM4.5 6l2 2-2 2M8 10h3', chat: 'M2.5 3.5h11v7.5H7L4 13.5V11H2.5z', slash: 'M3 2.5h10v11H3zM9.5 5.5l-3 5', plug: 'M6 2v3M10 2v3M4 5h8v3a4 4 0 0 1-8 0zM8 12v2.5', gauge: 'M3 12a6 6 0 1 1 10 0M8 10l2.5-3.5', shield: 'M8 1.8l5 2v4c0 3-2 5.2-5 6.4-3-1.2-5-3.4-5-6.4v-4z', back: 'M10 3L5 8l5 5', clock: 'M8 14.5a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM8 5v3.5l2 1.5', rules: 'M4 2h6l3 3v9H4zM6 7h5M6 9.5h5M6 12h3', book: 'M3 3c2-.8 3.500-.8 5 .5 1.500-1.300 3-1.300 5-.5v9.500c-2-.8-3.500-.8-5 .5-1.500-1.300-3-1.300-5-.5zM8 3.500V13', dials: 'M2 4h7M12 4h2M2 8h2M7 8h7M2 12h6M11 12h3M10.500 2.500v3M5.500 6.500v3M9.500 10.500v3', check: 'M3 8.5l3.5 3.5L13 4.5',
  };
  const icon = (name) => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: 18, height: 18, 'aria-hidden': 'true', class: 'pi' })) s.setAttribute(k, v);
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', PATHS[name]);
    s.append(p);
    return s;
  };
  const get = async (url) => {
    const r = await fetch(url);
    if (r.status === 401) { window.CoordDash.login(); throw new Error('login required'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };

  window.CoordDash.plus = ({ el, button, menu, box, context, chats, say, insert, library = () => ({ prompts: [], instructions: [], knowledge: [] }) }) => {
    let panel = ''; // '', 'commands', 'plugins', 'mode', 'dirs', 'terminal', 'chats', 'files'
    let q = '';
    let typed = false; // opened by typing "/" into the message: the message itself is the search
    let ctx = null;
    let info = null; // what the program offers: { commands, plugins, places, terminals, root, error }
    let found = null; // files of the project: { q, list }
    let picked = -1;
    let rows = [];
    let timer = 0;
    const known = new Map(); // context → { at, info }
    const search = el('input', { type: 'search', placeholder: 'Search', autocomplete: 'off' });
    search.setAttribute('aria-label', 'Search in this menu');
    const list = el('div', { className: 'plist' });
    menu.append(search, list);

    const hit = (...t) => { const w = q.toLowerCase().replace(/^[/$]/, '').split(/\s+/).filter(Boolean); const s = t.join(' ').toLowerCase(); return w.every((x) => s.includes(x)); };
    // names first, those that begin with it before all others
    const best = (l) => { const w = q.toLowerCase().replace(/^[/$]/, ''); const rank = (x) => { const n = x.name.toLowerCase().replace(/^[/$]/, ''); return n === w ? 0 : n.startsWith(w) ? 1 : n.includes(w) ? 2 : 3; }; return w ? l.map((x, i) => [rank(x), i, x]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]) : l; };
    const row = (ic, title, sub, run, { more = false, end = '', on = false } = {}) => ({ ic, title, sub, run, more, end, on });
    const open2 = (p) => () => { panel = p; q = ''; search.value = ''; draw(); focus(); };
    const put = (text, o) => () => { close(); insert(text, o); };
    const command = (c) => row('slash', c.name, c.description, put(`${c.name} `, { alone: true }), { end: c.group });
    const plugin = (p) => row('plug', p.name, p.enabled === false ? 'Switched off' : p.description, () => {
      const own = info.commands.filter((c) => p.insert && c.name.startsWith(p.insert));
      if (own.length) { panel = 'commands'; q = p.insert; search.value = q; draw(); focus(); } else if (p.insert && !p.insert.startsWith('/')) put(p.insert)(); else { close(); say(`“${p.name}” has no commands of its own. The agent uses it by itself when it fits.`); }
    });
    const place = (p) => row('folder', p.name, '', () => { const { dirs } = ctx; close(); dirs.add(p); });
    const term = (t) => row('terminal', t.name, t.label || '', async () => { close(); try { const { lines } = await get(`/api/plus/screen?s=${encodeURIComponent(t.name)}`); insert(`Terminal of ${t.name}:\n\`\`\`\n${lines.join('\n').slice(-8000)}\n\`\`\`\n`); } catch (e) { say(`The terminal could not be read: ${e.message}`, true); } });
    const talk = (c) => row('chat', c.title, c.sub, async () => { close(); try { const t = await c.read(); if (!t) throw new Error('nothing was said there yet'); insert(`From the chat “${c.title}”:\n${t.slice(0, 8000).split('\n').map((l) => `> ${l}`).join('\n')}\n`); } catch (e) { say(`Not added: ${e.message}`, true); } });
    const file = (f) => row(f.type === 'dir' ? 'folder' : 'file', f.path.split('/').at(-1), f.path, put(`@${/\s/.test(f.path) ? `"${f.path}"` : f.path} `));
    const prompt = (x) => ({ ...row('slash', `/${x.name}`, x.about || x.text.slice(0, 80), () => { close(); window.CoordDash.fillPrompt(el, { ...x, done: (t) => insert(t, { alone: true }) }); }, { end: 'Your prompt' }), prompt: true });
    // Instructions, knowledge: ticked for this chat. An agent that already runs gets the text of the instructions as a message.
    const told = (kind, ic) => (x) => (ctx.use ? row(ic, x.name, x.about, () => { const { use } = ctx; const was = typed; if (was) { cut(); close(); } use.toggle(kind, x.id); if (!was) { ctx = context(); draw(); } }, { on: ctx.use.value[kind].includes(x.id) })
      : row(ic, x.name, x.about, async () => { close(); try { const t = (await get(`/api/library/instruction?id=${encodeURIComponent(x.id)}`)).text; insert(`From now on, follow these instructions:\n${t.slice(0, 15000)}\n`); } catch (e) { say(`Not added: ${e.message}`, true); } }));
    // "#house" in the message chooses knowledge: the word itself goes
    const HASH = /(^|\s)#([^\s#]*)$/;
    const hash = () => (typed && panel === 'knowledge' ? HASH.exec(box.value.slice(0, box.selectionStart)) : null);
    function cut() { const m = hash(); if (!m) return; const at = box.selectionStart; box.setRangeText('', at - m[2].length - 1, at, 'end'); box.dispatchEvent(new Event('input')); }
    const pick = () => { close(); menu.dispatchEvent(new Event('pick')); };

    function groups() {
      const agent = ctx.provider === 'claude' || ctx.provider === 'codex';
      const others = chats().filter((c) => hit(c.title));
      const terms = (info?.terminals || []).filter((t) => hit(t.name));
      const cmds = best((info?.commands || []).filter((c) => hit(c.name, c.description)));
      const plugs = (info?.plugins || []).filter((p) => hit(p.name, p.description));
      const files = (found?.q === q ? found.list : []).map(file);
      const l = library();
      const mine = best(l.prompts.filter((x) => hit(x.name, x.about))).map(prompt);
      const ins = l.instructions.filter((x) => hit(x.name, x.about)).map(told('instructions', 'rules'));
      const kno = ctx.use ? l.knowledge.filter((x) => hit(x.name, x.about)).map(told('knowledge', 'book')) : [];
      if (panel === 'commands') return [['Your prompts', box.value.startsWith('$') && typed ? [] : mine], ['Slash commands', ctx.provider === 'codex' && typed && !q.startsWith('$') ? [] : cmds.map(command)]];
      if (panel === 'prompts') return [['Your prompts', mine]];
      if (panel === 'instructions') return [['Instructions', ins]];
      if (panel === 'knowledge') return [['Knowledge', kno]];
      if (panel === 'plugins') return [['Plugins', plugs.map(plugin)]];
      if (panel === 'terminal') return [['Terminal output', terms.map(term)]];
      if (panel === 'chats') return [['Last answer of another chat', others.map(talk)]];
      if (panel === 'dirs') return [['Give it one more folder', (info?.places || []).filter((p) => hit(p.name) && !ctx.dirs.list.some((x) => x.id === p.id)).map(place)]];
      if (panel === 'files') return [['Files of this project', files]];
      if (panel === 'effort') return [['Effort: how hard it thinks', ctx.efforts.map((e) => row('gauge', e.label, '', () => { close(); e.pick(); }))]];
      if (panel === 'mode') return [['Permission mode', ctx.mode.list.map((m) => row('shield', m.label, m.about, () => { const { mode } = ctx; close(); mode.set(m.value); }, { on: m.value === ctx.mode.value }))]];
      if (q) return [['Your prompts', mine.slice(0, 6)], ['Instructions', ctx.use || ctx.texts ? ins.slice(0, 5) : []], ['Knowledge', kno.slice(0, 5)], ['Slash commands', cmds.slice(0, 8).map(command)], ['Plugins', plugs.slice(0, 5).map(plugin)], ['Files of this project', files.slice(0, 12)], ['Chats', others.slice(0, 6).map(talk)], ['Terminal output', terms.slice(0, 4).map(term)]];
      return [['Add', [
        row('clip', 'Files or photos', '', pick),
        agent && info?.root ? row('file', 'File of this project', '', open2('files'), { more: true }) : null,
        agent && ctx.dirs ? row('folder', 'Folder', '', open2('dirs'), { more: true }) : null,
        row('terminal', 'Terminal output', '', open2('terminal'), { more: true }),
        row('chat', 'Another chat', '', open2('chats'), { more: true })].filter(Boolean)],
      ['Yours', [
        ins.length && (ctx.use || ctx.texts) ? row('rules', 'Instructions', '', open2('instructions'), { more: true, end: ctx.use?.value.instructions.length ? String(ctx.use.value.instructions.length) : '' }) : null,
        kno.length && ctx.use?.only !== 'instructions' ? row('book', 'Knowledge', '', open2('knowledge'), { more: true, end: ctx.use.value.knowledge.length ? String(ctx.use.value.knowledge.length) : '' }) : null,
        mine.length ? row('slash', 'Prompts', '', open2('prompts'), { more: true }) : null,
        ctx.temp ? row('clock', 'Temporary chat', 'Deleted by itself after a day', () => { ctx.temp.toggle(); close(); }, { on: ctx.temp.on }) : null,
        ctx.timer ? row('clock', 'Activity timer', '', () => { const { timer } = ctx; close(); Promise.resolve(timer.open()).catch((e) => say(e.message, true)); }, { end: ctx.timer.label }) : null,
        ctx.values ? row('dials', 'Values of this chat', '', () => { const { values } = ctx; close(); values(); }) : null].filter(Boolean)],
      ...agent ? [['Use', [
        row('slash', 'Slash commands', '', open2('commands'), { more: true, end: info?.commands.length ? String(info.commands.length) : '' }),
        row('plug', 'Plugins', '', open2('plugins'), { more: true, end: info?.plugins.length ? String(info.plugins.length) : '' }),
        ctx.mode ? row('shield', 'Permission mode', '', open2('mode'), { more: true, end: ctx.mode.list.find((m) => m.value === ctx.mode.value)?.label || '' }) : null,
        ctx.efforts ? row('gauge', 'Effort', '', open2('effort'), { more: true }) : null].filter(Boolean)]] : []];
    }
    function draw() {
      if (menu.hidden) return;
      const g = groups().filter(([, l]) => l.length);
      rows = g.flatMap(([, l]) => l);
      picked = Math.min(picked, rows.length - 1);
      let i = -1;
      const nodes = g.map(([name, l], k) => el('div', { data: { key: `g-${name}` } },
        el('div', { className: 'phead' }, panel && !k && !typed ? el('button', { type: 'button', className: 'pback', ariaLabel: 'Back', data: { row: 'back' } }, icon('back')) : null, el('span', { textContent: name })),
        ...l.map((r) => { i++; return el('button', { type: 'button', className: `plus-row${i === picked ? ' on' : ''}`, data: { row: String(i) } }, icon(r.ic), el('span', { className: 'pt', textContent: r.title }), el('span', { className: 'ps', textContent: r.sub || '' }), r.end ? el('span', { className: 'pe', textContent: r.end }) : null, r.on ? icon('check') : null, r.more ? el('span', { className: 'pe', textContent: '›' }) : null); })));
      const wait = !info || (panel === 'files' || q.length > 1) && ctx.query && info.root && found?.q !== q && q.length > 1;
      if (!rows.length || (panel === 'files' && q.length < 2)) {
        nodes.push(el('div', { className: 'phead', data: { key: 'none' } }, panel && !g.length && !typed ? el('button', { type: 'button', className: 'pback', ariaLabel: 'Back', data: { row: 'back' } }, icon('back')) : null,
          el('span', { textContent: wait ? 'Looking…' : panel === 'files' && q.length < 2 ? 'Type two letters of the file’s name' : info?.error && ['commands', 'plugins'].includes(panel) ? info.error : 'Nothing found.' })));
      }
      search.hidden = typed || ['mode', 'effort'].includes(panel);
      morphChildren(list, nodes);
      list.querySelector('.plus-row.on')?.scrollIntoView({ block: 'nearest' });
    }
    async function load() {
      const c = ctx;
      const old = known.get(c.key);
      info = old && Date.now() - old.at < 60e3 ? old.info : null;
      if (info) return;
      try { const j = await get(`/api/plus?${c.query || ''}`); known.set(c.key, { at: Date.now(), info: j }); if (ctx === c) info = j; } catch (e) { if (ctx === c) info = { commands: [], plugins: [], places: [], terminals: [], root: null, error: e.message }; }
      draw();
    }
    function look() { // for files, a moment after the last letter
      clearTimeout(timer);
      const c = ctx;
      const want = q;
      if (!info?.root || want.length < 2 || typed || !['', 'files'].includes(panel)) return;
      timer = setTimeout(async () => {
        let l = [];
        try { const r = await get(`/api/files/search?root=${encodeURIComponent(info.root)}&mode=name&q=${encodeURIComponent(want)}`); l = (r.hits || r.results || r.files || []).map((x) => (typeof x === 'string' ? { path: x } : x)).filter((x) => x.path); } catch { /* shown as nothing found */ }
        if (ctx === c && q === want) { found = { q: want, list: l }; draw(); }
      }, 200);
    }
    const focus = () => { if (!typed && matchMedia('(pointer: fine)').matches) search.focus(); };
    function open(p = '', byTyping = false) {
      ctx = context();
      if (!ctx) return;
      panel = p; typed = byTyping; q = !byTyping ? '' : p === 'knowledge' ? hash()?.[2] || '' : box.value; search.value = ''; picked = byTyping ? 0 : -1; found = null;
      const r = menu.parentElement.getBoundingClientRect(); // up or down: where there is more room
      const down = innerHeight - r.bottom > r.top;
      menu.classList.toggle('below', down);
      menu.style.maxHeight = `${Math.max(160, Math.min(440, (down ? innerHeight - r.bottom : r.top) - 14))}px`;
      menu.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      load();
      draw();
      focus();
    }
    function close() {
      if (menu.hidden) return;
      const back = menu.contains(document.activeElement);
      menu.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      ctx = null; typed = false;
      if (back) box.focus();
    }
    const step = (d) => { picked = rows.length ? (picked + d + rows.length) % rows.length : -1; draw(); };
    button.addEventListener('click', () => (menu.hidden ? open() : close()));
    search.addEventListener('input', () => { q = search.value.trim(); picked = q ? 0 : -1; look(); draw(); });
    menu.addEventListener('mousedown', (e) => { if (e.target !== search) e.preventDefault(); }); // the keyboard stays where it is
    menu.addEventListener('click', (e) => {
      const b = e.target.closest('[data-row]');
      if (!b) return;
      if (b.dataset.row === 'back') { panel = ''; q = ''; search.value = ''; picked = -1; draw(); focus(); } else rows[Number(b.dataset.row)]?.run();
    });
    search.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); step(1); } else if (e.key === 'ArrowUp') { e.preventDefault(); step(-1); } else if (e.key === 'Enter') { e.preventDefault(); rows[picked]?.run(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); box.focus(); }
    });
    // "/" (or "$" for Codex) as the first letter of the message: its commands, as in the terminal
    box.addEventListener('input', () => {
      const c = context();
      const want = c && (c.provider === 'claude' ? /^\/\S*$/ : c.provider === 'codex' ? /^[/$]\S*$/ : /^\/\S*$/).test(box.value) && (c.provider === 'claude' || box.value.startsWith('$') || library().prompts.length > 0);
      const m = c?.use && c.use.only !== 'instructions' && library().knowledge.length ? HASH.exec(box.value.slice(0, box.selectionStart)) : null;
      if (want && menu.hidden) open('commands', true);
      else if (m && menu.hidden) { if (library().knowledge.some((x) => `${x.name} ${x.about}`.toLowerCase().includes(m[2].toLowerCase()))) open('knowledge', true); }
      else if (typed && panel === 'knowledge') { if (m) { [, , q] = m; picked = 0; draw(); if (!rows.length) close(); } else close(); }
      else if (typed && !want) close();
      else if (typed) { q = box.value; picked = 0; draw(); }
    });
    box.addEventListener('keydown', (e) => { // before the page's own handler, which sends
      if (!typed || menu.hidden || e.isComposing) return;
      const exact = rows.some((r) => !r.prompt && r.title === box.value.trim());
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); step(e.key === 'ArrowDown' ? 1 : -1); } else if (e.key === 'Escape') { e.stopPropagation(); close(); } else if ((e.key === 'Tab' || (e.key === 'Enter' && !exact)) && rows[picked]) { e.preventDefault(); e.stopImmediatePropagation(); rows[picked].run(); } else if (e.key === 'Enter') close();
    }, true);
    document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !menu.contains(e.target) && !button.contains(e.target) && e.target !== box) close(); });
    return { close };
  };
})();
