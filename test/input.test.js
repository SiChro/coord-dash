// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import { Input } from '../src/input.js';

test('queued input gives the final session identity to its safety check', async () => {
  const input = new Input({});
  input.look = async () => ({ pid: 123, pane: '%1', screen: ['ready'], claude: true, kind: 'claude', box: { text: '' } });
  input.type = async () => { throw new Error('must not type'); };
  assert.equal(await input.queued('agent', 'hello', (look) => { assert.equal(look.pid, 123); return false; }), 'no longer wanted');
});

test('Enter rechecks read-only mode and account rights after the fresh look', async () => {
  for (const right of [false, true]) {
    const cfg = { controls: { readOnly: false, readOnlySessions: [] } };
    const input = new Input(cfg);
    let may = true, typed = false;
    const look = { pane: '%1', kind: 'claude' };
    input.look = async () => {
      if (typed) { if (right) may = false; else cfg.controls.readOnly = true; }
      return look;
    };
    input.type = async () => { typed = true; };
    await assert.rejects(Input.as(() => may, () => input.send('agent', 'hello', true)), (e) => e.code === 'typed' && /write access has changed/.test(e.message));
    assert.equal(typed, true);
  }
});

test('literal draft borders prevent queued input', async () => {
  const { promptBox } = await import('../src/state.js');
  for (const text of ['|', '│', '┃', 'a|b']) {
    const box = promptBox(['────────', `> ${text}`, '────────']);
    assert.equal(box.text, text);
    assert.match(Input.notReady({ claude: true, kind: 'claude', box }), /unsent text/);
  }
});
