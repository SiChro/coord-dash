// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// coord-dash browser client. Renders tmux capture-pane snapshots into read-only xterm.js
// terminals; input goes to the server, which uses tmux send-keys.
/* global Terminal, Unicode11Addon, CoordDash */
'use strict';

const STORE = 'coord-dash.panels';
const grid = document.getElementById('grid');
const tpl = document.getElementById('panel-tpl');
const addSel = document.getElementById('add');
const panels = new Map(); // name -> panel state

const store = {
  get() {
    try { return JSON.parse(localStorage.getItem(STORE)); } catch { return null; }
  },
  set(v) {
    try { localStorage.setItem(STORE, JSON.stringify(v)); } catch { /* private mode */ }
  },
};

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' },
    body: JSON.stringify(body),
  });
  if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { code: j.code || null, question: j.question || null });
  return j;
}

// Type something into an agent (/api/send or /api/key). When its screen is not a plain prompt
// (a question, a menu, scroll mode, no Claude Code in front) the server types nothing and says
// why; we ask, and try again with the answer. → false when the user says no.
async function typeInto(path, body, what) {
  const agreed = [];
  for (;;) {
    try {
      await api(path, agreed.length ? { ...body, confirm: agreed } : body);
      return true;
    } catch (err) {
      if (!['copymode', 'dialog', 'sessions', 'shell'].includes(err.code) || agreed.includes(err.code)) throw err;
      const ask = err.code === 'copymode' ? `Leave scroll mode and send ${what}?` : `Send ${what} anyway?`;
      if (!confirm([err.message, err.question, ask].filter(Boolean).join('\n\n'))) return false;
      agreed.push(err.code);
    }
  }
}

function makeTerm(opts) {
  const t = new Terminal({
    disableStdin: true,
    cursorBlink: false,
    fontSize: 13,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, "DejaVu Sans Mono", Consolas, monospace',
    allowProposedApi: true,
    scrollback: 3000,
    theme: { background: '#0f1115', foreground: '#d7dae0' },
    ...opts,
  });
  t.loadAddon(new Unicode11Addon.Unicode11Addon());
  t.unicode.activeVersion = '11';
  return t;
}

const {
  fitFontSize, copyText, termSize, minPanelPx, columnCount, rowCounts, equalSizes, dragSplit, restoreLayout,
} = window.CoordDashLib;
// A phone, upright or sideways (style.css has the same rule). Not a tablet whose keyboard is open.
const phoneMq = window.matchMedia('(max-width: 600px), (max-width: 1000px) and (max-height: 500px) and (pointer: coarse)');
const FONT = { wide: 13, phone: 11 }; // terminal font size in px
const baseFont = () => (phoneMq.matches ? FONT.phone : FONT.wide);
const SCROLLBAR = 14; // room right of the text for the scrollbar (.term .xterm padding-right)
const DIVIDER = 12; // px: grab area between panels
const COL_PX = 480; // a row holds as many panels side by side as fit at this width
const USER_SCROLL_MS = 1000; // scroll events this soon after wheel/touch/drag input are the user's
let fontsReady = false;

// ---------------------------------------------------------------- terminal size
// coord-dash never changes an agent's window size by itself: the panel shows the tmux window
// at whatever size it has, fitted by shrinking the font (never with a CSS transform: xterm
// maps mouse clicks with its own cell size, so a scaled terminal would select the wrong
// characters). Only the Fit button (desktop) resizes the tmux window to what fits the panel at
// the base font (POST /api/resize: tmux resize-window + window-size manual).

// Cell size at a font size, measured by a hidden probe terminal (same font, same renderer).
const probes = new Map();
function cellAt(font) {
  const key = `${font}@${window.devicePixelRatio}`;
  let probe = probes.get(key);
  if (!probe) {
    const el = Object.assign(document.createElement('div'), { className: 'probe term' });
    el.setAttribute('aria-hidden', 'true');
    document.body.append(el);
    probe = makeTerm({ cols: 10, rows: 4, fontSize: font });
    probe.open(el);
    probes.set(key, probe);
  }
  return cellOf(probe);
}
function cellOf(t) {
  // xterm 5 keeps the exact cell size internally (vendored, fixed version); the screen
  // element's size divided by cols/rows is the fallback.
  const d = t._core?._renderService?.dimensions?.css?.cell;
  if (d && d.width > 0 && d.height > 0) return { w: d.width, h: d.height };
  const r = t.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
  return r && r.width > 0 ? { w: r.width / t.cols, h: r.height / t.rows } : null;
}
function resetProbes() {
  probes.forEach((t) => { t.element?.parentElement?.remove(); t.dispose(); });
  probes.clear();
}

// Columns × rows that fit the panel's screen area, or null (hidden, not measured yet).
function wantSize(p) {
  if (!fontsReady || p.closed || !p.screen.offsetWidth) return null;
  const cell = cellAt(baseFont());
  if (!cell) return null;
  // offset*, not client*: the sideways-panning scrollbar (.pan) must not change the wanted size
  return termSize({ width: p.screen.offsetWidth - SCROLLBAR, height: p.screen.offsetHeight, cellW: cell.w, cellH: cell.h });
}

// Show on the Fit button whether the agent's window differs from what fits the panel.
// data-want (for tests and debugging) is the size Fit would ask for.
function showFit(p, w) {
  if (!w) return;
  p.el.dataset.want = `${w.cols}x${w.rows}`;
  const differs = !p.tmux || p.tmux.cols !== w.cols || p.tmux.rows !== w.rows;
  p.fitBtn.classList.toggle('differs', differs);
  p.fitBtn.title = differs
    ? `Resize the agent's window to fit this panel: ${p.tmux ? `${p.tmux.cols}×${p.tmux.rows}` : '?'} → ${w.cols}×${w.rows}`
    : 'The agent\'s window already fits this panel';
}

