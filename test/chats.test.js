// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — the Chat page's server side: chats with a local model, an agent's conversation.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import { Chats } from '../src/chats.js';
import { normalizeConfig } from '../src/config.js';
import { History } from '../src/history.js';
import { Library } from '../src/library.js';
import { Nudges } from '../src/nudge.js';
import { fakeLlm } from './fixtures/fake-llm.mjs';

const MODEL = 'llama.cpp:m1';
const open = [];
let tmp;
let n = 0;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-chats-')); });
after(() => { for (const x of open) x.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function setup(llm = {}, raw = {}) {
  const fake = await fakeLlm({ llama: [{ id: 'm1' }], ...llm });
  open.push(fake);
  const cfg = normalizeConfig({ stateDir: path.join(tmp, `s${++n}`), timeZone: 'UTC', ask: { ollama: '', llamaCpp: fake.url }, ...raw });
  cfg.local.titles = false;
  const library = new Library(cfg);
  return { ...fake, cfg, library, chats: new Chats(cfg, { library }) };
}
async function send(chats, o) {
  const out = { text: '' };
  for await (const e of chats.send({ model: MODEL, ...o })) { if (e.type === 'text') out.text += e.text; else out[e.type] = e; }
  return out;
}

test('changes made while choosing a model are kept', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let release;
  const llm = {
    model: () => new Promise((resolve) => { release = () => resolve({ id: MODEL, context: 4096, label: 'Model' }); }),
    async *chat() { yield 'Answer'; return { cut: false }; },
  };
  const cfg = normalizeConfig({ stateDir: dir, timeZone: 'UTC' });
  const library = new Library(cfg), chats = new Chats(cfg, { llm, library });
  const instruction = library.saveInstruction({ name: 'Rules', text: 'Be brief.' });
  const id = crypto.randomUUID();
  chats.save({ id, title: 'Old', created: 1, updated: 1, messages: [] });
  const pending = send(chats, { id, text: 'Question' });
  chats.rename(id, 'New');
  chats.setControls(id, { temperature: 0.3 });
  chats.setUse(id, { instructions: [instruction] });
  release();
  await pending;
  const saved = chats.get(id);
  assert.equal(saved.title, 'New');
  assert.equal(saved.own.temperature, 0.3);
  assert.deepEqual(saved.use.instructions, [instruction]);
  assert.deepEqual(saved.told.instructions, ['Rules']);
  assert.deepEqual(saved.messages.map((m) => m.text), ['Question', 'Answer']);
});

test('a chat is kept, goes on with what was said, and can be renamed and deleted', async () => {
  const { chats, state, cfg } = await setup({ answer: () => ['Grüezi, ', '**hello**'] });
  const a = await send(chats, { text: 'Hello\nthere' });
  assert.equal(a.text, 'Grüezi, **hello**');
  const { id } = a.chat.chat;
  await send(chats, { id, text: 'And now?' });
  assert.deepEqual(state.asked[1].messages.map((m) => [m.role, m.content]).slice(1), [['user', 'Hello\nthere'], ['assistant', 'Grüezi, **hello**'], ['user', 'And now?']]);
  assert.equal(chats.list()[0].title, 'Hello there');
  assert.equal(chats.list()[0].count, 4);
  assert.equal(chats.list()[0].messages, undefined, 'the list has no texts');
  assert.equal(fs.statSync(path.join(cfg.stateDir, 'chats', `${id}.json`)).mode & 0o777, 0o600);
  chats.rename(id, 'Greeting');
  assert.equal(chats.get(id).title, 'Greeting');
  chats.remove(id);
  assert.deepEqual(chats.list(), []);
  for (const bad of ['../../config', '', null, `${id}/..`, id]) assert.throws(() => chats.get(bad), { status: 404 });
});

test('a long chat: the oldest messages are left out, never the question', async () => {
  const { chats, state } = await setup({ ctx: 4096, llama: [{ id: 'm1' }] });
  const { chat } = await send(chats, { text: 'first '.repeat(1000) });
  await send(chats, { id: chat.chat.id, text: 'second '.repeat(900) });
  const said = state.asked[1].messages;
  assert.equal(said[1].role, 'user');
  assert.match(said.at(-1).content, /^second/);
  assert.ok(!JSON.stringify(said).includes('first'));
});

test('questions without an answer are joined: some models only take turns', async () => {
  const { chats, state } = await setup({ answer: () => [] });
  const { chat } = await send(chats, { text: 'one' }).catch(() => ({ chat: { chat: chats.list()[0] } }));
  state.answer = () => ['fine'];
  await send(chats, { id: chat.chat.id, text: 'two' });
  const said = state.asked.at(-1).messages;
  assert.deepEqual(said.map((m) => m.role), ['system', 'user']);
  assert.match(said[1].content, /one\n\ntwo/);
});

test('stopped or broken off: what was written stays, marked; one answer at a time', async () => {
  const { chats } = await setup({ delay: 40, answer: () => Array(50).fill('word ') });
  const stop = new AbortController();
  const it = chats.send({ model: MODEL, text: 'Go', signal: stop.signal });
  const id = (await it.next()).value.chat.id;
  await it.next();
  await assert.rejects(async () => { for await (const x of chats.send({ id, model: MODEL, text: 'Again' })) void x; }, /already being written/);
  assert.throws(() => chats.remove(id), /being written/);
  stop.abort();
  await it.return?.();
  const c = chats.get(id);
  assert.equal(c.messages.length, 2);
  assert.equal(c.messages[1].cut, true);
  assert.equal(chats.busy.size, 0);
});

test('what a chat is told: about you, an assistant, instructions, passages of documents with their source', async () => {
  const { chats, state, cfg, library } = await setup();
  cfg.you = { on: true, name: 'Kim', about: 'Bakes bread', style: 'Short' };
  cfg.local.models[MODEL] = { system: 'MODEL-RULE', temperature: 0.2, topK: 7 };
  const instruction = library.saveInstruction({ name: 'Tone', text: 'Be kind.' });
  const base = library.saveKnowledge({ name: 'Recipes' });
  library.addFile(base, 'sourdough.md', Buffer.from('Sourdough needs a starter that is fed daily.'));
  library.addFile(base, 'cake.md', Buffer.from('A cake needs eggs.'));
  const assistant = library.saveAssistant({ name: 'Baker', model: `local:${MODEL}`, text: 'You are a baker.', instructions: [instruction], knowledge: [base] });
  const { chat } = await send(chats, { text: 'How do I feed the starter?', use: { assistant }, own: { system: 'OWN-RULE', temperature: 1.1 } });
  const asked = state.asked[0];
  const system = asked.messages[0].content;
  for (const x of ['Kim', 'Bakes bread', 'You are a baker.', 'Be kind.', 'MODEL-RULE', 'OWN-RULE', 'fed daily', 'sourdough.md']) assert.ok(system.includes(x), x);
  assert.ok(!system.includes(cfg.stateDir), 'no path of this machine');
  assert.deepEqual([asked.temperature, asked.top_k], [1.1, 7]);
  const c = chats.get(chat.chat.id);
  assert.deepEqual(c.messages[1].sources, [{ base: 'Recipes', file: 'sourdough.md' }]);
  assert.deepEqual(c.told, { assistant: 'Baker', id: c.told.id, instructions: ['Tone'], knowledge: ['Recipes'] });
  assert.ok(!JSON.stringify(chats.list()).includes('OWN-RULE'));
  // what was chosen is gone: the chat goes on without it
  library.removeKnowledge(base); library.remove('assistants', assistant);
  await send(chats, { id: chat.chat.id, text: 'And now?' });
  assert.ok(!state.asked[1].messages[0].content.includes('You are a baker.'));
  chats.setControls(chat.chat.id, { temperature: null });
  await send(chats, { id: chat.chat.id, text: 'Again' });
  assert.equal(state.asked[2].temperature, 0.2);
  assert.throws(() => chats.setControls(chat.chat.id, { temperature: 9 }), { status: 400 });
  assert.throws(() => chats.setControls(chat.chat.id, { label: 'x' }), { status: 400 });
  await assert.rejects(send(chats, { text: 'x', use: { assistant } }), { status: 404 });
});

test('another answer keeps the earlier one, also when it fails; an edited message drops what came after; copies', async () => {
  const { chats, state } = await setup({ answer: () => ['first answer'] });
  const { chat } = await send(chats, { text: 'Question' });
  const { id } = chat.chat;
  state.answer = () => ['second answer'];
  await send(chats, { id, again: true });
  let m = chats.get(id).messages;
  assert.deepEqual([m.length, m[1].text, m[1].versions.map((v) => v.text)], [2, 'second answer', ['first answer']]);
  state.answer = () => [];
  await assert.rejects(send(chats, { id, again: true }));
  m = chats.get(id).messages;
  assert.deepEqual([m.length, m[1].text, m[1].versions.map((v) => v.text)], [2, 'second answer', ['first answer']]);
  state.answer = () => ['fine'];
  await send(chats, { id, text: 'More' });
  const copy = chats.copy(id, 2);
  assert.equal(chats.get(copy).messages.length, 2);
  await send(chats, { id, from: 0, text: 'Better question' });
  assert.deepEqual(chats.get(id).messages.map((x) => x.text), ['Better question', 'fine']);
  await assert.rejects(send(chats, { id, from: 1, text: 'x' }), { status: 409 });
  assert.equal(chats.take([{ title: '', messages: [{ role: 'user', text: 'Old question', time: null }] }, { title: 'empty', messages: [] }]), 1);
  assert.ok(chats.list().some((c) => c.title === 'Old question'));
  assert.equal(chats.removeAll(), 3);
});

test('API: login, origin, sizes; the texts stay out of the action log; the conversation of an agent in pages', async () => {
  const { cfg } = await setup();
  const password = 'chat-test-password';
  const salt = crypto.randomBytes(16);
  Object.assign(cfg, { passwordHash: `scrypt$${salt.toString('base64')}$${crypto.scryptSync(password, salt, 32).toString('base64')}`, cookieSecret: 'z'.repeat(40), secureCookie: false, tmuxSocket: path.join(tmp, 'none.sock') });
  const history = await new History(cfg).open();
  open.push(history);
  for (let i = 0; i < 130; i++) history.add('shop', { uid: `u${i}`, time: 1e12 + (i >> 1), kind: i % 2 ? 'reply' : 'prompt', title: `t${i}`, detail: `text ${i}` });
  history.add('shop', { uid: 'x', time: 1e12 + 900, kind: 'attention', title: 'Finished' });
  history.add('book', { uid: 'y', time: 1e12, kind: 'prompt', title: 'other' });
  const nudges = new Nudges(cfg, { send: async () => null });
  const server = createServer(cfg, { history, nudges });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  open.push({ close: () => { server.close(); server.closeAllConnections(); } });
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' };
  for (const p of ['/api/chats', '/api/talk?s=shop', '/api/chats/models']) assert.equal((await fetch(base + p)).status, 401);
  assert.equal((await fetch(`${base}/chat`, { redirect: 'manual' })).status, 302);
  const cookie = (await fetch(`${base}/api/login`, { method: 'POST', headers: H, body: JSON.stringify({ password }) })).headers.get('set-cookie').split(';')[0];
  const get = async (p) => (await fetch(base + p, { headers: { cookie } })).json();
  const post = (p, body, h = H) => fetch(base + p, { method: 'POST', headers: { ...h, cookie }, body: JSON.stringify(body) });

  const last = await get('/api/talk?s=shop');
  assert.equal(last.more, true);
  assert.deepEqual([last.items.length, last.items[0].title, last.items.at(-1).title], [120, 't10', 't129']);
  const first = await get(`/api/talk?s=shop&before=${last.items[0].time}-${last.items[0].id}`);
  assert.deepEqual([first.more, first.items.length, first.items.at(-1).title], [false, 10, 't9']);
  assert.equal((await fetch(`${base}/api/talk?s=../x`, { headers: { cookie } })).status, 400);

  assert.deepEqual((await get('/api/chats/models')).models.map((m) => m.id), [MODEL]);
  assert.equal((await post('/api/chats/send', { model: MODEL, text: 'hi' }, { 'Content-Type': 'application/json' })).status, 403);
  assert.equal((await post('/api/chats/send', { model: MODEL, text: 'x'.repeat(20001) })).status, 400);
  const lines = (await (await post('/api/chats/send', { model: MODEL, text: 'a private thought' })).text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([lines[0].type, lines.at(-1).type], ['chat', 'done']);
  const wrong = (await (await post('/api/chats/send', { model: 'llama.cpp:gone', text: 'hi' })).text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(wrong.at(-1).type, 'error');
  assert.equal((await get(`/api/chats/one?id=${lines[0].chat.id}`)).chat.messages.length, 2);
  const logged = fs.readdirSync(cfg.stateDir, { recursive: true }).filter((f) => /action/i.test(f)).map((f) => { try { return fs.readFileSync(path.join(cfg.stateDir, f), 'utf8'); } catch { return ''; } }).join('');
  assert.ok(!logged.includes('private thought'));

  // the settings area
  for (const p of ['/api/library', '/api/shelf', '/api/export?key=agent:shop', '/api/nudge?s=shop']) assert.equal((await fetch(base + p)).status, 401);
  assert.equal((await post('/api/library/prompt', { name: 'a', text: 'b' }, { 'Content-Type': 'application/json' })).status, 403);
  const made = await (await post('/api/library/instruction', { name: 'Rules', text: 'Be brief' })).json();
  assert.equal((await get(`/api/library/instruction?id=${made.id}`)).text, 'Be brief');
  await post('/api/library/assistant', { name: 'A', model: `local:${MODEL}`, instructions: [made.id] });
  const all = await get('/api/library/all');
  assert.deepEqual(all.assistants[0].instructions, ['Rules']);
  const again = await (await post('/api/library/import', all)).json();
  assert.deepEqual([again.added, again.left.length], [0, 2]);
  assert.equal((await post('/api/library/instruction-delete', { id: made.id })).status, 200);
  assert.equal((await get('/api/library')).instructions.length, 0);
  const b2 = await (await post('/api/library/knowledge', { name: 'Docs' })).json();
  const up = await fetch(`${base}/api/library/upload?base=${b2.id}&name=${encodeURIComponent('../notes.md')}`, { method: 'POST', headers: { cookie, 'X-Coord-Dash': '1' }, body: 'Some notes' });
  assert.equal((await up.json()).name, 'notes.md');
  assert.equal((await fetch(`${base}/api/library/upload?base=${b2.id}&name=.env`, { method: 'POST', headers: { cookie, 'X-Coord-Dash': '1' }, body: 'x' })).status, 403);
  assert.equal((await post('/api/shelf/mark', { key: 'agent:shop', changes: { pinned: true, title: 'My shop' } })).status, 200);
  assert.equal((await get('/api/shelf')).marks['agent:shop'].title, 'My shop');
  const md = await (await fetch(`${base}/api/export?key=agent:shop`, { headers: { cookie } })).text();
  assert.match(md, /^# My shop/);
  assert.ok(md.includes('text 0') && md.includes('text 129'));
  const json = await (await fetch(`${base}/api/export?key=agent:shop&as=json`, { headers: { cookie } })).text();
  const taken = await fetch(`${base}/api/import`, { method: 'POST', headers: { cookie, 'X-Coord-Dash': '1' }, body: json });
  assert.deepEqual(await taken.json(), { chats: 1 });
  assert.equal((await fetch(`${base}/api/export?key=agent:../x`, { headers: { cookie } })).status, 404);
  assert.equal((await (await post('/api/nudge', { s: 'shop', changes: { on: true, minutes: 5 } })).json()).minutes, 5);
  assert.equal((await get('/api/status')).timers.shop.on, true);
  cfg.controls.readOnly = true;
  assert.equal((await post('/api/nudge', { s: 'shop', changes: { on: true } })).status, 423);
  assert.equal((await post('/api/nudge', { s: 'shop', changes: { on: false } })).status, 200, 'switching off is always possible');
});

test('titles by the model; temporary and old chats go by themselves, pinned ones stay', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-tidy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const said = [];
  const llm = {
    model: async () => ({ id: MODEL, context: 4096, label: 'Model' }),
    async *chat(m, { messages }) { said.push(messages); yield /Write a title/.test(messages[0].content) ? '"Heating in winter".\nMore' : 'Answer'; return { cut: false }; },
  };
  let now = Date.UTC(2026, 0, 1);
  const day = 86400000;
  const cfg = normalizeConfig({ stateDir: dir, timeZone: 'UTC' });
  const pins = new Set();
  const chats = new Chats(cfg, { llm, now: () => now, pinned: (id) => pins.has(id) });
  const start = async (o = {}) => { let id; for await (const e of chats.send({ model: MODEL, text: 'How do I heat?', ...o })) if (e.type === 'chat') id = e.chat.id; await new Promise((ok) => setTimeout(ok, 20)); return id; };
  const [a, temp, pinned] = [await start(), await start({ temp: true }), await start({ temp: true })];
  assert.equal(chats.get(a).title, 'Heating in winter');
  chats.rename(a, 'Mine');
  for await (const _ of chats.send({ id: a, model: MODEL, text: 'More' })) { /* until it is over */ }
  await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(chats.get(a).title, 'Mine', 'only a new chat is named');
  cfg.local.titles = false;
  assert.equal(chats.get(await start()).title, 'How do I heat?');
  pins.add(pinned);
  now += 1.1 * day;
  chats.tidy();
  assert.deepEqual([a, temp, pinned].map((id) => chats.list().some((c) => c.id === id)), [true, false, true]);
  now += 400 * day;
  chats.tidy();
  assert.equal(chats.list().length, 3, '0 days = everything is kept');
  cfg.local.keepDays = 365;
  chats.tidy();
  assert.deepEqual(chats.list().map((c) => c.id), [pinned]);
});
