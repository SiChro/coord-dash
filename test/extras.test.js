// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Extras } from '../src/extras.js';

function setup(t, code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extras-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const program = path.join(dir, 'fake');
  fs.writeFileSync(program, `#!${process.execPath}\n${code}`, { mode: 0o700 });
  return { dir, program };
}

test('Claude commands, project files, plugins and cache', async (t) => {
  const { dir, program } = setup(t, `
if (process.argv[2] === 'plugin') console.log(JSON.stringify([{id:'board@synced',enabled:true},{id:'hidden@builtin'}]));
else console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:'a1',response:{commands:[{name:'board:go',description:'Go\\u0000 now'},{name:'__hidden'},{name:'compact',builtin:true}]}}}));`);
  fs.mkdirSync(path.join(dir, '.claude/commands/sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude/commands/sub/check.md'), '---\ndescription: Check things\n---\n');
  fs.symlinkSync(path.join(dir, '.claude/commands/sub'), path.join(dir, '.claude/commands/link'));
  let now = 0;
  const e = new Extras({ claude: program, now: () => now });
  const [a, b] = await Promise.all([e.list('claude', dir), e.list('claude', dir)]);
  assert.strictEqual(a, b);
  assert.deepEqual(a.commands.map((x) => x.name), ['/sub:check', '/board:go', '/compact']);
  assert.equal(a.commands[1].description, 'Go now');
  assert.deepEqual(a.plugins[0], { name: 'board', description: '', enabled: true, insert: '/board:' });
  assert.strictEqual(await e.list('claude', dir), a);
  assert.notStrictEqual(await e.list('claude', dir, { fresh: true }), a);
  now = 61000;
  assert.notStrictEqual(await e.list('claude', dir), a);
});

test('Codex keeps partial answers and stops after both answers', async (t) => {
  const { program } = setup(t, `
process.stdin.resume();
console.log(JSON.stringify({id:1,result:{data:[{skills:[{name:'review',description:'Read'}, {name:'off',enabled:false}]}]}}));
console.log(JSON.stringify({id:2,result:{marketplaces:[{plugins:[{name:'tool',enabled:true}, {name:'no',installed:false}]}]}}));
setInterval(() => {}, 1000);`);
  const e = new Extras({ codex: program, timeoutMs: 5000 });
  const a = await e.list('codex', null);
  assert.equal(a.error, null);
  assert.equal(a.commands[0].name, '$review');
  assert.equal(a.plugins[0].insert, '@tool ');
  assert.equal(a.plugins.length, 1);
  const slow = setup(t, `console.log(JSON.stringify({id:1,result:{data:[{skills:[{name:'one'}]}]}})); setInterval(() => {}, 1000);`);
  const partial = await new Extras({ codex: slow.program, timeoutMs: 2500 }).list('codex', null);
  assert.equal(partial.commands[0].name, '$one');
  assert.match(partial.error, /time/);
});

test('missing, failing and invalid programs return friendly errors', async (t) => {
  const bad = setup(t, `console.log('garbage'); process.exit(1);`);
  for (const program of [bad.program, path.join(bad.dir, 'missing')]) {
    const r = await new Extras({ codex: program }).list('codex', null);
    assert.ok(r.error); assert.deepEqual(r.commands, []); assert.deepEqual(r.plugins, []);
  }
});
