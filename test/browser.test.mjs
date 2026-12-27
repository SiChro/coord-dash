// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// End-to-end browser test: real server, isolated tmux server, headless Chromium.
// Run: npm run test:browser   (needs playwright-core + a Chromium; see README "Tests")
//
// Each tmux pane runs test/fixtures/tui.cjs: like Claude Code it redraws the whole screen for
// the window size on every resize, here as a grid of tokens like "r007c14" (row 7, token 14)
// with "size COLSxROWS" on the last row. So a mouse selection can be checked exactly (drag
// over one token, press Copy, read the clipboard), and so can the size of each terminal and
// whether the program's screen wraps after a resize.
//
// coord-dash must never change a tmux window's size by itself: only the Fit button does.
// Most tests check that loading, resizing the browser, dragging dividers, maximizing, tapping
// and phone tabs leave tmux alone, then press Fit and check the result.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeLlm } from './fixtures/fake-llm.mjs';

// Machine-specific settings live in test/browser.config.json (gitignored; copy
// test/browser.config.example.json), or the file named by BROWSER_CONFIG ("none": no file).
// Environment variables override the file.
const CONFIG_FILE = process.env.BROWSER_CONFIG === 'none' ? null
  : process.env.BROWSER_CONFIG ? new URL(`file://${path.resolve(process.env.BROWSER_CONFIG)}`) : new URL('./browser.config.json', import.meta.url);
const local = CONFIG_FILE && fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) : {};
const PW_CORE = process.env.PW_CORE || local.playwrightCore || 'playwright-core';
const CHROME = process.env.CHROME || local.chrome || undefined; // undefined: Playwright's own Chromium
const LIB_DIR = process.env.CHROME_LIB_DIR || local.libDir || null; // extra shared libraries for Chromium
const FONTS_CONF = process.env.FONTCONFIG_FILE || local.fontsConf || null;
const PORT = Number(process.env.TEST_PORT || local.port || 7699);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'browser-test-password';
// The server's time zone: one where it is about midday now, so that sample data from "ten minutes
// ago" is from today at any hour. (Etc/GMT-3 is three hours ahead of UTC.)
const AHEAD = 12 - new Date().getUTCHours();
const TZ = AHEAD === 0 ? 'Etc/GMT' : `Etc/GMT${AHEAD > 0 ? '-' : '+'}${Math.abs(AHEAD)}`;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TUI = path.join(ROOT, 'test', 'fixtures', 'tui.cjs');
const FAKE_CLAUDE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.cjs');
const AGENT_ID = 'cccccccc-3333-4333-8333-cccccccccccc';
const DIVIDER = 12; // px, as in public/app.js

let tmp, sock, server, browser, chromium, stateDir, feed, claudeHome, agentTranscript, ntfy, ntfyUrl, llm;
const pushed = []; // what the fake ntfy server received
const tmux = (...a) => execFileSync('tmux', ['-S', sock, ...a], { encoding: 'utf8' });
const tmuxSize = (s) => tmux('display-message', '-p', '-t', `=${s}:`, '#{window_width}x#{window_height} #{window-size}').trim();

before(async () => {
  ({ chromium } = await import(PW_CORE));
  // a fake ntfy server: records what it is sent
  ntfy = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { pushed.push({ url: req.url, method: req.method, headers: req.headers, body }); res.end('{}'); });
  });
  await new Promise((ok) => ntfy.listen(0, '127.0.0.1', ok));
  ntfyUrl = `http://127.0.0.1:${ntfy.address().port}`;
  llm = await fakeLlm(); // pretend Ollama and llama.cpp, for the Ask page
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-browser-'));
  sock = path.join(tmp, 'tmux.sock');
  // Started in the background, so tmux gives them its default 80×24 (the case this fixes).
  // (The first one in the same command as the setting: a tmux without sessions ends at once.)
  for (const s of ['left', 'right', 'third']) {
    tmux(...(s === 'left' ? ['start-server', ';', 'set-option', '-g', 'history-limit', '5000', ';'] : []), 'new-session', '-d', '-s', s, `'${process.execPath}' '${TUI}'`);
  }
  // for the agent log: a session that shows whatever the test appends to a file
  feed = path.join(tmp, 'printer.feed');
  fs.writeFileSync(feed, `${Array.from({ length: 60 }, (_, i) => `printer line ${i}`).join('\n')}\nthe needle-42 answer\n${Array.from({ length: 30 }, (_, i) => `after ${i}`).join('\n')}\n`);
  tmux('new-session', '-d', '-s', 'printer', '-x', '80', '-y', '10', `tail -n +1 -f '${feed}'`);
  stateDir = path.join(tmp, 'state');
  // a plain shell for "Quit Claude" (Ctrl+C twice), where the keys do no harm
  tmux('new-session', '-d', '-s', 'quitme', 'bash --norc --noprofile');
  // a fake Claude Code whose transcript ends with a question: it shows up in "Needs you"
  claudeHome = path.join(tmp, 'claude-home');
  const work = path.join(tmp, 'agent-project');
  fs.mkdirSync(work);
  // its project files, for the Files page: notes, code, an image, secrets, and things that try to escape or run
  const put = (rel, data) => { fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true }); fs.writeFileSync(path.join(work, rel), data); };
  put('README.md', [
    '# Release notes project', '', 'See the [guide](docs/guide.md#install) and [status](STATUS.md).', '',
    '| Step | Done |', '|:-----|-----:|', '| draft | yes |', '', '![logo](img/pic.png)', '',
    '<script>alert("md")</script>', '<img src=x onerror="alert(1)">', '[bad](javascript:alert(2)) [far](//evil.example/x)', '',
    '- [x] written', '- [ ] reviewed', '', '```js', 'const html = "<b>not bold</b>";', '```', '',
  ].join('\n'));
  put('STATUS.md', '# Status\nAll good.');
  put('docs/guide.md', '# Guide\n\n## Install\nRun the installer.');
  put('docs/reports/r1.md', '# Report 1');
  put('src/app.js', `${Array.from({ length: 80 }, (_, i) => `// line ${i + 1}`).join('\n')}\nconst needle = 'found me';\n`);
  put('img/pic.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  put('data/blob.dat', Buffer.from([1, 2, 0, 3]));
  put('.env', 'TOKEN=very-secret');
  put('notes/Secret-Notes.md', 'private');
  put('evil.svg', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(3)"><script>alert(4)</script></svg>');
  put('evil.html', '<script>alert(5)</script>');
  fs.mkdirSync(path.join(tmp, 'private'));
  fs.writeFileSync(path.join(tmp, 'private', 'db.txt'), 'private');
  fs.symlinkSync(path.join(tmp, 'private'), path.join(work, 'private-link'));
  fs.symlinkSync('/etc/passwd', path.join(work, 'passwd-link'));
  // …and a git repository: two commits (one with the secret), then uncommitted changes
  const genv = { ...process.env, GIT_AUTHOR_NAME: 'Agent', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'Agent', GIT_COMMITTER_EMAIL: 'a@example.com' };
  const git = (...a) => execFileSync('git', a, { cwd: work, env: genv, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', 'README.md', 'STATUS.md', 'docs', 'src', '.env');
  git('commit', '-q', '-m', 'Start the release notes\n\nFirst draft of everything.');
  put('STATUS.md', '# Status\nAll good.\nAlmost done.');
  git('commit', '-q', '-am', 'Status update');
  put('src/app.js', fs.readFileSync(path.join(work, 'src', 'app.js'), 'utf8').replace('// line 3\n', '// line three, changed\n'));
  put('.env', 'TOKEN=changed-secret');
  const proj = path.join(claudeHome, 'projects', fs.realpathSync(work).replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(proj, { recursive: true });
  const t = (s) => new Date(Date.now() - 600e3 + s * 1000).toISOString();
  agentTranscript = path.join(proj, `${AGENT_ID}.jsonl`);
  fs.writeFileSync(agentTranscript, [
    { type: 'user', timestamp: t(0), uuid: 'u1', message: { role: 'user', content: 'Prepare the release notes' } },
    // a long first line: must shorten in the History timeline, never widen the page on a phone
    { type: 'assistant', timestamp: t(30), uuid: 'a0', message: { role: 'assistant', content: [{ type: 'text', text: `Checking ${'every-single-link-in-the-release-notes '.repeat(12)}` }], stop_reason: 'tool_use' } },
    { type: 'assistant', timestamp: t(60), uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'The release notes are drafted in NOTES.md.\n\nShould I publish them to the wiki?' }], stop_reason: 'end_turn' } },
  ].map((r) => `${JSON.stringify(r)}\n`).join(''));
  fs.writeFileSync(path.join(tmp, 'agent.screen'), fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'screens', 'idle.txt')));
  tmux('new-session', '-d', '-s', 'agent', '-x', '100', '-y', '30', '-c', work,
    `bash -c '"${process.execPath}" "${FAKE_CLAUDE}" "${claudeHome}" ${AGENT_ID} "${path.join(tmp, 'agent.screen')}"; sleep 100000'`);
  const salt = crypto.randomBytes(16);
  const cfg = {
    host: '127.0.0.1', port: PORT, sessions: ['left', 'right'], pollMs: 200, tmuxSocket: sock, secureCookie: false,
    stateDir, timeZone: TZ, log: { intervalSec: 2 }, status: { intervalSec: 1 }, claudeHome,
    health: { intervalSec: 2, units: ['backup-test.service'], sessions: ['left', 'right', 'not-running'] },
    controls: { idleSec: 3 },
    ask: { ollama: llm.url, llamaCpp: llm.url },
    files: { hardDeny: { paths: [path.join(tmp, 'private')], names: ['*secret-notes*'] } },
    passwordHash: `scrypt$${salt.toString('base64')}$${crypto.scryptSync(PASSWORD, salt, 32).toString('base64')}`,
    cookieSecret: crypto.randomBytes(32).toString('base64url'),
  };
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), { mode: 0o600 });
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: { ...process.env, COORD_DASH_CONFIG: cfgPath }, stdio: 'pipe' });
  await new Promise((ok, fail) => {
    server.stdout.on('data', (d) => /listening/.test(d) && ok());
    server.on('exit', (c) => fail(new Error(`server exited ${c}`)));
  });
  const env = { ...process.env };
  if (LIB_DIR) env.LD_LIBRARY_PATH = [LIB_DIR, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  if (FONTS_CONF) env.FONTCONFIG_FILE = FONTS_CONF;
  browser = await chromium.launch({ executablePath: CHROME, env });
});

after(async () => {
  ntfy?.close();
  llm?.close();
  await browser?.close();
  server?.kill();
  try { tmux('kill-server'); } catch { /* already gone */ }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

// Every visible panel shows tmux's current size in its label, the program's screen drawn for
// it, and for the panels named in `fitted`, that size is what the panel wants (Fit applied).
// Returns [{ name, cols, rows }] of the visible panels.
async function settled(page, n, { fitted = [] } = {}) {
  try {
    await page.waitForFunction(([count, names]) => {
      const ps = [...document.querySelectorAll('.panel')];
      if (ps.length !== count) return false;
      const vis = ps.filter((p) => p.offsetParent !== null);
      return vis.length > 0 && vis.every((p) => {
        const m = p.querySelector('.state').textContent.match(/^(\d+)×(\d+)$/);
        if (!m || !p.dataset.want || (names.includes(p.dataset.name) && p.dataset.want !== `${m[1]}x${m[2]}`)) return false;
        return [...p.querySelectorAll('.xterm-rows > div')].some((d) => d.textContent.includes(`size ${m[1]}x${m[2]}`));
      });
    }, [n, fitted], { timeout: 15000 });
  } catch (e) {
    const state = await page.evaluate(() => [...document.querySelectorAll('.panel')].map((p) =>
      `${p.dataset.name} label=${p.querySelector('.state').textContent} want=${p.dataset.want} visible=${p.offsetParent !== null} ` +
      `scrolledUp=${!p.querySelector('.live').hidden} ` +
      `last rows: ${[...p.querySelectorAll('.xterm-rows > div')].slice(-2).map((d) => JSON.stringify(d.textContent.trim().slice(-40))).join(' / ')}`));
    throw new Error(`panels never settled: ${state.join(' | ')}`, { cause: e });
  }
  await page.waitForTimeout(300); // let fit settle
  return page.evaluate(() => [...document.querySelectorAll('.panel')].filter((p) => p.offsetParent !== null).map((p) => {
    const [cols, rows] = p.querySelector('.state').textContent.split('×').map(Number);
    return { name: p.dataset.name, cols, rows };
  }));
}

// names: open these panels instead of the configured ones (as if chosen earlier in this browser).
async function open(width, height, opts = {}, { names, layout } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, ...opts });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  if (names || layout) {
    await ctx.addInitScript(([n, l]) => {
      if (sessionStorage.getItem('seeded')) return; // only before the first load: reloads keep what the page saved
      sessionStorage.setItem('seeded', '1');
      if (n) localStorage.setItem('coord-dash.panels', JSON.stringify(n));
      if (l) localStorage.setItem('coord-dash.layout', JSON.stringify(l));
    }, [names, layout]);
  }
  const page = await ctx.newPage();
  const errors = [];
  page.errors = errors;
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`${BASE}/login`);
  await page.fill('#pw', PASSWORD);
  await page.click('#login button');
  await page.waitForURL(`${BASE}/`);
  await settled(page, (names || ['left', 'right']).length);
  return { ctx, page };
}

// Press Fit on every visible panel (or the named ones) and wait until tmux has their sizes.
async function fit(page, names) {
  const n = await page.locator('.panel').count();
  const targets = names || (await page.evaluate(() => [...document.querySelectorAll('.panel')].filter((p) => p.offsetParent !== null).map((p) => p.dataset.name)));
  for (const name of targets) await page.click(`.panel[data-name="${name}"] .fit`);
  return settled(page, n, { fitted: targets });
}

// tmux sizes of the given sessions, to check that something did NOT change them.
const sizes = (names) => Object.fromEntries(names.map((s) => [s, tmuxSize(s)]));

