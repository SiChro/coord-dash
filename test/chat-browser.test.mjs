// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The Chat page in a real browser: a development from goal to patch, and chats with a local model,
// with simulated agents and a pretend model. (Agents in tmux: test/browser.test.mjs.)
// Run: npm run test:browser   (settings as for test/browser.test.mjs). SHOT_DIR=…: keep pictures.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../server.js';
import { fakeLlm } from './fixtures/fake-llm.mjs';
import { Helper, thinkerOf } from '../src/helper.js';
import { Library } from '../src/library.js';
import { Llm } from '../src/llm.js';
import { Settings } from '../src/settings.js';
import { fingerprint, setup } from './fixtures/orchestrator/harness.mjs';

const CONFIG_FILE = process.env.BROWSER_CONFIG === 'none' ? null
  : process.env.BROWSER_CONFIG ? new URL(`file://${path.resolve(process.env.BROWSER_CONFIG)}`) : new URL('./browser.config.json', import.meta.url);
const local = CONFIG_FILE && fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) : {};
const PHONE = { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const DESKTOP = { viewport: { width: 1400, height: 860 } };
const PASSWORD = 'chat-page-test-password';
const EVIL = '<img src=x onerror=window.evil=1>';

let helper, download;
let browser, started, s, orch, server, base, cookie, llm, ticking;
before(async () => {
  const { chromium } = await import(process.env.PW_CORE || local.playwrightCore || 'playwright-core');
  browser = await chromium.launch({ executablePath: process.env.CHROME || local.chrome || undefined, headless: true });
  llm = await fakeLlm({ llama: [{ id: 'm1', status: { value: 'loaded' } }], delay: 30, answer: () => ['# Title\n\n', `${EVIL} [link](https://evil.example/x) `, ...Array(20).fill('word '), '\n\n```js\nlet a = 1;\n```\n'] });
  s = setup({ raw: { host: '127.0.0.1', port: 0, secureCookie: false, ask: { ollama: '', llamaCpp: llm.url } } });
  const demo = fs.readFileSync(new URL('./fixtures/orchestrator/demo.cjs', import.meta.url), 'utf8');
  fs.writeFileSync(s.scenarioFile, demo.replace('I have read the project.', `${EVIL} I have read the project.`).replace("['Other currencies', 'local'", "['Other currencies', 'claude'"));
  const salt = crypto.randomBytes(16);
  Object.assign(s.cfg, { passwordHash: `scrypt$${salt.toString('base64')}$${crypto.scryptSync(PASSWORD, salt, 32).toString('base64')}`, cookieSecret: 'y'.repeat(40), tmuxSocket: path.join(s.tmp, 'none.sock'), timeZone: 'UTC', environments: { base: s.tmp } });
  s.cfg.local.titles = false;
  orch = await s.make().open();
  ticking = setInterval(() => orch.tick(), 50);
  const list = (...names) => ({ models: names.map(([value, label], i) => ({ value, label, description: '', older: false, credits: false, isDefault: !i, efforts: ['low', 'high'], effort: null })), error: null });
  started = { chats: [], posts: [], briefs: [], places: [{ id: 'p1', name: 'price-labels', project: Object.keys(s.cfg.orchestrator.projects)[0], made: false }, { id: 'p2', name: 'notes', project: null, made: false }] };
  const settings = new Settings(s.cfg, path.join(s.tmp, 'settings.json'));
  const library = new Library(s.cfg, {});
  const llama = new Llm(s.cfg);
  download = { id: 'd1', state: 'running', bytes: 20e9, done: 5e9, bytesPerSecond: 50e6 };
  helper = new Helper(s.cfg, {
    settings, library, pollMs: 100, catalog: async () => [{ key: 'local:llama.cpp:m1', label: 'Local: m1' }],
    thinker: thinkerOf(s.cfg, { adapters: {}, llm: llama, about: async () => ({ title: 'm1' }) }),
    local: {
      plan: async () => ({ repo: 'someone/Coder-GGUF', license: 'apache-2.0', groups: [{ id: 'Coder-Q4_K_M.gguf', kind: 'model', bytes: 20e9 }], bytes: 20e9, dir: '/models', free: 200e9, begin: async () => 'd1' }),
      hub: async () => ({ list: () => [download], cancel: async () => {} }), files: async () => [],
    },
  });
  server = createServer(s.cfg, {
    helper, settings, library, orchestrator: orch, models: { list: async () => ({ claude: list(['default', 'Large'], ['small', 'Small']), codex: list(['g-two', 'G Two']) }) },
    sessions: { places: async () => started.places, list: async () => started.chats, start: async ({ brief, ...o }) => { started.posts.push(o); started.briefs.push(brief); const c = { id: 'c1', session: 'hello-there', title: 'Hello there', provider: o.provider, modelLabel: 'G Two', place: 'notes', created: Date.now(), running: true }; started.chats = [c]; return c; } },
    extras: { list: async (p) => ({ commands: p === 'claude' ? [{ name: '/compact', description: 'Sum up', hint: '', group: 'Built in' }, { name: '/boards:find', description: 'Find a board', hint: '', group: 'boards' }] : [{ name: '$plan', description: 'Plan', hint: '', group: 'Skills' }], plugins: p === 'claude' ? [{ name: 'Boards', description: 'Boards', enabled: true, insert: '/boards:' }] : [], error: null }) },
    environments: { create: async ({ name, kind, rules }) => { started.rules = rules; started.places.push({ id: 'p3', name, project: null, made: true, kind }); return { name, kind }; } }, addProject: () => {},
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify({ password: PASSWORD }) });
  const [name, value] = r.headers.get('set-cookie').split(';')[0].split(/=(.*)/s);
  cookie = { name, value, url: base };
});
after(async () => { await browser?.close(); clearInterval(ticking); await orch?.shutdown(); server?.close(); server?.closeAllConnections?.(); llm?.close(); });

async function open(url, o = DESKTOP) {
  const ctx = await browser.newContext(o);
  await ctx.addCookies([cookie]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(Number(process.env.WAIT_MS) || 30000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/50\d|409|423|404/.test(m.text())) page.errors.push(m.text()); });
  await page.goto(base + url);
  return page;
}
const shot = async (page, name) => { if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, `${name}.png`) }); };
const fits = async (page, what) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight + 1), `${what}: nothing is wider or taller than the screen`);
const atEnd = (page) => page.evaluate(() => { const e = document.getElementById('ch-scroll'); return e.scrollHeight - e.scrollTop - e.clientHeight < 60; });
const done = async (page) => { assert.deepEqual(page.errors, []); assert.equal(await page.evaluate(() => window.evil), undefined, 'nothing an AI writes runs'); await page.context().close(); };