// Fit button: resize the session's tmux window to what fits this panel (one request at a time).
async function fitTmux(p) {
  const w = wantSize(p);
  if (!w || p.busy) return;
  p.busy = true;
  try {
    await api('/api/resize', { s: p.name, ...w });
  } catch (err) {
    alert(`Could not resize ${p.name}: ${err.message}`);
  } finally {
    p.busy = false;
  }
}

// Fit the terminal (tmux's cols × rows) into the screen area with the font size: the base
// font when tmux already matches the panel, smaller while it doesn't. Runs only after web
// fonts are ready (cell size measured with the final font).
function fit(p) {
  if (!fontsReady || !p.term.element) return;
  const w = wantSize(p);
  showFit(p, w);
  const availW = p.screen.clientWidth;
  const availH = p.screen.clientHeight;
  const fits = () => p.termEl.offsetWidth <= availW + 0.5 && p.termEl.offsetHeight <= availH + 0.5;
  if (w && p.tmux && w.cols === p.tmux.cols && w.rows === p.tmux.rows) {
    // tmux matches the panel: that size was computed for the base font, so it normally fits
    // exactly (fitting by measurement could settle a step below it because of rounding).
    // Some fonts render a hair wider than the probe measured: then shrink the font by just
    // that much (the 0.25 px steps below would leave a visible gap).
    p.screen.classList.remove('pan', 'tall');
    if (p.term.options.fontSize !== baseFont()) p.term.options.fontSize = baseFont();
    for (let i = 0; i < 3 && !fits(); i++) {
      const k = Math.min(availW / p.termEl.offsetWidth, availH / p.termEl.offsetHeight);
      p.term.options.fontSize = Math.floor(p.term.options.fontSize * k * 100) / 100;
    }
    if (fits()) return;
  }
  for (let i = 0; i < 4; i++) { // the font→width relation isn't exactly linear; settle in a few steps
    const font = p.term.options.fontSize;
    const r = fitFontSize({ font, width: p.termEl.offsetWidth, height: p.termEl.offsetHeight, availW, availH, min: 6, max: baseFont() });
    p.screen.classList.toggle('pan', r.pan); // too narrow to read: scroll sideways instead
    if (Math.abs(r.size - font) < 0.01) break;
    p.term.options.fontSize = r.size;
  }
  // Still taller than the panel at the smallest font (a short panel, e.g. a phone with the
  // keyboard open): show the rows down to the last one with text, where the agent's prompt is.
  p.screen.classList.toggle('tall', p.termEl.offsetHeight > availH + 0.5);
  place(p);
}

// In a too-short panel, shift the terminal up (a margin, not a transform: mouse selection stays
// exact) so that its last line with text is at the bottom of the panel.
function place(p) {
  if (!p.screen.classList.contains('tall') || !p.tmux) { p.termEl.style.marginTop = ''; return; }
  const cellH = p.termEl.offsetHeight / p.tmux.rows;
  const need = Math.min(p.tmux.rows, (p.lastRow ?? p.tmux.rows - 1) + 1) * cellH;
  p.termEl.style.marginTop = `-${Math.max(0, Math.round(need - p.screen.clientHeight))}px`;
}
const fitAll = () => panels.forEach(fit);

// ---------------------------------------------------------------- layout
// Desktop: rows of panels side by side, filling the area down to the key bar, with draggable
// dividers between panels (side by side) and between rows (stacked). Sizes are fractions per
// row / per panel, saved per browser with the maximized panel. Phone: one panel at a time,
// tabs at the top; the tab shown is the panel the key bar targets.
const LAYOUT = 'coord-dash.layout';
const tabs = document.getElementById('tabs');
let lay = { counts: [], rows: [], cols: [], max: null };
let built = '';

function loadLayout() {
  try { return JSON.parse(localStorage.getItem(LAYOUT)); } catch { return null; }
}
function saveLayout() {
  try { localStorage.setItem(LAYOUT, JSON.stringify(lay)); } catch { /* private mode */ }
}
function gridBox() {
  const cs = getComputedStyle(grid);
  return {
    w: grid.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
    h: grid.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom),
  };
}
// Smallest panel: 20 columns × 6 rows at the base font plus header, message box and borders.
function minPx() {
  const cell = (fontsReady && cellAt(baseFont())) || { w: 8, h: 15 };
  const p = [...panels.values()].find((q) => q.screen.clientWidth > 0);
  const chromeW = p ? p.el.offsetWidth - p.screen.clientWidth + SCROLLBAR : 16;
  const chromeH = p ? p.el.offsetHeight - p.screen.clientHeight : 130;
  return minPanelPx({ cellW: cell.w, cellH: cell.h, chromeW, chromeH });
}