const rectOf = (page, sel, i = 0) => page.evaluate(([s, n]) => {
  const r = document.querySelectorAll(s)[n].getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
}, [sel, i]);
const panelRects = (page) => page.evaluate(() => [...document.querySelectorAll('.panel')].map((p) => {
  const r = p.getBoundingClientRect();
  return { name: p.dataset.name, visible: p.offsetParent !== null, top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
}));
const visibleIdx = (page) => page.evaluate(() =>
  [...document.querySelectorAll('.panel')].map((p, i) => (p.offsetParent !== null ? i : -1)).filter((i) => i >= 0));

// Geometry of panel i's terminal: screen rect, rows' text, cell size from the rendered DOM.
async function termInfo(page, i) {
  return page.evaluate((n) => {
    const p = document.querySelectorAll('.panel')[n];
    const scr = p.querySelector('.xterm-screen');
    const rows = [...scr.querySelectorAll('.xterm-rows > div')];
    const cols = Number(p.querySelector('.state').textContent.split('×')[0]);
    const r = scr.getBoundingClientRect();
    return { left: r.left, top: r.top, cols, cw: r.width / cols, ch: r.height / rows.length, rows: rows.map((d) => d.textContent.replace(/ /g, ' ')) };
  }, i);
}

// Drag over the token starting at column `col` of visible row `row` in panel i; return what Copy put on the clipboard.
async function selectAndCopy(page, i, row, col) {
  const t = await termInfo(page, i);
  const y = t.top + (row + 0.5) * t.ch;
  const x0 = t.left + (col + 0.5) * t.cw;
  const x1 = t.left + (col + 6.95) * t.cw; // right edge of the last character
  const expected = t.rows[row].slice(col, col + 7);
  await page.mouse.move(x0, y);
  await page.mouse.down();
  await page.mouse.move((x0 + x1) / 2, y, { steps: 3 });
  await page.mouse.move(x1, y, { steps: 3 });
  await page.mouse.up();
  await page.click('#copy');
  const got = await page.evaluate(() => navigator.clipboard.readText());
  return { got, expected };
}

async function checkSelection(page, label) {
  for (const i of await visibleIdx(page)) {
    await page.evaluate((n) => document.querySelectorAll('.panel')[n].querySelector('.screen').scrollIntoView({ block: 'nearest' }), i);
    // the part of the terminal that is actually on screen (panel area and sideways panning)
    const vis = await page.evaluate((n) => {
      const r = document.querySelectorAll('.panel')[n].querySelector('.xterm-screen').getBoundingClientRect();
      const s = document.querySelectorAll('.panel')[n].querySelector('.screen').getBoundingClientRect();
      const g = document.getElementById('grid').getBoundingClientRect();
      return { top: Math.max(r.top, g.top, s.top), bottom: Math.min(r.bottom, g.bottom, s.bottom), left: Math.max(r.left, s.left), right: Math.min(r.right, s.right) };
    }, i);
    const t = await termInfo(page, i);
    // a visible row near the middle with at least two whole tokens (old lines in the scrollback
    // may have been re-wrapped by tmux after a resize), the first and the last of them
    const mid = Math.floor(((vis.top + vis.bottom) / 2 - t.top) / t.ch);
    const tokensOn = (r) => [...(t.rows[r] || '').matchAll(/r\d{3}c\d{2}/g)].map((m) => m.index)
      .filter((c) => t.left + c * t.cw >= vis.left - 0.5 && t.left + (c + 7) * t.cw <= vis.right + 0.5);
    const inView = (r) => t.top + r * t.ch >= vis.top - 0.5 && t.top + (r + 1) * t.ch <= vis.bottom + 0.5;
    let row = mid;
    for (let d = 0; d < 12; d++) {
      if (inView(mid + d) && tokensOn(mid + d).length >= 2) { row = mid + d; break; }
      if (inView(mid - d) && tokensOn(mid - d).length >= 2) { row = mid - d; break; }
    }
    const toks = tokensOn(row);
    assert.ok(toks.length >= 2, `${label} panel ${i}: at least two tokens visible on row ${row} ("${t.rows[row]}")`);
    for (const col of [toks[0], toks[toks.length - 1]]) {
      const { got, expected } = await selectAndCopy(page, i, row, col);
      assert.match(expected, /^r\d{3}c\d{2}$/, `${label} panel ${i}: test setup, row ${row} col ${col} is "${expected}"`);
      assert.equal(got, expected, `${label} panel ${i}: selection of row ${row} col ${col}`);
    }
  }
}

// The terminal uses the whole panel: tmux has the panel's size, less than one cell is left over,
// and the program's screen is drawn for exactly that size without wrapping.
async function checkTerminals(page, label) {
  for (const i of await visibleIdx(page)) {
    const info = await page.evaluate((n) => {
      const p = document.querySelectorAll('.panel')[n];
      const s = p.querySelector('.screen');
      const x = p.querySelector('.xterm-screen').getBoundingClientRect();
      const sr = s.getBoundingClientRect();
      return { name: p.dataset.name, label: p.querySelector('.state').textContent, want: p.dataset.want,
        spareW: s.clientWidth - 14 - x.width, spareH: s.clientHeight - x.height, xBottom: x.bottom, sBottom: sr.bottom };
    }, i);
    const t = await termInfo(page, i);
    const [cols, rows] = info.label.split('×').map(Number);
    assert.equal(tmuxSize(info.name), `${cols}x${rows} manual`, `${label}: ${info.name} tmux size = label, window-size manual`);
    assert.equal(info.want, `${cols}x${rows}`, `${label}: ${info.name} tmux size = what the panel wants`);
    assert.ok(info.spareW >= -0.5 && info.spareW < t.cw + 0.5, `${label}: ${info.name} uses the width (${info.spareW.toFixed(1)} px spare, cell ${t.cw.toFixed(1)})`);
    assert.ok(info.spareH >= -0.5 && info.spareH < t.ch + 0.5, `${label}: ${info.name} uses the height (${info.spareH.toFixed(1)} px spare, cell ${t.ch.toFixed(1)})`);
    assert.equal(t.rows.length, rows, `${label}: ${info.name} xterm rows = tmux rows`);
    const n = Math.floor((cols + 1) / 8);
    t.rows.slice(0, rows - 1).forEach((r, y) => {
      const want = Array.from({ length: n }, (_, c) => `r${String(y).padStart(3, '0')}c${String(c).padStart(2, '0')}`).join(' ');
      assert.equal(r.replace(/\s+$/, ''), want, `${label}: ${info.name} row ${y} redrawn for ${cols} columns, no wrapping`);
    });
    assert.equal(t.rows[rows - 1].trim(), `size ${cols}x${rows}`, `${label}: ${info.name} last row`);
  }
}

// Whatever size tmux has, the terminal is drawn inside its panel: the font shrinks to fit, or
// (too small to read) the panel pans sideways.
async function checkFitted(page, label) {
  for (const i of await visibleIdx(page)) {
    const f = await page.evaluate((n) => {
      const p = document.querySelectorAll('.panel')[n];
      const s = p.querySelector('.screen');
      const x = p.querySelector('.xterm-screen').getBoundingClientRect();
      const sr = s.getBoundingClientRect();
      return { name: p.dataset.name, pan: s.classList.contains('pan'), tall: s.classList.contains('tall'), w: x.width, h: x.height,
        sw: s.clientWidth - 14, sh: s.clientHeight, bottomGap: sr.top + s.clientHeight - x.bottom };
    }, i);
    assert.ok(f.pan || f.w <= f.sw + 0.5, `${label}: ${f.name} terminal fits the panel's width or pans (${f.w.toFixed(1)} > ${f.sw})`);
    if (f.h > f.sh + 0.5) {
      // too tall even at the smallest font: the last line with text (here: the bottom row of the
      // test program, "size …") stays in view, at the bottom of the panel
      assert.ok(f.tall && Math.abs(f.bottomGap) < 1.5, `${label}: ${f.name} taller than its panel shows its last line (tall=${f.tall}, gap ${f.bottomGap})`);
    }
  }
}

async function checkLayout(page, label) {
  if (!label.includes('short')) {
    // panels fill the area down to the key bar: no scrolling, no empty space below
    const g = await page.evaluate(() => { const e = document.getElementById('grid'); e.scrollTop = 0; return { sh: e.scrollHeight, ch: e.clientHeight }; });
    assert.ok(g.sh <= g.ch + 1, `${label}: panels fit the height without scrolling (${g.sh} > ${g.ch})`);
    const grid = await page.evaluate(() => {
      const e = document.getElementById('grid');
      const r = e.getBoundingClientRect();
      return r.bottom - parseFloat(getComputedStyle(e).paddingBottom);
    });
    const lowest = Math.max(...(await panelRects(page)).filter((p) => p.visible).map((p) => p.bottom));
    assert.ok(grid - lowest < 1.5, `${label}: panels reach down to the key bar (${(grid - lowest).toFixed(1)} px empty)`);
  }
  const wide = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    // the page links scroll sideways in their own strip on a phone: not wider than the page
    const over = [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > w + 1 && e.closest('.screen, .probe, nav.pages, #health') === null);
    return { w, over: over.slice(0, 5).map((e) => `${e.tagName}#${e.id}.${e.className} right=${Math.round(e.getBoundingClientRect().right)}`) };
  });
  assert.deepEqual(wide.over, [], `${label}: elements wider than the page (${wide.w}px)`);
  const bar = await rectOf(page, '#keybar');
  const vh = await page.evaluate(() => window.innerHeight);
  const vw = await page.evaluate(() => window.innerWidth);
  assert.ok(Math.abs(bar.bottom - vh) < 1.5, `${label}: bar at the bottom (${bar.bottom} vs ${vh})`);
  const grid = await rectOf(page, '#grid');
  assert.ok(grid.bottom <= bar.top + 0.5, `${label}: panel area ends above the bar (${grid.bottom} > ${bar.top})`);
  const doc = await page.evaluate(() => ({ h: document.documentElement.scrollHeight, w: document.documentElement.scrollWidth }));
  assert.ok(doc.h <= vh + 1, `${label}: page itself does not scroll (${doc.h} > ${vh})`);
  assert.ok(doc.w <= vw + 1, `${label}: no sideways page scroll (${doc.w} > ${vw})`);
  for (const i of await visibleIdx(page)) {
    await page.evaluate((n) => document.querySelectorAll('.panel form textarea')[n].scrollIntoView({ block: 'nearest' }), i);
    const ta = await rectOf(page, '.panel form textarea', i);
    const b = await rectOf(page, '#keybar');
    assert.ok(ta.bottom <= b.top + 0.5, `${label}: panel ${i} message box above the bar (${ta.bottom} > ${b.top})`);
    assert.ok(ta.top >= 0 && ta.height >= 40, `${label}: panel ${i} message box visible (top ${ta.top}, height ${ta.height})`);
    // nothing on top of it: the box itself is what a tap at its corners and centre hits
    const hits = await page.evaluate(([n, r]) => {
      const box = document.querySelectorAll('.panel form textarea')[n];
      return [[r.left + 4, r.top + 4], [r.right - 4, r.bottom - 4], [(r.left + r.right) / 2, (r.top + r.bottom) / 2]]
        .map(([x, y]) => document.elementFromPoint(x, y) === box);
    }, [i, ta]);
    assert.deepEqual(hits, [true, true, true], `${label}: panel ${i} message box not covered by anything`);
  }
  // panels never overlap, and each panel contains its own message box
  const boxes = (await panelRects(page)).filter((p) => p.visible);
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const apart = a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5 || a.right <= b.left + 0.5 || b.right <= a.left + 0.5;
      assert.ok(apart, `${label}: panels ${a.name} and ${b.name} overlap`);
    }
  }
  const target = await page.textContent('#keybar .ktarget');
  assert.match(target, /left|right|third/, `${label}: bar shows its target`);
}

// Drag from (x0, y0) by (dx, dy) with the mouse, in steps; `during` runs before the release.
async function mouseDrag(page, x0, y0, dx, dy, during) {
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let k = 1; k <= 10; k++) await page.mouse.move(x0 + (dx * k) / 10, y0 + (dy * k) / 10);
  if (during) await during();
  await page.mouse.up();
}
const center = (r) => ({ x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 });

for (const [label, w, h, opts] of [
  ['desktop 1280', 1280, 800, {}],
  ['phone 375', 375, 740, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
]) {
  test(`${label}: layout — panels fill the area, bar in its own space, message boxes above it; tmux untouched until Fit`, async () => {
    const was = sizes(['left', 'right']);
    const { ctx, page } = await open(w, h, opts);
    try {
      await checkLayout(page, label);
      await checkFitted(page, label);
      await page.waitForTimeout(500);
      assert.deepEqual(sizes(['left', 'right']), was, `${label}: opening the page does not resize tmux`);
      if (opts.isMobile) {
        assert.equal(await page.locator('.panel .fit').first().isVisible(), false, 'phone: no Fit button');
      } else {
        await fit(page);
        await checkLayout(page, `${label} after Fit`);
        await checkTerminals(page, label);
      }
      // optional visual check: SHOT_DIR=/some/dir npm run test:browser
      if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, `${label.replace(/\W+/g, '-')}.png`) });
      assert.deepEqual(page.errors, []);
    } finally { await ctx.close(); }
  });

  // Simulates a keyboard that resizes the page (Android Chrome, interactive-widget=resizes-content).
  // It does NOT cover iOS, which pans the visual viewport instead; that path is untested here.
  test(`${label}: short viewport (360 px high, Android-style keyboard resize)`, async () => {
    const { ctx, page } = await open(w, h, opts);
    try {
      const was = sizes(['left', 'right']);
      await page.setViewportSize({ width: w, height: 360 });
      await settled(page, 2);
      await page.waitForTimeout(500);
      assert.deepEqual(sizes(['left', 'right']), was, `${label} short: a smaller viewport does not resize tmux`);
      await checkFitted(page, `${label} short`);
      await checkLayout(page, `${label} short`);
      await page.focus('.panel.active form textarea');
      const ta = await rectOf(page, '.panel.active form textarea');
      const bar = await rectOf(page, '#keybar');
      assert.ok(ta.bottom <= bar.top + 0.5 && ta.top >= 0, `${label} short: focused box visible above the bar`);
    } finally { await ctx.close(); }
  });

  test(`${label}: mouse selection hits the character under the pointer, before and after scrolling`, async () => {
    const { ctx, page } = await open(w, h, opts);
    try {
      if (!opts.isMobile) await fit(page);
      await checkSelection(page, `${label} initial`);
      // scroll the terminal's own scrollback up
      const [i] = await visibleIdx(page);
      const t = await termInfo(page, i);
      await page.mouse.move(t.left + 4 * t.cw, t.top + 3 * t.ch);
      await page.mouse.wheel(0, -600);
      await page.waitForTimeout(300);
      const t2 = await termInfo(page, i);
      assert.notEqual(t2.rows[0], t.rows[0], `${label}: the wheel scrolled the terminal's scrollback`);
      await checkSelection(page, `${label} scrollback scrolled`);
      // after Fit the terminal fits its panel, so nothing needs panning sideways
      if (!opts.isMobile) assert.equal(await page.locator('.screen.pan').count(), 0, `${label}: no sideways panning`);
    } finally { await ctx.close(); }
  });

  test(`${label}: Copy with nothing selected copies the targeted panel's visible screen, shows a toast`, async () => {
    const { ctx, page } = await open(w, h, opts);
    try {
      if (opts.isMobile) await page.click('#tabs button[data-name="right"]');
      await settled(page, 2);
      const t = await termInfo(page, 1);
      await page.mouse.click(t.left + 5, t.top + 5); // targets panel 1, clears any selection
      await page.click('#copy');
      const got = await page.evaluate(() => navigator.clipboard.readText());
      const want = (await termInfo(page, 1)).rows.map((r) => r.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
      assert.equal(got, want);
      assert.match(await page.textContent('#toast'), /Copied/);
      assert.equal(await page.isVisible('#toast'), true);
    } finally { await ctx.close(); }
  });
}

