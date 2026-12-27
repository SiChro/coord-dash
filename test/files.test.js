// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, source } from './fixtures/page.mjs';
import vm from 'node:vm';

test('Markdown links and images keep literal percent paths when decoding fails', () => {
  const p = page('files');
  vm.runInContext(source('md'), p.ctx);
  p.$('root').value = 'alpha';
  const box = p.run("markdownView('[Rates](100%.md) ![Chart](100%.png) [Space](a%20b.md) [Here](#100%)', 'docs/index.md')");
  const links = box.querySelectorAll('a');
  assert.match(links[0].href, /path=docs%2F100%25.md$/);
  assert.match(box.querySelector('img').src, /path=docs%2F100%25.png$/);
  assert.match(links[1].href, /path=docs%2Fa%20b.md$/);
  assert.doesNotThrow(() => links[2].listeners.click[0]({ preventDefault() {} }));
});
