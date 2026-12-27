// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// How the pages look (Settings, Appearance). Loaded before the page is drawn, with the values this
// browser saw last, so that nothing flashes; nav.js brings new ones. A device can have its own.
'use strict';
(function () {
  const KEY = 'coord-dash.ui';
  const read = (k) => { try { return JSON.parse(localStorage.getItem(k)) || null; } catch { return null; } };
  const keep = (k, v) => { try { if (v) localStorage.setItem(k, JSON.stringify(v)); else localStorage.removeItem(k); } catch { /* private mode */ } };
  let shared = read(KEY) || {};
  let own = read(`${KEY}.own`); // null: like the others
  const light = matchMedia('(prefers-color-scheme: light)');
  function apply(ui = own || shared) {
    const root = document.documentElement;
    const theme = ui.theme === 'system' ? (light.matches ? 'light' : 'dark') : ui.theme || 'dark';
    const set = { theme, accent: ui.accent || 'blue', font: ui.font || 'system', width: ui.width || 'normal', density: ui.density || 'comfortable', motion: ui.motion === false ? 'off' : 'on' };
    for (const [k, v] of Object.entries(set)) if (root.dataset[k] !== v) root.dataset[k] = v;
    root.style.setProperty('--z', String((Number(ui.scale) || 100) / 100));
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f7f8fa' : theme === 'black' ? '#000000' : '#16181d');
  }
  light.addEventListener('change', () => apply());
  window.CoordDashUi = {
    apply, // apply(values): only to look at them
    get: () => ({ ...shared, ...own }),
    own: () => own,
    setOwn(v) { own = v; keep(`${KEY}.own`, v); apply(); },
    setShared(v) { if (JSON.stringify(v) === JSON.stringify(shared)) return; shared = v; keep(KEY, v); apply(); },
  };
  apply();
})();