test('wide 2560: three panels side by side; after Fit each terminal is wider than 80 columns, redrawn without wrapping', async () => {
  const { ctx, page } = await open(2560, 1300, {}, { names: ['left', 'right', 'third'] });
  try {
    const rects = await panelRects(page);
    assert.ok(rects.every((r) => Math.abs(r.top - rects[0].top) < 1), 'all three in one row');
    assert.ok(rects[0].right <= rects[1].left && rects[1].right <= rects[2].left, 'left to right, no overlap');
    const fitted = await fit(page);
    for (const x of fitted) assert.ok(x.cols > 80, `${x.name}: ${x.cols} columns (more than 80)`);
    await checkLayout(page, 'wide 2560');
    await checkTerminals(page, 'wide 2560');
    assert.equal(await page.locator('.divider.v').count(), 2, 'a divider between each pair');
    assert.equal(await page.locator('.fit.differs').count(), 0, 'Fit no longer highlighted');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('wide 2560: dragging a divider resizes the panels only; Fit then resizes tmux (minimum 20×6); double-click resets', async () => {
  const { ctx, page } = await open(2560, 1300, {}, { names: ['left', 'right', 'third'] });
  try {
    const before = await fit(page);
    const was = sizes(['left', 'right', 'third']);
    const r0 = await panelRects(page);
    const d = center(await rectOf(page, '.divider.v', 0));
    let during;
    await mouseDrag(page, d.x, d.y, 300, 0, async () => {
      await page.waitForTimeout(600);
      during = sizes(['left', 'right', 'third']);
    });
    assert.deepEqual(during, was, 'tmux unchanged while dragging');
    await page.waitForTimeout(600);
    assert.deepEqual(sizes(['left', 'right', 'third']), was, 'tmux unchanged after the drag');
    const r1 = await panelRects(page);
    assert.ok(Math.abs(r1[0].width - (r0[0].width + 300)) < 2, `left panel 300 px wider (${r0[0].width} → ${r1[0].width})`);
    assert.ok(Math.abs(r1[1].width - (r0[1].width - 300)) < 2, 'right panel 300 px narrower');
    assert.ok(Math.abs(r1[2].width - r0[2].width) < 1, 'third panel unchanged');
    await checkFitted(page, 'after drag, before Fit');
    assert.equal(await page.locator('.panel[data-name="left"] .fit.differs').count(), 1, 'Fit highlighted on the changed panel');
    assert.equal(await page.locator('.panel[data-name="third"] .fit.differs').count(), 0, 'not on the unchanged one');
    const after1 = await fit(page, ['left', 'right']);
    assert.ok(after1[0].cols > before[0].cols + 30 && after1[1].cols < before[1].cols - 30, 'Fit: columns follow the widths');
    assert.equal(tmuxSize('third'), was.third, 'third untouched');
    await checkTerminals(page, 'after drag + Fit');
    await checkSelection(page, 'after drag + Fit'); // selection still hits the right character after a resize

    // minimum: drag the second divider onto the left edge of the right panel (third grows), then Fit
    const d2 = center(await rectOf(page, '.divider.v', 1));
    await mouseDrag(page, d2.x, d2.y, r1[1].left + 5 - d2.x, 0);
    const mins = await fit(page, ['right', 'third']);
    assert.ok(mins[1].cols >= 20 && mins[1].cols <= 22, `right panel stops at about 20 columns (${mins[1].cols})`);
    await checkTerminals(page, 'at minimum');

    // double-click resets the row to equal sizes
    const d1 = center(await rectOf(page, '.divider.v', 0));
    await page.mouse.dblclick(d1.x, d1.y);
    await settled(page, 3);
    const r2 = await panelRects(page);
    assert.ok(Math.max(...r2.map((r) => r.width)) - Math.min(...r2.map((r) => r.width)) < 2, `equal widths again (${r2.map((r) => r.width.toFixed(1))})`);
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('wide 2560: maximize and restore change the panels, not tmux; Fit follows; layout survives a reload', async () => {
  const { ctx, page } = await open(2560, 1300, {}, { names: ['left', 'right', 'third'] });
  try {
    const d = center(await rectOf(page, '.divider.v', 0));
    await mouseDrag(page, d.x, d.y, 200, 0);
    const sized = await fit(page);
    const r0 = await panelRects(page);
    await page.click('.panel[data-name="right"] .max');
    await settled(page, 3);
    assert.equal(tmuxSize('right'), `${sized[1].cols}x${sized[1].rows} manual`, 'maximize alone does not resize tmux');
    const rm = await panelRects(page);
    const grid = await page.evaluate(() => { const e = document.getElementById('grid'); const cs = getComputedStyle(e); return e.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight); });
    assert.deepEqual(rm.filter((r) => r.visible).map((r) => r.name), ['right'], 'only the maximized panel is shown');
    assert.ok(Math.abs(rm[1].width - grid) < 1, `it fills the width (${rm[1].width} of ${grid})`);
    const [maxed] = await fit(page, ['right']);
    assert.ok(maxed.cols > 250, `Fit: its terminal follows (${maxed.cols} columns)`);
    assert.equal(await page.getAttribute('.panel[data-name="right"] .max', 'aria-pressed'), 'true');
    await checkTerminals(page, 'maximized');

    const was = sizes(['left', 'right', 'third']);
    await page.reload();
    await settled(page, 3);
    assert.deepEqual((await panelRects(page)).filter((r) => r.visible).map((r) => r.name), ['right'], 'still maximized after a reload');
    await page.waitForTimeout(500);
    assert.deepEqual(sizes(['left', 'right', 'third']), was, 'a reload does not resize tmux');

    await page.click('.panel[data-name="right"] .max');
    await settled(page, 3);
    const r1 = await panelRects(page);
    r0.forEach((r, i) => assert.ok(Math.abs(r1[i].width - r.width) < 1, `${r.name}: previous width restored (${r.width} → ${r1[i].width})`));
    const restored = await fit(page);
    assert.deepEqual(restored.map((x) => x.cols), sized.map((x) => x.cols), 'Fit: the previous terminal sizes');

    // a saved layout that doesn't fit this screen falls back to equal sizes
    await page.evaluate(() => localStorage.setItem('coord-dash.layout', JSON.stringify({ counts: [3], rows: [1], cols: [[0.98, 0.01, 0.01]], max: null })));
    await page.reload();
    await settled(page, 3);
    const r2 = await panelRects(page);
    assert.ok(Math.max(...r2.map((r) => r.width)) - Math.min(...r2.map((r) => r.width)) < 2, 'too-small saved sizes → equal sizes');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

// Touch drag and double-tap through Chrome's own touch input (CDP), which produces pointer events
// with pointerType "touch" just like a finger on a tablet.
test('stacked 900 (tablet, touch): drag the divider between rows, Fit, double-tap resets', async () => {
  const { ctx, page } = await open(900, 1300, { hasTouch: true });
  try {
    const before = await fit(page);
    const was = sizes(['left', 'right']);
    const r0 = await panelRects(page);
    assert.ok(r0[0].bottom <= r0[1].top && Math.abs(r0[0].left - r0[1].left) < 1, 'panels stacked');
    assert.equal(await page.locator('.divider.h').count(), 1);
    const cdp = await ctx.newCDPSession(page);
    const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const d = center(await rectOf(page, '.divider.h'));
    await touch('touchStart', d.x, d.y);
    for (let k = 1; k <= 10; k++) await touch('touchMove', d.x, d.y + 15 * k);
    await touch('touchEnd');
    await page.waitForTimeout(500);
    assert.deepEqual(sizes(['left', 'right']), was, 'touch drag does not resize tmux');
    const r1 = await panelRects(page);
    assert.ok(Math.abs(r1[0].height - (r0[0].height + 150)) < 2, `top panel 150 px taller (${r0[0].height} → ${r1[0].height})`);
    const after = await fit(page);
    assert.ok(after[0].rows > before[0].rows + 5 && after[1].rows < before[1].rows - 5, 'Fit: rows follow the heights');
    await checkTerminals(page, 'stacked after touch drag + Fit');
    const d2 = center(await rectOf(page, '.divider.h'));
    for (let k = 0; k < 2; k++) { await touch('touchStart', d2.x, d2.y); await touch('touchEnd'); }
    await settled(page, 2);
    const r2 = await panelRects(page);
    assert.ok(Math.abs(r2[0].height - r2[1].height) < 2, `double-tap: equal heights (${r2[0].height}, ${r2[1].height})`);
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

// A resize or font change moves xterm's viewport without the user (the browser fires a late
// scroll event). That used to stop a panel from following: it froze on old rows after a divider
// drag. Moving the viewport by script reproduces it every time.
test('a scroll without user input keeps a panel live; a wheel scroll up survives a resize', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await fit(page);
    const left = '.panel[data-name="left"]';
    const state = () => page.evaluate((sel) => {
      const p = document.querySelector(sel);
      const size = p.querySelector('.state').textContent.replace('×', 'x');
      return {
        scrolledUp: !p.querySelector('.live').hidden,
        sizeShown: [...p.querySelectorAll('.xterm-rows > div')].some((d) => d.textContent.includes(`size ${size}`)),
      };
    }, left);
    // 1. layout-style scroll: the viewport jumps to the top of the scrollback, nobody touched it
    await page.evaluate((sel) => { document.querySelector(`${sel} .xterm-viewport`).scrollTop = 0; }, left);
    await page.waitForTimeout(400);
    let s = await state();
    assert.equal(s.scrolledUp, false, 'a scroll without user input does not stop the panel following');
    assert.ok(s.sizeShown, 'the live screen is in view');
    // 2. the user scrolls up with the wheel: the panel stops following
    const t = await rectOf(page, `${left} .xterm-screen`);
    await page.mouse.move(t.left + 40, t.top + 40);
    await page.mouse.wheel(0, -600);
    await page.waitForTimeout(1200); // longer than USER_SCROLL_MS in public/app.js
    assert.equal((await state()).scrolledUp, true, 'wheel up: scrolled up, Live button shown');
    // 3. a resize (new frame with fewer rows, after Fit) arrives well after the input: still
    // scrolled up. Height only: a width change makes the server send the whole history again
    // (reset), and a reset always starts live.
    await page.setViewportSize({ width: 1280, height: 700 });
    await page.waitForTimeout(300);
    await page.click(`${left} .fit`);
    await page.waitForFunction((sel) => {
      const p = document.querySelector(sel);
      return p.dataset.want === p.querySelector('.state').textContent.replace('×', 'x');
    }, left, { timeout: 15000 });
    await page.waitForTimeout(1000);
    s = await state();
    assert.equal(s.scrolledUp, true, "a resize does not take the user's scroll position away");
    // 4. Live brings it back
    await page.click(`${left} .live`);
    await page.waitForTimeout(400);
    s = await state();
    assert.equal(s.scrolledUp, false, 'Live: following again');
    assert.ok(s.sizeShown, 'Live: the live screen is in view');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('phone 375: one panel at a time with tabs, no dividers, no Fit; switching tabs leaves tmux alone', async () => {
  const was = sizes(['left', 'right']);
  const { ctx, page } = await open(375, 740, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    assert.equal(await page.locator('.divider').count(), 0, 'no dividers');
    assert.equal(await page.isVisible('#tabs'), true, 'tabs shown');
    assert.deepEqual((await panelRects(page)).filter((r) => r.visible).map((r) => r.name), ['left']);
    await page.tap('#tabs button[data-name="right"]');
    const [right] = await settled(page, 2);
    assert.equal(right.name, 'right');
    assert.deepEqual((await panelRects(page)).filter((r) => r.visible).map((r) => r.name), ['right'], 'tab switches the panel');
    assert.match(await page.textContent('#keybar .ktarget'), /right/, 'key bar targets the visible panel');
    assert.equal(await page.getAttribute('#tabs button[data-name="right"]', 'aria-selected'), 'true');
    assert.equal(await page.locator('.panel[data-name="right"] .fit').isVisible(), false, 'no Fit button on a phone');
    await page.tap('.panel[data-name="right"] .screen');
    await page.waitForTimeout(500);
    assert.deepEqual(sizes(['left', 'right']), was, 'phone: loading, tabs and taps never resize tmux');
    await checkFitted(page, 'phone tab');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('same session in two browsers: only Fit resizes; the other browser re-fits its font and never takes the size back', async () => {
  const a = await open(1280, 800);
  const b = await open(2560, 1300);
  try {
    const [bLeft] = await fit(b.page, ['left']);
    assert.equal(tmuxSize('left'), `${bLeft.cols}x${bLeft.rows} manual`);
    await a.page.waitForTimeout(1000);
    const t = await termInfo(a.page, 0);
    await a.page.mouse.click(t.left + 5, t.top + 5); // a tap no longer re-claims the size
    await a.page.waitForTimeout(800);
    assert.equal(tmuxSize('left'), `${bLeft.cols}x${bLeft.rows} manual`, 'a does not take the size back, not even on a tap');
    await checkFitted(a.page, 'a shows b\'s size');
    assert.equal(await a.page.locator('.panel[data-name="left"] .fit.differs').count(), 1, 'a highlights Fit');
    const [aLeft] = await fit(a.page, ['left']);
    assert.notEqual(aLeft.cols, bLeft.cols, 'test setup: different panel sizes');
    assert.equal(tmuxSize('left'), `${aLeft.cols}x${aLeft.rows} manual`, 'Fit in a: a\'s size');
  } finally { await a.ctx.close(); await b.ctx.close(); }
});

test('POST /api/resize: login, same-origin header, session name and size are checked; it is written to the action log', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    const post = (body, headers = { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, credentials = 'same-origin') =>
      page.evaluate(async ([b, h, c]) => (await fetch('/api/resize', { method: 'POST', headers: h, body: b, credentials: c })).status, [body, headers, credentials]);
    assert.equal(await post(JSON.stringify({ s: 'left', cols: 100, rows: 30 }), undefined, 'omit'), 401, 'no cookie → 401');
    assert.equal(await post(JSON.stringify({ s: 'left', cols: 100, rows: 30 }), { 'Content-Type': 'application/json' }), 403, 'no X-Coord-Dash → 403');
    assert.equal(await post(JSON.stringify({ s: 'left;kill-server', cols: 100, rows: 30 })), 400, 'bad name → 400');
    // allowed characters, but tmux only ever sees the exact target "=-t:", never an option
    assert.equal(await post(JSON.stringify({ s: '-t', cols: 100, rows: 30 })), 404, 'option-like name → no such session');
    assert.equal(await post(JSON.stringify({ s: 'left', cols: 19, rows: 30 })), 400, 'too narrow → 400');
    assert.equal(await post(JSON.stringify({ s: 'left', cols: '100', rows: 30 })), 400, 'string size → 400');
    assert.equal(await post('null'), 400, 'JSON null → 400');
    assert.equal(await post(JSON.stringify({ s: 'nosuch', cols: 100, rows: 30 })), 404, 'unknown session → 404');
    assert.equal(await post(JSON.stringify({ s: 'left', cols: 100, rows: 30 })), 200);
    assert.equal(tmuxSize('left'), '100x30 manual');
    // the action log: Fit, a message (its length, never its text), a key
    await page.fill('.panel[data-name="right"] form textarea', 'secret words here');
    await page.uncheck('.panel[data-name="right"] .enter');
    await page.click('.panel[data-name="right"] button[type="submit"]');
    await page.waitForTimeout(300);
    const log = fs.readFileSync(path.join(stateDir, 'actions.log'), 'utf8');
    assert.doesNotMatch(log, /secret words/, 'message text is never logged');
    const entries = log.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(entries.some((e) => e.action === 'fit' && e.session === 'left' && e.cols === 100 && e.rows === 30));
    assert.ok(entries.some((e) => e.action === 'send' && e.session === 'right' && e.chars === 17 && e.enter === false));
    assert.ok(entries.some((e) => e.action === 'login'));
    // remove the typed text again so the fixture's screen stays clean for later tests
    await page.evaluate(() => fetch('/api/key', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify({ s: 'right', key: 'C-u' }) }));
  } finally { await ctx.close(); }
});

// ---- agent log

async function waitForLog(page, session, text) {
  await page.waitForFunction(async ([s, t]) => {
    const r = await fetch(`/api/log/search?s=${s}&q=${encodeURIComponent(t)}`);
    return r.ok && (await r.json()).hits.some((h) => h.date !== 'screen');
  }, [session, text], { timeout: 20000, polling: 500 });
}

test('Logs page: a session\'s day, search, open a hit; Log buttons lead there', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    assert.equal(await page.getAttribute('.panel[data-name="left"] .log', 'href'), '/logs?s=left');
    assert.equal(await page.getAttribute('.panel[data-name="left"] .log', 'target'), '_blank');
    assert.equal(await page.locator('header nav.pages a[href="/logs"]').count(), 1);
    await waitForLog(page, 'printer', 'needle-42');
    await page.goto(`${BASE}/logs?s=printer`);
    await page.waitForSelector('#text .mark');
    assert.equal(await page.inputValue('#session'), 'printer');
    const day = await page.textContent('#text');
    assert.match(day, /printer line 0\n/);
    assert.match(day, /the needle-42 answer/);
    assert.match(await page.textContent('#text .mark'), /^\d{2}:\d{2} · log started/, 'time stamps shown as headings');
    assert.equal(await page.locator('#days button[data-date="screen"]').count(), 1, 'current screen listed');
    assert.match(await page.textContent('#info'), /Saved every 2 s · kept 365 days, at most 2\.0 GB · now .* · times in Etc\/GMT/);

    await page.fill('#q', 'NEEDLE-42');
    await page.click('#find button[type="submit"]');
    await page.waitForSelector('#text .hit');
    const hit = page.locator('#text .hit').filter({ hasNotText: 'current screen' }).first();
    assert.match(await hit.textContent(), /printer line 59\s*the needle-42 answer\s*after 0/, 'hit with context');
    assert.match(page.url(), /q=NEEDLE-42/);
    await hit.click();
    await page.waitForSelector('#hit');
    assert.equal((await page.textContent('#hit')).trim(), 'the needle-42 answer');
    const inView = await page.evaluate(() => {
      const r = document.getElementById('hit').getBoundingClientRect();
      const v = document.getElementById('text').getBoundingClientRect();
      return r.top >= v.top && r.bottom <= v.bottom;
    });
    assert.ok(inView, 'the hit is scrolled into view');

    // all sessions, and nothing found
    await page.check('#all');
    await page.fill('#q', 'r500c00');
    await page.click('#find button[type="submit"]');
    await page.waitForSelector('#text .hit');
    assert.match(await page.textContent('#text'), /left ·|right ·|third ·/);
    await page.fill('#q', 'no such text anywhere');
    await page.click('#find button[type="submit"]');
    await page.waitForFunction(() => /No hits/.test(document.getElementById('text').textContent));
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Logs page: "Search older" goes on where a long search stopped', async () => {
  const dir = path.join(stateDir, 'logs', 'archive');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // more hits than one answer holds (200), on two days
  for (const [day, n] of [['2026-11-02', 150], ['2026-11-01', 100]]) {
    fs.writeFileSync(path.join(dir, `${day}.log`), `=== coord-dash · ${day} 10:00 ===\n${Array.from({ length: n }, (_, i) => `pebble ${day} no ${i + 1}.`).join('\n')}\n`, { mode: 0o600 });
  }
  const { ctx, page } = await open(1280, 800);
  try {
    await page.goto(`${BASE}/logs?s=archive&q=pebble`);
    await page.waitForSelector('#older');
    assert.equal(await page.locator('#text .hit').count(), 200);
    assert.match(await page.textContent('#text > p'), /200 hits, newest first so far, back to .*2026-11-01/);
    await page.click('#older');
    await page.waitForFunction(() => document.querySelectorAll('#text .hit').length === 250);
    assert.equal(await page.locator('#older').count(), 0, 'everything was searched');
    assert.equal(await page.textContent('#text > p'), '250 hits, newest first.');
    const hits = await page.locator('#text .hit mark').allTextContents();
    assert.equal(new Set(hits).size, 250, 'each once');
    assert.equal(hits.at(-1).trim(), 'pebble 2026-11-01 no 1.');
    assert.deepEqual(page.errors, []);
    const bad = await page.evaluate(async () => (await fetch(`/api/log/search?q=pebble&from=${encodeURIComponent('../x/y/1')}`)).status);
    assert.equal(bad, 400);
  } finally {
    await ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Logs page on a phone: day drop-down, no sideways scrolling', async () => {
  const { ctx, page } = await open(375, 740, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    await waitForLog(page, 'printer', 'needle-42');
    await page.goto(`${BASE}/logs?s=printer`);
    await page.waitForSelector('#text .mark');
    assert.equal(await page.isVisible('#days'), false);
    assert.equal(await page.isVisible('#dayselect'), true);
    const doc = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, vw: window.innerWidth }));
    assert.ok(doc.w <= doc.vw + 1, `no sideways page scroll (${doc.w} > ${doc.vw})`);
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('log API: login required, names and dates checked, nothing outside the log folder', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    const get = (url, credentials = 'same-origin') => page.evaluate(async ([u, c]) => (await fetch(u, { credentials: c })).status, [url, credentials]);
    assert.equal(await get('/api/logs', 'omit'), 401);
    assert.equal(await get('/api/log?s=printer&date=screen', 'omit'), 401);
    assert.equal(await get('/api/log/search?q=needle', 'omit'), 401);
    assert.equal(await get('/api/log?s=printer&date=screen'), 200);
    assert.equal(await get('/api/log?s=../printer&date=screen'), 400);
    assert.equal(await get('/api/log?s=printer&date=../../config'), 400);
    assert.equal(await get('/api/log?s=printer&date=2001-01-01'), 404);
    assert.equal(await get('/api/log?s=nosuch&date=screen'), 404);
    assert.equal(await get('/api/log/search?q=x'), 400, 'too short');
    assert.equal(await get(`/api/log/search?q=${'x'.repeat(201)}`), 400, 'too long');
    assert.equal(await get('/api/log/search?q=needle&s=../x'), 400);
    const logs = await page.evaluate(async () => (await fetch('/api/logs')).json());
    assert.ok(logs.sessions.some((x) => x.name === 'printer' && x.days.length === 1));
    const anon = await browser.newContext();
    const p2 = await anon.newPage();
    await p2.goto(`${BASE}/logs`);
    assert.equal(new URL(p2.url()).pathname, '/login', 'the logs page needs a login');
    await anon.close();
    const mode = (f) => fs.statSync(f).mode & 0o777;
    assert.equal(mode(path.join(stateDir, 'logs', 'printer')), 0o700);
    for (const f of fs.readdirSync(path.join(stateDir, 'logs', 'printer'))) assert.equal(mode(path.join(stateDir, 'logs', 'printer', f)), 0o600, f);
  } finally { await ctx.close(); }
});

// ---- status overview, "Needs you", Replies

test('Overview: a card per session, the agent waiting for an answer in "Needs you", the badge on every page', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await page.waitForSelector('#needs:not([hidden])', { timeout: 15000 });
    assert.equal((await page.textContent('#needs b')).trim(), '1', 'badge on the live page');
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('.card.s-question');
    const names = await page.$$eval('.card .cname', (els) => els.map((e) => e.textContent));
    for (const n of ['left', 'right', 'third', 'printer', 'agent']) assert.ok(names.includes(n), `card for ${n}`);
    const agent = page.locator('.card', { has: page.locator('.cname', { hasText: /^agent$/ }) });
    assert.equal((await agent.locator('.chip').textContent()).trim(), 'Waiting for your answer');
    assert.doesNotMatch(await agent.textContent(), /publish them to the wiki/, 'the question itself is shown once, in Needs you');
    assert.match(await agent.textContent(), /Last prompt\s*Prepare the release notes/);
    assert.match(await agent.textContent(), /9\.9\.9/, 'Claude Code version from its status file');
    assert.equal(await page.locator('.card.s-other, .card.s-no-claude, .card.s-idle, .card.s-unknown').count() >= 4, true, 'the test programs are not Claude');
    assert.equal(await page.locator('#inbox .inbox-item').count(), 1);
    assert.match(await page.textContent('#inbox'), /agent[\s\S]*Waiting for your answer[\s\S]*Should I publish them to the wiki\?/);
    assert.equal(await page.getAttribute('header nav.pages a[href="/overview"]', 'aria-current'), 'page');
    assert.match(await page.title(), /^\(1\) /, 'the count in the tab title');

    // Open → opens the live page with that session's panel active and its message box focused
    await page.waitForSelector('#inbox .inbox-item textarea'); // or here, in a box of its own
    await page.click('#inbox .inbox-item a.btn');
    await page.waitForURL(`${BASE}/`);
    await page.waitForSelector('.panel[data-name="agent"].active');
    assert.match(await page.textContent('#keybar .ktarget'), /agent/);
    assert.equal(await page.evaluate(() => document.activeElement?.closest('.panel')?.dataset.name), 'agent', 'message box focused');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Replies: the prompt and the answer, copied from the transcript, searchable', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await page.goto(`${BASE}/logs?kind=replies&s=agent`);
    await page.waitForSelector('#text .mark');
    assert.equal(await page.isChecked('input[name="kind"][value="replies"]'), true);
    const t = await page.textContent('#text');
    assert.match(t, /you\s*Prepare the release notes/);
    assert.match(t, /agent\s*The release notes are drafted in NOTES\.md\.\s*Should I publish them to the wiki\?/);
    assert.match(await page.textContent('#info'), /kept forever/);
    await page.fill('#q', 'wiki');
    await page.click('#find button[type="submit"]');
    await page.waitForSelector('#text .hit');
    assert.match(await page.textContent('#text .hit'), /Should I publish them to the wiki\?/);
    assert.match(page.url(), /kind=replies/);
    // switch to the screen log: the same session's terminal output
    await page.click('.seg label:has(input[value="logs"])');
    await page.waitForFunction(() => !/kind=replies/.test(location.search));
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Overview on a phone: one column, nothing wider than the screen', async () => {
  const { ctx, page } = await open(375, 740, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('.card.s-question');
    const r = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, vw: window.innerWidth,
      lefts: [...new Set([...document.querySelectorAll('.card')].map((c) => Math.round(c.getBoundingClientRect().left)))] }));
    assert.ok(r.w <= r.vw + 1, `no sideways scroll (${r.w} > ${r.vw})`);
    assert.equal(r.lefts.length, 1, 'cards in one column');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Allowance and task lists: how to switch it on, then the numbers, in the strip too; an opened list stays open', async () => {
  const dir = path.join(stateDir, 'usage');
  const tasks = path.join(claudeHome, 'tasks', AGENT_ID);
  const { ctx, page } = await open(1280, 800);
  try {
    await page.goto(`${BASE}/overview`);
    await page.waitForFunction(() => /setup-claude\.js --usage/.test(document.getElementById('allowance-body').textContent));
    assert.equal(await page.locator('.card details.tasks').count(), 0);
    fs.mkdirSync(dir, { recursive: true });
    const sec = Math.floor(Date.now() / 1000);
    fs.writeFileSync(path.join(dir, `${AGENT_ID}.json`), JSON.stringify({ v: 1, api: 1, at: Date.now(), five_hour: { used: 23.4, resetsAt: sec + 2 * 3600 }, seven_day: { used: 86, resetsAt: sec + 3.5 * 86400 }, context: { used: 5, size: 200000 } }));
    fs.mkdirSync(tasks, { recursive: true });
    [['Collect the changes', 'completed'], ['Write the notes', 'in_progress', 'Writing the notes'], ['<b>Check</b> the links', 'pending']].forEach(([subject, status, activeForm], i) =>
      fs.writeFileSync(path.join(tasks, `${i + 1}.json`), JSON.stringify({ id: String(i + 1), subject, status, activeForm })));
    await page.waitForFunction(() => document.querySelectorAll('#allowance-body progress').length === 2, null, { timeout: 15000 });
    const text = await page.textContent('#allowance-body');
    assert.match(text, /5 hours23% used, 77% left/);
    assert.match(text, /\(in 2 h\)/);
    assert.match(text, /Week⚠ 86% used, 14% left/);
    assert.match(text, /in 3 days 12 h\)\. 50% of the week is over/);
    assert.equal(await page.locator('.allow.lvl-warn').count(), 1);
    const card = cardOf(page, 'agent');
    await card.locator('details.tasks').waitFor({ timeout: 10000 });
    assert.equal(await card.locator('details.tasks summary').textContent(), 'Tasks: 1 of 3 done');
    assert.match(await card.textContent(), /Current task\s*Writing the notes/);
    await card.locator('details.tasks summary').click();
    await page.waitForTimeout(3500); // a refresh
    assert.equal(await card.locator('details.tasks li').last().isVisible(), true, 'still open');
    assert.match(await card.locator('details.tasks li').last().textContent(), /to do: <b>Check<\/b> the links/);
    await page.goto(`${BASE}/history`);
    await page.waitForSelector('#health:not([hidden])');
    assert.match(await page.textContent('#health'), /Claude 5 h 23%/);
    assert.equal((await page.locator('#health .hi.lvl-warn').allTextContents()).includes('Claude week 86%'), true);
    assert.deepEqual(page.errors, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tasks, { recursive: true, force: true });
    await ctx.close();
  }
});

test('Summary: from the Overview, who needs you, the last reply drawn safely, other periods, on a phone', async () => {
  for (const [w, h, o] of [[1280, 800, {}], [375, 740, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]]) {
    const { ctx, page } = await open(w, h, o);
    try {
      await page.goto(`${BASE}/overview`);
      await page.waitForSelector('.card.s-question');
      await page.click('.sumlink a');
      await page.waitForURL(`${BASE}/summary`);
      await page.waitForSelector('#sm-body .lead');
      for (let i = 0; i < 40; i++) { // the commits are read a few seconds after the start
        const s = await (await page.request.get(`${BASE}/api/summary?period=day`)).json();
        if (s.agents.find((a) => a.name === 'agent')?.commitCount) break;
        await page.waitForTimeout(500);
      }
      await page.click('#periods [data-period="day"]');
      await page.waitForSelector('#sm-body .card.s-question');
      assert.match(await page.textContent('.lead'), /1 agent needs you: agent\./);
      assert.match(await page.textContent('.lead'), /Server: Sessions 2\/3/);
      const card = page.locator('#sm-body .card', { has: page.locator('.cname', { hasText: /^agent$/ }) });
      assert.match(await card.textContent(), /now: Waiting for your answer/);
      assert.match(await card.locator('.sfacts').textContent(), /1 message from you · 2 replies/);
      assert.match(await card.locator('.commits').textContent(), /Status update/);
      if (!(await card.locator('.lastreply').getAttribute('open') !== null)) await card.locator('.lastreply summary').click();
      assert.match(await card.locator('.lastreply .md').textContent(), /Should I publish them to the wiki\?/);
      const r = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
      assert.ok(r[0] <= r[1] + 1, `${w}: no sideways scroll (${r})`);
      assert.equal(new URL(page.url()).search, '?period=day');
      await page.reload();
      await page.waitForSelector('#sm-body .card');
      assert.equal(await page.getAttribute('#periods [data-period="day"]', 'aria-pressed'), 'true');
      await page.click('#periods [data-period="yesterday"]');
      await page.waitForFunction(() => /yesterday/.test(location.search) && !/now \(/.test(document.getElementById('sm-when').textContent));
      assert.equal(await page.locator('#sm-body .lead .lvl-bad').count(), 0, 'nothing about now');
      assert.deepEqual(page.errors, []);
    } finally { await ctx.close(); }
  }
  const anon = await browser.newContext();
  try {
    const p = await anon.newPage();
    assert.equal((await p.request.get(`${BASE}/api/summary`)).status(), 401);
    await p.goto(`${BASE}/summary?period=week`);
    assert.equal(new URL(p.url()).pathname, '/login');
  } finally { await anon.close(); }
});

test('status API needs a login; the overview page redirects to it', async () => {
  const anon = await browser.newContext();
  try {
    const p = await anon.newPage();
    const r = await p.request.get(`${BASE}/api/status`);
    assert.equal(r.status(), 401);
    await p.goto(`${BASE}/overview`);
    assert.equal(new URL(p.url()).pathname, '/login');
  } finally { await anon.close(); }
});

test('Ctrl menu "Quit Claude": asks once, naming the session, then sends Ctrl+C twice in one go', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await page.goto(`${BASE}/?focus=quitme`); // a shell, not the test program: open it as the target
    await page.waitForSelector('.panel[data-name="quitme"].active');
    const asked = [];
    page.on('dialog', (d) => { asked.push(d.message()); d.accept(); });
    await page.click('#ctrl-open');
    await page.click('#sheet button[data-key="C-c C-c"]');
    await page.waitForTimeout(400);
    assert.equal(asked.length, 1, 'one confirmation');
    assert.match(asked[0], /^Quit Claude Code in "quitme"\? Whatever it is doing stops\./);
    const log = fs.readFileSync(path.join(stateDir, 'actions.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(log.some((e) => e.action === 'key' && e.session === 'quitme' && e.key === 'C-c C-c'));
    // cancelling sends nothing
    page.removeAllListeners('dialog');
    page.on('dialog', (d) => d.dismiss());
    const before = fs.readFileSync(path.join(stateDir, 'actions.log'), 'utf8');
    await page.click('#ctrl-open');
    await page.click('#sheet button[data-key="C-c C-c"]');
    await page.waitForTimeout(300);
    assert.equal(fs.readFileSync(path.join(stateDir, 'actions.log'), 'utf8'), before, 'cancel: nothing sent');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

// ---- settings and notifications

test('Settings: wrong values are explained and nothing is saved; ntfy set up, a test notification, then a real one', async () => {
  const { ctx, page } = await open(1280, 900);
  try {
    await page.goto(`${BASE}/settings#notifications`);
    await page.waitForSelector('#f-notify-server');
    assert.match(await page.textContent('#groups'), /Notifications[\s\S]*Quiet hours[\s\S]*Logs and replies[\s\S]*Dashboard/);
    // the per-agent table lists the sessions
    const rows = await page.$$eval('table.matrix tbody tr td:first-child', (tds) => tds.map((t) => t.textContent));
    for (const n of ['agent', 'left', 'printer']) assert.ok(rows.includes(n), `matrix row ${n}`);

    // a wrong address and topic: errors next to the fields, nothing saved
    await page.fill('#f-notify-server', 'ntfy.local');
    await page.fill('#f-notify-topic', 'my topic');
    await page.click('#save');
    await page.waitForFunction(() => /Not saved/.test(document.getElementById('saved').textContent));
    assert.match(await page.textContent('.t-url:has(#f-notify-server) .err'), /Not an address/);
    assert.match(await page.textContent('.t-text:has(#f-notify-topic) .err'), /letters, digits/);
    assert.equal(fs.existsSync(path.join(tmp, 'settings.json')), false, 'nothing written');

    // the test button explains what is missing
    await page.click('#test');
    await page.waitForFunction(() => /Not sent/.test(document.getElementById('testres').textContent));
    assert.match(await page.textContent('#testres'), /Set the ntfy server and topic first/);

    // correct values, a token, no delay, details on
    await page.fill('#f-notify-server', ntfyUrl);
    await page.fill('#f-notify-topic', 'agents');
    await page.fill('#f-notify-token', 'tk_browser_secret');
    await page.fill('#f-notify-link', 'https://dash.example:8443');
    await page.fill('#f-notify-delaySec', '0');
    await page.check('#f-notify-enabled');
    await page.check('#f-notify-details');
    // and switch "finished" off for printer in the per-agent table
    await page.uncheck('table.matrix tr:has(td:text-is("printer")) input[title^="Finished"]');
    await page.click('#save');
    await page.waitForFunction(() => /^Saved/.test(document.getElementById('saved').textContent));
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'settings.json'), 'utf8'));
    assert.deepEqual([saved['notify.server'], saved['notify.topic'], saved['notify.delaySec'], saved['notify.enabled']], [ntfyUrl, 'agents', 0, true]);
    assert.deepEqual(saved['notify.sessions'], { printer: { finished: false } });
    assert.equal(fs.statSync(path.join(tmp, 'settings.json')).mode & 0o777, 0o600);
    assert.equal(await page.inputValue('#f-notify-token'), '', 'the token is not shown again');
    assert.match(await page.getAttribute('#f-notify-token', 'placeholder'), /^set/);
    assert.equal(await page.isVisible('.field:has(#f-notify-server) .linkbtn'), true, '"Back to default" on changed settings');
    const actions = fs.readFileSync(path.join(stateDir, 'actions.log'), 'utf8');
    assert.match(actions, /"action":"settings"/);
    assert.doesNotMatch(actions, /tk_browser_secret/, 'setting values are not logged');

    // test notification
    await page.click('#test');
    await page.waitForFunction(() => /^Sent/.test(document.getElementById('testres').textContent));
    const t = pushed.at(-1);
    assert.deepEqual([t.url, t.method, t.headers.title, t.headers.authorization, t.headers.click], ['/agents', 'POST', 'coord-dash test', 'Bearer tk_browser_secret', 'https://dash.example:8443/overview']);
    await page.waitForSelector('#history .h-sent');

    // a real one: the fake agent gets a new prompt (working), then asks something
    const n0 = pushed.length;
    const t0 = new Date().toISOString();
    fs.appendFileSync(agentTranscript, `${JSON.stringify({ type: 'user', timestamp: t0, uuid: 'u9', message: { role: 'user', content: 'Also check the links' } })}\n`);
    await page.waitForTimeout(2500); // the monitor sees "working"
    fs.appendFileSync(agentTranscript, `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), uuid: 'a9', message: { role: 'assistant', content: [{ type: 'text', text: 'Two links are broken.\n\nShould I fix them?' }], stop_reason: 'end_turn' } })}\n`);
    for (let i = 0; i < 40 && pushed.length === n0; i++) await page.waitForTimeout(250);
    const q = pushed.at(-1);
    assert.equal(pushed.length, n0 + 1, 'one notification');
    assert.deepEqual([q.headers.title, q.headers.priority, q.headers.click, q.body], ['agent is waiting for your answer', '4', 'https://dash.example:8443/overview?focus=agent', 'Should I fix them?']);

    // back to defaults: notifications off again for the other tests
    await page.goto(`${BASE}/settings#notifications`);
    await page.waitForSelector('#f-notify-enabled');
    await page.uncheck('#f-notify-enabled');
    await page.click('#save');
    await page.waitForFunction(() => /^Saved/.test(document.getElementById('saved').textContent));
    // the 400/403/502 answers this test causes on purpose show up as console notes; nothing else may
    assert.deepEqual(page.errors.filter((e) => !/status of (400|403|502)/.test(e)), []);
  } finally { await ctx.close(); }
});

test('Settings on a phone: readable, nothing wider than the screen; the API needs a login and the same-origin header', async () => {
  const { ctx, page } = await open(375, 740, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    await page.goto(`${BASE}/settings#notifications`);
    await page.waitForSelector('#f-notify-server');
    const r = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, vw: window.innerWidth }));
    assert.ok(r.w <= r.vw + 1, `no sideways scroll (${r.w} > ${r.vw})`);
    const post = (headers) => page.evaluate(async (h) => (await fetch('/api/settings', { method: 'POST', headers: h, body: JSON.stringify({ changes: { 'quiet.enabled': true } }) })).status, headers);
    assert.equal(await post({ 'Content-Type': 'application/json' }), 403, 'no X-Coord-Dash header → 403');
    const anon = await browser.newContext();
    const p2 = await anon.newPage();
    assert.equal((await p2.request.get(`${BASE}/api/settings`)).status(), 401);
    await p2.goto(`${BASE}/settings`);
    assert.equal(new URL(p2.url()).pathname, '/login');
    await anon.close();
    assert.equal(await page.isVisible('#logout'), false, 'no Log out in the phone header…');
    await page.evaluate(() => { location.hash = 'security'; });
    await page.click('#logout2'); // …it is on the Settings page
    await page.waitForURL(`${BASE}/login`);
    // the 400/403/502 answers this test causes on purpose show up as console notes; nothing else may
    assert.deepEqual(page.errors.filter((e) => !/status of (400|403|502)/.test(e)), []);
  } finally { await ctx.close(); }
});

// ---- files

test('Files: tree without secrets, pinned notes, Markdown drawn safely, links between notes, images', async () => {
  const { ctx, page } = await open(1280, 900);
  const dialogs = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
  try {
    await page.goto(`${BASE}/files?root=agent`);
    await page.waitForSelector('#tree .trow');
    const names = await page.$$eval('#tree > ul > li > .trow', (b) => b.map((x) => x.dataset.path));
    for (const n of ['README.md', 'STATUS.md', 'docs', 'src', 'img', 'evil.svg']) assert.ok(names.includes(n), n);
    for (const n of ['.env', 'private-link', 'passwd-link']) assert.ok(!names.includes(n), `${n} hidden`);
    assert.match(await page.textContent('#tree'), /4 items not shown \(protected\)/, '.env, .git and two links out');
    const pins = await page.$$eval('#pins .trow', (b) => b.map((x) => x.title));
    assert.deepEqual(pins, ['STATUS.md', 'docs/reports/r1.md']);

    await page.click('#tree .trow[data-path="README.md"]');
    await page.waitForSelector('#fbody .md h1');
    const md = page.locator('#fbody .md');
    assert.equal(await md.locator('h1').textContent(), 'Release notes project');
    assert.equal(await md.locator('table th').first().textContent(), 'Step');
    assert.equal(await md.locator('li.task input[type="checkbox"]:checked').count(), 1);
    assert.match(await md.locator('pre.mdcode').textContent(), /const html = "<b>not bold<\/b>";/);
    assert.equal(await md.locator('script, [onerror], [onload]').count(), 0, 'no markup from the file');
    assert.match(await md.textContent(), /<script>alert\("md"\)<\/script>/, 'raw HTML shown as text');
    assert.equal(await md.locator('a[href^="javascript"], a[href^="//"]').count(), 0, 'bad links are not links');
    assert.equal(await md.locator('.badlink').count(), 2);
    await page.waitForFunction(() => document.querySelector('#fbody .md img')?.naturalWidth === 1, null, { timeout: 5000 });
    assert.match(await page.textContent('#finfo'), /changed/);

    // a link to another note opens it inside the Files page, at its heading
    await md.locator('a', { hasText: 'guide' }).click();
    await page.waitForSelector('#fbody .md h2#install');
    assert.match(page.url(), /path=docs%2Fguide\.md/);
    assert.equal(await page.locator('#tree .trow.current').getAttribute('data-path'), 'docs/guide.md', 'shown in the tree');
    // source view
    await page.click('#srctoggle');
    await page.waitForSelector('#fbody .codeview');
    assert.equal(await page.textContent('#fbody .codeview .ln:nth-child(3) .l'), '## Install');
    await page.click('#srctoggle');
    assert.deepEqual(dialogs, [], 'nothing in the files ran');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Files: search names and contents, open a hit at its line; images, binary files, downloads', async () => {
  const { ctx, page } = await open(1280, 900);
  try {
    await page.goto(`${BASE}/files?root=agent`);
    await page.waitForSelector('#tree .trow');
    await page.click('.seg label:has(input[value="content"])');
    await page.fill('#fq', 'NEEDLE');
    await page.click('#fbar button[type="submit"]');
    await page.waitForSelector('#fbody .hit');
    assert.match(await page.textContent('#fbody .hit'), /src\/app\.js:81\s*const needle = 'found me';/);
    await page.click('#fbody .hit');
    await page.waitForSelector('#fbody .ln.hit');
    assert.equal(await page.textContent('#fbody .ln.hit .n'), '81');
    assert.equal(await page.isVisible('#fbody .ln.hit'), true);

    await page.click('.seg label:has(input[value="name"])');
    await page.fill('#fq', 'secret');
    await page.click('#fbar button[type="submit"]');
    await page.waitForFunction(() => /No hits/.test(document.getElementById('fbody').textContent));

    await page.goto(`${BASE}/files?root=agent&path=img/pic.png`);
    await page.waitForFunction(() => document.querySelector('#fbody img.preview')?.naturalWidth === 1);
    await page.goto(`${BASE}/files?root=agent&path=data/blob.dat`);
    await page.waitForFunction(() => /isn't text/.test(document.getElementById('fbody').textContent));
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#dl')]);
    assert.equal(dl.suggestedFilename(), 'blob.dat');
    const log = fs.readFileSync(path.join(stateDir, 'actions.log'), 'utf8');
    assert.match(log, /"action":"download","root":"agent","path":"data\/blob.dat"/);
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Files API: no way out of the project, no secrets, no hard-denied folders or names; served files cannot run', async () => {
  const { ctx, page } = await open(1280, 800);
  const dialogs = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
  try {
    const status = (p) => page.evaluate(async (u) => (await fetch(u)).status, p);
    const q = (what, rel) => `/api/files/${what}?root=agent&path=${encodeURIComponent(rel)}`;
    for (const rel of ['..', '../..', 'docs/../../x', '..%2f..', 'a\\..\\b']) assert.equal(await status(q('read', rel)), rel.includes('%') ? 404 : 400, rel);
    assert.equal(await status(`/api/files/read?root=agent&path=%2e%2e%2f%2e%2e%2fetc%2fpasswd`), 400, 'encoded ..');
    for (const rel of ['.env', 'private-link', 'private-link/db.txt', 'passwd-link', 'notes/Secret-Notes.md', 'notes/secret-notes.md', '/etc/passwd', '.git/config'])
      for (const what of ['read', 'raw', 'list']) assert.equal(await status(q(what, rel)), 404, `${what} ${rel}`);
    assert.equal(await status('/api/files/read?root=../x&path=README.md'), 400, 'bad project name');
    assert.equal(await status('/api/files/read?root=nosuch&path=README.md'), 404);
    // what the browser gets for files that try to be web pages
    const head = (rel, dl) => page.evaluate(async (u) => { const r = await fetch(u); return { ct: r.headers.get('content-type'), cd: r.headers.get('content-disposition'), csp: r.headers.get('content-security-policy') }; }, `${q('raw', rel)}${dl ? '&download=1' : ''}`);
    const html = await head('evil.html');
    assert.equal(html.ct, 'application/octet-stream');
    assert.match(html.cd, /^attachment/);
    assert.match(html.csp, /sandbox/);
    const svg = await head('evil.svg');
    assert.equal(svg.ct, 'image/svg+xml');
    assert.match(svg.csp, /default-src 'none'.*sandbox/);
    await page.goto(`${BASE}${q('raw', 'evil.svg')}`); // opened directly: its scripts must not run
    await page.waitForTimeout(500);
    assert.deepEqual(dialogs, []);
    const anon = await browser.newContext();
    assert.equal((await (await anon.newPage()).request.get(`${BASE}${q('read', 'README.md')}`)).status(), 401);
    await anon.close();
  } finally { await ctx.close(); }
});

test('Pinned notes above the agent\'s screen; Files page and settings on a phone', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await page.goto(`${BASE}/?focus=agent`);
    await page.waitForSelector('.panel[data-name="agent"] .pins:not([hidden]) a');
    const links = await page.$$eval('.panel[data-name="agent"] .pins a', (a) => a.map((x) => [x.textContent, x.getAttribute('href')]));
    assert.deepEqual(links, [['📁 Files', '/files?root=agent'], ['STATUS.md', '/files?root=agent&path=STATUS.md'], ['r1.md', '/files?root=agent&path=docs%2Freports%2Fr1.md']]);
    // Settings: a project folder can't be the home folder
    await page.goto(`${BASE}/settings#files`);
    await page.waitForSelector('table.matrix.wide input[title="Project folder per agent: agent"]');
    await page.fill('table.matrix.wide input[title="Project folder per agent: agent"]', os.homedir());
    await page.click('#save');
    await page.waitForFunction(() => /Not saved/.test(document.getElementById('saved').textContent));
    assert.match(await page.textContent('.t-pathmap .err'), /home folder/);
  } finally { await ctx.close(); }
  const phone = await open(375, 740, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const p = phone.page;
    await p.goto(`${BASE}/files?root=agent&path=README.md`);
    await p.waitForSelector('#fbody .md h1');
    const r = await p.evaluate(() => ({ w: document.documentElement.scrollWidth, vw: window.innerWidth }));
    assert.ok(r.w <= r.vw + 1, `no sideways scroll (${r.w} > ${r.vw})`);
    assert.equal(await p.isVisible('#sidebox > summary'), true, 'the file list folds away on a phone');
    assert.deepEqual(p.errors, []);
  } finally { await phone.ctx.close(); }
});

// ---- changes (git)

test('Changes: branch, uncommitted changes without secrets, diffs, commits, since I last looked', async () => {
  const { ctx, page } = await open(1280, 900);
  try {
    await page.goto(`${BASE}/changes?root=agent`);
    await page.waitForSelector('#now-body strong');
    assert.equal(await page.textContent('#now-body strong'), 'main');
    const now = await page.textContent('#now-body');
    assert.match(now, /src\/app\.js\s*modified/);
    assert.doesNotMatch(now, /\.env/);
    assert.match(now, /protected file not listed/);
    assert.match(now, /not connected to a remote branch/);
    assert.deepEqual(await page.$$eval('#log-body .commit .subj', (e) => e.map((x) => x.textContent)), ['Status update', 'Start the release notes']);

    await page.click('#now-body button:text-is("Show the changes")');
    await page.waitForSelector('#diff-body details.dfile');
    assert.match(page.url(), /view=working/);
    assert.match(await page.textContent('#diff-body details.dfile summary'), /src\/app\.js\s*\+1 −1/);
    assert.equal(await page.textContent('#diff-body .da'), '+// line three, changed');
    assert.equal(await page.textContent('#diff-body .dd'), '-// line 3');
    assert.doesNotMatch(await page.textContent('#diff-body'), /changed-secret/);

    await page.click('#log-body .commit:last-child');
    await page.waitForFunction(() => /First draft of everything/.test(document.getElementById('diff-body').textContent));
    const files = await page.$$eval('#diff-body details.dfile summary strong', (e) => e.map((x) => x.textContent).sort());
    assert.deepEqual(files, ['README.md', 'STATUS.md', 'docs/guide.md', 'docs/reports/r1.md', 'src/app.js']);
    assert.match(await page.textContent('#diff-body'), /1 protected file not shown/);

    // since I last looked: both commits are new; after "Mark as seen" nothing is
    assert.match(await page.textContent('#since-body .counts'), /^2 new commits · 5 files changed in them/);
    assert.match(await page.textContent('#since-what'), /last 24 hours/);
    await page.click('#markseen');
    await page.waitForFunction(() => /^0 new commits · 0 files/.test(document.querySelector('#since-body .counts')?.textContent || ''));
    assert.match(await page.textContent('#since-what'), /when you last pressed "Mark as seen"/);
    await page.reload();
    await page.waitForSelector('#since-body .counts');
    assert.match(await page.textContent('#since-body .counts'), /^0 new commits/, 'remembered on the server');
    assert.match(fs.readFileSync(path.join(stateDir, 'actions.log'), 'utf8'), /"action":"mark-seen","root":"agent"/);

    // the overview links here
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('.card a[href="/changes?root=agent"]');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Changes API: login, valid project and commit ids only; a project without git says so', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    const st = (u) => page.evaluate(async (x) => (await fetch(x)).status, u);
    assert.equal(await st('/api/changes/commit?root=agent&sha=--output%3D%2Ftmp%2Fx'), 400);
    assert.equal(await st('/api/changes/commit?root=agent&sha=HEAD'), 400);
    assert.equal(await st('/api/changes/commit?root=agent&sha=0123456789abcdef'), 404);
    assert.equal(await st('/api/changes/summary?root=../x'), 400);
    const post = (headers) => page.evaluate(async (h) => (await fetch('/api/changes/seen', { method: 'POST', headers: h, body: JSON.stringify({ root: 'agent' }) })).status, headers);
    assert.equal(await post({ 'Content-Type': 'application/json' }), 403, 'no X-Coord-Dash → 403');
    const anon = await browser.newContext();
    assert.equal((await (await anon.newPage()).request.get(`${BASE}/api/changes/summary?root=agent`)).status(), 401);
    await anon.close();
  } finally { await ctx.close(); }
});

// ---- history

test('History: the agent\'s day (messages, commits, screens), filters, search across days', async () => {
  const { ctx, page } = await open(1280, 900);
  try {
    await page.goto(`${BASE}/history?s=agent`);
    await page.waitForSelector('#timeline details.ev');
    // commits are imported a few seconds after the start
    for (let i = 0; i < 30 && !(await page.locator('#timeline .k-commit').count()); i++) { await page.waitForTimeout(1000); await page.click('#today'); }
    const titles = await page.$$eval('#timeline details.ev:not([hidden]) .evtitle', (e) => e.map((x) => x.textContent));
    for (const t of ['Prepare the release notes', 'The release notes are drafted in NOTES.md.', 'Start the release notes', 'Status update']) assert.ok(titles.includes(t), `${t} in ${JSON.stringify(titles)}`);
    assert.match(await page.textContent('#hsum'), /\d+ prompts? · \d+ repl(y|ies) · .*2 commits/);
    // details open on click: a reply's full text; a commit links to the Changes page
    const reply = page.locator('#timeline .k-reply', { hasText: 'The release notes are drafted' });
    await reply.locator('summary').click();
    assert.match(await reply.locator('.evbody pre').textContent(), /Should I publish them to the wiki\?/);
    const commit = page.locator('#timeline .k-commit', { hasText: 'Status update' });
    await commit.locator('summary').click();
    assert.match(await commit.locator('.evbody a').getAttribute('href'), /^\/changes\?root=agent&sha=[0-9a-f]{40}$/);
    // filters: messages off hides them; screens are off at first
    await page.uncheck('#filters label:has-text("Messages") input');
    assert.equal(await page.locator('#timeline .k-reply:not([hidden])').count(), 0);
    assert.equal(await page.locator('#timeline .k-screen:not([hidden])').count(), 0);
    await page.check('#filters label:has-text("Screens") input');
    const shot = page.locator('#timeline .k-screen:not([hidden])').first();
    await shot.locator('summary').click();
    await page.waitForSelector('#timeline .k-screen .evbody pre.screenshot');
    await page.check('#filters label:has-text("Messages") input');
    await page.uncheck('#filters label:has-text("Screens") input');
    // search across days, then a hit opens its day
    await page.fill('#hq', 'publish wiki');
    await page.click('#hbar button[type="submit"]');
    await page.waitForSelector('#timeline details.ev');
    assert.match(await page.textContent('#hsum'), /hits? for “publish wiki”/);
    await page.click('#timeline details.ev summary');
    await page.waitForSelector('#timeline details.ev.focus[open]');
    assert.match(await page.textContent('#timeline details.ev.focus'), /publish them to the wiki/);
    assert.match(await page.textContent('#hinfo'), /events and \d+ screens since/);
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('History API: login, names and dates checked; on a phone nothing is wider than the screen', async () => {
  const { ctx, page } = await open(375, 740, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const st = (u) => page.evaluate(async (x) => (await fetch(x)).status, u);
    assert.equal(await st('/api/history/day?date=yesterday'), 400);
    assert.equal(await st('/api/history/day?date=2026-12-08&s=../x'), 400);
    assert.equal(await st('/api/history/search?q=x'), 400);
    assert.equal(await st('/api/history/snapshot?id=abc'), 404);
    const anon = await browser.newContext();
    assert.equal((await (await anon.newPage()).request.get(`${BASE}/api/history/days`)).status(), 401);
    await anon.close();
    await page.goto(`${BASE}/history?s=agent`);
    await page.waitForSelector('#timeline details.ev');
    const r = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, vw: window.innerWidth }));
    assert.ok(r.w <= r.vw + 1, `no sideways scroll (${r.w} > ${r.vw})`);
    assert.deepEqual(page.errors.filter((e) => !/status of (400|404)/.test(e)), [], 'only the error answers this test asks for');
  } finally { await ctx.close(); }
});

// ---- server health

test('Ask: choose a model, ask, the answer with links to its entries; nothing in it can run or load; Stop; on a phone', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    llm.state.models = [{ name: 'small:4b', size: 3e9, digest: 'd1' }, { name: 'experts:30b', size: 20e9, digest: 'd2' }];
    llm.state.experts = { 'experts:30b': 8 };
    llm.state.llama = [{ id: '/models/Big-Experts-Q4-00001-of-00002.gguf', status: { value: 'sleeping' } }, { id: 'other', status: { value: 'unloaded' } }];
    llm.state.plan = { words: ['notes'], from: '', to: '', agent: '' };
    llm.state.answer = () => ['The notes are **drafted** [1] [77], on [2026-12-07].\n\n<img src=x onerror="document.title=1">', ' ![p](https://example.com/p.png) [click](https://example.com/?q=1)'];
    const outside = [];
    page.on('request', (r) => { if (!r.url().startsWith(BASE) && !r.url().startsWith('data:')) outside.push(r.url()); });
    await page.goto(`${BASE}/overview`);
    await page.click('.sumlink a[href="/ask"]');
    await page.waitForSelector('#setup .model');
    assert.equal(await page.isVisible('#qform'), false, 'a model first');
    assert.deepEqual(await page.$$eval('#setup .model b', (e) => e.map((x) => x.textContent)), ['Big-Experts-Q4', 'other', 'small:4b']);
    assert.match(await page.textContent('#setup'), /Big-Experts-Q4 llama\.cpp · loaded there now.*choose the model they use/);
    assert.match(await page.textContent('#setup'), /Not offered from Ollama: experts:30b/);
    await page.click('#setup .model >> nth=0');
    await page.waitForSelector('#qform:not([hidden])');
    assert.match(await page.textContent('#ask-model'), /Big-Experts-Q4 \(llama\.cpp\)/);
    await page.fill('#q', 'Are the release notes ready?');
    await page.press('#q', 'Enter');
    await page.waitForSelector('.qa .sources');
    const answer = page.locator('.qa .answer');
    assert.match(await answer.textContent(), /The notes are drafted 1 , on \[2026-12-07\]\./, 'a number without an entry is left out');
    assert.equal(await answer.locator('img').count(), 0);
    assert.deepEqual(await answer.locator('a').evaluateAll((l) => l.map((a) => a.className)), ['cite'], 'the only link is the entry');
    assert.match(await page.title(), /ask/);
    assert.deepEqual(outside, []);
    assert.ok(llm.state.asked.every((a) => a.llama));
    // the entry opens in the History; Back shows the answer again
    await page.click('.qa .cite');
    await page.waitForSelector('#timeline .ev.focus[open]');
    await page.goBack();
    await page.waitForSelector('.qa .sources');
    // opened details of an older answer stay open while the next one is written; Stop ends it
    await page.click('.qa .more summary');
    assert.match(await page.textContent('.qa .more'), /words: release, notes, ready/);
    llm.state.answer = () => Array(300).fill('word ');
    llm.state.delay = 30;
    await page.fill('#q', 'Tell me a long story about the notes');
    await page.click('#go');
    await page.waitForFunction(() => /word word/.test(document.querySelector('.qa .answer').textContent));
    assert.equal(await page.locator('.qa').nth(1).locator('.more').getAttribute('open'), '');
    assert.equal(await page.textContent('#go'), 'Stop');
    await page.click('#go');
    await page.waitForFunction(() => /Stopped\./.test(document.querySelector('.qa').textContent));
    assert.equal(await page.textContent('#go'), 'Ask');
    // what is still open: lines of agents that the answer does not mention are listed
    llm.state.delay = 0;
    const before = llm.state.plan;
    const say = llm.state.answer;
    llm.state.plan = { words: [], from: '', to: '', open: true, agent: '' };
    llm.state.answer = () => ['Nothing I know of.'];
    await page.fill('#q', 'What is still open?');
    await page.click('#go');
    await page.waitForFunction(() => /Nothing I know of/.test(document.querySelector('.qa').textContent) && document.querySelector('#go').textContent === 'Ask');
    const left = page.locator('.qa >> nth=0').locator('.sources');
    assert.match(await left.locator('h3').textContent(), /perhaps still open/);
    assert.match(await left.locator('li a').first().getAttribute('href'), /^\/history\?.*ev=e\d+/);
    Object.assign(llm.state, { plan: before, answer: say });
    // trouble is told in words
    llm.state.llama = [];
    await page.fill('#q', 'And now?');
    await page.click('#go');
    await page.waitForSelector('.qa .err');
    assert.match(await page.textContent('.qa .err'), /doesn’t offer Big-Experts-Q4/);
    assert.deepEqual(page.errors, []);
  } finally {
    Object.assign(llm.state, { delay: 0, answer: () => ['Fine [1].'], llama: [{ id: '/models/Big-Experts-Q4-00001-of-00002.gguf' }] });
    await ctx.close();
  }
  const phone = await open(375, 740, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const p = phone.page;
    await p.goto(`${BASE}/history`);
    await p.click('#toask');
    await p.waitForSelector('#ideas button');
    await p.click('#ideas button >> nth=0');
    await p.waitForSelector('.qa .sources');
    const r = await p.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    assert.ok(r[0] <= r[1] + 1, `no sideways scroll (${r})`);
    assert.deepEqual(p.errors, []);
  } finally { await phone.ctx.close(); }
});

test('Health: a strip on every page, details on the overview; red for a missing session and after lowering a limit', async () => {
  const { ctx, page } = await open(1280, 900);
  try {
    for (const p of ['/', '/overview', '/summary', '/ask', '/history', '/changes', '/files', '/logs', '/settings']) {
      await page.goto(`${BASE}${p}`);
      await page.waitForSelector('#health:not([hidden]) .hi', { timeout: 10000 });
    }
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('#server-body .htable tr');
    const strip = await page.textContent('#health');
    assert.match(strip, /Sessions 2\/3/, 'not-running is expected but missing');
    assert.match(strip, /Disk \d+%/);
    assert.match(strip, /Memory \d+%/);
    assert.match(strip, /backup-test \?/, 'no systemd in the test container: shown grey');
    assert.equal(await page.getAttribute('#health', 'class'), 'lvl-bad');
    assert.equal(await page.locator('#health .hi').first().textContent(), 'Sessions 2/3', 'problems first');
    assert.match(await page.textContent('#server-body'), /missing: not-running/);
    assert.match(await page.textContent('#server-body'), /systemd is not available here/);
    assert.equal(await page.locator('#server-body tr.lvl-bad').count(), 1);
    // a disk limit of 1 % makes the disk red too (the strip refreshes every 30 s; reload instead)
    await page.goto(`${BASE}/settings#health`);
    await page.waitForSelector('#f-health-diskBadPct');
    await page.fill('#f-health-diskWarnPct', '1');
    await page.fill('#f-health-diskBadPct', '1');
    await page.click('#save');
    await page.waitForFunction(() => /^Saved/.test(document.getElementById('saved').textContent));
    await page.waitForTimeout(2500);
    await page.goto(`${BASE}/overview`);
    await page.waitForFunction(() => document.querySelector('#health .hi.lvl-bad')?.textContent.startsWith('Disk') || [...document.querySelectorAll('#health .hi.lvl-bad')].some((x) => x.textContent.startsWith('Disk')));
    // back to the defaults for the other tests
    await page.goto(`${BASE}/settings#health`);
    await page.waitForSelector('#f-health-diskBadPct');
    await page.fill('#f-health-diskWarnPct', '80');
    await page.fill('#f-health-diskBadPct', '90');
    await page.click('#save');
    await page.waitForFunction(() => /^Saved/.test(document.getElementById('saved').textContent));
    const anon = await browser.newContext();
    assert.equal((await (await anon.newPage()).request.get(`${BASE}/api/health`)).status(), 401);
    await anon.close();
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

// ---- safer controls

const actionsLog = () => fs.readFileSync(path.join(stateDir, 'actions.log'), 'utf8');

test('Confirmations: Esc, mode, Stop, Rewind, Stop subagents and Quit ask first, also from Recent; cancelling sends nothing', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await page.goto(`${BASE}/?focus=quitme`);
    await page.waitForSelector('.panel[data-name="quitme"].active');
    const asked = [];
    let answer = false;
    page.on('dialog', (d) => { asked.push(d.message()); answer ? d.accept() : d.dismiss(); });
    const before = actionsLog();
    for (const k of ['Escape', 'BTab', 'C-c']) await page.click(`#keybar button[data-key="${k}"]`);
    for (const k of ['Escape Escape', 'C-x C-k C-x C-k', 'C-c C-c']) { await page.click('#ctrl-open'); await page.click(`#sheet .items:not(#recent) button[data-key="${k}"]`); }
    await page.waitForTimeout(300);
    assert.equal(asked.length, 6, 'each one asked');
    assert.match(asked[0], /^Send Esc to "quitme"\?$/);
    assert.equal(actionsLog(), before, 'nothing sent when cancelled');
    // a risky key from Recent asks as well
    answer = true;
    await page.click('#ctrl-open');
    const sent = page.waitForResponse((r) => r.url().endsWith('/api/key')); // only then is it in Recent
    await page.click('#sheet .items:not(#recent) button[data-key="Escape Escape"]');
    await sent;
    answer = false;
    await page.click('#ctrl-open');
    await page.click('#sheet #recent button[data-key="Escape Escape"]');
    await page.waitForTimeout(300);
    assert.equal(asked.length, 8);
    assert.equal(actionsLog().split('\n').filter((l) => l.includes('"key":"Escape Escape"')).length, 1, 'only the confirmed one went out');
  } finally { await ctx.close(); }
});

test('Read-only mode: the switch, everything greyed out, the server refuses input; one agent always read-only', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await page.waitForSelector('#ro');
    assert.equal(await page.textContent('#ro'), '🔓 Input on');
    await page.click('#ro');
    await page.waitForFunction(() => document.body.classList.contains('readonly'));
    assert.equal(await page.textContent('#ro'), '🔒 Read-only');
    assert.equal(await page.isDisabled('.panel[data-name="left"] form textarea'), true);
    assert.equal(await page.isDisabled('.panel[data-name="left"] .later'), true);
    assert.equal(await page.isDisabled('.panel[data-name="left"] .fit'), true);
    assert.equal(await page.isDisabled('#keybar button[data-key="Enter"]'), true);
    const post = (u, b) => page.evaluate(async ([x, body]) => {
      const r = await fetch(x, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify(body) });
      return [r.status, (await r.json()).error];
    }, [u, b]);
    for (const [u, b] of [['/api/send', { s: 'left', text: 'x', enter: false }], ['/api/key', { s: 'left', key: 'Enter' }], ['/api/resize', { s: 'left', cols: 80, rows: 24 }], ['/api/queue', { s: 'left', text: 'later' }]]) {
      const [st, err] = await post(u, b);
      assert.equal(st, 423, u);
      assert.match(err, /Read-only mode is on/);
    }
    assert.match(actionsLog(), /"action":"read-only-on"/);
    assert.match(actionsLog(), /"action":"blocked","session":"left","what":"send"/);
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('.card .chip:text-is("🔒 read-only")');
    // switch off; one agent always read-only via Settings
    await page.goto(`${BASE}/`);
    await page.waitForFunction(() => document.body.classList.contains('readonly'));
    await page.click('#ro');
    await page.waitForFunction(() => !document.body.classList.contains('readonly'));
    await page.goto(`${BASE}/settings#controls`);
    await page.waitForSelector('#f-controls-readOnlySessions');
    await page.fill('#f-controls-readOnlySessions', 'right');
    await page.click('#save');
    await page.waitForFunction(() => /^Saved/.test(document.getElementById('saved').textContent));
    assert.match(await page.textContent('#actions'), /turned read-only mode off/, 'recent actions on the Settings page');
    await page.goto(`${BASE}/`);
    await page.waitForSelector('.panel[data-name="right"].locked');
    assert.equal(await page.isDisabled('.panel[data-name="left"] form textarea'), false);
    assert.equal((await post('/api/send', { s: 'right', text: 'x', enter: false }))[0], 423);
    assert.match((await post('/api/send', { s: 'right', text: 'x', enter: false }))[1], /right is read-only/);
    await page.goto(`${BASE}/settings#controls`);
    await page.waitForSelector('#f-controls-readOnlySessions');
    await page.fill('#f-controls-readOnlySessions', '');
    await page.click('#save');
    await page.waitForFunction(() => /^Saved/.test(document.getElementById('saved').textContent));
    assert.deepEqual(page.errors.filter((e) => !/status of 423/.test(e)), []);
  } finally { await ctx.close(); }
});

// A pretend Claude Code that really asks (test/fixtures/input-agent.cjs), only for one test: the
// others count who needs you.
async function asker(name, fn) {
  const log = path.join(tmp, `${name}.log`);
  const read = () => { try { return fs.readFileSync(log, 'utf8'); } catch { return ''; } };
  const dir = path.join(tmp, `dir-${name}`);
  fs.mkdirSync(dir);
  tmux('new-session', '-d', '-s', name, '-x', '100', '-y', '30', '-c', dir,
    `'${process.execPath}' '${path.join(ROOT, 'test', 'fixtures', 'input-agent.cjs')}' '${claudeHome}' ${crypto.randomUUID()} std '${log}'`);
  const until = async (re) => { for (let i = 0; i < 100; i++) { if (re.test(read())) return; await new Promise((r) => setTimeout(r, 100)); } assert.fail(`${name}: ${re} not in ${read()}`); };
  const ask = async () => {
    const n = (read().match(/DIALOG/g) || []).length;
    tmux('send-keys', '-t', `=${name}:`, '-l', '--', 'dialog please');
    tmux('send-keys', '-t', `=${name}:`, 'Enter');
    await until(new RegExp(`(DIALOG[\\s\\S]*){${n + 1}}`));
  };
  try { await until(/START/); await fn({ read, until, ask }); } finally { tmux('kill-session', '-t', `=${name}`); }
}

test('Needs you: the whole question with a button per choice; the lasting one asks first; a notification leads there', async () => {
  const { ctx, page } = await open(375, 700, { hasTouch: true, isMobile: true });
  const asked = [];
  let ok = false;
  page.on('dialog', (d) => { asked.push(d.message()); if (ok) d.accept(); else d.dismiss(); });
  try {
    await asker('asker', async ({ read, until, ask }) => {
      await ask();
      await page.goto(`${BASE}/overview?focus=asker`);
      const item = page.locator('.inbox-item[data-key="asker"]');
      await item.locator('button.answer').first().waitFor({ timeout: 15000 });
      assert.match(await item.locator('pre').textContent(), /Bash command[\s\S]*rm -rf \/srv\/data[\s\S]*Do you want to proceed\?/);
      assert.deepEqual(await item.locator('button.answer').allTextContents(), ['1. Yes', '2. Yes, allow all', '3. No, and tell Claude what to do differently (esc)']);
      const small = await item.locator('button.answer').evaluateAll((bs) => bs.filter((b) => b.getBoundingClientRect().height < 44).length);
      assert.equal(small, 0, 'easy to hit');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'not wider than the phone');
      await page.waitForTimeout(1200); // the list has just appeared
      await item.locator('button.answer').nth(1).click();
      assert.match(asked[0], /allow all[\s\S]*more than this one step/);
      await page.waitForTimeout(500);
      assert.doesNotMatch(read(), /APPROVED|REFUSED/, 'cancelled: nothing sent');
      await item.locator('button.answer').nth(2).click();
      await until(/REFUSED/);
      await item.waitFor({ state: 'detached', timeout: 10000 });
      assert.doesNotMatch(read(), /APPROVED/);
      // read-only mode: no buttons at all
      await ask();
      await item.locator('button.answer').first().waitFor({ timeout: 15000 });
      await page.evaluate(() => fetch('/api/controls/readonly', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: '{"on":true}' }));
      await item.locator('text=Read-only').waitFor();
      assert.equal(await item.locator('button.answer').count(), 0);
      await page.evaluate(() => fetch('/api/controls/readonly', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: '{"on":false}' }));
      await item.locator('button.answer').first().waitFor();
      await page.waitForTimeout(1200);
      await item.locator('button.answer').first().click();
      await until(/APPROVED/);
    });
    await page.locator('.inbox-item[data-key="asker"]').waitFor({ state: 'detached', timeout: 10000 });
    await page.goto(`${BASE}/overview?focus=asker`);
    await page.waitForSelector('#inbox-note:not([hidden])');
    assert.match(await page.textContent('#inbox-note'), /asker is not waiting for you any more/);
    assert.deepEqual(page.errors.filter((e) => !/40[49]|423/.test(e)), []);
  } finally { await ctx.close(); }
});