// Put the panels into rows (only when the shape changes: moving a panel loses its focus).
function buildLayout() {
  const names = [...panels.keys()];
  const phone = phoneMq.matches;
  const { w, h } = gridBox();
  const counts = phone ? [] : rowCounts(names.length, columnCount(w, names.length, COL_PX));
  const key = JSON.stringify([phone, names, counts]);
  renderTabs();
  if (key === built) { applySizes(); return; }
  built = key;
  if (!phone && lay.counts.join() !== counts.join()) {
    const m = minPx();
    lay = restoreLayout(loadLayout(), { counts, width: w, height: h, divider: DIVIDER, minW: m.w, minH: m.h, names });
  }
  if (lay.max && !panels.has(lay.max)) lay.max = null;
  const kids = [];
  if (phone) {
    for (const n of names) kids.push(panels.get(n).el);
  } else {
    let k = 0;
    counts.forEach((c, r) => {
      if (r) kids.push(divider('h', r - 1));
      const row = Object.assign(document.createElement('div'), { className: 'prow' });
      for (let i = 0; i < c; i++, k++) {
        if (i) row.append(divider('v', i - 1, r));
        row.append(panels.get(names[k]).el);
      }
      kids.push(row);
    });
  }
  // Moving an element resets its scroll position, and xterm would follow its viewport to the
  // top of the scrollback: put every terminal back where it was (at the bottom = stay live).
  const keep = [...panels.values()].map((p) => [p, p.live ? null : p.term.buffer.active.viewportY]);
  grid.replaceChildren(...kids);
  applySizes();
  requestAnimationFrame(() => {
    for (const [p, y] of keep) {
      if (!panels.has(p.name)) continue;
      if (y === null) p.term.scrollToBottom();
      else p.term.scrollToLine(y);
      updateLive(p);
    }
  });
}

function applySizes() {
  const phone = phoneMq.matches;
  grid.classList.toggle('phone', phone);
  grid.classList.toggle('maxed', !phone && !!lay.max);
  for (const p of panels.values()) {
    p.el.classList.toggle('maxed', !phone && p.name === lay.max);
    p.maxBtn.setAttribute('aria-pressed', String(!phone && p.name === lay.max));
    p.maxBtn.title = p.name === lay.max ? 'Restore the previous sizes' : 'Maximize this panel';
    if (phone) { p.el.style.flex = ''; p.el.style.minWidth = ''; }
  }
  if (phone) return;
  const m = minPx();
  grid.querySelectorAll(':scope > .prow').forEach((row, r) => {
    row.style.flex = `${(lay.rows[r] ?? 1) * 1000} 1 0px`; // ×1000: flex-grow sums below 1 leave a gap
    row.style.minHeight = `${m.h}px`;
    let hasMax = false;
    row.querySelectorAll(':scope > .panel').forEach((el, i) => {
      el.style.flex = `${(lay.cols[r]?.[i] ?? 1) * 1000} 1 0px`;
      el.style.minWidth = `${m.w}px`;
      if (el.classList.contains('maxed')) hasMax = true;
    });
    row.classList.toggle('has-max', hasMax);
  });
}

function toggleMax(name) {
  lay.max = lay.max === name ? null : name;
  applySizes();
  saveLayout();
  setActive(name);
}

// A divider between two panels in row r (kind 'v', dragged sideways) or between rows
// (kind 'h', dragged up/down). Pointer events cover mouse, pen and touch. Double-click or
// double-tap resets that row (or the row heights) to equal sizes.
let raf = 0;
function scheduleApply() {
  if (raf) return;
  raf = requestAnimationFrame(() => { raf = 0; applySizes(); }); // panels re-fit via their ResizeObserver
}
function divider(kind, i, r) {
  const d = Object.assign(document.createElement('div'), {
    className: `divider ${kind}`,
    title: 'Drag to resize · double-click to reset to equal sizes',
  });
  d.setAttribute('role', 'separator');
  d.setAttribute('aria-orientation', kind === 'v' ? 'vertical' : 'horizontal');
  let drag = null;
  let lastDown = -1e9;
  d.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (e.timeStamp - lastDown < 350) { // second click/tap: reset
      lastDown = -1e9;
      if (kind === 'h') lay.rows = equalSizes(lay.rows.length);
      else lay.cols[r] = equalSizes(lay.cols[r].length);
      applySizes();
      saveLayout();
      return;
    }
    lastDown = e.timeStamp;
    const fr = kind === 'h' ? lay.rows : lay.cols[r];
    const space = kind === 'h' ? gridBox().h : d.parentElement.clientWidth;
    const m = minPx();
    drag = {
      id: e.pointerId, start: kind === 'h' ? e.clientY : e.clientX, fr: fr.slice(),
      total: space - (fr.length - 1) * DIVIDER, min: kind === 'h' ? m.h : m.w,
    };
    d.setPointerCapture(e.pointerId);
    d.classList.add('drag');
    document.body.classList.add('dragging', kind === 'h' ? 'drag-h' : 'drag-v');
  });
  const moveTo = (e) => {
    const delta = (kind === 'h' ? e.clientY : e.clientX) - drag.start;
    if (Math.abs(delta) > 3) lastDown = -1e9; // a drag, not the first click of a double-click
    const next = dragSplit(drag.fr, i, delta, drag.total, drag.min);
    if (kind === 'h') lay.rows = next;
    else lay.cols[r] = next;
  };
  d.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    moveTo(e);
    scheduleApply();
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (e.type === 'pointerup') moveTo(e); // the last move can be coalesced into the release
    drag = null;
    d.classList.remove('drag');
    document.body.classList.remove('dragging', 'drag-h', 'drag-v');
    applySizes();
    fitAll();
    saveLayout();
  };
  d.addEventListener('pointerup', end);
  d.addEventListener('pointercancel', end);
  return d;
}