const mode = (page, name) => page.locator('.ch-modes').getByRole('button', { name, exact: true }).click();
const pickModel = async (page, name) => { await page.locator('.ch-model').click(); await page.locator('#ch-models .plus-row').filter({ has: page.getByText(name, { exact: true }) }).first().click(); };
const privately = async (page) => { await pickModel(page, 'm1'); await page.getByText('Private: nothing leaves this machine').waitFor(); };

let devUrl;
test('a development: goal, plan, tasks, the result, accept, download; the project stays as it is', async () => {
  const before = fingerprint(s.dir);
  const page = await open('/chat');
  await mode(page, 'Development');
  await page.getByText('Options').click();
  await page.getByText('Works in its own copy').waitFor();
  await page.fill('#ch-text', 'Three small helpers\nplease');
  await page.press('#ch-text', 'Enter');
  await page.waitForURL(/\?dev=/);
  devUrl = page.url().slice(base.length);
  await page.getByText('I have read the project').waitFor();
  assert.equal(await page.locator('.msg.mine .mtext').first().textContent(), 'Three small helpers\nplease');
  assert.equal(await page.inputValue('#ch-text'), '');
  await page.locator('.ch-task').first().waitFor();
  // what you write while it works is not lost by the refreshes
  await page.fill('#ch-text', 'half a thought');
  await page.locator('.ch-task.t-done').nth(2).waitFor({ timeout: 60000 });
  await page.locator('#ch-chip', { hasText: 'Goal reached' }).waitFor();
  assert.equal(await page.inputValue('#ch-text'), 'half a thought');
  await page.fill('#ch-text', '');
  assert.ok(await atEnd(page), 'follows the conversation');
  assert.match(await page.locator('.ch-task').first().textContent(), /Claude Code did it, Codex reviewed it, \d+ tests? passed, 2 files/);
  assert.match(await page.locator('#ch-panel').textContent(), /Tasks: 3 of 3 done/);
  await fits(page, 'conversation');
  await shot(page, 'chat-dev');

  // an opened part stays open through a refresh; scrolled up stays scrolled up
  await page.locator('.ch-tasks details summary').first().click();
  await page.evaluate(() => { document.getElementById('ch-scroll').scrollTop = 0; });
  await page.waitForTimeout(3500);
  assert.equal(await page.locator('.ch-tasks details').first().evaluate((d) => d.open), true);
  if (await page.evaluate(() => { const e = document.getElementById('ch-scroll'); return e.scrollHeight > e.clientHeight + 100; })) {
    assert.equal(await page.evaluate(() => document.getElementById('ch-scroll').scrollTop), 0);
    await page.click('#ch-down');
    assert.ok(await atEnd(page));
  }

  await page.getByRole('button', { name: 'Look at the result' }).click();
  await page.locator('.dfile').first().waitFor();
  assert.equal(await page.locator('.dfile').count(), 6);
  await page.getByText('src/round.ts', { exact: true }).click();
  assert.match(await page.locator('.dfile[data-key="f-src/round.ts"] .da').last().textContent(), /roundToFive/);
  await shot(page, 'chat-result');
  await page.getByRole('button', { name: 'Accept this result' }).click();
  await page.locator('#ch-dlg').getByRole('button', { name: 'Back' }).click();
  assert.equal(orch.store.ofDev('results', new URL(page.url()).searchParams.get('dev')).length, 0, 'Back accepts nothing');
  await page.getByRole('button', { name: 'Accept this result' }).click();
  await page.locator('#ch-dlg-ok').click();
  const link = page.locator('#ch-panel a', { hasText: 'Patch 1' });
  await link.waitFor();
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
  const saved = path.join(s.tmp, 'dev.patch');
  await file.saveAs(saved);
  execFileSync('git', ['apply', '--check', saved], { cwd: s.dir });
  assert.equal(fingerprint(s.dir), before);
  await done(page);
});

test('a development: a message to the lead, pause and continue, its tasks on the Orchestrator page, End', async () => {
  const page = await open(devUrl);
  await page.locator('.ch-task').nth(2).waitFor();
  await page.fill('#ch-text', 'And thank you');
  await page.click('#ch-send');
  await page.getByText('Noted. Everything you asked for').waitFor();
  assert.equal(await page.locator('.msg.mine').last().locator('.mtext').textContent(), 'And thank you');
  const other = await open('/overview#inbox');
  await other.locator('.inbox-item a', { hasText: 'Decide' }).first().click();
  await other.waitForURL(/\/chat\?dev=/);
  await done(other);

  await page.locator('.ch-task a').first().click();
  await page.waitForURL(/orchestrator\?run=/);
  const back = page.getByRole('link', { name: '← Development' });
  await back.waitFor();
  for (const b of ['Accept', 'Reject', 'Request changes', 'Repeat this step', 'Pause']) assert.equal(await page.getByRole('button', { name: b, exact: true }).count(), 0, `${b} is decided in the development`);
  const run = new URL(page.url()).searchParams.get('run');
  const status = await page.evaluate((id) => fetch('/api/orch/decide', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify({ id, decision: 'reject' }) }).then((r) => r.status), run);
  assert.equal(status, 409);
  await back.click();
  await page.getByRole('button', { name: 'End this development' }).click();
  await page.locator('#ch-dlg-ok').click();
  await page.locator('#ch-chip', { hasText: /ended/i }).waitFor();
  assert.equal(await page.isDisabled('#ch-text'), true);
  assert.equal(await page.locator('#ch-panel a', { hasText: 'Patch 1' }).count(), 1, 'what was accepted stays');
  await done(page);
});