test('Chat with an agent: its conversation, a message, a question answered there, send when idle, on a phone', async () => {
  const { ctx, page } = await open(1300, 800);
  try {
    await page.goto(`${BASE}/chat?agent=agent`);
    await page.locator('.msg.theirs .md', { hasText: 'Should I publish them to the wiki?' }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator('.msg.mine .mtext').first().textContent(), 'Prepare the release notes');
    await asker('chatter', async ({ read, until, ask }) => {
      await page.locator('#ch-list a', { hasText: 'chatter' }).click({ timeout: 15000 });
      await page.waitForFunction(() => !document.getElementById('ch-text').disabled);
      await page.fill('#ch-text', 'hello from the chat');
      await page.press('#ch-text', 'Enter');
      await until(/hello from the chat/);
      assert.equal((read().match(/hello from the chat/g) || []).length, 1, 'sent once');
      assert.equal(await page.inputValue('#ch-text'), '');
      await page.waitForTimeout(1300); // it "works" for a second
      await ask();
      const b = page.locator('.ch-ask button.answer');
      await b.first().waitFor({ timeout: 15000 });
      assert.match(await page.locator('.ch-ask pre').textContent(), /rm -rf \/srv\/data[\s\S]*Do you want to proceed\?/);
      assert.equal(await page.isDisabled('#ch-text'), true, 'a message would answer the question');
      await page.waitForTimeout(1000);
      await b.nth(1).click(); // the lasting one asks first
      await page.locator('#ch-dlg').getByRole('button', { name: 'Back' }).click();
      assert.ok(!/APPROVED/.test(read()), 'nothing sent yet');
      await b.first().click();
      await until(/APPROVED/);
      await page.locator('.ch-ask').waitFor({ state: 'detached', timeout: 15000 });
      await page.setViewportSize({ width: 375, height: 700 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    });
  } finally { await ctx.close(); }
});

test('Needs you: a tap right after the list changed sends nothing', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    const card = (name, id) => ({ name, state: 'permission', label: 'Needs permission', reason: 'screen: permission dialog', since: 1, needsYou: true,
      answers: { kind: 'permission', complete: true, id, text: `run ${name}?`, options: [{ n: 1, label: 'Yes', direct: true, lasting: false }] } });
    let cards = [card('two', 'b'.repeat(24))];
    const posts = [];
    await page.route('**/api/status', (r) => r.fulfill({ json: { now: Date.now(), timeZone: 'UTC', running: true, cards, needsYou: cards, controls: { readOnly: false, readOnlySessions: [] } } }));
    await page.route('**/api/answer', (r) => { posts.push(r.request().postDataJSON()); r.fulfill({ json: { ok: true } }); });
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('.inbox-item[data-key="two"]');
    cards = [card('one', 'a'.repeat(24)), ...cards];
    await page.waitForSelector('.inbox-item[data-key="one"]');
    await page.evaluate(() => document.querySelector('.inbox-item button.answer').click());
    assert.match(await page.textContent('.inbox-item[data-key="one"]'), /changed just as you tapped/);
    assert.equal(posts.length, 0);
    await page.waitForTimeout(1000);
    await page.click('.inbox-item[data-key="one"] button.answer');
    await page.waitForFunction(() => /Answered: 1\. Yes/.test(document.querySelector('.inbox-item[data-key="one"]').textContent));
    assert.deepEqual(posts, [{ s: 'one', id: 'a'.repeat(24), n: 1 }]);
    assert.ok(await page.isDisabled('.inbox-item[data-key="one"] button.answer'), 'not twice');
    // an answer that failed adds a line, and the buttons below move: no tap counts just then
    await page.unroute('**/api/answer');
    await page.route('**/api/answer', (r) => { posts.push(r.request().postDataJSON()); r.fulfill({ status: 409, json: { error: 'asking something else now' } }); });
    cards = [card('one', 'd'.repeat(24)), card('two', 'b'.repeat(24))];
    await page.waitForSelector('.inbox-item[data-key="one"] button[data-id^="ddd"]');
    await page.waitForTimeout(1000);
    await page.click('.inbox-item[data-key="one"] button.answer');
    await page.waitForSelector('.inbox-item[data-key="one"] .err');
    await page.evaluate(() => document.querySelector('.inbox-item[data-key="two"] button.answer').click());
    assert.match(await page.textContent('.inbox-item[data-key="two"]'), /changed just as you tapped/);
    assert.deepEqual(posts.map((p) => p.s), ['one', 'one']);
    // part of the question missing: no buttons
    cards = [{ ...card('two', 'c'.repeat(24)) }];
    Object.assign(cards[0].answers, { complete: false, problem: 'Its beginning is not on the agent’s screen.' });
    await page.waitForFunction(() => /No buttons for this question: Its beginning/.test(document.querySelector('.inbox-item[data-key="two"]')?.textContent || ''));
    assert.equal(await page.locator('button.answer').count(), 0);
  } finally { await ctx.close(); }
});

