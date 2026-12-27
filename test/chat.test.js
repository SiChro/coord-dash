// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, source } from './fixtures/page.mjs';

test('opening another conversation releases departed text and repopulates Copy text', async () => {
  const p = page('files');
  p.ctx.document.body.dataset = {};
  p.ctx.matchMedia = () => ({ matches: false });
  // Run the real navigation function with simple views: no layout or model server is needed.
  p.run("const org = { close() {} }, drafts = {}, box = {}, picker = { close() {} }, sending = new Set(), drawn = new Map(), texts = new Map(); let at, serial = 0, view, atEnd, jump; const here = () => ({ kind: 'agent', id: 'beta' }); const draftName = () => 'beta'; const views = { agent: () => ({ draw() { texts.set('beta-message', 'new text'); }, async load() {} }) }; const side = () => {}, panel = () => {}, say = () => {}, top = () => {}, composer = () => {}, fillBox = () => {}, drawList = () => {}; for (let i = 0; i < 1000; i++) texts.set('old-' + i, 'x'.repeat(10000)); drawn.set('old', {});");
  const src = source('chat');
  p.run(src.slice(src.indexOf('async function open() {'), src.indexOf('(async () => {\n  try { await Promise.all([lists()')));
  await p.run('open()');
  assert.equal(p.run('texts.size'), 1);
  assert.equal(p.run("texts.get('beta-message')"), 'new text');
  assert.equal(p.run('drawn.size'), 0);
});