function renderTabs() {
  tabs.hidden = !phoneMq.matches || panels.size === 0;
  tabs.replaceChildren(...[...panels.keys()].map((n) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: n });
    b.dataset.name = n;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(n === active));
    return b;
  }));
  showTab();
}
// Bring the active tab into view, once per change (not while the tabs are being swiped).
let tabShown = null;
function showTab() {
  const b = tabs.querySelector('[aria-selected="true"]');
  if (tabs.hidden || !b || b.dataset.name === tabShown) return;
  tabShown = b.dataset.name;
  b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
tabs.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-name]');
  if (!b) return;
  setActive(b.dataset.name);
});

function setState(p, cls, text) {
  p.el.dataset.state = cls;
  p.stateEl.textContent = text;
}

// A frame is the visible screen plus any scrollback lines that are new since the last frame
// (or the whole scrollback when f.reset). New lines are pushed into xterm's own scrollback:
// draw them at the top of the screen, then scroll them off with line feeds at the bottom row.
// xterm keeps the viewport where it is while you're scrolled up.
function render(p, f) {
  const t = p.term;
  if (f.reset) p.live = true;
  const follow = p.live; // live view, not scrolled up by the user (see watchScroll)
  if (f.reset) t.reset();
  p.tmux = { cols: f.cols, rows: f.rows };
  const resized = t.cols !== f.cols || t.rows !== f.rows;
  if (resized) t.resize(f.cols, f.rows);
  let out = '';
  for (let i = 0; i < f.hist.length; i += f.rows) {
    const chunk = f.hist.slice(i, i + f.rows);
    out += '\x1b[0m\x1b[H\x1b[J' + chunk.join('\r\n') + `\x1b[${f.rows};1H` + '\n'.repeat(chunk.length);
  }
  out += '\x1b[0m\x1b[H\x1b[J' + f.lines.join('\r\n') +
    `\x1b[0m\x1b[${f.cy + 1};${f.cx + 1}H` + (f.cursor ? '\x1b[?25h' : '\x1b[?25l');
  // the last screen line with text (for place())
  let last = f.lines.length - 1;
  while (last > 0 && !f.lines[last].replace(/\x1b\[[0-9;:]*m/g, '').trim()) last--;
  p.lastRow = last;
  t.write(out, () => {
    place(p);
    if (resized || f.reset || !p.fitted) { fit(p); p.fitted = true; }
    if (follow) t.scrollToBottom();
    if (follow && (f.reset || resized)) {
      // A reset or resize changes the scroll area; the browser may clamp the viewport's
      // scrollTop and fire a late scroll event that xterm takes for the user scrolling to the
      // top. Scroll to the bottom again once that has happened.
      requestAnimationFrame(() => {
        if (panels.get(p.name) !== p) return; // closed meanwhile
        t.scrollToBottom();
        updateLive(p);
      });
    }
    updateLive(p);
  });
  setState(p, 'live', `${f.cols}×${f.rows}`);
}

function updateLive(p) {
  p.liveBtn.hidden = p.live;
}

// p.live: the panel follows the live screen. Only the user can turn that off, by scrolling up
// with the wheel, touch or the scrollbar. xterm's viewport also moves without the user: a
// resize or a font change (fit() while a divider is dragged) changes the scroll area, and the
// browser fires a late scroll event that xterm takes for a scroll. Judged by the viewport alone,
// that froze a panel showing old rows with the new screen below. So a scroll event counts as
// the user's only shortly after their input; any other scroll of a live panel is undone.
function watchScroll(p) {
  const input = () => { p.userAt = performance.now(); };
  p.termEl.addEventListener('wheel', input, { passive: true });
  p.termEl.addEventListener('touchmove', input, { passive: true });
  p.termEl.addEventListener('touchend', input, { passive: true }); // momentum scrolling follows
  p.termEl.addEventListener('pointermove', (e) => { if (e.buttons) input(); }, { passive: true });
  const onScroll = () => {
    const b = p.term.buffer.active;
    const bottom = b.viewportY >= b.baseY;
    if (performance.now() - p.userAt < USER_SCROLL_MS) {
      p.live = bottom;
    } else if (p.live && !bottom) {
      p.term.scrollToBottom();
    }
    updateLive(p);
  };
  p.term.onScroll(onScroll);
  p.termEl.querySelector('.xterm-viewport').addEventListener('scroll', onScroll, { passive: true });
  p.liveBtn.addEventListener('click', () => { p.live = true; p.term.scrollToBottom(); updateLive(p); });
}

// One stream carries the screens of all panels (a browser allows only 6 connections per server).
// When a panel is opened or closed, the server is told the new list and the others go on.
let stream = null; // { es, id, names } (names: the list the server knows, joined)
let streamSync = 0;
function connect() { // (again) after the current code: opening several panels asks once
  clearTimeout(streamSync);
  streamSync = setTimeout(syncStream, 0);
}
async function syncStream() {
  const names = document.hidden ? [] : [...panels.keys()];
  if (!names.length) { stream?.es.close(); stream = null; return; }
  if (!stream) { openStream(names); return; }
  const st = stream;
  if (!st.id || st.names === names.join()) return; // not open yet: its first message calls this again
  st.names = names.join();
  try { await api('/api/streams', { id: st.id, s: names }); } catch {
    if (stream !== st) return;
    st.es.close();
    stream = null;
    streamSync = setTimeout(syncStream, 1000);
  }
}
function openStream(names) {
  const es = new EventSource(`/api/streams?s=${encodeURIComponent(names.join())}`);
  const st = stream = { es, id: null, names: '' };
  const on = (type, fn) => es.addEventListener(type, (e) => {
    const [name, d] = JSON.parse(e.data);
    const p = panels.get(name);
    if (p && stream === st) fn(p, d);
  });
  es.addEventListener('stream', (e) => { // the first message
    if (stream !== st) return;
    const d = JSON.parse(e.data);
    st.id = d.id;
    st.names = d.s.join();
    connect(); // panels opened or closed meanwhile
  });
  on('screen', render);
  on('gone', (p, d) => setState(p, 'gone', d.error));
  es.onerror = async () => {
    if (stream !== st) return;
    st.id = null;
    for (const p of panels.values()) setState(p, 'down', 'reconnecting…');
    es.close(); // check access before reconnecting with the same selection
    try {
      const { configured, running } = await api('/api/sessions');
      if (stream !== st) return;
      if (!CoordDash.me.owner) for (const [name, p] of panels) if (![...configured, ...running].includes(name)) p.el.querySelector('.close').click();
    } catch { /* the bar at the top says why */ }
    if (stream !== st) return;
    stream = null;
    streamSync = setTimeout(syncStream, 3000);
  };
}

const { drafts } = CoordDash; // what you typed but didn't send, per agent
const { sendPhoto } = CoordDash;

function addPanel(name) {
  if (panels.has(name)) return;
  const el = tpl.content.firstElementChild.cloneNode(true);
  const p = {
    name, el,
    screen: el.querySelector('.screen'),
    termEl: el.querySelector('.term'),
    stateEl: el.querySelector('.state'),
    liveBtn: el.querySelector('.live'),
    maxBtn: el.querySelector('.max'),
    fitBtn: el.querySelector('.fit'),
    term: makeTerm({ cols: 80, rows: 24, fontSize: baseFont() }),
    fitted: false,
    live: true, userAt: -1e9, // following the live screen; time of the last scroll input (watchScroll)
    tmux: null, // size of the last frame: the real tmux window size
    busy: false, closed: false, observer: null, // busy: a Fit request is on its way
  };
  el.dataset.name = name;
  el.querySelector('.name').textContent = name;
  grid.append(el); // measured in place; buildLayout() moves it into its row
  p.term.open(p.termEl);
  watchScroll(p);
  panels.set(name, p);
  store.set([...panels.keys()]);
  // Load, window resize, divider drag, maximize, tab switch, message box resize: all of them
  // change the screen area, and the terminal is re-fitted (font size only, tmux is not touched).
  // ResizeObserver callbacks run at most once per frame.
  p.observer = new ResizeObserver(() => { if (!p.closed) fit(p); });
  p.observer.observe(p.screen);
  // xterm resizes late when its panel was hidden (a tab just chosen on a phone): place it again then.
  p.placer = new ResizeObserver(() => { if (!p.closed) place(p); });
  p.placer.observe(p.termEl);
  // Tapping the terminal focuses xterm's hidden text field, and the browser scrolls the clipped
  // screen area to it: undo that, only place() decides which rows a short panel shows.
  p.screen.addEventListener('scroll', () => { if (p.screen.scrollTop) p.screen.scrollTop = 0; });
  setState(p, 'down', 'connecting…');
  connect();

  const form = el.querySelector('form');
  const ta = form.querySelector('textarea'); // not el: xterm adds its own hidden textarea
  const enter = el.querySelector('.enter');
  ta.value = drafts.get(name);
  ta.addEventListener('input', () => drafts.set(name, ta.value));
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!e.repeat) form.requestSubmit(); }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = ta.value;
    if (!text) { toast('Write a message first (the Enter key is in the bar below)'); return; }
    await once(async () => {
      try {
        if (await typeInto('/api/send', { s: name, text, enter: enter.checked }, 'this message')) sent(text);
      } catch (err) {
        if (err.code === 'typed') sent(text); // it is in the agent's own input box now
        alert(err.code === 'typed' ? err.message : `Could not send to ${name}: ${err.message}`);
      }
    });
  });
  // One message at a time: a double tap must not send twice. What you type meanwhile stays.
  const once = async (fn) => {
    if (p.sending) return;
    p.sending = true;
    applyControls();
    try { await fn(); } finally { p.sending = false; applyControls(); }
  };
  const sent = (text) => {
    if (ta.value === text) ta.value = '';
    else if (ta.value.startsWith(text)) ta.value = ta.value.slice(text.length);
    drafts.set(name, ta.value);
  };
  el.querySelector('.later').addEventListener('click', async () => {
    const text = ta.value;
    if (!text.trim()) { ta.focus(); return; }
    await once(async () => {
      try {
        await api('/api/queue', { s: name, text });
        sent(text);
        toast(`Will be sent when ${name} is idle`);
        refreshControls();
      } catch (err) {
        alert(`Could not queue the message for ${name}: ${err.message}`);
      }
    });
  });
  // Photos: made smaller here (which also drops the place and time stored in them), saved on the
  // server, and their path put into the message; you send it yourself.
  const pick = el.querySelector('.photo-file');
  const addPhotos = async (files) => {
    if (!files.length || p.uploading) return;
    p.uploading = true;
    const btn = el.querySelector('.photo');
    btn.textContent = '⏳';
    try {
      for (const f of files) {
        const { path } = await sendPhoto(name, f);
        const before = ta.value && !/\n$/.test(ta.value) ? `${ta.value}\n` : ta.value;
        ta.value = `${before}Photo: ${path}\n`;
        drafts.set(name, ta.value);
      }
      toast('Photo added to the message. Write what you want to know, then send it.');
      ta.focus();
    } catch (err) {
      alert(`The photo was not added: ${err.message}`);
    } finally {
      p.uploading = false;
      btn.textContent = '📷';
      pick.value = '';
    }
  };
  el.querySelector('.photo').addEventListener('click', () => pick.click());
  pick.addEventListener('change', () => addPhotos([...pick.files]));
  ta.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length && !e.clipboardData.getData('text/plain')) { e.preventDefault(); addPhotos(files); }
  });
  el.addEventListener('pointerdown', () => setActive(name));
  el.addEventListener('focusin', () => setActive(name));
  if (!active) setActive(name);
  p.maxBtn.addEventListener('click', () => toggleMax(name));
  p.fitBtn.addEventListener('click', () => fitTmux(p));
  el.querySelector('.log').href = `/logs?s=${encodeURIComponent(name)}`;
  el.querySelector('.close').addEventListener('click', () => {
    p.closed = true;
    clearTimeout(p.pinTimer);
    p.observer.disconnect();
    p.placer.disconnect();
    p.term.dispose();
    el.remove();
    panels.delete(name);
    connect();
    store.set([...panels.keys()]);
    if (active === name) setActive(panels.keys().next().value ?? null);
    buildLayout();
  });
  buildLayout();
  el.querySelector('.hist').addEventListener('click', () => showHistory(name));
  loadPins(p);
}