test('Needs you: a written answer survives the refresh and the agent going on; sending clears it', async () => {
  const { ctx, page } = await open(1280, 800);
  const posts = [];
  try {
    await page.route('**/api/send', (r) => { posts.push(r.request().postDataJSON()); r.fulfill({ json: { ok: true } }); });
    await page.goto(`${BASE}/overview`);
    const ta = page.locator('.inbox-item[data-key="agent"] textarea');
    await ta.waitFor({ timeout: 15000 });
    await ta.click();
    await page.keyboard.type('Yes, publish');
    await page.keyboard.press('Home');
    await page.waitForTimeout(3500);
    await page.keyboard.type('>> ');
    assert.equal(await ta.inputValue(), '>> Yes, publish', 'the cursor stayed where it was');
    // the agent goes on by itself: the box stays
    await page.route('**/api/status', async (r) => {
      const j = await (await r.fetch()).json();
      for (const c of j.cards) if (c.name === 'agent') Object.assign(c, { needsYou: false, state: 'working', label: 'Working', canWrite: false, question: null });
      await r.fulfill({ json: { ...j, needsYou: [] } });
    });
    await page.waitForFunction(() => /Working/.test(document.querySelector('.inbox-item[data-key="agent"] .chip')?.textContent || ''));
    assert.equal(await ta.inputValue(), '>> Yes, publish');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA', 'still typing in the same box');
    await page.click('.inbox-item[data-key="agent"] .reply-form button');
    await page.waitForSelector('.inbox-item[data-key="agent"]', { state: 'detached', timeout: 10000 });
    assert.deepEqual(posts, [{ s: 'agent', text: '>> Yes, publish', enter: true }]);
  } finally { await ctx.close(); }
});

