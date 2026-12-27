// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Developments } from '../src/orchestrator/dev.js';

test('a removed reviewer cannot finish a review already under way', () => {
  const task = { id: 1, state: 'doing' };
  const run = { id: 'run', dev: 'dev', task: 1, state: 'reviewing', implementer: 'claude', reviewer: 'codex' };
  const team = { mode: 'pick', workers: [{ id: 'w1', name: 'Worker', provider: 'claude' }], rules: { review: ['w1'] } };
  const dev = { id: 'dev', lead: 'claude', options: { team } };
  const store = {
    currents: () => [run], ofDev: () => [task],
    update: (_table, _id, row) => Object.assign(task, row), event() {},
  };
  const devs = new Developments({ store, jobs: new Map([['run', {}]]) });
  assert.deepEqual(devs.refit(dev), ['run']);
  assert.equal(task.state, 'todo');
  assert.equal(task.worker, 'w1');
});