// Pinned notes (STATUS.md, CLAUDE.md, recent reports, …) of the session's project, as a line of
// links above its terminal; they open on the Files page. Refreshed every 5 minutes.
async function loadPins(p) {
  if (p.closed) return;
  clearTimeout(p.pinTimer);
  p.pinTimer = setTimeout(() => loadPins(p), 300e3);
  const box = p.el.querySelector('.pins');
  let j;
  try {
    const r = await fetch(`/api/files/pinned?root=${encodeURIComponent(p.name)}`);
    if (!r.ok) { box.hidden = true; return; }
    j = await r.json();
  } catch { return; }
  const link = (text, path, title) => Object.assign(document.createElement('a'), {
    textContent: text, title, target: '_blank', rel: 'noopener',
    href: `/files?root=${encodeURIComponent(p.name)}${path ? `&path=${encodeURIComponent(path)}` : ''}`,
  });
  box.replaceChildren(link('📁 Files', '', 'Browse this project\'s files (read-only)'),
    ...j.pins.map((x) => link(x.path.split('/').pop(), x.path, x.path)));
  box.hidden = false;
}

// ---------------------------------------------------------------- keys
// The fixed bottom bar and the ☰ Ctrl sheet send to the active panel: the last one tapped.
const sheet = document.getElementById('sheet');
const recentBox = document.getElementById('recent');
let active = null;
function setActive(name) {
  if (name === active) return;
  requestAnimationFrame(() => { if (typeof applyControls === 'function') applyControls(); }); // the key bar follows the target's lock
  panels.get(active)?.el.classList.remove('active');
  active = name;
  panels.get(name)?.el.classList.add('active');
  for (const s of document.querySelectorAll('#sheet .target, #keybar .ktarget span')) s.textContent = name ?? '(no panel)';
  for (const b of tabs.querySelectorAll('button')) b.setAttribute('aria-selected', String(b.dataset.name === name));
  showTab();
}
// Copy: browser clipboard only, nothing is sent to tmux. Selection of the targeted panel,
// or its visible screen when nothing is selected.
let toastTimer = 0;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 1500);
}
async function writeClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try { return await navigator.clipboard.writeText(text); } catch { /* refused: try the fallback */ }
  }
  // No Clipboard API (plain http on a Tailscale IP) or it refused: copy from a temporary textarea.
  const ta = Object.assign(document.createElement('textarea'), { value: text, readOnly: true });
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  document.body.append(ta);
  ta.select();
  ta.setSelectionRange(0, text.length); // iOS ignores select() alone
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('copy refused');
}
document.getElementById('copy').addEventListener('click', async () => {
  const p = panels.get(active);
  if (!p) { toast('No panel'); return; }
  try {
    await writeClipboard(copyText(p.term));
    toast('Copied');
  } catch (err) {
    toast(`Copy failed: ${err.message}`);
  }
});

