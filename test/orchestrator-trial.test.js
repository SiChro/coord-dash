// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// scripts/orchestrator-check.mjs: a project's checks, tried without any AI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { essence, tryChecks } from '../scripts/orchestrator-check.mjs';
import { CHECKS, fingerprint, NoSandbox, RealChecks, setup } from './fixtures/orchestrator/harness.mjs';

async function trial(o, name = 'price-labels', sandbox = new NoSandbox()) {
  const s = setup(o);
  const before = fingerprint(s.dir);
  const lines = [];
  const ok = await tryChecks(s.cfg, name, { sandbox, print: (l) => lines.push(l), tmpBase: path.join(s.tmp, 'cache') });
  assert.equal(fingerprint(s.dir), before, 'the project is not touched');
  assert.deepEqual([fs.readdirSync(path.join(s.tmp, 'cache')), fs.readdirSync(s.tmp).filter((f) => /\.prompt$|\.count$/.test(f)), fs.readdirSync(s.cfg.stateDir)], [[], [], []], 'nothing is left, no AI was started, the state of coord-dash is not touched');
  return { ok, text: lines.join('\n') };
}

// (as in orchestrator-space.test.js: where no sandbox can work, the rest is still tested)
const real = new RealChecks();
const works = (await real.selfTest(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-trial-'))))).ok;

test(`a trial passes ${works ? 'in the real sandbox' : '(no sandbox here)'}, also before any provider is allowed; leaveOut counts`, async () => {
  const { ok, text } = await trial({ files: { 'dump/a.sql': 'x' }, project: { providers: [], leaveOut: ['dump'] } }, 'price-labels', works ? real : new NoSandbox());
  assert.ok(ok, text);
  assert.match(text, /Copy: 4 files\. Left out: 1 by leaveOut/);
  assert.match(text, /OK +tests: 1 of 1 tests passed, 0 skipped/);
});

test('a trial names what fails, and what would stop a run', async () => {
  const bad = await trial({ project: { checks: [...CHECKS, { id: 'py', argv: ['/bin/sh', '-c', 'echo "FAILED tests/test_a.py::test_b - no file"; echo "1 failed, 2 passed in 0.1s"; exit 1'], tests: true }] } });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /FAILED py: 2 of 3 tests passed[\s\S]*FAILED tests\/test_a\.py::test_b - no file[\s\S]*Not ready yet/);
  const typo = await trial({ project: { leaveOut: ['dmup'] } });
  assert.deepEqual([typo.ok, /"dmup" matches no file: a run would not start/.test(typo.text)], [false, true]);
  assert.equal(await tryChecks({ orchestrator: { projects: {}, problems: [] } }, 'x', { print: () => {} }), false);
  assert.deepEqual(essence('a\nFAILED x\nFAILED x\nend').named, ['FAILED x']);
});
