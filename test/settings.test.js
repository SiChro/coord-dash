// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Settings, validate } from '../src/settings.js';

test('settings reject names that change object prototypes', () => {
  for (const type of ['matrix', 'pathmap', 'pinmap']) {
    const value = JSON.parse('{"__proto__":{}}');
    assert.throws(() => validate({ type }, value), { invalid: true });
  }
  const settings = Object.create(Settings.prototype);
  settings.byKey = new Map();
  settings.stored = {};
  const result = settings.update(JSON.parse('{"__proto__":true}'));
  assert.equal(result.errors.__proto__, 'This setting cannot be changed here.');
  assert.equal({}.polluted, undefined);
});