test('a chat with a local model: streamed, drawn safely, Stop, rename, search, delete', async () => {
  const page = await open('/chat');
  await privately(page);
  await page.fill('#ch-text', 'Hello model');
  await page.press('#ch-text', 'Shift+Enter');
  await page.keyboard.type('line two');
  await page.press('#ch-text', 'Enter');
  await page.waitForURL(/\?chat=/);
  await page.locator('#ch-send[aria-label="Send"]').waitFor();
  const answer = page.locator('.msg.theirs .md');
  assert.equal(await answer.locator('h1').textContent(), 'Title');
  assert.match(await answer.locator('pre').textContent(), /let a = 1;/);
  assert.equal(await answer.locator('img').count(), 0);
  assert.equal(await answer.locator('a').count(), 0, 'no links out of a model’s answer');
  await shot(page, 'chat-local');

  llm.state.answer = () => Array(400).fill('more ');
  await page.fill('#ch-text', 'Tell me more');
  await page.click('#ch-send');
  await page.getByText('more more more').waitFor();
  await page.fill('#ch-text', 'next question'); // the box is free while it writes
  await page.click('#ch-send'); // now Stop
  await page.getByText('(not complete)').waitFor();
  assert.equal(await page.inputValue('#ch-text'), 'next question', 'Stop does not send');

  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.fill('#ch-dlg-in', 'My chat');
  await page.click('#ch-dlg-ok');
  await page.locator('#ch-list a', { hasText: 'My chat' }).waitFor();
  await page.fill('#ch-find', 'nothing like it');
  await page.getByText('Nothing found.').waitFor();
  await page.fill('#ch-find', 'my ch');
  assert.equal(await page.locator('#ch-list a').count(), 1);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.click('#ch-dlg-ok');
  await page.waitForURL(/\/chat$/);
  assert.equal(await page.locator('#ch-list a').count(), 0);
  await done(page);
});

test('phone: drawer, new chat, conversation, tasks; Back; an unknown address; read-only', async () => {
  const page = await open('/chat', PHONE);
  await page.getByText('What are you working on?').waitFor();
  await page.locator('.ch-model').waitFor();
  await fits(page, 'new chat');
  assert.equal(await page.isVisible('#ch-side'), false);
  await page.click('#ch-menu');
  await page.locator('#ch-list a[href*="dev="]').first().click();
  await page.locator('.ch-task').first().waitFor();
  assert.equal(await page.isVisible('#ch-side'), false, 'choosing closes the list');
  await fits(page, 'development');
  await page.getByRole('button', { name: 'Tasks', exact: true }).click();
  await page.locator('#ch-panel').getByText('Used so far').waitFor();
  await shot(page, 'chat-phone-tasks');
  await page.getByRole('button', { name: 'Close' }).click();
  await page.goBack();
  await page.getByText('What are you working on?').waitFor();
  await page.goto(`${base}/chat?dev=11111111-1111-4111-8111-111111111111`);
  await page.locator('#ch-title', { hasText: 'Not found' }).waitFor();
  await page.goto(`${base}/chat?chat=../../x`);
  await page.locator('#ch-title', { hasText: 'Not found' }).waitFor();
  s.cfg.controls.readOnly = true;
  try {
    await page.goto(`${base}/chat`);
    await page.waitForFunction(() => /Read-only/.test(document.getElementById('ch-text').placeholder));
    assert.equal(await page.isDisabled('#ch-text'), true);
  } finally { s.cfg.controls.readOnly = false; }
  await done(page);
});

