// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Models } from '../src/models.js';
import { countTests } from '../src/orchestrator/checks.js';

async function programs(t, claudeBody, codexBody) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'models-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const make = async (name, body) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, `#!${process.execPath}\n${body}`, { mode: 0o700 });
    return file;
  };
  return { claude: await make('claude', claudeBody), codex: await make('codex', codexBody) };
}
const claude = `process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:'a1',response:{models:[{value:'default',displayName:'Best\\u0000 choice',description:'Uses usage credits',overflow:true,supportedEffortLevels:['low','max','BAD x']},{value:'bad;command',displayName:'Bad'}]}}})));`;
const codex = `console.log(JSON.stringify({models:[{slug:'later',display_name:'Later',visibility:'list',priority:2},{slug:'first',display_name:'First',visibility:'list',priority:1,default_reasoning_level:'low',supported_reasoning_levels:[{effort:'low'},{effort:'high'}]},{slug:'hidden',visibility:'hide'}]}));`;

test('menus, sharing, cache and find', async (t) => {
  let now = 100;
  const m = new Models({ ...await programs(t, claude, codex), now: () => now });
  const [a, b] = await Promise.all([m.list(), m.list({ fresh: true })]);
  assert.equal(a, b);
  assert.deepEqual(a.claude.models, [{ value: 'default', label: 'Best choice', description: 'Uses usage credits', older: true, credits: true, isDefault: true, efforts: ['low', 'max'], effort: null }]);
  assert.deepEqual([a.codex.models[0].efforts, a.codex.models[0].effort], [['low', 'high'], 'low']);
  assert.deepEqual(a.codex.models.map((x) => [x.value, x.isDefault]), [['first', true], ['later', false]]);
  assert.equal(await m.list(), a);
  assert.deepEqual(await m.find('claude', 'default'), { value: 'default', label: 'Best choice', credits: true, efforts: ['low', 'max'] });
  assert.equal(await m.find('codex', ''), null);
  await assert.rejects(m.find('codex', 'bad;command'), { status: 400 });
  await assert.rejects(m.find('other', 'x'), { status: 400 });
  now += 5000;
  assert.notEqual(await m.list(), a);
  assert.notEqual(await m.list({ fresh: true }), m.cached === a ? a : b);
});

test('failures are private and independent', async (t) => {
  const m = new Models(await programs(t, `console.error('not signed in SECRET'); process.exit(1);`, codex));
  const r = await m.list();
  assert.equal(r.claude.error, 'Claude Code is not signed in.');
  assert.equal(r.codex.models.length, 2);
  await assert.rejects(m.find('claude', 'x'), { status: 503 });
  assert.equal(JSON.stringify(r).includes('SECRET'), false);
});

test('timeout and missing program', async (t) => {
  const bins = await programs(t, 'setInterval(() => {}, 1000);', codex);
  const m = new Models({ ...bins, codex: path.join(os.tmpdir(), 'missing-model-program'), timeoutMs: 150 });
  const r = await m.list();
  assert.equal(r.claude.error, 'Claude Code did not answer in time.');
  assert.equal(r.codex.error, 'Codex is not installed here.');
});

test('model discovery stops descendants and releases pending requests after timeout', async (t) => {
  const bins = await programs(t, `const {spawn}=require('node:child_process'); const fs=require('node:fs');
    const child=spawn(process.execPath,['-e','setTimeout(() => process.exit(), 5000)'],{stdio:['ignore',1,2]});
    fs.writeFileSync(__filename+'.pid',String(child.pid)); setInterval(() => {},1000);`, codex);
  const m = new Models({ ...bins, timeoutMs: 1000 });
  const started = Date.now();
  const [a, b] = await Promise.all([m.list(), m.list()]);
  assert.equal(a, b);
  assert.match(a.claude.error, /did not answer in time/);
  assert.ok(Date.now() - started < 3500, 'does not wait for the descendant to close the pipes');
  const pid = Number(await fs.readFile(bins.claude + '.pid', 'utf8'));
  // gone, or ended and only not yet cleared away (in a container nobody does that)
  assert.equal(execFileSync('sh', ['-c', `ps -o stat= -p ${pid} || true`], { encoding: 'utf8' }).replace(/^Z.*/, '').trim(), '');
  assert.equal(m.pending, null);
  await fs.writeFile(bins.claude, `#!${process.execPath}\n${claude}`, { mode: 0o700 });
  assert.equal((await m.list({ fresh: true })).claude.error, null);
});

test('unittest summaries', () => {
  assert.deepEqual(countTests('Ran 12 tests in 0.004s\n\nOK\n'), { total: 12, passed: 12, failed: 0, skipped: 0 });
  assert.deepEqual(countTests('Ran 12 tests in 0.004s\n\nOK (skipped=2)\n'), { total: 12, passed: 10, failed: 0, skipped: 2 });
  assert.deepEqual(countTests('Ran 12 tests in 0.004s\n\nFAILED (failures=1, errors=2)\n'), { total: 12, passed: 9, failed: 3, skipped: 0 });
  assert.equal(countTests('Ran 12 tests in 0.004s\n'), null);
});