// Recent: the last 3 sheet keys sent, newest first, per browser.
const RECENT = 'coord-dash.recent-keys';
const sheetBtn = (key) => [...sheet.querySelectorAll('.items:not(#recent) [data-key]')].find((b) => b.dataset.key === key);
function recentGet() {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT));
    return Array.isArray(v) ? v.filter((k) => sheetBtn(k)).slice(0, 3) : [];
  } catch { return []; }
}
function recentAdd(key) {
  const v = [key, ...recentGet().filter((k) => k !== key)].slice(0, 3);
  try { localStorage.setItem(RECENT, JSON.stringify(v)); } catch { /* private mode */ }
}
function renderRecent() {
  const keys = recentGet();
  recentBox.replaceChildren(...keys.map((k) => sheetBtn(k).cloneNode(true)));
  sheet.querySelector('.recent-sec').hidden = keys.length === 0;
}

function openSheet() { renderRecent(); sheet.hidden = false; }
function closeSheet() { sheet.hidden = true; }
document.getElementById('ctrl-open').addEventListener('click', openSheet);
sheet.querySelector('.sheet-back').addEventListener('click', closeSheet);
sheet.querySelector('.sheet-close').addEventListener('click', closeSheet);

async function sendKey(b) {
  const inSheet = sheet.contains(b);
  if (inSheet) closeSheet(); // the sheet closes after every tap
  const name = active;
  if (!name || !panels.has(name)) { alert('Open a session panel first.'); return; }
  const what = b.dataset.label || b.textContent;
  // data-confirm="1": a plain question; any other text is the question itself ({name} = session)
  const ask = b.dataset.confirm === '1' ? `Send ${what} to "${name}"?` : (b.dataset.confirm || '').replaceAll('{name}', name);
  if (b.dataset.confirm && !confirm(ask)) return;
  try {
    const ok = await typeInto('/api/key', { s: name, key: b.dataset.key }, what);
    if (ok && inSheet) recentAdd(b.dataset.key);
  } catch (err) { alert(`Could not send ${what} to ${name}: ${err.message}`); }
}
// Keep focus (and the phone keyboard) in the message box when a bar key is tapped.
document.getElementById('keybar').addEventListener('mousedown', (e) => e.preventDefault());
for (const box of [document.getElementById('keybar'), sheet]) {
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-key]');
    if (b) sendKey(b);
  });
}

