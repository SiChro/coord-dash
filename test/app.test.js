// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { source, deferred } from './fixtures/page.mjs';

function live(owner = false) {
  const urls = [], timers = [], saved = [];
  const panels = new Map();
  class EventSource {
    constructor(url) { urls.push(url); this.readyState = 2; }
    addEventListener() {}
    close() { this.closed = true; }
  }
  const ctx = vm.createContext({ panels, EventSource, document: { hidden: false, fonts: { ready: Promise.resolve(), addEventListener() {} } }, CoordDash: { me: { owner }, startFailed() {} }, setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {}, setState() {}, api: async () => ({ configured: ['alpha'], running: ['alpha'] }), onViewport() {}, refreshAdd() {}, focusFromUrl() {}, refreshControls() {}, store: { get: () => ['alpha', 'beta'], set: (v) => saved.push([...v]) } });
  const add = (name) => panels.set(name, { el: { querySelector: () => ({ click: () => { panels.delete(name); ctx.store.set([...panels.keys()]); } }) } });
  ctx.addPanel = add;
  ctx.render = () => {};
  const src = source('app');
  vm.runInContext(src.slice(src.indexOf('let stream = null;'), src.indexOf('const { drafts }')), ctx);
  return { ctx, urls, timers, saved, panels, add, run: (s) => vm.runInContext(s, ctx), src };
}

test('Live reconnects with permitted panels after access is removed and saves the selection', async () => {
  const p = live();
  p.add('alpha'); p.add('beta');
  p.run("openStream(['alpha', 'beta'])");
  const old = p.run('stream.es');
  await old.onerror();
  assert.equal(old.closed, true);
  assert.deepEqual([...p.panels.keys()], ['alpha']);
  assert.deepEqual(p.saved.at(-1), ['alpha']);
  await p.timers.at(-1)();
  assert.match(p.urls.at(-1), /s=alpha$/);
});

test('Live discards revoked saved panels at startup, while the owner keeps offline panels', async () => {
  for (const owner of [false, true]) {
    const p = live(owner);
    const start = p.src.slice(p.src.lastIndexOf('(async () => {'), p.src.lastIndexOf('})();') + 5);
    await p.run(start);
    assert.deepEqual([...p.panels.keys()], owner ? ['alpha', 'beta'] : ['alpha']);
    assert.deepEqual(p.saved.at(-1), [...p.panels.keys()]);
  }
});

test('a late Live access check cannot replace a newer stream', async () => {
  const p = live(), wait = deferred();
  p.ctx.api = () => wait.promise;
  p.add('alpha'); p.add('beta');
  p.run("openStream(['alpha', 'beta'])");
  const error = p.run('stream.es.onerror()');
  p.run("openStream(['alpha'])");
  wait.resolve({ configured: ['alpha'], running: [] });
  await error;
  assert.equal(p.panels.size, 2);
  assert.equal(p.run('stream.es.closed'), undefined);
});
