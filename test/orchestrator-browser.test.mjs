// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The Orchestrator page in a real browser, on a desktop and on a phone, with simulated agents.
// Run: npm run test:browser   (settings as for test/browser.test.mjs). SHOT_DIR=…: keep pictures.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../server.js';
import { fingerprint, setup, until } from './fixtures/orchestrator/harness.mjs';

const CONFIG_FILE = process.env.BROWSER_CONFIG === 'none' ? null
  : process.env.BROWSER_CONFIG ? new URL(`file://${path.resolve(process.env.BROWSER_CONFIG)}`) : new URL('./browser.config.json', import.meta.url);
const local = CONFIG_FILE && fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) : {};
const CHROME = process.env.CHROME || local.chrome || undefined;
const PHONE = { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const DESKTOP = { viewport: { width: 1280, height: 900 } };
const PASSWORD = 'orchestrator-test-password';

let browser, s, orch, server, base, cookie;
before(async () => {
  const { chromium } = await import(process.env.PW_CORE || local.playwrightCore || 'playwright-core');
  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  // the demo, with one evil file name and texts that must never become HTML
  const demo = fs.readFileSync(new URL('./fixtures/orchestrator/demo.cjs', import.meta.url), 'utf8');
  s = setup({ raw: { host: '127.0.0.1', port: 0, secureCookie: false } });
  fs.writeFileSync(s.scenarioFile, demo.replace('Cents are padded', '<img src=x onerror=window.evil=1> Cents are padded')
    // lines that look like a header, and one that is shown in another order than it runs
    .replace('export function formatAmount', 'let n = 0;\n++ n, globalThis.hiddenLine;\n// \u202e reversed \u3164\u{E0041}\n// long\n${"// filler\\n".repeat(3100)}globalThis.lastLine;\nexport function formatAmount'));
  const salt = crypto.randomBytes(16);
  Object.assign(s.cfg, { passwordHash: `scrypt$${salt.toString('base64')}$${crypto.scryptSync(PASSWORD, salt, 32).toString('base64')}`, cookieSecret: 'y'.repeat(40), tmuxSocket: path.join(s.tmp, 'none.sock'), timeZone: 'UTC' });
  orch = await s.make().open();
  server = createServer(s.cfg, { orchestrator: orch });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify({ password: PASSWORD }) });
  const [name, value] = r.headers.get('set-cookie').split(';')[0].split(/=(.*)/s);
  cookie = { name, value, url: base };
});
after(async () => { await browser?.close(); await orch?.shutdown(); server?.close(); server?.closeAllConnections?.(); });