test('a photo: made smaller, saved outside the project, its path put into the message, nothing sent by itself', async () => {
  const { ctx, page } = await open(375, 700, { hasTouch: true, isMobile: true });
  const sends = [];
  page.on('request', (r) => { if (/\/api\/(send|key)$/.test(r.url())) sends.push(r.url()); });
  const alerts = [];
  page.on('dialog', (d) => { alerts.push(d.message()); d.accept(); });
  try {
    await page.goto(`${BASE}/?focus=agent`);
    await page.waitForSelector('.panel[data-name="agent"].active');
    const big = Buffer.from(await page.evaluate(() => {
      const c = Object.assign(document.createElement('canvas'), { width: 3000, height: 1500 });
      c.getContext('2d').fillRect(0, 0, 3000, 1500);
      return c.toDataURL('image/png').split(',')[1];
    }), 'base64');
    const ta = page.locator('.panel[data-name="agent"] form textarea');
    await ta.fill('What is wrong here?');
    await page.setInputFiles('.panel[data-name="agent"] .photo-file', { name: '../../x.png', mimeType: 'image/png', buffer: big });
    await page.waitForFunction(() => /Photo: /.test(document.querySelector('.panel[data-name="agent"] form textarea').value));
    const [, file] = (await ta.inputValue()).match(/^What is wrong here\?\nPhoto: (\S+)\n$/);
    assert.ok(file.startsWith(path.join(stateDir, 'photos', 'agent') + path.sep) && file.endsWith('.jpg'), file);
    const data = fs.readFileSync(file);
    assert.equal(data.readUInt16BE(0), 0xffd8);
    const px = await page.evaluate(async (b64) => { const b = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${b64}`)).blob().catch(() => null)).catch(() => null); return b && [b.width, b.height]; }, data.toString('base64')).catch(() => null);
    if (px) assert.deepEqual(px, [2000, 1000]);
    assert.deepEqual(sends, []);
    await page.setInputFiles('.panel[data-name="agent"] .photo-file', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await page.waitForTimeout(800);
    assert.match(alerts[0], /cannot open that picture/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await ta.fill('');
  } finally { await ctx.close(); }
});

test('Send when idle: queued while the agent works or asks, typed in once it is idle; change and cancel', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await page.goto(`${BASE}/?focus=agent`);
    await page.waitForSelector('.panel[data-name="agent"].active');
    const panel = '.panel[data-name="agent"]';
    // the agent asks something (not idle): queue two messages, change one, cancel one
    fs.appendFileSync(agentTranscript, `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), uuid: 'q1', message: { role: 'user', content: 'Check the dates' } })}\n`);
    fs.appendFileSync(agentTranscript, `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), uuid: 'q2', message: { role: 'assistant', content: [{ type: 'text', text: 'Should I also check the times?' }], stop_reason: 'end_turn' } })}\n`);
    await page.fill(`${panel} form textarea`, 'please-queued-hello');
    await page.click(`${panel} .later`);
    await page.waitForSelector(`${panel} details.queued:not([hidden])`);
    assert.equal(await page.inputValue(`${panel} form textarea`), '', 'box cleared');
    await page.fill(`${panel} form textarea`, 'second one');
    await page.click(`${panel} .later`);
    await page.waitForFunction((p) => /2 messages waiting until agent is idle/.test(document.querySelector(`${p} details.queued summary`).textContent), panel);
    await page.click(`${panel} details.queued summary`);
    page.once('dialog', (d) => d.accept('please-queued-changed'));
    await page.click(`${panel} details.queued li:first-child button:text-is("Change")`);
    page.once('dialog', (d) => d.accept());
    await page.click(`${panel} details.queued li:nth-child(2) button:text-is("Cancel")`);
    await page.waitForFunction((p) => /1 message waiting/.test(document.querySelector(`${p} details.queued summary`).textContent), panel);
    await page.waitForTimeout(4000);
    assert.doesNotMatch(tmux('capture-pane', '-p', '-t', '=agent:'), /please-queued/, 'not sent while the agent asks something');
    // the agent finishes without a question: idle → after 3 s the message is typed in
    fs.appendFileSync(agentTranscript, `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), uuid: 'q3', message: { role: 'assistant', content: [{ type: 'text', text: 'Checked all dates. Done.' }], stop_reason: 'end_turn' } })}\n`);
    for (let i = 0; i < 40 && !/please-queued-changed/.test(tmux('capture-pane', '-p', '-t', '=agent:')); i++) await page.waitForTimeout(500);
    assert.match(tmux('capture-pane', '-p', '-t', '=agent:'), /please-queued-changed/, 'typed into the agent');
    assert.doesNotMatch(tmux('capture-pane', '-p', '-t', '=agent:'), /second one/, 'the cancelled one is not');
    await page.waitForFunction((p) => document.querySelector(`${p} details.queued`).hidden, panel, { timeout: 10000 });
    const log = actionsLog();
    assert.match(log, /"action":"queue-add","session":"agent","chars":19/);
    assert.match(log, /"action":"queue-sent","session":"agent","chars":21/);
    assert.doesNotMatch(log, /please-queued/, 'message text is never logged');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('a too-short panel shows the agent\'s screen down to its last line with text, not empty rows', async () => {
  const { ctx, page } = await open(375, 560, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    tmux('send-keys', '-t', '=quitme:', 'C-l');
    await page.goto(`${BASE}/?focus=quitme`);
    await page.waitForSelector('.panel[data-name="quitme"].active');
    await page.evaluate(() => document.activeElement.blur()); // with the message box in use, everything else makes room
    // shrink until the screen area is smaller than the terminal but still there
    let r;
    for (const h of [520, 500, 480, 460]) {
      await page.setViewportSize({ width: 375, height: h });
      await page.waitForTimeout(600);
      r = await page.evaluate(() => {
      const p = document.querySelector('.panel[data-name="quitme"]');
      const s = p.querySelector('.screen').getBoundingClientRect();
      const rows = [...p.querySelectorAll('.xterm-rows > div')];
      const lastText = rows.map((d, i) => [i, d.textContent.trim()]).filter(([, t]) => t).pop();
      const rr = rows[lastText[0]].getBoundingClientRect();
      return { tall: p.querySelector('.screen').classList.contains('tall'), rowsTotal: rows.length, last: lastText[0], text: lastText[1], top: rr.top, bottom: rr.bottom, sTop: s.top, sBottom: s.bottom };
      });
      if (r.tall && r.sBottom - r.sTop > 20) break;
    }
    assert.equal(r.tall, true, 'test setup: the panel is too short for the terminal');
    assert.ok(r.last < r.rowsTotal - 3, `test setup: text only near the top (${r.last} of ${r.rowsTotal})`);
    assert.ok(r.top >= r.sTop - 0.5 && r.bottom <= r.sBottom + 0.5, `the last line with text ("${r.text}") is visible (${r.top}..${r.bottom} in ${r.sTop}..${r.sBottom})`);
  } finally { await ctx.close(); }
});

test('phone with the keyboard open: the agent\'s screen, the message box and Send are all visible', async () => {
  const { ctx, page } = await open(390, 760, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    await page.goto(`${BASE}/?focus=quitme`);
    await page.waitForSelector('.panel[data-name="quitme"].active');
    await page.locator('.panel[data-name="quitme"] form textarea').focus();
    for (const h of [520, 420, 380]) {
      await page.setViewportSize({ width: 390, height: h });
      await page.waitForTimeout(500);
      const r = await page.evaluate(() => {
        const p = document.querySelector('.panel[data-name="quitme"]');
        const box = (e) => { const b = e.getBoundingClientRect(); return [Math.round(b.top), Math.round(b.bottom)]; };
        return { screen: box(p.querySelector('.screen')), send: box(p.querySelector('form [type=submit]')), keys: box(document.getElementById('keybar')), h: innerHeight };
      });
      assert.ok(r.screen[1] - r.screen[0] >= 100, `${h}: the screen is ${r.screen[1] - r.screen[0]} px high`);
      assert.ok(r.send[0] >= r.screen[1] && r.send[1] <= r.keys[0] + 1, `${h}: Send is visible above the keys ${JSON.stringify(r)}`);
      assert.ok(r.keys[1] <= r.h + 1, `${h}: the keys are visible`);
    }
    await page.evaluate(() => document.activeElement.blur());
    await page.setViewportSize({ width: 390, height: 760 });
    await page.waitForTimeout(500);
    assert.equal(await page.locator('body > header').isVisible(), true, 'back to normal afterwards');
  } finally { await ctx.close(); }
});

test('Send: a double Enter sends once, with a question on the screen it asks first, an empty box sends nothing', async () => {
  const { ctx, page } = await open(1280, 800);
  const posts = [];
  const asked = [];
  let answer = false;
  page.on('dialog', (d) => { asked.push(d.message()); answer ? d.accept() : d.dismiss(); });
  try {
    await page.goto(`${BASE}/?focus=quitme`);
    await page.waitForSelector('.panel[data-name="quitme"].active');
    let reply = () => ({ status: 200, body: '{"ok":true}' });
    await page.route('**/api/send', async (r) => {
      posts.push(r.request().postDataJSON());
      await new Promise((res) => setTimeout(res, 400));
      await r.fulfill({ contentType: 'application/json', ...reply() });
    });
    const ta = page.locator('.panel[data-name="quitme"] form textarea');
    await ta.press('Enter');
    assert.equal(posts.length, 0, 'empty: nothing');
    await ta.fill('restart the worker');
    await ta.press('Enter');
    await ta.press('Enter');
    await page.keyboard.type(' and more');
    await page.waitForTimeout(700);
    assert.equal(posts.length, 1, 'once');
    assert.equal(await ta.inputValue(), ' and more', 'what was typed meanwhile stays');
    reply = () => (posts.at(-1).confirm ? { status: 200, body: '{"ok":true}' } : { status: 409, body: JSON.stringify({ error: 'quitme is showing a question right now.', code: 'dialog', question: 'rm -rf /srv/data' }) });
    await ta.fill('no, stop');
    await ta.press('Enter');
    await page.waitForTimeout(700);
    assert.match(asked[0], /showing a question[\s\S]*rm -rf \/srv\/data[\s\S]*anyway/);
    assert.equal(await ta.inputValue(), 'no, stop', 'not sent: the text stays');
    answer = true;
    await ta.press('Enter');
    await page.waitForTimeout(1200);
    assert.deepEqual(posts.at(-1).confirm, ['dialog']);
    assert.equal(await ta.inputValue(), '');
  } finally { await ctx.close(); }
});

test('Overview, Summary, Ask, Settings, History and Changes scroll with the mouse wheel and on a phone', async () => {
  for (const [w, h, opts] of [[1280, 380, {}], [375, 480, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]]) {
    const { ctx, page } = await open(w, h, opts);
    try {
      for (const p of ['/overview', '/summary', '/ask', '/settings', `/history?s=agent&date=${new Date().toLocaleDateString('en-CA', { timeZone: TZ })}`, '/changes?root=agent']) {
        await page.goto(`${BASE}${p}`);
        await page.waitForTimeout(1000);
        // however much the page shows right now: make it longer than the window
        await page.evaluate(() => document.querySelector('main').append(Object.assign(document.createElement('div'), { style: 'height:2000px' })));
        await page.mouse.move(w / 2, h / 2);
        await page.mouse.wheel(0, 400);
        await page.waitForTimeout(400);
        assert.ok(await page.evaluate(() => window.scrollY > 0), `${w}px ${p}: the page scrolls`);
      }
    } finally { await ctx.close(); }
  }
});

test('"Wrong?" on a card keeps what coord-dash saw and the right answer; Cancel keeps nothing; Settings lists it', async () => {
  const { ctx, page } = await open(390, 844, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const dir = path.join(stateDir, 'reports');
  const saved = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  try {
    await page.goto(`${BASE}/overview`);
    const wrong = page.locator('.card', { has: page.locator('.cname', { hasText: /^quitme$/ }) }).locator('.wrong');
    await wrong.click();
    await page.waitForSelector('#wrong[open]');
    assert.match(await page.textContent('#wrong-what'), /says “quitme” is: Claude not running/);
    await page.click('#wrong-save');
    assert.match(await page.textContent('#wrong-err'), /choose one/);
    await page.click('#wrong-cancel');
    await page.waitForFunction(() => !document.getElementById('wrong').open);
    for (let i = 0; i < 20 && saved().length; i++) await page.waitForTimeout(100);
    assert.deepEqual(saved(), [], 'cancelled: nothing kept');
    await wrong.click();
    await page.waitForSelector('#wrong[open]');
    await page.waitForTimeout(3500); // the cards are redrawn meanwhile; the dialog must not mind
    await page.check('#wrong-opts input[value="working"]');
    await page.fill('#wrong-note', 'it was busy');
    await page.click('#wrong-save');
    await page.waitForFunction(() => !document.getElementById('wrong').open);
    const [f] = saved();
    const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.deepEqual([r.session, r.card.state, r.should, r.note, r.pane.command], ['quitme', 'no-claude', 'working', 'it was busy', 'bash']);
    assert.ok(Array.isArray(r.screen));
    assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
    await page.goto(`${BASE}/settings#reports`);
    await page.waitForSelector('#reports .report');
    assert.match(await page.textContent('#reports'), /quitme.*shown as “no-claude”, really “working”/);
    const post = (u, b) => page.evaluate(async ([x, y]) => (await fetch(x, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify(y) })).status, [u, b]);
    assert.equal(await post('/api/reports/delete', { id: '../../config' }), 404, 'ids only');
    page.once('dialog', (d) => d.accept());
    await page.click('#reports button:text-is("Delete")');
    await page.waitForFunction(() => /None\./.test(document.getElementById('reports').textContent));
    assert.deepEqual(saved(), []);
    assert.deepEqual(page.errors.filter((e) => !/status of 404/.test(e)), []);
  } finally { await ctx.close(); }
});

