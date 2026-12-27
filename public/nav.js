// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Header of every page: links between the pages and the "Needs you" count, refreshed every 5 s.
// Also what all pages share (window.CoordDash): the "Can't reach coord-dash" bar, the way to the
// login page and back, and updating a part of the page in place. Loaded before the page's script.
'use strict';
(function () {
  // ---- lost connection: every fetch() of the page goes through here. While coord-dash can't be
  // reached, a bar at the top says so and the page asks again every 3 s.
  const realFetch = window.fetch.bind(window);
  const bar = Object.assign(document.createElement('div'), { id: 'offline', hidden: true, textContent: "Can't reach coord-dash, retrying…" });
  bar.setAttribute('role', 'alert');
  document.body.prepend(bar);
  let lost = false;
  let leaving = false;
  let failedStart = false;
  const retry = () => { if (lost) { window.fetch('/api/status').catch(() => {}); setTimeout(retry, 3000); } };
  function online(ok) {
    if (ok && lost) {
      lost = false;
      bar.hidden = true;
      if (failedStart) location.reload(); // the page never got its data: start again
    } else if (!ok && !lost && !leaving) {
      lost = true;
      setTimeout(() => { bar.hidden = !lost; }, 300); // not for requests cut off by leaving the page
      setTimeout(retry, 3000);
    }
  }
  window.addEventListener('pagehide', () => { leaving = true; });
  window.addEventListener('pageshow', () => { leaving = false; });
  window.fetch = async (...args) => {
    let r = null;
    try { r = await realFetch(...args); } catch (e) { if (e.name === 'AbortError') throw e; }
    // a proxy in front answers 502–504 with its own page while coord-dash is down; ours are JSON
    if (r && (![502, 503, 504].includes(r.status) || /json/.test(r.headers.get('content-type') || ''))) { online(true); return r; }
    online(false);
    throw new Error("Can't reach coord-dash");
  };

  // ---- in place: make `from` look like `to`, touching only what differs, so that scroll
  // positions, a text selection, the focus and a press in progress survive a refresh. Children
  // with data-key are matched by it, others by position. (Listeners of `to` are not taken over.)
  function morph(from, to) {
    if (from === to || from.isEqualNode(to)) return;
    for (const a of [...from.attributes]) if (!to.hasAttribute(a.name)) from.removeAttribute(a.name);
    for (const a of to.attributes) if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
    morphChildren(from, [...to.childNodes]);
  }
  function morphChildren(box, nodes) {
    const keyed = new Map([...box.children].filter((c) => c.dataset.key).map((c) => [c.dataset.key, c]));
    nodes.forEach((n, i) => {
      const at = box.childNodes[i] || null;
      const key = n.dataset?.key;
      const old = key ? keyed.get(key) : at?.dataset?.key ? null : at;
      if (!old || old.nodeName !== n.nodeName) { box.insertBefore(n, at); return; }
      if (old !== at) box.insertBefore(old, at);
      if (n.nodeType === Node.TEXT_NODE) { if (old.data !== n.data) old.data = n.data; } else morph(old, n);
    });
    while (box.childNodes.length > nodes.length) box.lastChild.remove();
  }

  // What you typed but didn't send, kept per agent in this browser tab until it is sent.
  const draftKey = (name) => `coord-dash.draft.${name}`;
  const drafts = {
    get(name) { try { return sessionStorage.getItem(draftKey(name)) || ''; } catch { return ''; } },
    set(name, text) {
      try { if (text) sessionStorage.setItem(draftKey(name), text); else sessionStorage.removeItem(draftKey(name)); } catch { /* private mode */ }
    },
  };

  // ---- a picture for an agent: made smaller here, saved on the server → { path }
  const PHOTO_PX = 2000; // the longer side: enough to read a screenshot, quick to send from a phone
  async function sendPhoto(name, file) {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw new Error('this browser cannot open that picture. Try a JPEG or PNG, or take a screenshot of it.'); }
    const k = Math.min(1, PHOTO_PX / Math.max(bmp.width, bmp.height));
    const c = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(bmp.width * k)), height: Math.max(1, Math.round(bmp.height * k)) });
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; // behind transparent parts
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.9));
    if (!blob) throw new Error('the picture could not be prepared.');
    const r = await fetch(`/api/photo?s=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'X-Coord-Dash': '1' }, body: blob });
    if (r.status === 401) { window.CoordDash.login(); throw new Error('login required'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  // Characters that can't be seen, or that change the order in which a line is shown, in plain view:
  // nothing in a patch may look different from what it is.
  const plain = (l) => l.replace(/(?![\t\n])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu, (x) => `‹U+${x.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}›`);
  // One file of a patch ({ text, binary }) as coloured lines.
  function diffLines(f) {
    const line = (className, textContent) => Object.assign(document.createElement('div'), { className, textContent });
    const lines = line('difflines', '');
    let head = true; // only above the first "@@": a changed line can look like a header
    if (f.binary) lines.append(line('dh', 'Not text: the content can’t be shown here.'));
    for (const l of f.text.split('\n')) {
      if (l.startsWith('@@')) head = false;
      if (head && (f.binary || /^(diff --git|index |--- |\+\+\+ )/.test(l))) continue;
      lines.append(line(head || l.startsWith('@@') ? 'dh' : l[0] === '+' ? 'da' : l[0] === '-' ? 'dd' : 'dc', plain(l) || ' '));
    }
    return lines;
  }

  // Who uses this page, and what for (the server puts it into each page). Links to pages that this
  // person can't open are not shown; the server refuses them anyway.
  let me = { id: 'owner', name: '', owner: true, rights: {}, pages: null };
  try { me = JSON.parse(document.querySelector('meta[name="coord-dash-me"]').content); } catch { /* the login page */ }
  for (const p of ['/', '/overview', '/logs', '/history', '/ask', '/summary', '/files', '/changes', '/orchestrator', '/workspace']) {
    if (me.pages && !me.pages.includes(p)) document.documentElement.classList.add(`no-${p.slice(1) || 'live'}`);
  }

  // Somebody else at the same browser finds nothing of the one before: drafts, choices, names of agents.
  if (me.pages) {
    for (const kind of ['localStorage', 'sessionStorage']) { // each tab has its own sessionStorage
      try {
        const s = window[kind];
        const was = s.getItem('coord-dash.who');
        if (was !== me.id && !(was === null && me.owner)) for (const k of Object.keys(s)) if (k.startsWith('coord-dash')) s.removeItem(k);
        s.setItem('coord-dash.who', me.id);
      } catch { /* private mode, or full */ }
    }
  }

  window.CoordDash = {
    me, may: (right) => me.owner || me.rights[right] === true,
    sendPhoto, plain, diffLines,
    morphChildren,
    drafts,
    // the login page opens this page again afterwards (several requests can fail at once: go once)
    login() { if (leaving) return; leaving = true; location.href = `/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`; },
    // the page could not load its first data: if that is because coord-dash can't be reached,
    // load the page again once it answers
    startFailed() { failedStart = lost; },
  };
})();
(function () {
  const here = location.pathname;
  for (const a of document.querySelectorAll('header nav.pages a')) {
    if (new URL(a.href).pathname === here) a.setAttribute('aria-current', 'page');
  }
  // Server health: a thin strip under the header, refreshed every 30 s. Problems first.
  const header = document.querySelector('header');
  if (header && !document.body.classList.contains('login')) {
    const strip = Object.assign(document.createElement('a'), { id: 'health', href: '/overview#server', hidden: true, title: 'Server health and Claude allowance: details on the Overview page' });
    header.after(strip);
    const order = { bad: 0, warn: 1, ok: 2, off: 3 };
    async function health() {
      let h;
      try {
        const r = await fetch('/api/health');
        if (!r.ok) return;
        h = await r.json();
      } catch { return; }
      strip.hidden = false;
      strip.className = `lvl-${h.level === 'ok' && (h.usage || []).some((i) => i.level !== 'ok') ? 'warn' : h.level}`;
      const items = [...h.items, ...(h.usage || [])].sort((a, b) => order[a.level] - order[b.level]);
      strip.replaceChildren(...items.map((i) => {
        const s = document.createElement('span');
        s.className = `hi lvl-${i.level}`;
        s.title = i.note || '';
        s.textContent = `${i.label} ${i.value}`;
        return s;
      }));
      strip.setAttribute('aria-label', `Server health: ${items.every((i) => i.level !== 'bad' && i.level !== 'warn') ? 'all good' : items.filter((i) => i.level === 'bad' || i.level === 'warn').map((i) => `${i.label} ${i.value}`).join(', ')}`);
    }
    const { me, may } = window.CoordDash;
    if (may('settings') || (may('see') && me.rights.all)) {
      health();
      setInterval(() => { if (!document.hidden) health(); }, 30000);
    }
  }

  // The Orchestrator page is optional: its link appears when it is switched on.
  const nav = document.querySelector('header nav.pages');
  function orchestratorLink(on) {
    const old = nav?.querySelector('a[href="/orchestrator"]');
    if (!nav || !on || old) return;
    const a = Object.assign(document.createElement('a'), { href: '/orchestrator', textContent: 'Orchestrator' });
    if (here === '/orchestrator') a.setAttribute('aria-current', 'page');
    nav.insertBefore(a, nav.querySelector('a[href="/history"]'));
  }

  const badge = document.getElementById('needs');
  if (!badge) return;
  async function refresh() {
    try {
      const r = await fetch('/api/status');
      if (r.status === 401) return;
      const j = await r.json();
      if (j.prefs) window.CoordDashUi?.setShared(j.prefs.ui);
      const runs = j.orchestrator?.needsYou || [];
      orchestratorLink(!!j.orchestrator);
      const n = j.needsYou.length + runs.length;
      badge.hidden = n === 0;
      badge.querySelector('b').textContent = String(n);
      badge.title = [...j.needsYou.map((c) => `${c.name}: ${c.label}`), ...runs.map((r) => `${r.project}: ${r.label}`)].join('\n');
      document.title = `${n ? `(${n}) ` : ''}${document.title.replace(/^\(\d+\) /, '')}`;
    } catch { /* offline: try again later */ }
  }
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
})();
