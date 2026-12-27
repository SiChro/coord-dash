// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeConfig } from '../src/config.js';
import { DenyList } from '../src/paths.js';
import { Environments } from '../src/environments.js';
import { applyPatch } from '../src/orchestrator/apply.js';
import { orchestratorConfig } from '../src/orchestrator/config.js';

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@localhost', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@localhost' } });
const setup = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'env-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = normalizeConfig({ stateDir: path.join(dir, 'state'), environments: { base: path.join(dir, 'projects') } });
  return { dir, cfg, envs: new Environments(cfg, { deny: new DenyList(cfg), now: () => '2026-01-01T00:00:00Z' }) };
};

test('stores entries and reports a missing folder', async (t) => {
  const { cfg, envs } = setup(t);
  const fake = new Environments(cfg, { deny: envs.deny, git: async () => {}, now: () => '2026-01-01T00:00:00Z' });
  const entry = await fake.create({ name: 'Example', kind: 'other' });
  assert.equal(fake.list()[0].missing, false);
  fs.rmSync(entry.folder, { recursive: true });
  assert.equal(fake.list()[0].missing, true);
  assert.equal(fake.project(entry.name), null);
});

test('creates each kind and normalizes projects', async (t) => {
  const { cfg, envs } = setup(t);
  for (const [name, kind] of [['Hello world', 'js'], ['Python project', 'python'], ['日本語', 'other']]) {
    const e = await envs.create({ name, kind });
    assert.match(e.name, /^[a-z0-9-]{2,40}$/);
    assert.equal(e.title, name);
    assert.equal(git(e.folder, 'branch', '--show-current').toString().trim(), 'main');
    assert.equal(fs.existsSync(path.join(e.folder, '.gitignore')), true);
    if (kind !== 'other') {
      const argv = kind === 'js' ? ['node', '--test'] : ['python3', '-m', 'unittest'];
      const expected = orchestratorConfig({ projects: { [e.name]: { path: e.folder, providers: ['claude', 'codex'], checks: [{ id: 'test', argv, tests: true }], protect: [] } } }).projects[e.name];
      assert.deepEqual(envs.project(e.name), expected);
    } else assert.equal(envs.project(e.name), null);
  }
  assert.equal(envs.list().length, 3);
  assert.equal(fs.statSync(envs.file).mode & 0o777, 0o600);
  await assert.rejects(envs.create({ name: 'Hello world', kind: 'js' }), { status: 409 });
  fs.mkdirSync(path.join(cfg.environments.base, 'taken'));
  await assert.rejects(envs.create({ name: 'taken', kind: 'js' }), { status: 409 });
  await assert.rejects(envs.create({ name: '', kind: 'js' }), { status: 400 });
});

test('refuses unsafe locations and cleans up failures', async (t) => {
  const { dir, cfg, envs } = setup(t);
  assert.equal(normalizeConfig({ environments: { base: '/' } }).environments.base, null);
  assert.equal(normalizeConfig({ environments: { base: os.homedir() } }).environments.base, null);
  await assert.rejects(new Environments({ ...cfg, environments: { base: null } }, { deny: envs.deny }).create({ name: 'Test', kind: 'js' }), { status: 503 });
  fs.mkdirSync(path.join(dir, 'real'));
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
  await assert.rejects(new Environments({ ...cfg, environments: { base: path.join(dir, 'link') } }, { deny: envs.deny }).create({ name: 'Test', kind: 'js' }), { status: 409 });
  await assert.rejects(new Environments(cfg, { deny: { check: () => 'protected' } }).create({ name: 'Test', kind: 'js' }), { status: 409 });
  await assert.rejects(new Environments(cfg, { deny: envs.deny, git: async () => { throw new Error('failed'); } }).create({ name: 'Test', kind: 'js' }), { status: 503 });
  assert.equal(fs.existsSync(path.join(cfg.environments.base, 'test')), false);
});

test('applies a patch as a commit and refuses unsafe changes', async (t) => {
  const { envs } = setup(t);
  const e = await envs.create({ name: 'Patch project', kind: 'js' });
  const base = git(e.folder, 'rev-parse', 'HEAD').toString().trim();
  fs.writeFileSync(path.join(e.folder, 'README.md'), 'Changed\n');
  const patch = git(e.folder, 'diff', '--binary');
  await assert.rejects(applyPatch({ folder: e.folder, base, patch, message: 'Change' }), { status: 409 });
  git(e.folder, 'checkout', '--', 'README.md');
  const result = await applyPatch({ folder: e.folder, base, patch, message: 'Change' });
  assert.equal(git(e.folder, 'rev-parse', 'HEAD').toString().trim(), result.commit);
  assert.equal(fs.readFileSync(path.join(e.folder, 'README.md'), 'utf8'), 'Changed\n');
  await assert.rejects(applyPatch({ folder: e.folder, base, patch, message: 'Change' }), { status: 409 });
  fs.symlinkSync('README.md', path.join(e.folder, 'link'));
  git(e.folder, 'add', 'link');
  const linkPatch = git(e.folder, 'diff', '--cached', '--binary');
  git(e.folder, 'reset', '-q', 'HEAD', '--', 'link');
  fs.unlinkSync(path.join(e.folder, 'link'));
  await assert.rejects(applyPatch({ folder: e.folder, base: result.commit, patch: linkPatch, message: 'Link' }), { status: 409 });
  assert.equal(fs.existsSync(path.join(e.folder, 'link')), false);
});
