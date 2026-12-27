// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, el, Node } from './fixtures/page.mjs';

test('knowledge drafts survive document switches; saving or cancelling one keeps the others', async () => {
  const lib = { assistants: [], instructions: [], prompts: [], knowledge: [{ id: 'base', name: 'Manuals', files: ['A', 'B'].map((id) => ({ id, name: id + '.txt', text: true, size: 5 })) }] };
  const texts = { A: 'old A', B: 'old B' };
  let items;
  const root = new Node();
  const p = page('workspace', { el, root, library: () => lib, menu: (list) => { items = list; }, call: async (url, body) => {
    if (body) { texts[body.id] = body.text; return { id: body.id }; }
    return { text: texts[new URL(url, 'http://x').searchParams.get('id')] };
  } });
  p.run('ws = CoordDash.workspace({ el, root, library, call, menu, reload: async () => {}, ask: async () => true })');
  await p.run("ws.open('?tab=knowledge&id=base')");
  const settle = () => new Promise((ok) => setImmediate(ok));
  const file = async (id) => { await root.querySelectorAll('.ws-file').find((n) => n.textContent.startsWith(id + '.txt')).click(); await settle(); };
  const button = (text) => root.querySelector('.ws-view').querySelectorAll('button').find((n) => n.textContent === text);
  const type = async (text) => { const ta = root.querySelector('textarea'); ta.value = text; await ta.fire('input'); };
  await file('A'); await button('Edit').click(); await type('UNSAVED A');
  await file('B'); await button('Edit').click(); await type('UNSAVED B');
  await file('A');
  assert.equal(root.querySelector('textarea').value, 'UNSAVED A');
  await button('Save').click();
  assert.equal(texts.A, 'UNSAVED A');
  await p.run("ws.open('?tab=models')");
  await p.run("ws.open('?tab=knowledge&id=base')");
  await file('B');
  assert.equal(root.querySelector('textarea').value, 'UNSAVED B');
  await button('Cancel').click();
  await settle();
  await button('Edit').click();
  assert.equal(root.querySelector('textarea').value, 'old B');
  await button('Cancel').click();
  await root.querySelectorAll('button').find((n) => n.textContent === '＋ Add').click();
  await items.find((x) => x.text === 'Write a text…').run();
  const name = root.querySelector('.ws-view').querySelector('input');
  name.value = 'New notes'; await name.fire('input');
  await type('new draft');
  await file('A');
  await root.querySelectorAll('button').find((n) => n.textContent === '＋ Add').click();
  await items.find((x) => x.text === 'Write a text…').run();
  assert.equal(root.querySelector('.ws-view').querySelector('input').value, 'New notes');
  assert.equal(root.querySelector('textarea').value, 'new draft');
});
