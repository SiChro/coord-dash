// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Accounts in a real browser: the main account creates one, the person logs in, chooses a password
// and finds only what is allowed. Run: npm run test:browser. SHOT_DIR=…: keep pictures.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import { hashPassword } from '../src/accounts.js';
import { normalizeConfig } from '../src/config.js';
import { Settings } from '../src/settings.js';
import { fakeLlm } from './fixtures/fake-llm.mjs';

const CONFIG_FILE = process.env.BROWSER_CONFIG === 'none' ? null
  : process.env.BROWSER_CONFIG ? new URL(`file://${path.resolve(process.env.BROWSER_CONFIG)}`) : new URL('./browser.config.json', import.meta.url);
const local = CONFIG_FILE && fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) : {};
const MAIN = 'main-account-password';
const OWN = 'a-password-of-my-own';
let browser, server, base, llm, tmp;
before(async () => {
  const { chromium } = await import(process.env.PW_CORE || local.playwrightCore || 'playwright-core');
  browser = await chromium.launch({ executablePath: process.env.CHROME || local.chrome || undefined, headless: true });
  llm = await fakeLlm({ llama: [{ id: 'm1', status: { value: 'loaded' } }], answer: () => ['Hello ', 'from the machine.'] });
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-accb-')));
  const cfg = normalizeConfig({ stateDir: path.join(tmp, 'state'), tmuxSocket: path.join(tmp, 'none'), timeZone: 'UTC', secureCookie: false, sessions: ['alpha', 'beta'], ask: { ollama: '', llamaCpp: llm.url } });
  Object.assign(cfg, { passwordHash: await hashPassword(MAIN), cookieSecret: 'x'.repeat(40) });
  cfg.local.titles = false;
  const card = (name) => ({ name, state: 'idle', label: 'Idle', provider: 'claude', since: Date.now(), screen: [], conversation: null });
  const monitor = { snapshot: () => ({ cards: ['alpha', 'beta'].map(card), needsYou: [] }), seen: new Map(), cards: new Map(), asked: () => [], evidence: () => null };
  server = createServer(cfg, { settings: new Settings(cfg, path.join(tmp, 'settings.json')), monitor });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await browser?.close(); server?.closeAllConnections(); server?.close(); llm?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function fresh(viewport = { width: 1300, height: 900 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.setDefaultTimeout(Number(process.env.WAIT_MS) || 20000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[13]/.test(m.text())) page.errors.push(m.text()); });
  page.on('response', (r) => { if (r.status() === 403) page.errors.push(`403 ${r.url()} on ${page.url()}`); }); // a page never asks for what it may not have
  return page;
}
const shot = async (page, name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, `${name}.png`) }); };
const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