let histTerm = null;
const hist = document.getElementById('history');
async function showHistory(name) {
  let data;
  try { data = await api(`/api/history?s=${encodeURIComponent(name)}&lines=3000`); } catch (e) { alert(e.message); return; }
  hist.hidden = false;
  hist.querySelector('.title').textContent = `${name} — last ${data.lines.length} lines`;
  hist.querySelector('.fulllog').href = `/logs?s=${encodeURIComponent(name)}`;
  const box = hist.querySelector('.hterm');
  histTerm?.dispose();
  histTerm = makeTerm({ cols: data.cols, rows: 20, scrollback: 10000 });
  histTerm.open(box);
  const scr = box.querySelector('.xterm-screen');
  const rowPx = scr ? scr.offsetHeight / 20 : 16;
  histTerm.resize(data.cols, Math.max(10, Math.floor(box.clientHeight / rowPx) - 1));
  histTerm.write(data.lines.join('\r\n'), () => histTerm.scrollToBottom());
}
hist.querySelector('.close').addEventListener('click', () => {
  hist.hidden = true;
  histTerm?.dispose();
  histTerm = null;
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!sheet.hidden) closeSheet();
  else if (!hist.hidden) hist.querySelector('.close').click();
});

async function refreshAdd() {
  let running;
  try { ({ running } = await api('/api/sessions')); } catch { return; } // the bar at the top says why
  addSel.length = 1;
  for (const s of running.filter((n) => !panels.has(n))) addSel.add(new Option(s, s));
  addSel.options[0].textContent = addSel.length > 1 ? '+ add session…' : '+ add session (none free)';
}
addSel.addEventListener('focus', refreshAdd);
addSel.addEventListener('mousedown', refreshAdd);
addSel.addEventListener('change', () => {
  if (addSel.value) { addPanel(addSel.value); setActive(addSel.value); }
  addSel.value = '';
  refreshAdd();
});

document.getElementById('logout').addEventListener('click', async () => {
  await api('/api/logout', {}).catch(() => {});
  sessionStorage.clear(); // drafts
  location.href = '/login';
});

// Stop polling tmux while the tab is in the background.
document.addEventListener('visibilitychange', () => {
  connect();
});
// Track the visual viewport (phone keyboard, pinch zoom): the page is exactly as tall as what
// is visible, so the bar sits right above the keyboard. Then re-fit and keep the box in view.
function onViewport() {
  const vv = window.visualViewport;
  if (vv) {
    document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
    // iOS pans the visual viewport instead of resizing when the keyboard opens: follow it.
    // (A translate, unlike scale, doesn't disturb xterm's mouse mapping.)
    document.body.style.transform = vv.offsetTop > 0 ? `translateY(${Math.round(vv.offsetTop)}px)` : '';
  }
  keyboardMode();
  buildLayout();
  fitAll();
  const f = document.activeElement;
  if (f && f.tagName === 'TEXTAREA' && grid.contains(f)) f.scrollIntoView({ block: 'nearest' });
}
// Phone keyboard open: only the tabs, the terminal, the message box and one row of keys stay, so
// you can see what you are answering.
function keyboardMode() {
  const f = document.activeElement;
  const h = window.visualViewport?.height ?? innerHeight;
  document.body.classList.toggle('kb', phoneMq.matches && h < 600 && !!f && f.tagName === 'TEXTAREA' && grid.contains(f));
}
grid.addEventListener('focusin', () => setTimeout(onViewport, 0));
grid.addEventListener('focusout', () => setTimeout(onViewport, 150)); // after a tap on a button has landed
window.addEventListener('resize', onViewport);
window.addEventListener('orientationchange', onViewport);
window.visualViewport?.addEventListener('resize', onViewport);
window.visualViewport?.addEventListener('scroll', onViewport);
// Phone ↔ desktop: other layout and base font; panels re-fit through their ResizeObserver.
phoneMq.addEventListener('change', () => { buildLayout(); fitAll(); });
new ResizeObserver(() => { buildLayout(); fitAll(); }).observe(grid);