// ---- usability: many panels, phones, lost connection, Back button, drafts
const PHONE = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const cardOf = (page, name) => page.locator('.card', { has: page.locator('.cname', { hasText: new RegExp(`^${name}$`) }) });
// The status with the agent waiting for an answer, whatever the tests before left it doing.
const askingAgent = (page, change = () => {}) => page.route('**/api/status', async (r) => {
  const res = await r.fetch();
  const j = await res.json();
  if (j.cards) {
    if (!j.needsYou.length) j.needsYou = [{ ...j.cards.find((c) => c.name === 'agent'), state: 'question', label: 'Waiting for your answer', needsYou: true }];
    for (const c of j.needsYou) c.question ||= 'Should I?';
    change(j);
  }
  await r.fulfill({ response: res, json: j });
});
const noSideways = async (page, label) => {
  const r = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  assert.ok(r[0] <= r[1] + 1, `${label}: no sideways scroll (${r[0]} > ${r[1]})`);
};
const oneLine = (page, sel) => page.evaluate((s) => {
  const e = document.querySelector(s);
  const g = document.createRange();
  g.selectNodeContents(e);
  return new Set([...g.getClientRects()].map((r) => Math.round(r.top / 8))).size === 1;
}, sel);

test('eight panels share one stream: every request still gets through; opening or closing one leaves the others alone', async () => {
  const extra = ['many1', 'many2'];
  for (const s of extra) tmux('new-session', '-d', '-s', s, 'bash --norc --noprofile');
  const { ctx, page } = await open(1280, 900);
  const live = (n) => page.waitForFunction((k) => document.querySelectorAll('.panel[data-state="live"]').length === k, n, { timeout: 10000 });
  try {
    const streams = [];
    page.on('request', (r) => /\/api\/stream/.test(r.url()) && streams.push(r.url()));
    const names = ['left', 'right', 'third', 'printer', 'quitme', 'agent', ...extra];
    await page.evaluate((n) => localStorage.setItem('coord-dash.panels', JSON.stringify(n)), names);
    await page.reload();
    await live(8);
    assert.equal(streams.filter((u) => !/streams$/.test(u)).length, 1, 'one stream for all panels');
    const ms = await page.evaluate(async () => { const t = performance.now(); for (let i = 0; i < 5; i++) await (await fetch('/api/status')).json(); return performance.now() - t; });
    assert.ok(ms < 3000, `the server still answers (${Math.round(ms)} ms)`);
    // closing and opening a panel: told to the server, the stream stays open
    await page.click('.panel[data-name="many2"] .close');
    await live(7);
    await page.focus('#add'); // asks for the sessions that can be added
    await page.waitForFunction(() => [...document.getElementById('add').options].some((o) => o.value === 'many2'));
    await page.selectOption('#add', 'many2');
    await live(8);
    await page.locator('.panel[data-name="many2"]').scrollIntoViewIfNeeded(); // xterm draws only what is in view
    tmux('send-keys', '-t', 'many2', 'echo still-$((40+2))', 'Enter');
    await page.waitForFunction(() => /still-42/.test(document.querySelector('.panel[data-name="many2"] .xterm-rows').textContent));
    assert.equal(streams.filter((u) => /\?s=/.test(u)).length, 1, 'still the first stream');
    // only valid names, and only for streams of a logged-in browser
    const st = (u, o) => page.evaluate(async ([x, y]) => (await fetch(x, y)).status, [u, o]);
    assert.equal(await st('/api/streams?s=left,../x'), 400);
    const post = (headers) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ id: 'nope', s: ['left'] }) });
    assert.equal(await st('/api/streams', post({})), 403);
    assert.equal(await st('/api/streams', post({ 'X-Coord-Dash': '1' })), 404);
    assert.deepEqual(page.errors.filter((e) => !/status of (400|403|404)/.test(e)), []);
  } finally {
    await ctx.close();
    for (const s of extra) tmux('kill-session', '-t', `=${s}`); // this test's own tmux server
  }
});

test('phone upright: page links all visible, the read-only button on one line, the chosen tab in view', async () => {
  const { ctx, page } = await open(390, 844, PHONE);
  try {
    assert.equal(await oneLine(page, '#ro'), true);
    assert.equal(await page.isVisible('#ro .rolabel'), false);
    assert.ok(await page.$$eval('header nav.pages a', (as) => new Set(as.map((a) => a.offsetTop)).size) <= 2, 'page links on two lines at most');
    assert.equal(await page.getAttribute('#ro', 'aria-label'), 'Input on');
    await page.evaluate(() => localStorage.setItem('coord-dash.panels', JSON.stringify(['left', 'right', 'third', 'printer', 'quitme', 'agent'])));
    await page.goto(`${BASE}/?focus=agent`);
    await page.waitForSelector('.panel[data-name="agent"].active');
    await page.waitForTimeout(500);
    const t = await rectOf(page, '#tabs button[data-name="agent"]');
    assert.ok(t.left >= 0 && t.right <= 391, `tab in view (${t.left}–${t.right})`);
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Live page links are all in view at phone, tablet and laptop widths', async () => {
  for (const [w, h, o] of [[390, 844, PHONE], [844, 390, PHONE], [768, 1024, {}], [1024, 768, {}], [1100, 800, {}], [1200, 800, {}], [1201, 800, {}], [1280, 800, {}]]) {
    const { ctx, page } = await open(w, h, o);
    try {
      await askingAgent(page);
      await page.waitForSelector('#needs:not([hidden])', { timeout: 15000 }); // the widest header
      const bad = await page.evaluate(() => {
        const n = document.querySelector('header nav.pages').getBoundingClientRect();
        return [...document.querySelectorAll('header nav.pages a, header button, header select, #needs')].filter((a) => a.offsetParent).filter((a) => {
          const r = a.getBoundingClientRect();
          return r.left < -1 || r.right > innerWidth + 1 || (a.closest('nav') && (r.left < n.left - 1 || r.right > n.right + 1));
        }).map((a) => a.textContent.trim());
      });
      assert.deepEqual(bad, [], `${w}×${h}: cut off`);
    } finally { await ctx.close(); }
  }
});

test('phone sideways: one panel with tabs, no Fit, room for the terminal; swiping scrolls it', async () => {
  const { ctx, page } = await open(844, 390, PHONE);
  try {
    assert.equal(await page.isVisible('#tabs'), true);
    assert.equal((await panelRects(page)).filter((r) => r.visible).length, 1);
    assert.equal(await page.locator('.fit:visible').count(), 0, 'no Fit');
    const s = await rectOf(page, '.panel.active .screen');
    assert.ok(s.height >= 130, `terminal ${s.height} px high`);
    const k = await rectOf(page, '#keybar');
    assert.ok(k.bottom <= 391, 'keys on screen');
    await page.goto(`${BASE}/?focus=printer`);
    await page.waitForSelector('.panel[data-name="printer"].active[data-state="live"]');
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForTimeout(500);
    const r = await rectOf(page, '.panel.active .screen');
    const cdp = await ctx.newCDPSession(page);
    const x = r.left + 200;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: r.top + 20 }] });
    for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: r.top + 20 + i * 10 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForSelector('.panel.active .live:not([hidden])', { timeout: 3000 });
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('a message not sent yet survives leaving the page, a reload and an expired login; sending clears it', async () => {
  const { ctx, page } = await open(1280, 800);
  const box = '.panel[data-name="left"] form textarea';
  try {
    await page.fill(box, 'half a thought');
    await page.reload();
    await settled(page, 2);
    assert.equal(await page.inputValue(box), 'half a thought');
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('.card');
    await page.goBack();
    await settled(page, 2);
    assert.equal(await page.inputValue(box), 'half a thought');
    await ctx.clearCookies();
    await page.waitForURL(/\/login/, { timeout: 15000 }); // noticed by the page's own refresh
    await page.fill('#pw', PASSWORD);
    await page.click('#login button');
    await settled(page, 2);
    assert.equal(await page.inputValue(box), 'half a thought');
    page.on('dialog', (d) => d.accept()); // the test program is no Claude Code: "send anyway?"
    await page.click('.panel[data-name="left"] form button[type="submit"]');
    await page.waitForFunction((s) => document.querySelector(s).value === '', box);
    await page.reload();
    await settled(page, 2);
    assert.equal(await page.inputValue(box), '');
  } finally { await ctx.close(); }
});

