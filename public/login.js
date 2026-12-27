// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
'use strict';
// Where to go after logging in: the page that was asked for (?next=), if it is one of ours.
const PAGES = ['/', '/overview', '/summary', '/ask', '/history', '/changes', '/files', '/logs', '/settings', '/orchestrator', '/chat', '/workspace'];
function nextPage() {
  try {
    const u = new URL(new URLSearchParams(location.search).get('next') || '/', location.origin);
    if (u.origin === location.origin && PAGES.includes(u.pathname)) return u.pathname + u.search + (u.hash || location.hash);
  } catch { /* not an address */ }
  return '/';
}
const $ = (id) => document.getElementById(id);
const err = $('err');
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify(body) });

// Somebody who was given a password chooses one of their own before anything else.
let given = '';
function choose(password, name) {
  given = password;
  $('name2').value = name;
  $('login').hidden = true;
  $('choose').hidden = false;
  $('oldbox').hidden = !!password;
  (password ? $('new1') : $('old')).focus();
}
$('choose').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('err2').textContent = '';
  if ($('new1').value !== $('new2').value) { $('err2').textContent = 'The two passwords are not the same.'; return; }
  try {
    const r = await post('/api/me/password', { old: given || $('old').value, password: $('new1').value });
    if (r.ok) { location.href = nextPage(); return; }
    if (r.status === 401) { location.reload(); return; }
    $('err2').textContent = (await r.json().catch(() => null))?.error || `Error ${r.status}`;
  } catch { $('err2').textContent = "Can't reach coord-dash. Please try again in a moment."; }
});
$('leave').addEventListener('click', async () => { await post('/api/logout', {}).catch(() => {}); location.reload(); });
// The name is asked for only where there are accounts besides the main one.
fetch('/api/login').then((r) => r.json()).then((j) => { if (j.change) choose('', ''); else if (j.names) { $('who').hidden = false; if (!$('pw').value) $('name').focus(); } }).catch(() => {});
document.getElementById('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  err.textContent = '';
  let r;
  try {
    r = await post('/api/login', { name: $('name').value, password: $('pw').value });
  } catch { /* no answer */ }
  if (r?.ok) {
    // some browsers (Safari) drop a login over plain http://, and would only show this page again
    const s = await fetch('/api/me').catch(() => null);
    if (s?.status !== 401) {
      if ((await r.json().catch(() => null))?.change) choose($('pw').value, $('name').value); else location.href = nextPage();
      return;
    }
    err.textContent = 'The password is right, but this browser did not keep the login, because this address begins with http://. Open coord-dash over https:// or in another browser. (Only for use on this computer: "secureCookie": false in config.json.)';
    return;
  }
  const j = r ? await r.json().catch(() => null) : null;
  err.textContent = j?.error || (!r || [502, 503, 504].includes(r.status) ? "Can't reach coord-dash. Please try again in a moment." : `Error ${r.status}`);
});