// ---------------------------------------------------------------- read-only mode, queued messages
// Read-only mode (all agents, or some always) disables every input; the server refuses it too.
// Each panel lists its messages waiting to be sent when the agent is idle.
let controls = { readOnly: false, readOnlySessions: [] };
const roBtn = document.getElementById('ro');
roBtn.hidden = !CoordDash.may('settings');
function applyControls() {
  document.body.classList.toggle('readonly', controls.readOnly);
  const [icon, label] = roBtn.children; // phones show only the icon
  icon.textContent = controls.readOnly ? '🔒' : '🔓';
  label.textContent = controls.readOnly ? ' Read-only' : ' Input on';
  roBtn.setAttribute('aria-label', controls.readOnly ? 'Read-only' : 'Input on');
  roBtn.setAttribute('aria-pressed', String(controls.readOnly));
  for (const p of panels.values()) {
    const locked = controls.readOnly || controls.readOnlySessions.includes(p.name);
    p.el.classList.toggle('locked', locked);
    for (const c of p.el.querySelectorAll('form textarea, form button, form input, .fit')) c.disabled = locked;
    if (p.sending) for (const c of p.el.querySelectorAll('form button')) c.disabled = true;
    p.el.querySelector('form textarea').placeholder = locked
      ? (controls.readOnly ? 'Read-only mode: no input to the agents' : `${p.name} is read-only`)
      : 'Message… (Enter sends, Shift+Enter = new line)';
  }
  const a = panels.get(active);
  const lockedActive = controls.readOnly || (a && controls.readOnlySessions.includes(a.name));
  for (const b of document.querySelectorAll('#keybar [data-key], #sheet [data-key]')) b.disabled = !!lockedActive;
}
async function refreshQueue() {
  let q;
  try { q = await api('/api/queue'); } catch { return; }
  for (const p of panels.values()) {
    const items = q.items.filter((i) => i.session === p.name && ['waiting', 'sending', 'failed'].includes(i.status));
    const failed = items.filter((i) => i.status === 'failed').length;
    const held = items.filter((i) => i.held).length;
    const box = p.el.querySelector('.queued');
    box.hidden = items.length === 0;
    if (!items.length) continue;
    const n = items.length - failed - held;
    const msgs = (k) => `${k} message${k === 1 ? '' : 's'}`;
    const why = items.find((i) => i.status === 'waiting' && !i.held)?.why;
    box.querySelector('summary').textContent = [n && `⏳ ${msgs(n)} waiting until ${p.name} is idle${why ? ` (${why})` : ''}`,
      held && `🔒 ${msgs(held)} held: read-only mode was on`, failed && `⚠ ${msgs(failed)} not sent`].filter(Boolean).join(' · ');
    // updated in place: a refresh must not take the focus or a click in progress
    CoordDash.morphChildren(box.querySelector('ul'), items.map((i) => {
      const li = document.createElement('li');
      li.dataset.key = String(i.id);
      const failedOne = i.status === 'failed';
      li.append(Object.assign(document.createElement('span'), { className: 'qtext', textContent: i.text, title: failedOne ? `${i.text}\n\n${i.error}` : i.text }));
      const btn = (act, label) => {
        const b = Object.assign(document.createElement('button'), { type: 'button', textContent: label });
        b.dataset.act = act;
        li.append(b);
      };
      if (i.status === 'sending') return li;
      if (failedOne || i.held) btn('release', failedOne ? 'Try again' : 'Send when idle');
      if (!failedOne) btn('change', 'Change');
      btn('cancel', failedOne ? 'Dismiss' : 'Cancel');
      return li;
    }));
  }
  queued = q.items;
}
let queued = []; // the messages shown last
grid.addEventListener('click', async (e) => {
  const b = e.target.closest('.queued button[data-act]');
  const i = b && queued.find((x) => String(x.id) === b.closest('li').dataset.key);
  if (!i) return;
  const act = b.dataset.act;
  const body = { id: i.id };
  if (act === 'change') {
    const text = prompt('Change the waiting message:', i.text);
    if (text === null || !text.trim()) return;
    body.text = text;
  } else if (act === 'release') {
    if (i.status === 'failed' && !confirm(`${i.error}\n\nSend this message again when ${i.session} is idle?`)) return;
  } else if (i.status !== 'failed' && !confirm('Cancel this waiting message? It will not be sent.')) return;
  try { await api(`/api/queue/${act}`, body); } catch (err) { alert(err.message); }
  refreshQueue();
});
async function refreshControls() {
  try {
    const s = await api('/api/status');
    if (s.controls) { controls = s.controls; applyControls(); }
  } catch { /* offline: keep the last state */ }
  refreshQueue();
}
roBtn.addEventListener('click', async () => {
  const on = !controls.readOnly;
  try {
    const r = await api('/api/controls/readonly', { on });
    controls.readOnly = r.readOnly;
    applyControls();
    toast(on ? 'Read-only: no input to the agents' : 'Input is on again');
  } catch (err) { alert(err.message); }
});
setInterval(() => { if (!document.hidden) refreshControls(); }, 4000);

(async () => {
  onViewport();
  await document.fonts.ready;
  fontsReady = true;
  document.fonts.addEventListener('loadingdone', () => { resetProbes(); fitAll(); });
  let configured;
  let running;
  try { ({ configured, running } = await api('/api/sessions')); } catch { CoordDash.startFailed(); return; }
  const saved = store.get();
  const initial = Array.isArray(saved) ? saved : configured.length ? configured : running.slice(0, 2);
  initial.filter((n) => CoordDash.me.owner || [...configured, ...running].includes(n)).forEach(addPanel);
  store.set([...panels.keys()]);
  refreshAdd();
  focusFromUrl();
  refreshControls();
})();

// /?focus=name (from the overview or the Needs-you inbox): show that session's panel, make it
// the key bar's target and put the cursor in its message box.
function focusFromUrl() {
  const name = new URLSearchParams(location.search).get('focus');
  if (!name || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) return;
  history.replaceState(null, '', '/');
  if (!panels.has(name)) addPanel(name);
  setActive(name);
  buildLayout();
  const p = panels.get(name);
  requestAnimationFrame(() => {
    p.el.scrollIntoView({ block: 'nearest' });
    p.el.querySelector('form textarea').focus();
  });
}
