// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { allowed } from '../src/gate.js';

test('Settings allows catalogue reads while chat operations remain restricted', () => {
  const person = (rights) => ({ may: (right) => rights.includes(right) });
  const settings = person(['settings']);
  for (const path of ['/api/chats/models', '/api/models']) {
    assert.equal(allowed(settings, 'GET', path), true, path);
    assert.equal(allowed(settings, 'POST', path), false, path);
    assert.equal(allowed(person([]), 'GET', path), false, path);
  }
  for (const path of ['/api/chats', '/api/chats/one', '/api/chats/send', '/api/started/start']) {
    for (const method of ['GET', 'POST']) assert.equal(allowed(settings, method, path), false, `${method} ${path}`);
  }
  assert.equal(allowed(person(['chat']), 'GET', '/api/chats/models'), true);
  assert.equal(allowed(person(['chat']), 'POST', '/api/chats/send'), true);
});

test('Settings sees configurable catalogue entries without chat model permission', async () => {
  const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ cfg: { local: { models: { hidden: { hidden: true } } }, ask: {} }, chats: { llm: { models: async () => ({ models: [{ id: 'visible' }, { id: 'hidden' }] }) } } });
  vm.runInContext(src.slice(src.indexOf('  const localModels ='), src.indexOf('  const watchers =')), ctx);
  ctx.me = { may: (right) => right === 'settings', model: () => false };
  assert.deepEqual(Array.from((await vm.runInContext('localModels(me, true)', ctx)).models, (m) => m.id), ['visible', 'hidden']);
  assert.deepEqual(Array.from((await vm.runInContext('localModels(me)', ctx)).models, (m) => m.id), ['visible']);
  ctx.me = { may: () => false, model: (id) => id === 'visible' };
  assert.deepEqual(Array.from((await vm.runInContext('localModels(me, true)', ctx)).models, (m) => m.id), ['visible']);
});
