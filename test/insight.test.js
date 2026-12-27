// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Insight } from '../src/insight.js';

async function folder(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'insight-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('storage counts known files, skips links and shares a cached walk', async (t) => {
  const dir = await folder(t);
  await fs.mkdir(path.join(dir, 'photos'));
  await fs.writeFile(path.join(dir, 'photos', 'one'), 'abc');
  await fs.writeFile(path.join(dir, 'history.db-wal'), '12');
  await fs.writeFile(path.join(dir, 'orchestrator.db'), 'x');
  await fs.symlink(path.dirname(dir), path.join(dir, 'photos', 'outside'));
  let now = 100;
  const insight = new Insight({ stateDir: dir }, { now: () => now });
  const [a, b] = await Promise.all([insight.storage(), insight.storage()]);
  assert.strictEqual(a, b);
  assert.equal(a.total, 6);
  assert.equal(a.parts.find((p) => p.id === 'photos').files, 1);
  assert.equal(a.parts.find((p) => p.id === 'history').bytes, 2);
  assert.equal(a.parts.find((p) => p.id === 'developments').bytes, 1);
  assert.ok(a.parts.find((p) => p.id === 'photos').oldest > 0);
  await fs.writeFile(path.join(dir, 'new'), '1234');
  assert.equal((await insight.storage()).total, 6);
  now += 60000;
  assert.equal((await insight.storage()).total, 10);
});

test('connections use fixed arguments, hide secrets and cache results', async () => {
  let calls = 0, now = 0;
  const insight = new Insight({ ask: { llamaCpp: 'http://user:pass@localhost:8080/private', ollama: '' } }, {
    now: () => now,
    run: async (file, args, options) => { calls++; assert.ok(['claude', 'codex', 'tmux', 'git'].includes(file)); assert.deepEqual(args, file === 'tmux' ? ['-V'] : ['--version']); assert.equal(options.timeout, 5000); if (file === 'git') throw Error('missing'); return { stdout: 'Version\u001b[0m\nsecond' }; },
    models: { list: async () => ({ claude: { models: [1], error: null }, codex: { error: 'Key in /home/person/secret' } }) },
    llm: { models: async () => ({ models: [{ engine: 'llama.cpp' }], problems: [] }) },
  });
  const result = await insight.connections();
  assert.equal(result.find((x) => x.id === 'claude').detail, '1 model available.');
  assert.equal(result.find((x) => x.id === 'codex').state, 'problem');
  assert.equal(result.find((x) => x.id === 'llama').detail, 'localhost:8080: 1 model available.');
  assert.equal(result.find((x) => x.id === 'ollama').state, 'off');
  assert.equal(result.find((x) => x.id === 'git').state, 'problem');
  assert.doesNotMatch(JSON.stringify(result), /secret|person|pass|second/);
  await insight.connections(); assert.equal(calls, 4);
  await insight.connections({ fresh: true }); assert.equal(calls, 8);
});

test('version reads worktree and packed refs without running git', async (t) => {
  const dir = await folder(t), work = path.join(dir, 'work'), git = path.join(dir, 'git'), common = path.join(dir, 'common');
  await Promise.all([fs.mkdir(work), fs.mkdir(git), fs.mkdir(common)]);
  const sha = 'a'.repeat(40);
  await Promise.all([
    fs.writeFile(path.join(work, 'package.json'), '{"version":"1.2.3"}'),
    fs.writeFile(path.join(work, '.git'), 'gitdir: ../git\n'),
    fs.writeFile(path.join(git, 'HEAD'), 'ref: refs/heads/main\n'),
    fs.writeFile(path.join(git, 'commondir'), '../common\n'),
    fs.writeFile(path.join(common, 'packed-refs'), `${sha} refs/heads/main\n`),
  ]);
  const v = new Insight({}, { root: work, run: () => { throw Error('must not run'); } }).version();
  assert.equal(v.version, '1.2.3'); assert.equal(v.commit, sha); assert.equal(v.date, null);
});