// -- agents, played by the test: what can go wrong between two looks
const agentPage = async (o = {}) => {
  const ctx = await browser.newContext(DESKTOP);
  await ctx.addCookies([cookie]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  const st = { cards: [], posts: [], talk: { a: { on: true, more: false, items: [] }, b: { on: true, more: false, items: [] } }, ...o };
  const card = (name, x = {}) => ({ name, state: 'idle', label: 'Idle', since: 1, ...x });
  st.cards = [card('a'), card('b')];
  await page.route('**/api/status', (r) => r.fulfill({ json: { now: Date.now(), timeZone: 'UTC', running: true, cards: st.cards, needsYou: [], controls: { readOnly: false, readOnlySessions: [] } } }));
  await page.route('**/api/talk?*', (r) => { const q = new URL(r.request().url()).searchParams; r.fulfill({ json: q.get('before') ? st.earlier : st.talk[q.get('s')] }); });
  await page.route('**/api/queue?*', (r) => r.fulfill({ json: { items: [] } }));
  for (const p of ['send', 'answer']) await page.route(`**/api/${p}`, async (r) => { st.posts.push(r.request().postDataJSON()); await st.wait; await (st.fail ? r.fulfill({ status: 500, json: { error: 'tmux did not answer' } }) : r.fulfill({ json: { ok: true } })); });
  await page.goto(`${base}/chat?agent=a`);
  await page.waitForFunction(() => !document.getElementById('ch-text').disabled);
  return { ctx, page, st, card };
};
const goTo = async (page, name) => { await page.click(`#ch-list a[href="/chat?agent=${name}"]`); await page.waitForFunction((n) => document.getElementById('ch-title').textContent === n && !document.getElementById('ch-text').disabled, name); };

test('you go to another conversation while a message is on its way: nothing gets mixed up', async () => {
  const { ctx, page, st } = await agentPage();
  let go;
  st.wait = new Promise((ok) => { go = ok; });
  st.fail = true;
  await page.fill('#ch-text', 'for a');
  await page.press('#ch-text', 'Enter');
  assert.equal(await page.inputValue('#ch-text'), 'for a', 'it stays until it has arrived');
  await goTo(page, 'b');
  assert.equal(await page.inputValue('#ch-text'), '');
  await page.fill('#ch-text', 'for b');
  go();
  await page.waitForTimeout(400);
  assert.equal(await page.textContent('#ch-title'), 'b');
  assert.equal(await page.inputValue('#ch-text'), 'for b');
  assert.ok(!(await page.textContent('body')).includes('tmux did not answer'));
  await goTo(page, 'a');
  assert.equal(await page.inputValue('#ch-text'), 'for a', 'a message that did not arrive is still there');
  st.fail = false;
  await page.press('#ch-text', 'Enter');
  await page.locator('.msg.mine.pending', { hasText: 'for a' }).waitFor();
  assert.equal(await page.inputValue('#ch-text'), '');
  assert.deepEqual(st.posts.map((p) => [p.s, p.text]), [['a', 'for a'], ['a', 'for a']]);
  assert.deepEqual(page.errors, []);
  await ctx.close();
});

test('a new chat: program, model and folder; a new environment; it starts once; private stays private', async () => {
  const page = await open('/chat');
  await page.locator('.ch-model').click();
  assert.deepEqual(await page.locator('#ch-models .mt > :first-child').allTextContents(), ['Default model', 'Small', 'G Two', 'm1']);
  await page.keyboard.type('g two');
  await page.keyboard.press('Enter');
  await page.locator('.ch-model', { hasText: 'G Two' }).waitFor();
  await page.locator('[data-set=effort]').selectOption({ label: 'High effort' });
  const folder = page.locator('[data-set=place]');
  await folder.selectOption('+');
  await page.locator('#ch-dlg').getByRole('button', { name: 'Back' }).click();
  await page.waitForFunction(() => document.querySelector('[data-set=place]').value !== '+'); // the menu shows what will be used
  await folder.selectOption('+');
  await page.fill('#ch-dlg-in', 'gallery');
  const rules = page.locator('#ch-dlg-lists select');
  assert.equal(await rules.inputValue(), '', 'nothing is put into a project unasked');
  await rules.selectOption({ label: 'Website or web app' });
  await shot(page, 'chat-environment');
  await page.click('#ch-dlg-ok');
  await page.getByText('“gallery” is ready.').waitFor();
  assert.equal(await folder.inputValue(), 'p3');
  assert.match(JSON.stringify(started.rules || ''), /# Website or web app.*Building pages/);
  await page.fill('#ch-text', 'Hello there');
  await page.press('#ch-text', 'Enter');
  await page.waitForURL(/\?agent=hello-there/);
  assert.deepEqual(started.posts, [{ provider: 'codex', model: 'g-two', effort: 'high', place: 'p3', text: 'Hello there', mode: '', dirs: [] }]);
  await shot(page, 'chat-new');
  // what is meant for the model on this machine never goes to a provider when it is not there any more
  await page.goto(`${base}/chat`);
  await privately(page);
  assert.equal(await folder.count(), 0);
  await page.route('**/api/models*', async (r) => { const j = await (await r.fetch()).json(); await r.fulfill({ json: { ...j, local: { models: [] } } }); });
  await page.reload();
  await page.waitForFunction(() => /not available/.test(document.getElementById('ch-text').placeholder));
  assert.equal(await page.isDisabled('#ch-text'), true);
  assert.equal(started.posts.length, 1);
  await done(page);
});

test('no project yet: the box says so and leads to a new one', async () => {
  const page = await open('/chat');
  await page.route('**/api/started', async (r) => { const a = await r.fetch(); await r.fulfill({ response: a, json: { ...(await a.json()), places: [] } }); });
  await page.reload();
  await page.getByRole('button', { name: 'Development', exact: true }).click();
  const box = page.locator('[data-set=place]');
  await box.waitFor();
  assert.deepEqual(await box.evaluate((s) => [s.selectedIndex, s.selectedOptions[0]?.textContent]), [0, 'No project yet']);
  await box.selectOption('+');
  await page.locator('#ch-dlg').getByText('New environment').first().waitFor();
  await page.close();
});

test('a development: the local model leads, alone or with helpers', async () => {
  const page = await open('/chat');
  await mode(page, 'Development');
  const lead = page.locator('[data-set=lead]');
  await lead.waitFor();
  await page.getByText('Works along and reviews').waitFor();
  const sent = [];
  await page.route('**/api/orch/dev-start', async (r) => { sent.push(r.request().postDataJSON()); await r.fulfill({ status: 409, json: { error: 'only a test' } }); });
  if (await lead.locator('option', { hasText: 'm1' }).count() === 0) { await done(page); return; } // no local model is set up for developments here
  await lead.selectOption({ label: 'm1' });
  await page.getByText('Completely local').waitFor();
  await page.getByLabel('Codex', { exact: true }).check();
  await page.getByText('Only tasks it can’t do itself go to Codex').waitFor();
  await done(page);
});

test('a question that changes under your finger is not answered; no hole after a long sleep; ids stay apart', async () => {
  const item = (id, kind, text) => ({ id, kind, time: Date.now() - 1e6 + id, title: text, detail: text });
  const { ctx, page, st, card } = await agentPage();
  st.talk.a = { on: true, more: true, items: [item(1, 'prompt', 'old question'), item(2, 'reply', '# ch-text\n\nold answer')] };
  await page.reload();
  await page.getByText('old answer').waitFor();
  assert.equal(await page.locator('[id="ch-text"]').count(), 1, 'a heading gets no id of the page');
  assert.equal(await page.locator('.msg h1').getAttribute('id'), null);
  st.talk.a = { on: true, more: true, items: [item(50, 'prompt', 'new question'), item(51, 'reply', 'new answer')] };
  await page.getByText('new answer').waitFor();
  assert.equal(await page.getByText('old answer').count(), 0);
  st.earlier = { on: true, more: false, items: [item(1, 'prompt', 'old question'), item(2, 'reply', 'old answer'), item(30, 'reply', 'in between')] };
  await page.getByRole('button', { name: 'Show earlier messages' }).click();
  await page.getByText('in between').waitFor();

  const asks = (id) => [card('a', { state: 'permission', label: 'Needs permission', needsYou: true, answers: { kind: 'permission', complete: true, id: id.repeat(24), text: `run ${id}?`, options: [{ n: 1, label: 'Yes', direct: true, lasting: false }] } })];
  st.cards = asks('c');
  await page.getByText('run c?').waitFor();
  await page.evaluate(() => document.querySelector('.ch-ask button.answer').click());
  await page.getByText('changed just as you tapped').waitFor();
  assert.equal(st.posts.length, 0);
  await page.waitForTimeout(1100);
  await page.click('.ch-ask button.answer');
  await page.getByText('Answered: 1. Yes').waitFor();
  assert.deepEqual(st.posts, [{ s: 'a', id: 'c'.repeat(24), n: 1 }]);
  // a dialog without buttons is shown, with the way to the terminal
  st.cards = [card('a', { state: 'permission', label: 'Needs permission', needsYou: true, permission: { context: ['Bash command', 'rm x'], question: 'Really?', options: ['1. Yes'] } })];
  await page.getByText('Really?').waitFor();
  await page.getByRole('link', { name: 'open the terminal' }).waitFor();
  assert.deepEqual(page.errors, []);
  await ctx.close();
});

test('the + menu: files, folder, permission mode, commands; "/" as in the terminal; private chats get text only', async () => {
  started.chats = [];
  started.posts = [];
  const page = await open('/chat');
  await mode(page, 'Chat');
  const plus = page.getByRole('button', { name: 'Add files, commands and more' });
  const row = (name) => page.locator('.plus-row').filter({ has: page.locator('.pt', { hasText: name }) }).first();
  await pickModel(page, 'Default model');
  await page.locator('[data-set=place]').selectOption({ label: 'notes' });
  await plus.click();
  await row('Permission mode').click();
  await row('Plan only').click();
  await plus.click();
  await row('Folder').click();
  await row('price-labels').click();
  await page.locator('.ch-chips', { hasText: 'Plan only' }).waitFor();
  await plus.click();
  await page.getByLabel('Search in this menu').fill('boards');
  await row('/boards:find').waitFor();
  await fits(page, 'menu');
  await shot(page, 'chat-plus');
  await page.keyboard.press('Escape');
  await page.locator('#ch-file').setInputFiles({ name: '../Prices M\u00e4rz.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b') });
  await page.waitForFunction(() => /^File: \S+-Prices-März\.csv\n$/.test(document.getElementById('ch-text').value));
  const file = (await page.inputValue('#ch-text')).slice(6, -1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'a,b');
  assert.ok(file.startsWith(path.join(s.cfg.stateDir, 'photos', 'new-chat') + path.sep));
  await page.fill('#ch-text', '');
  await page.locator('#ch-text').pressSequentially('/bo');
  await row('/boards:find').waitFor();
  await page.keyboard.press('Enter'); // takes the command, sends nothing
  assert.equal(await page.inputValue('#ch-text'), '/boards:find ');
  assert.equal(started.posts.length, 0);
  await page.locator('#ch-text').pressSequentially('part');
  await page.keyboard.press('Enter');
  await page.waitForURL(/agent=/);
  assert.deepEqual(started.posts, [{ provider: 'claude', model: 'default', effort: '', place: 'p2', text: '/boards:find part', mode: 'plan', dirs: ['p1'] }]);
  started.chats = [];
  await page.goto(`${base}/chat`);
  await privately(page);
  await page.locator('#ch-file').setInputFiles({ name: 'n.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  await page.waitForFunction(() => document.getElementById('ch-text').value === 'File n.txt:\n```\nhello\n```\n');
  await plus.click();
  assert.equal(await row('Slash commands').count(), 0);
  await done(page);
});

test('settings: sections, search, a look at once, saving, own look of this device', async () => {
  const page = await open('/settings');
  const root = (k) => page.evaluate((x) => document.documentElement.dataset[x], k);
  await page.locator('#st-title', { hasText: 'Appearance' }).waitFor();
  await page.getByText('Light', { exact: true }).click();
  assert.equal(await root('theme'), 'light', 'you see it before you save');
  await page.getByText('1 change not saved yet').waitFor();
  await page.click('#undo');
  assert.equal(await root('theme'), 'dark');
  await page.getByText('Green', { exact: true }).click();
  await page.click('#save');
  await page.locator('#saved', { hasText: /^Saved/ }).waitFor();
  assert.equal(s.cfg.ui.accent, 'green');
  await page.check('#own'); // this device only
  await page.getByText('Black (OLED)').click();
  assert.equal(s.cfg.ui.theme, 'dark');
  await page.reload();
  assert.equal(await root('theme'), 'black', 'without a flash, from this browser');
  await page.uncheck('#own');
  assert.equal(await root('theme'), 'dark');
  await page.fill('#st-find', 'temperature');
  await page.locator('#f-local-temperature').waitFor();
  assert.equal(await page.locator('#f-ui-scale').isVisible(), false);
  await page.fill('#st-find', '');
  const to = async (id) => { await page.click(`#st-list a[href="#${id}"]`); await page.waitForFunction((x) => location.hash === `#${x}`, id); };
  for (const id of ['connections', 'data', 'about', 'chats', 'keys', 'backup', 'security', 'local']) { await to(id); await page.waitForTimeout(150); assert.equal(await page.locator('#st-body [data-sec]:visible').count() > 0, true, id); }
  await page.locator('.model summary').first().click();
  await page.getByLabel(/^Name: /).fill('My model');
  await page.click('#save');
  await page.locator('#saved', { hasText: /^Saved/ }).waitFor();
  assert.deepEqual(Object.values(s.cfg.local.models), [{ label: 'My model' }]);
  await page.setViewportSize({ width: 375, height: 740 });
  await page.click('#st-back');
  assert.equal(await page.locator('#st-body').isVisible(), false, 'on a phone: the list first');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await done(page);
});

test('the workspace: instructions, knowledge with folders, a prompt, a model of your own with a picture', async () => {
  const page = await open('/settings#knowledge'); // the old address
  await page.waitForURL(/\/workspace\?tab=knowledge/);
  const tab = (name) => page.locator('#ws-tabs a', { hasText: name }).click();
  await tab('Instructions');
  await page.getByRole('button', { name: 'Look at Plain words' }).click();
  await page.locator('.ws-form').getByRole('button', { name: 'Create' }).click();
  await page.locator('.ws-item', { hasText: 'Plain words' }).waitFor();
  await tab('Knowledge');
  await page.getByRole('link', { name: 'New knowledge base' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Manuals');
  await page.locator('.ws-form').getByRole('button', { name: 'Create' }).click();
  await page.locator('.ws-item a', { hasText: 'Manuals' }).click();
  await page.locator('.ws-base input[type=file]').first().setInputFiles({ name: 'heating.md', mimeType: 'text/markdown', buffer: Buffer.from('# Heating\n\nHold the green button for 5 seconds to restart the heating.') });
  await page.getByText('1 document added.').waitFor();
  await page.locator('.ws-file', { hasText: 'heating.md' }).click();
  await page.locator('.ws-body h1', { hasText: 'Heating' }).waitFor();
  const add = async (name) => { await page.getByRole('button', { name: '＋ Add' }).click(); await page.getByRole('menuitem', { name }).click(); };
  await add('New folder');
  await page.fill('#ch-dlg-in', 'Kitchen');
  await page.click('#ch-dlg-ok');
  await add('Write a text');
  await page.locator('.ws-view input').fill('Oven');
  await page.locator('.ws-view textarea').fill('<img src=x onerror="window.evil=1"> The oven needs 200 degrees for pizza.');
  await page.locator('.ws-view').getByRole('button', { name: 'Save' }).click();
  await page.locator('.ws-file', { hasText: 'heating.md' }).click();
  await page.locator('.ws-view').getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('.ws-view textarea').fill('Unsaved heating notes');
  await page.locator('.ws-file', { hasText: 'Oven' }).click();
  await page.locator('.ws-file', { hasText: 'heating.md' }).click();
  assert.equal(await page.locator('.ws-view textarea').inputValue(), 'Unsaved heating notes');
  await page.locator('.ws-view').getByRole('button', { name: 'Cancel' }).click();
  await page.locator('.ws-frow', { hasText: 'Oven' }).hover();
  await page.getByRole('button', { name: /^Options of Oven/ }).click();
  await page.getByRole('menuitem', { name: 'Move to' }).click();
  await page.getByRole('menuitem', { name: 'Kitchen' }).click();
  await page.locator('.ws-file.dir', { hasText: 'Kitchen1' }).waitFor();
  await page.getByLabel('Search the documents').fill('pizza');
  await page.getByText('In the text').waitFor();
  await page.locator('.ws-file', { hasText: 'Oven' }).waitFor();
  await shot(page, 'workspace-knowledge');
  await tab('Prompts');
  await page.getByRole('link', { name: 'New prompt' }).click();
  await page.getByLabel('Name', { exact: true }).fill('explain');
  await page.getByLabel('Text', { exact: true }).fill('Explain {{topic}} to me.');
  await page.locator('.ws-form').getByRole('button', { name: 'Create' }).click();
  await page.locator('.ws-item', { hasText: '/explain' }).waitFor();
  await tab('Models');
  await page.getByRole('link', { name: 'New model' }).click();
  await page.getByLabel('Name', { exact: true }).fill('House help');
  await page.getByLabel('Base model').selectOption('local:llama.cpp:m1');
  await page.getByLabel('System prompt').fill('You help in the house.');
  await tab('Knowledge'); // what you wrote waits for you
  await page.locator('.ws-item', { hasText: 'Manuals' }).waitFor();
  await tab('Models');
  await page.getByRole('link', { name: 'New model' }).click();
  assert.equal(await page.getByLabel('System prompt').inputValue(), 'You help in the house.');
  const part = (name) => page.locator('.ws-part > summary').filter({ has: page.getByText(name, { exact: true }) }).click();
  await part('Knowledge');
  await page.locator('.ws-tick label', { hasText: 'Manuals' }).locator('input').check();
  await page.getByText(/Always in full/).waitFor();
  await part('Ready-made instructions');
  await page.locator('.ws-tick label', { hasText: 'Plain words' }).locator('input').check();
  await part('Suggestions on the start page');
  await page.getByLabel('System prompt').waitFor();
  await page.locator('.ws-part[open] textarea').fill('How do I restart the heating?\nWhat is for dinner?');
  await page.locator('.ws-pic input[type=file]').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  await page.locator('.ws-face img').waitFor();
  await shot(page, 'workspace-model');
  await page.locator('.ws-form').getByRole('button', { name: 'Create' }).click();
  const card = page.locator('.ws-card', { hasText: 'House help' });
  await card.locator('img.face').waitFor();
  await page.waitForFunction(() => document.querySelector('.ws-card img.face').naturalWidth === 256);
  await card.getByRole('button', { name: /^Options of/ }).click();
  await page.getByRole('menuitem', { name: 'Keep in the sidebar' }).click();
  await page.locator('#ch-own a', { hasText: 'House help' }).waitFor();
  // switched off: nowhere to choose
  await card.getByRole('switch').uncheck({ force: true });
  await page.locator('#ch-own a').waitFor({ state: 'detached' });
  await card.getByRole('switch').check({ force: true });
  await page.locator('#ch-own a').waitFor();
  const [file] = await Promise.all([page.waitForEvent('download'), card.getByRole('button', { name: /^Options of/ }).click().then(() => page.getByRole('menuitem', { name: 'Export' }).click())]);
  const out = JSON.parse(fs.readFileSync(await file.path(), 'utf8'));
  assert.equal(out.model.name, 'House help');
  assert.match(out.picture, /^data:image\/png;base64,/);
  assert.equal(JSON.stringify(out).includes('green button'), false, 'documents are not in the export');
  // a model of another chat program
  await page.locator('.ws-bar input[type=file]').setInputFiles({ name: 'm.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify([{ id: 'elf', name: 'Elf', base_model_id: 'm1', params: { system: 'You are an elf.', temperature: 0.9 }, meta: { description: 'From the woods', suggestion_prompts: [{ content: 'Who are you?' }], tags: [{ name: 'fun' }] } }])) });
  await page.waitForURL(/id=new/);
  assert.equal(await page.getByLabel('System prompt').inputValue(), 'You are an elf.');
  assert.equal(await page.getByLabel('Base model').inputValue(), 'local:llama.cpp:m1');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.click('#ch-dlg-ok');
  await card.waitFor();
  await page.locator('.ws-bar input[type=file]').setInputFiles({ name: 'm.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ name: 'Ghost', base_model_id: 'not-here', params: {}, meta: {} })) });
  await page.waitForURL(/id=new/);
  assert.equal(await page.getByLabel('Base model').inputValue(), '', 'an unknown model is asked for, not guessed');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.locator('.ws-foot .err:not(:empty)').waitFor();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.click('#ch-dlg-ok');
  await card.waitFor();
  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto(`${base}/workspace?tab=knowledge`);
  await page.locator('.ws-item a', { hasText: 'Manuals' }).click();
  await page.locator('.ws-file', { hasText: 'heating.md' }).click();
  await page.locator('.ws-body h1').waitFor();
  assert.equal(await page.locator('.ws-files').isVisible(), false, 'on a phone: one after the other');
  await fits(page, 'workspace');
  await done(page);
});

test('an assistant on this machine: instructions, passages from documents, other answers, editing, own values, folders', async () => {
  llm.state.answer = () => ['Hold the green button.'];
  const page = await open('/chat');
  await page.locator('.ch-cards button', { hasText: 'House help' }).click();
  await page.locator('.ch-is', { hasText: 'House help' }).waitFor();
  await page.locator('.ch-model', { hasText: 'House help' }).waitFor();
  await page.locator('#ch-text').pressSequentially('#man');
  await page.press('#ch-text', 'Enter'); // knowledge by its name
  await page.locator('.ch-chips', { hasText: 'Manuals' }).waitFor();
  assert.equal(await page.inputValue('#ch-text'), '');
  await page.locator('.ch-chips', { hasText: 'Manuals' }).getByRole('button').click();
  await page.locator('.ch-cards button', { hasText: 'How do I restart the heating?' }).click();
  assert.equal(await page.inputValue('#ch-text'), 'How do I restart the heating?');
  await page.press('#ch-text', 'Enter');
  await page.waitForURL(/\?chat=/);
  await page.getByText('From 1 document').click();
  await page.getByText('Manuals: heating.md').waitFor();
  await page.locator('.msg.theirs .mhead', { hasText: 'House help' }).locator('img.face').waitFor();
  const system = JSON.stringify(llm.state.asked.at(-1));
  assert.match(system, /You help in the house/);
  assert.match(system, /green button for 5 seconds/);
  llm.state.answer = () => ['Press it.'];
  await page.locator('.msg.theirs').last().hover();
  await page.getByRole('button', { name: 'Another answer' }).click();
  await page.getByText('Press it.').waitFor();
  await page.getByRole('button', { name: '‹ 2 of 2 ›' }).click();
  await page.getByText('Hold the green button.').waitFor();
  await page.locator('.msg.mine').hover();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.fill('#ch-text', 'And the washing machine?');
  llm.state.answer = () => ['Not in the manuals.'];
  llm.state.cut = true;
  await page.press('#ch-text', 'Enter');
  await page.getByText('Not in the manuals.').waitFor();
  assert.equal(await page.locator('.msg').count(), 2, 'the edited message replaced what came after');
  llm.state.cut = false;
  llm.state.answer = () => ['Ask the maker.'];
  await page.getByRole('button', { name: 'Go on' }).click(); // the answer was cut off
  await page.getByText('Ask the maker.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Go on' }).count(), 0);
  await page.getByRole('button', { name: 'Values' }).click();
  await page.locator('dialog').getByLabel('Temperature').fill('0.1');
  await page.locator('dialog').getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Values •' }).waitFor();
  // your own prompt, with a word to fill in
  await page.fill('#ch-text', '');
  await page.locator('#ch-text').pressSequentially('/exp');
  await page.press('#ch-text', 'Enter');
  await page.locator('dialog.mid textarea').fill('tides');
  await page.locator('dialog.mid').getByRole('button', { name: 'Use it' }).click();
  assert.equal(await page.inputValue('#ch-text'), 'Explain tides to me.');
  // a folder, a tag, the archive
  const row = page.locator('.ch-row', { hasText: 'How do I restart' });
  const menu = async (...names) => { await row.hover(); await row.locator('.ch-more').click(); for (const name of names) await page.getByRole('menuitem', { name }).click(); };
  await menu('Move to folder', 'New folder');
  await page.fill('#ch-dlg-in', 'House');
  await page.click('#ch-dlg-ok');
  await page.locator('.ch-folder', { hasText: 'House' }).waitFor();
  await page.locator('.ch-row.in', { hasText: 'How do I restart' }).waitFor();
  await menu('Tags');
  await page.fill('#ch-dlg-in', 'warm, winter');
  await page.click('#ch-dlg-ok');
  await row.getByText('#warm').waitFor();
  await shot(page, 'chat-organised');
  await menu('Archive');
  await row.waitFor({ state: 'detached' });
  await page.fill('#ch-find', '#winter');
  await row.waitFor();
  await menu('Back into the list');
  await page.fill('#ch-find', '');
  await page.press('body', 'Control+Shift+O');
  await page.waitForURL(/\/chat$/);
  await done(page);
});

test('the activity timer of an agent: set, shown, off; never without a session', async () => {
  const { ctx, page, st, card } = await agentPage();
  const sets = [];
  let now = { on: false, minutes: 10, max: 10, text: 'Go on', from: null, to: null, stopWhenDone: true, sent: 0, state: 'off', why: null };
  st.cards = [card('a', { provider: 'claude' }), card('b')];
  await page.route('**/api/status', (r) => r.fulfill({ json: { now: Date.now(), timeZone: 'UTC', running: true, cards: st.cards, needsYou: [], controls: { readOnly: false, readOnlySessions: [] }, timers: now.on ? { a: now } : {} } }));
  await page.route('**/api/nudge*', (r) => { if (r.request().method() === 'POST') { const b = r.request().postDataJSON(); sets.push(b); now = { ...now, ...b.changes, state: b.changes.on ? 'waiting' : 'off' }; } return r.fulfill({ json: now }); });
  await page.locator('#ch-acts [data-do=timer]').click();
  await page.getByLabel('Wake it after (minutes)').fill('5');
  await page.getByRole('button', { name: 'Switch on' }).click();
  await page.getByText('writes to it after 5 min without activity').waitFor();
  assert.equal(sets[0].s, 'a');
  assert.deepEqual([sets[0].changes.on, sets[0].changes.minutes, sets[0].changes.max], [true, 5, 10]);
  await page.locator('#ch-acts [data-do=timer]').click();
  await page.getByRole('button', { name: 'Switch off' }).click();
  await page.getByText('writes to it after').waitFor({ state: 'detached' });
  assert.deepEqual(sets[1], { s: 'a', changes: { on: false } });
  assert.deepEqual(page.errors, []);
  await ctx.close();
});

test('the team of a development: rules per kind of task, two workers of one program, own instructions; changed while it runs', async () => {
  const page = await open('/chat');
  await mode(page, 'Development');
  await page.getByText('The lead decides who does what').waitFor();
  await page.locator('[data-do=crew]').click();
  const sheet = page.locator('dialog.team');
  await sheet.getByText('My rules decide').click();
  assert.equal(await sheet.locator('.tworker').count(), 2, 'begins with the programs there are');
  await sheet.getByRole('button', { name: '+ Add a worker' }).click();
  await sheet.getByRole('button', { name: 'Use this' }).click();
  await sheet.getByText('Every worker needs a name.').waitFor();
  const third = sheet.locator('.tworker').nth(2);
  await third.getByPlaceholder('Name').fill('Quick');
  await third.locator('select').first().selectOption({ label: 'Small' });
  await third.locator('select').nth(1).selectOption({ label: 'Low effort' });
  await sheet.getByLabel('Tests', { exact: true }).selectOption({ label: 'Quick' });
  await sheet.getByLabel('Tests, if the first can’t').selectOption({ label: 'else Codex' });
  await sheet.getByLabel('How many tasks at once').selectOption('3');
  await sheet.getByText('This machine allows 2 steps at a time').waitFor();
  await shot(page, 'chat-team');
  await sheet.getByRole('button', { name: 'Use this' }).click();
  await page.getByText('By your rules: Claude Code, Codex, Quick · up to 3 tasks at once').waitFor();
  await page.getByText('Options').waitFor(); // the project was checked again
  await page.fill('#ch-text', 'With a team');
  await page.press('#ch-text', 'Enter');
  await page.waitForURL(/\?dev=/);
  const id = new URL(page.url()).searchParams.get('dev');
  const { team, parallel } = orch.store.dev(id).options;
  assert.deepEqual([team.mode, parallel, team.rules, team.workers[2].name, team.workers[2].provider, team.workers[2].model, team.workers[2].effort], ['rules', 3, { tests: ['w3', 'w2'] }, 'Quick', 'claude', 'small', 'low']);
  await page.locator('#ch-panel [data-do=crew]').click();
  await sheet.getByText('The lead decides', { exact: true }).first().click();
  await sheet.getByLabel('How many tasks at once').selectOption('1');
  await sheet.getByRole('button', { name: 'Use it from the next task on' }).click();
  await sheet.waitFor({ state: 'detached' });
  assert.deepEqual([orch.store.dev(id).options.team.mode, orch.store.dev(id).options.parallel], ['auto', 1]);
  await orch.devs.end(id);
  // the standard for new developments, on all devices
  await page.goto(`${base}/chat?new=team`);
  await sheet.getByText('The lead picks from my list').click();
  await sheet.getByText('My standard for new developments').click();
  await sheet.getByRole('button', { name: 'Use this' }).click();
  await sheet.waitFor({ state: 'detached' });
  assert.equal(s.cfg.dev.team.mode, 'pick');
  await page.goto(`${base}/settings#dev`);
  await page.getByText('The lead picks from Claude Code, Codex').waitFor();
  await done(page);
});

test('the setup assistant: chosen in Settings, changes a setting with Undo, waits for a click, shows a download', async () => {
  const page = await open('/chat?setup');
  await page.getByText('Choose first which AI does this').waitFor();
  assert.ok(await page.locator('#ch-text').isDisabled());
  await page.goto(`${base}/settings#helper`);
  await page.locator('#f-helper-model option[value="local:llama.cpp:m1"]').waitFor({ state: 'attached' });
  await page.locator('#f-helper-model').selectOption('local:llama.cpp:m1');
  await page.locator('#save').click();
  await page.getByText('Saved', { exact: false }).first().waitFor();
  assert.equal(s.cfg.helper.model, 'local:llama.cpp:m1');
  const act = (tool, input, say = '') => ({ say, actions: [{ tool, input: JSON.stringify(input) }] });
  const answers = [act('settings', { search: 'theme' }), act('change_settings', { changes: { 'ui.theme': 'light' } }), { say: `It is light now. ${EVIL}`, actions: [] },
    act('change_settings', { changes: { 'controls.readOnly': true } }), { say: 'Read-only it is.', actions: [] }, act('download', { repo: 'someone/Coder-GGUF', files: ['x'] }), { say: 'It is here.', actions: [] }];
  const plan = llm.state.plan;
  llm.state.plan = () => answers.shift() || { say: 'Nothing more.', actions: [] };
  try {
    await page.goto(`${base}/chat?setup`);
    await page.getByText('What should be different?').first().waitFor();
    await shot(page, 'setup-start');
    await page.fill('#ch-text', 'make it light');
    await page.press('#ch-text', 'Enter');
    await page.getByText('It is light now.').waitFor();
    assert.equal(s.cfg.ui.theme, 'light');
    await page.locator('.hs.done').getByRole('button', { name: 'Undo' }).click();
    await page.getByText('Taken back.').waitFor();
    assert.notEqual(s.cfg.ui.theme, 'light');
    await page.fill('#ch-text', 'read-only please');
    await page.press('#ch-text', 'Enter');
    await page.locator('.hs.ask').getByText('Read-only', { exact: false }).first().waitFor();
    assert.equal(s.cfg.controls.readOnly, false);
    await shot(page, 'setup-ask');
    await page.getByRole('button', { name: 'Yes, do it' }).click();
    await page.getByText('Read-only it is.').waitFor();
    assert.equal(s.cfg.controls.readOnly, true);
    helper.change({ 'controls.readOnly': null });
    await page.fill('#ch-text', 'get a coder');
    await page.press('#ch-text', 'Enter');
    await page.getByText('Download 20.0 GB from Hugging Face').waitFor();
    await page.getByRole('button', { name: 'Yes, do it' }).click();
    await page.getByText('5.0 GB of 20.0 GB, 50 MB/s, about 5 minutes left').waitFor();
    await shot(page, 'setup-download');
    download.state = 'done';
    await page.getByText('It is here.').waitFor();
    await fits(page, 'setup assistant');
    await page.setViewportSize({ width: 375, height: 760 });
    await fits(page, 'setup assistant on a phone');
    await shot(page, 'setup-phone');
    await page.reload();
    await page.getByText('It is here.').waitFor();
    await page.getByRole('button', { name: 'Start again' }).click();
    await page.locator('#ch-dlg').getByRole('button', { name: 'Start again' }).click();
    await page.getByText('What should be different?').first().waitFor();
  } finally { llm.state.plan = plan; }
  await done(page);
});