async function open(url, o) {
  const ctx = await browser.newContext(o);
  await ctx.addCookies([cookie]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(60000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/50\d|409|423|404/.test(m.text())) page.errors.push(m.text()); });
  await page.goto(base + url);
  return page;
}
const shot = async (page, name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, `${name}.png`), fullPage: true }); };
const fits = async (page, what) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${what}: nothing is wider than the screen`);
async function fill(page) {
  await page.fill('#or-goal', 'Amounts below ten cents are shown wrongly: 5 cents must be "0.05 €".');
  await page.fill('#or-criteria', '- 5 → "0.05 €"\n- negative amounts keep their sign');
}

test('desktop: start a run, watch it, look at patch, checks and review, request changes, cancel', async () => {
  fs.writeFileSync(path.join(s.dir, 'new-idea.txt'), 'not committed');
  const source = fingerprint(s.dir);
  const page = await open('/orchestrator', DESKTOP);
  await page.waitForSelector('#or-start:not([disabled])');
  assert.match(await page.innerText('#or-pre'), /copy of commit [0-9a-f]{10}[\s\S]*1 uncommitted change in this project will not be included[\s\S]*Codex.*ready, uses your subscription \(simulated/);
  await fill(page);
  await fits(page, 'form');
  await shot(page, 'desktop-form');
  await page.dblclick('#or-start'); // two clicks, one run
  await page.waitForSelector('.runhead [data-do="accept"]');
  assert.equal(orch.store.runs().length, 1);
  const text = await page.innerText('#or-run');
  assert.match(text, /Waiting for your decision[\s\S]*Codex approves exactly this patch[\s\S]*Repairs\s+1 \(automatic: up to 1\)/);
  assert.match(text, /src\/format\.ts/);
  assert.match(text, /3 of 3 tests/);
  assert.match(text, /Codex: unknown \(not reported\)/);
  assert.match(await page.innerText('#or-run .orlog'), /Codex asks for changes[\s\S]*Repair 1 of 1[\s\S]*approves patch/);
  assert.ok(await page.locator('#or-run .da', { hasText: "test('negative amounts'" }).isVisible());
  await fits(page, 'run');
  await shot(page, 'desktop-run');
  // nothing of the patch is left out or looks different from what it is
  const added = await page.locator('#or-run .da').allTextContents();
  assert.ok(added.includes('+++ n, globalThis.hiddenLine;') && added.includes('+globalThis.lastLine;') && added.includes('+// ‹U+202E› reversed ‹U+3164›‹U+E0041›'));
  // text from an AI stays text
  assert.ok(text.includes('Added the test'));
  assert.equal(await page.evaluate(() => window.evil), undefined);
  assert.equal(await page.locator('#or-run img').count(), 0);
  // an opened part stays open while the page refreshes
  await page.click('#or-run details[data-k^="c-now"] summary');
  await page.waitForTimeout(2500);
  assert.ok(await page.locator('#or-run details[data-k^="c-now"] pre').first().isVisible());
  // changes need a text; Esc changes nothing
  await page.click('[data-do="changes"]');
  await page.click('#or-dlg-ok');
  assert.match(await page.innerText('#or-dlg-err'), /write something/);
  await page.keyboard.press('Escape');
  const id = orch.store.runs()[0].id;
  assert.equal(orch.store.run(id).state, 'awaiting_approval');
  // a new patch while the dialog is open: the old page can't accept it
  orch.decide(id, { decision: 'reject', sha256: null });
  await page.waitForSelector('.runhead .chip:text("Rejected")');
  assert.equal(await page.locator('[data-do="accept"]').count(), 0);
  assert.equal(await page.locator('text=Download patch').count(), 0);
  // cancel a running one
  await page.click('[data-do="list"]');
  await fill(page);
  await page.click('#or-start');
  await page.click('[data-do="cancel"]');
  assert.match(await page.innerText('#or-dlg-text'), /stopped now.*can’t be undone/s);
  await page.click('#or-dlg-ok');
  await page.waitForSelector('.runhead .chip:text("Cancelled")');
  await page.goBack();
  await page.waitForSelector('#or-runs .run');
  assert.equal(await page.locator('#or-runs .run').count(), 2);
  await shot(page, 'desktop-list');
  assert.equal(fingerprint(s.dir), source);
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('phone: "Needs you" leads to the review card; accept; the patch can be downloaded and applied', async () => {
  const p = await orch.preflight('price-labels');
  fs.rmSync(`${s.scenarioFile}.claude.work.count`, { force: true });
  for (const f of ['claude.work', 'claude.review', 'codex.work', 'codex.review']) fs.rmSync(`${s.scenarioFile}.${f}.count`, { force: true });
  const { run } = await orch.create({ key: crypto.randomUUID(), project: 'price-labels', commit: p.commit, goal: 'Amounts below ten cents are shown wrongly', criteria: '- 5 → "0.05 €"', implementer: 'codex', reviewer: 'claude' });
  await until(orch, run.id, ['awaiting_approval']);
  const page = await open('/overview', PHONE);
  await page.waitForSelector('#needs:not([hidden])');
  assert.equal(await page.innerText('#needs b'), '1');
  assert.ok(await page.locator('nav.pages a[href="/orchestrator"]').isVisible());
  await fits(page, 'overview');
  await shot(page, 'phone-overview');
  await page.tap('.inbox-item a:text("Decide")');
  await page.waitForSelector('[data-do="accept"]');
  await fits(page, 'review card');
  for (const b of await page.locator('.runhead button').all()) assert.ok((await b.boundingBox()).height >= 44, 'big enough for a finger');
  await shot(page, 'phone-run');
  await page.tap('[data-do="accept"]');
  assert.match(await page.innerText('#or-dlg-text'), /Nothing is applied to your project/);
  await shot(page, 'phone-accept');
  await page.tap('#or-dlg-ok');
  await page.waitForSelector('a:text("Download patch")');
  assert.equal(orch.store.run(run.id).state, 'accepted');
  const [d] = await Promise.all([page.waitForEvent('download'), page.tap('a:text("Download patch")')]);
  const clone = path.join(s.tmp, 'clone');
  execFileSync('git', ['clone', '-q', s.dir, clone]);
  execFileSync('git', ['-C', clone, 'apply', await d.path()]);
  assert.match(fs.readFileSync(path.join(clone, 'test/format.test.ts'), 'utf8'), /negative amounts/);
  await page.tap('[data-do="list"]');
  await page.waitForSelector('#or-start:not([disabled])');
  await fits(page, 'list');
  await shot(page, 'phone-list');
  assert.deepEqual(page.errors, []);
  await page.context().close();
});

test('a link to a run, opened when logged out, leads to that run after the login', async () => {
  const ctx = await browser.newContext(PHONE);
  try {
    const page = await ctx.newPage();
    const url = `${base}/orchestrator?run=${orch.store.runs()[0].id}`;
    await page.goto(url);
    assert.equal(new URL(page.url()).pathname, '/login');
    await page.fill('#pw', PASSWORD);
    await page.press('#pw', 'Enter');
    await page.waitForURL(url);
    await page.waitForSelector('.runhead');
  } finally { await ctx.close(); }
});

test('emergency stop and read-only mode on the page; switched off: explained, no link', async () => {
  const page = await open('/orchestrator', PHONE);
  await page.waitForSelector('#or-start:not([disabled])');
  await page.tap('#or-stop');
  await page.tap('#or-dlg-ok');
  await page.waitForSelector('#or-stopbar.stopped');
  assert.ok(await page.locator('#or-start').isDisabled());
  assert.ok(orch.stopped);
  await page.tap('#or-stop');
  await page.waitForSelector('#or-start:not([disabled])');
  s.cfg.controls.readOnly = true;
  await page.waitForSelector('#or-start[disabled]');
  assert.match(await page.innerText('#or-state'), /Read-only/);
  s.cfg.controls.readOnly = false;
  assert.deepEqual(page.errors, []);
  await page.context().close();
  const off = createServer({ ...s.cfg, orchestrator: { enabled: false, wanted: false, problems: [] } });
  await new Promise((ok) => off.listen(0, '127.0.0.1', ok));
  const ctx = await browser.newContext(DESKTOP);
  await ctx.addCookies([cookie]);
  const q = await ctx.newPage();
  const o = `http://127.0.0.1:${off.address().port}`;
  await q.goto(`${o}/orchestrator`);
  await q.waitForSelector('#or-off:not([hidden])');
  assert.match(await q.innerText('#or-off'), /switched off/);
  assert.ok(!(await q.locator('#or-form').isVisible()));
  await q.goto(`${o}/overview`);
  await q.waitForLoadState('networkidle');
  assert.equal(await q.locator('nav.pages a[href="/orchestrator"]').count(), 0);
  await ctx.close();
  off.close();
  off.closeAllConnections?.();
});