test('a browser that drops the login says why, instead of only showing the login page again', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await ctx.clearCookies();
    await page.goto(`${BASE}/login`);
    await page.route('**/api/login', async (r) => { const a = await r.fetch(); const h = a.headers(); delete h['set-cookie']; await ctx.clearCookies(); await r.fulfill({ response: a, headers: h }); await ctx.clearCookies(); });
    await page.fill('#pw', PASSWORD);
    await page.press('#pw', 'Enter');
    await page.waitForFunction(() => /did not keep the login/.test(document.getElementById('err').textContent));
    assert.equal(new URL(page.url()).pathname, '/login');
  } finally { await ctx.close(); }
});

test('after logging in you land on the page you asked for; other addresses are ignored', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  // first away from the page: its own refresh would notice the missing login and go to /login too
  const logout = async () => { await page.goto('about:blank'); await ctx.clearCookies(); };
  const login = async () => { await page.fill('#pw', PASSWORD); await page.click('#login button'); };
  try {
    await page.goto(`${BASE}/history?s=agent&date=2026-01-02`);
    assert.equal(new URL(page.url()).pathname, '/login');
    await login();
    await page.waitForURL(`${BASE}/history?s=agent&date=2026-01-02`);
    await logout();
    await page.goto(`${BASE}/?focus=right`);
    await login();
    await page.waitForSelector('.panel[data-name="right"].active');
    for (const next of ['https://evil.example/', '//evil.example/', '/\\evil.example/', 'javascript:alert(1)', '/api/logout', '/login']) {
      await logout();
      await page.goto(`${BASE}/login?next=${encodeURIComponent(next)}`);
      await login();
      await page.waitForURL(`${BASE}/`);
    }
  } finally { await ctx.close(); }
});

test('Overview refreshes in place: scroll position, focus and a slow click survive', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await askingAgent(page, (j) => {
      for (const c of j.needsYou) c.question = Array.from({ length: 60 }, (_, i) => `question line ${i}`).join('\n');
      j.now += 60e3 * ((page.n = (page.n || 0) + 1)); // the "for 5 min" texts change every time
    });
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('#inbox pre.detail');
    const wrong = cardOf(page, 'quitme').locator('.wrong');
    await page.evaluate(() => { document.querySelector('#inbox pre.detail').scrollTop = 200; });
    await cardOf(page, 'quitme').locator('.actions a').first().focus();
    const before = await cardOf(page, 'quitme').locator('.row .muted').first().textContent();
    const b = await wrong.boundingBox();
    await page.mouse.move(b.x + 5, b.y + 5);
    await page.waitForTimeout(3500);
    assert.equal(await page.evaluate(() => document.querySelector('#inbox pre.detail').scrollTop), 200, 'scroll kept');
    assert.equal(await page.evaluate(() => document.activeElement.closest('.card')?.dataset.key), 'quitme', 'focus kept');
    assert.notEqual(await cardOf(page, 'quitme').locator('.row .muted').first().textContent(), before, 'and it did refresh');
    await page.mouse.down();
    await page.waitForTimeout(3500);
    await page.mouse.up();
    await page.waitForSelector('#wrong[open]');
    await page.click('#wrong-cancel');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Live: the buttons of a waiting message keep the focus through a refresh, and still work', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await page.fill('.panel[data-name="left"] form textarea', 'later please');
    await page.click('.panel[data-name="left"] .later');
    await page.waitForSelector('.panel[data-name="left"] .queued:not([hidden])');
    await page.click('.panel[data-name="left"] .queued summary');
    const btn = page.locator('.panel[data-name="left"] .queued button', { hasText: 'Change' });
    await btn.focus();
    await page.waitForTimeout(4600);
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Change');
    page.once('dialog', (d) => d.accept('changed text'));
    await btn.click();
    await page.waitForFunction(() => document.querySelector('.queued .qtext')?.textContent === 'changed text');
    page.once('dialog', (d) => d.accept());
    await page.locator('.panel[data-name="left"] .queued button', { hasText: 'Cancel' }).click();
    await page.waitForSelector('.panel[data-name="left"] .queued', { state: 'hidden' });
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Settings: the switch for all agents works for agents without their own choice; unsaved and incomplete settings say so', async () => {
  const { ctx, page } = await open(1280, 900);
  const file = path.join(tmp, 'settings.json');
  const stored = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const box = (name) => `table.matrix tr:has(td:text-is("${name}")) input[title^="Finished"]`;
  const save = async () => { await page.click('#save'); await page.waitForFunction(() => /^Saved/.test(document.getElementById('saved').textContent)); };
  const was = fs.existsSync(file) ? fs.readFileSync(file) : null;
  try {
    await page.goto(`${BASE}/settings#notifications`);
    await page.waitForSelector('#f-notify-events-finished');
    if (!(await page.isChecked('#f-notify-events-finished'))) await page.check('#f-notify-events-finished');
    if (!(await page.isChecked(box('right')))) await page.check(box('right'));
    await page.uncheck('#f-notify-events-finished');
    assert.equal(await page.isChecked(box('left')), false, 'left follows at once');
    await page.check(box('right')); // right's own choice
    await save();
    assert.equal(stored()['notify.events.finished'], false);
    assert.equal(stored()['notify.sessions'].left, undefined, 'nothing stored for left');
    assert.deepEqual(stored()['notify.sessions'].right, { finished: true });
    assert.equal(await page.isChecked(box('left')), false);
    assert.equal(await page.isChecked(box('right')), true);
    await page.uncheck(box('right')); // the same as for all again: follows
    await save();
    assert.equal(stored()['notify.sessions']?.right, undefined);
    // on, but nowhere to send to
    await page.fill('#f-notify-topic', '');
    await page.check('#f-notify-enabled');
    await save();
    assert.match(await page.textContent('#saved'), /no notifications can be sent yet: the ntfy .*topic.* missing/);
    // leaving with unsaved changes asks first
    await page.uncheck('#f-notify-enabled');
    const asked = [];
    page.on('dialog', (d) => { asked.push(d.type()); d.dismiss(); });
    await page.click('header nav.pages a[href="/overview"]');
    await page.waitForTimeout(500);
    assert.deepEqual(asked, ['beforeunload']);
    assert.equal(new URL(page.url()).pathname, '/settings');
    await save();
    await page.click('header nav.pages a[href="/overview"]');
    await page.waitForURL(`${BASE}/overview`);
    assert.deepEqual(asked, ['beforeunload'], 'nothing unsaved: no question');
    assert.deepEqual(page.errors, []);
  } finally {
    // put the settings back through the API for whatever runs after this
    const old = was ? JSON.parse(was) : {};
    await page.evaluate((c) => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify({ changes: c }) }),
      Object.fromEntries(['notify.events.finished', 'notify.sessions', 'notify.topic', 'notify.enabled'].map((k) => [k, old[k] ?? null]))).catch(() => {});
    await ctx.close();
  }
});

test('a link to an agent that has no project or no replies says so instead of showing another one', async () => {
  const { ctx, page } = await open(1280, 800);
  try {
    await page.goto(`${BASE}/changes?root=ghost`);
    await page.waitForFunction(() => /No project folder for “ghost”/.test(document.getElementById('now-body').textContent));
    assert.equal(await page.inputValue('#root'), 'ghost');
    assert.equal(await page.isVisible('#since'), false);
    assert.equal(await page.locator('#log-body .commit:visible').count(), 0);
    await page.goto(`${BASE}/files?root=ghost`);
    await page.waitForFunction(() => /No project folder for “ghost”/.test(document.getElementById('fbody').textContent));
    assert.equal(await page.inputValue('#root'), 'ghost');
    await page.goto(`${BASE}/logs?kind=replies&s=ghost`);
    await page.waitForFunction(() => /No replies yet for ghost/.test(document.getElementById('text').textContent));
    assert.equal(await page.inputValue('#session'), 'ghost');
    await page.selectOption('#session', 'agent'); // the others can still be chosen
    await page.waitForFunction(() => /release notes/.test(document.getElementById('text').textContent));
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('long session names never make History, Logs or Files wider than a phone', async () => {
  const long = 'a-very-long-session-name-that-someone-really-gave-to-an-agent-01';
  const { ctx, page } = await open(390, 844, PHONE);
  try {
    const rename = async (url) => page.route(url, async (r) => {
      const res = await r.fetch();
      const text = (await res.text()).replaceAll('"agent"', `"${long}"`);
      await r.fulfill({ response: res, body: text });
    });
    await rename('**/api/history/day**');
    await rename('**/api/sessions');
    await rename('**/api/logs**');
    await rename('**/api/files/roots');
    await page.goto(`${BASE}/history`);
    await page.waitForSelector('#timeline .ev');
    assert.ok((await page.textContent('#timeline')).includes(long));
    await noSideways(page, 'history');
    await page.goto(`${BASE}/logs?s=${long}`);
    await page.waitForFunction((n) => document.getElementById('session').value === n, long);
    await noSideways(page, 'logs');
    await page.goto(`${BASE}/files?root=${long}`);
    await page.waitForFunction((n) => [...document.getElementById('root').options].some((o) => o.text.includes(n)), long);
    await noSideways(page, 'files');
  } finally { await ctx.close(); }
});

test('lost connection: a bar at the top on every page, handlers say what happened, and it recovers', async () => {
  const { ctx, page } = await open(1280, 800);
  const bar = (state) => page.waitForSelector('#offline', { state, timeout: 15000 });
  try {
    await page.goto(`${BASE}/settings#notifications`);
    await page.waitForSelector('#f-notify-delaySec');
    await page.fill('#f-notify-delaySec', '77');
    await ctx.setOffline(true);
    await page.click('#save');
    await bar('visible');
    assert.match(await page.textContent('#saved'), /^Not saved: Can't reach coord-dash/);
    assert.equal(await page.isEnabled('#save'), true);
    assert.equal(await page.inputValue('#f-notify-delaySec'), '77', 'the change is still there');
    await page.click('#test');
    await page.waitForFunction(() => /^Not sent: Can't reach/.test(document.getElementById('testres').textContent));
    await ctx.setOffline(false);
    await bar('hidden');
    await page.click('#undo');
    // a proxy in front that answers for a stopped coord-dash; the Overview is far down the page
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('.card');
    await page.route('**/api/**', (r) => r.fulfill({ status: 502, contentType: 'text/html', body: 'Bad Gateway' }));
    await bar('visible');
    await page.evaluate(() => window.scrollTo(0, 400));
    const r = await rectOf(page, '#offline');
    assert.ok(r.top >= -0.5 && r.bottom < 60, 'stays at the top');
    // a page opened meanwhile starts by itself once coord-dash is back
    await page.goto(`${BASE}/logs?s=printer`);
    await bar('visible');
    await page.click('#reload');
    await page.waitForFunction(() => /Can't reach coord-dash/.test(document.getElementById('text').textContent));
    await page.unroute('**/api/**');
    await page.waitForFunction(() => /needle-42|after \d/.test(document.getElementById('text').textContent), null, { timeout: 15000 });
    await ctx.clearCookies();
    await page.goto(`${BASE}/login`);
    await ctx.setOffline(true);
    await page.fill('#pw', PASSWORD);
    await page.click('#login button');
    await page.waitForFunction(() => /Can't reach coord-dash/.test(document.getElementById('err').textContent));
  } finally { await ctx.close(); }
});

test('Back goes one step back within Files, History, Logs and Changes', async () => {
  const { ctx, page } = await open(1280, 800);
  const has = (id, re) => page.waitForFunction(([i, r]) => new RegExp(r).test(document.getElementById(i).textContent), [id, re]);
  try {
    await page.goto(`${BASE}/files?root=agent`);
    await page.click('#tree .trow[data-path="STATUS.md"]');
    await has('fbody', 'Almost done');
    await page.click('#tree .trow[data-path="README.md"]');
    await has('fbody', 'Release notes project');
    await page.goBack();
    await has('fbody', 'Almost done');
    await page.goForward();
    await has('fbody', 'Release notes project');

    await page.goto(`${BASE}/history`);
    await page.waitForSelector('#timeline .ev');
    await page.fill('#hq', 'release');
    await page.press('#hq', 'Enter');
    await has('hsum', 'hits? for');
    const hits = await page.locator('#timeline .ev').count();
    await page.click('#timeline .ev summary');
    await page.waitForSelector('#timeline .ev.focus');
    await page.goBack();
    await has('hsum', 'hits? for');
    assert.equal(await page.inputValue('#hq'), 'release');
    assert.equal(await page.locator('#timeline .ev').count(), hits);

    await page.goto(`${BASE}/logs?s=printer`);
    await has('text', 'after 1');
    await page.fill('#q', 'needle-42');
    await page.press('#q', 'Enter');
    await page.click('#text .hit');
    await page.waitForSelector('#hit');
    await page.goBack();
    await page.waitForSelector('#text .hit');
    assert.equal(await page.inputValue('#q'), 'needle-42');

    await page.goto(`${BASE}/changes?root=agent`);
    await page.click('#log-body .commit');
    await has('diff-body', 'Almost done');
    await page.goBack();
    await page.waitForSelector('#diff', { state: 'hidden' });
    assert.equal(new URL(page.url()).pathname, '/changes');
    await page.goForward();
    await has('diff-body', 'Almost done');
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('Changes: a diff opened while the page still loads stays open', async () => {
  const { ctx, page } = await open(1024, 600);
  try {
    let answered;
    const since = new Promise((ok) => { answered = ok; });
    await page.route('**/api/changes/since**', async (r) => { await new Promise((ok) => setTimeout(ok, 1500)); await r.continue(); answered(); });
    await page.goto(`${BASE}/changes?root=agent`);
    await page.click('#now-body button:text-is("Show the changes")');
    await page.waitForSelector('#diff-body details.dfile');
    await since;
    await page.waitForFunction(() => document.querySelector('#since-body .counts'));
    await page.waitForTimeout(200);
    assert.ok(await page.isVisible('#diff-body details.dfile'));
    assert.match(page.url(), /view=working/);
  } finally { await ctx.close(); }
});

test('Changes: an opened commit is in view when loaded, and Close goes back to where you were', async () => {
  const { ctx, page } = await open(1024, 600);
  try {
    await page.route('**/api/changes/commit**', async (r) => { await new Promise((ok) => setTimeout(ok, 400)); await r.continue(); });
    await page.goto(`${BASE}/changes?root=agent`);
    const c = page.locator('#log-body .commit').last();
    await c.scrollIntoViewIfNeeded();
    const y = await page.evaluate(() => scrollY);
    await c.click();
    await page.waitForSelector('#diff-body details.dfile');
    const r = await rectOf(page, '#diff');
    assert.ok(r.top > -5 && r.top < 60, `the commit starts at the top of the window (${r.top})`);
    await page.click('#diffclose');
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - y) < 3);
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});

test('small things: missing session named on a phone, file list folds, empty History explained, same clock on the Overview', async () => {
  const { ctx, page } = await open(390, 844, { ...PHONE, timezoneId: 'America/New_York' });
  try {
    await page.goto(`${BASE}/overview`);
    await page.waitForSelector('#server-body .htable');
    assert.equal(await page.locator('#server-body td.muted', { hasText: 'not-running' }).first().isVisible(), true);
    await noSideways(page, 'overview');
    await page.waitForFunction(() => /Updated/.test(document.getElementById('ovinfo').textContent));
    const [a, b] = await page.evaluate(() => [document.getElementById('server-body').textContent.match(/checked (\d+)/)[1], document.getElementById('ovinfo').textContent.match(/Updated (\d+)/)[1]]);
    assert.ok((Number(b) - Number(a) + 24) % 24 <= 1, `the same time zone (${a} and ${b} h)`);
    await page.goto(`${BASE}/files?root=agent&path=STATUS.md`);
    await page.waitForFunction(() => /Almost done/.test(document.getElementById('fbody').textContent));
    assert.equal(await page.evaluate(() => document.getElementById('sidebox').open), false);
    await page.click('#sidebox summary');
    await page.fill('#fq', 'guide');
    await page.press('#fq', 'Enter');
    await page.waitForSelector('#fbody .hit');
    assert.equal(await page.evaluate(() => document.getElementById('sidebox').open), false);
    await page.goto(`${BASE}/history`);
    await page.waitForSelector('#timeline .ev');
    while (await page.locator('#filters input:checked').count()) await page.locator('#filters input:checked').first().uncheck();
    assert.match(await page.textContent('#hnone'), /Nothing is ticked above/);
    assert.equal(await page.isVisible('#hnone'), true);
    assert.deepEqual(page.errors, []);
  } finally { await ctx.close(); }
});