test('from a new account to the first chat, and what a guest finds', async () => {
  const admin = await fresh();
  await admin.goto(`${base}/settings#accounts`);
  assert.equal(await admin.locator('#who').isVisible(), false, 'without other accounts the login is as it was');
  await admin.fill('#pw', MAIN);
  await admin.click('#login button');
  await admin.getByText('No other accounts yet.').waitFor();
  await admin.getByRole('button', { name: 'New account…' }).click();
  const dlg = admin.locator('dialog.acc');
  await dlg.getByLabel('Name', { exact: true }).fill('Anna Guest');
  await shot(admin, 'acc-1-new');
  await dlg.getByRole('button', { name: 'Create account' }).click();
  const first = await admin.locator('.firstpw').textContent();
  assert.match(first, /^[a-z2-9]{5}(-[a-z2-9]{5}){3}$/);
  await shot(admin, 'acc-2-password');
  await admin.locator('dialog.acc').getByRole('button', { name: 'Done' }).click();
  await admin.getByText('Chat only, with all local models').waitFor();
  assert.doesNotMatch(await admin.content(), new RegExp(first), 'shown only once');

  const guest = await fresh();
  await guest.goto(`${base}/`);
  await guest.locator('#who').waitFor();
  await guest.fill('#name', 'anna guest');
  await guest.fill('#pw', first);
  await guest.click('#login button');
  await guest.getByRole('heading', { name: 'Choose your password' }).waitFor();
  await shot(guest, 'acc-3-choose');
  await guest.reload();
  await guest.locator('#old').waitFor();
  await guest.fill('#old', first);
  await guest.fill('#new1', OWN);
  await guest.fill('#new2', `${OWN}x`);
  await guest.getByRole('button', { name: 'Save and go on' }).click();
  await guest.getByText('not the same').waitFor();
  await guest.fill('#new2', OWN);
  await guest.getByRole('button', { name: 'Save and go on' }).click();
  await guest.waitForURL(`${base}/chat`);
  await guest.locator('#ch-text:not([disabled])').waitFor();
  await guest.fill('#ch-text', 'Hello?');
  await guest.locator('#ch-send:not([disabled])').click();
  await guest.getByText('Hello from the machine.').first().waitFor();
  for (const n of ['Live', 'Overview', 'History', 'Changes', 'Files', 'Logs', 'Setup assistant', 'Development']) assert.equal(await guest.getByText(n, { exact: true }).locator('visible=true').count(), 0, n);
  assert.doesNotMatch(await guest.locator('body').innerText(), /alpha|beta/);
  await shot(guest, 'acc-4-guest');
  await guest.goto(`${base}/settings`);
  await guest.getByText('Logged in as Anna Guest.').waitFor();
  const list = await guest.locator('#st-list a').allInnerTexts();
  for (const t of ['Appearance', 'Chat', 'About you', 'Conversations', 'Security']) assert.ok(list.some((x) => x.trim() === t), `${t}: ${list}`);
  assert.ok(!list.some((t) => /Accounts|Storage|General|Controls|Recent|Connections/.test(t)), list.join());
  await guest.goto(`${base}/settings#security`);
  await guest.locator('.pwform').waitFor();
  await shot(guest, 'acc-5-settings');
  assert.deepEqual(guest.errors, []);

  // more rights: the main account ticks one agent to look at
  await admin.getByRole('button', { name: 'Change…' }).click();
  await admin.locator('dialog.acc input[value="own"]').check();
  await admin.locator('dialog.acc').getByLabel('See agents').check();
  await admin.locator('dialog.acc').getByLabel('alpha', { exact: true }).check();
  await shot(admin, 'acc-6-rights');
  assert.equal(await admin.locator('dialog.acc').getByLabel('Type into agents').isChecked(), false);
  await admin.locator('dialog.acc').getByRole('button', { name: 'Save' }).click();
  await admin.getByText('1 agent: see').waitFor();
  await guest.goto(`${base}/overview`);
  await guest.locator('#cards').getByText('alpha').first().waitFor();
  assert.equal(await guest.getByText('beta').count(), 0);
  for (const n of ['History', 'Changes', 'Files', 'Logs']) assert.equal(await guest.locator('header').getByText(n, { exact: true }).locator('visible=true').count(), 0, n);
  assert.equal(await guest.locator('a[href^="/summary"]').locator('visible=true').count(), 0);
  await shot(guest, 'acc-7-overview');
  assert.deepEqual(guest.errors, []);

  // blocked: out at once
  admin.on('dialog', (d) => d.accept());
  await admin.getByRole('button', { name: 'Block', exact: true }).click();
  await admin.getByText('Anna Guest is blocked.').waitFor();
  await shot(admin, 'acc-8-list');
  await guest.goto(`${base}/chat`);
  await guest.waitForURL(/\/login/);
  await admin.getByRole('button', { name: 'Delete…' }).click();
  await admin.locator('dialog.acc').getByLabel('Name of the account').fill('Anna Guest');
  await admin.getByRole('button', { name: 'Delete for good' }).click();
  await admin.getByText('No other accounts yet.').waitFor();
  assert.deepEqual(admin.errors, []);
});

test('on a phone nothing sticks out', async () => {
  const p = await fresh({ width: 375, height: 740 });
  await p.goto(`${base}/settings#accounts`);
  await p.fill('#pw', MAIN);
  await p.click('#login button');
  await p.getByRole('button', { name: 'New account…' }).click();
  await p.locator('dialog.acc input[value="full"]').check();
  await p.locator('dialog.acc input[value="own"]').check();
  assert.ok(await wide(p) <= 0);
  await shot(p, 'acc-9-phone');
  assert.deepEqual(p.errors, []);
});
