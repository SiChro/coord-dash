// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: trouble of its own (a full disk, a busy computer, people clicking at the wrong
// moment) never ends coord-dash, never repeats a prompt and never loses finished work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { groupMemory, processInfo, run as runProgram } from '../src/orchestrator/proc.js';
import { launch } from '../src/orchestrator/provider.js';
import { needsYou } from '../src/orchestrator/routes.js';
import { fingerprint, git, request, setup, until } from './fixtures/orchestrator/harness.mjs';

const DEMO = `require(${JSON.stringify(path.resolve('test/fixtures/orchestrator/demo.cjs'))})`;
const HANG = `async ({ role, n, write }) => { write('src/half.ts', '1'); return { hang: true }; }`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function start(o = {}, more = 0) {
  const s = setup(o);
  const orch = await s.make().open();
  const commit = git(s.dir, 'rev-parse', 'HEAD').trim();
  const ids = [];
  for (let i = 0; i <= more; i++) ids.push((await orch.create(request({ commit }))).run.id);
  return { ...s, orch, commit, ids, id: ids[0] };
}
const wait = async (what, fn, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const v = await fn(); if (v) return v; } throw new Error(`never: ${what}`); };
const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };

test('the database can\'t be written during a step: nothing ends or is repeated; when it works again, you are asked', async () => {
  await quiet(async () => {
    const x = await start({ scenario: `async (o) => { await o.sleep(800); return ${DEMO}({ ...o, n: o.role === 'work' && o.n > 1 ? o.n - 1 : o.n }); }` });
    await wait('worker', () => x.orch.store.procs().some((p) => p.what === 'Claude Code'));
    x.orch.store.db.exec('PRAGMA query_only = ON');
    await wait('the step is over', () => !x.orch.jobs.size);
    x.orch.tick(); x.orch.tick();
    assert.equal(x.orch.jobs.size, 0, 'nothing new starts');
    assert.match(x.orch.hold(), /database can't be used/);
    await assert.rejects(x.orch.create(request({ commit: x.commit })), /database can't be used/);
    x.orch.store.db.exec('PRAGMA query_only = OFF');
    x.orch.tick();
    const r = x.orch.store.run(x.id);
    assert.deepEqual([r.state, r.resume_state, x.orch.store.all('attempts', x.id).length], ['interrupted', 'implementing', 1]);
    x.orch.resume(x.id);
    const end = await until(x.orch, x.id, ['awaiting_approval', 'blocked']);
    assert.equal(end.state, 'awaiting_approval', end.reason);
  });
});

test('a program that can\'t be written down is stopped, and the step can be repeated', async () => {
  await quiet(async () => {
    const s = setup();
    const orch = await s.make().open();
    const insert = orch.store.insert.bind(orch.store);
    let pid = null;
    orch.store.insert = (table, row) => { if (table === 'procs' && row.what === 'Claude Code' && !pid) { pid = row.pid; throw new Error('disk I/O error'); } return insert(table, row); };
    const { run } = await orch.create(request({ commit: git(s.dir, 'rev-parse', 'HEAD').trim() }));
    const r = await until(orch, run.id, ['blocked', 'failed', 'awaiting_approval']);
    assert.deepEqual([r.state, r.resume_state], ['blocked', 'implementing']);
    assert.match(r.reason, /disk I\/O error/);
    assert.equal(await processInfo(pid), null, 'no worker goes on unwatched');
    orch.resume(run.id);
    assert.equal((await until(orch, run.id, ['awaiting_approval', 'blocked'])).state, 'awaiting_approval');
  });
});

test('a temporary problem before a step: the patch so far is kept', async () => {
  const x = await start();
  await until(x.orch, x.id, ['validating', 'reviewing']);
  const index = path.join(x.dir, '.git/index');
  const good = fs.readFileSync(index);
  fs.writeFileSync(index, 'damaged');
  const r = await until(x.orch, x.id, ['blocked', 'failed', 'awaiting_approval']);
  assert.equal(r.state, 'blocked', r.reason);
  assert.match(r.reason, /can't be checked right now/);
  assert.ok(r.candidate && r.resume_state);
  fs.writeFileSync(index, good);
  x.orch.resume(x.id);
  assert.equal((await until(x.orch, x.id, ['awaiting_approval', 'blocked'])).state, 'awaiting_approval');
});

test('emergency stop with one slow program: "Allow runs again" has to wait, and repeats nothing', async () => {
  const x = await start({ limits: { runs: 2 }, scenario: `async ({ n, write }) => { write('src/half.ts', '1'); return { hang: true, stubborn: n === 1 }; }` }, 1);
  await wait('both workers', () => x.orch.store.procs().filter((p) => p.what === 'Claude Code').length === 2 && fs.readdirSync(x.tmp).filter((f) => /work\.\d\.json$/.test(f)).length);
  await sleep(500);
  const stop = x.orch.stopAll();
  assert.ok(x.orch.stopped);
  assert.throws(() => x.orch.allowAgain(), /still being stopped/);
  assert.equal(await stop, 2);
  x.orch.allowAgain();
  await sleep(300);
  for (const id of x.ids) assert.deepEqual([x.orch.store.run(id).state, x.orch.store.all('attempts', id).length], ['interrupted', 1]);
  assert.equal(x.orch.jobs.size, 0);
});

test('emergency stop works although it can\'t be written down', async () => {
  await quiet(async () => {
    const x = await start({ scenario: HANG });
    const [p] = await wait('worker', () => { const l = x.orch.store.procs().filter((r) => r.what === 'Claude Code'); return l.length && l; });
    x.orch.store.db.exec('PRAGMA query_only = ON');
    await assert.rejects(x.orch.stopAll(), /Everything was stopped, but/);
    assert.equal(await processInfo(p.pid), null);
    assert.ok(x.orch.stopped);
    x.orch.store.db.exec('PRAGMA query_only = OFF');
  });
});

test('read-only mode switched on during the first checks: no AI is started until it is off', async () => {
  const x = await start({ project: { checks: [{ id: 'tests', argv: ['node', '-e', 'setTimeout(() => console.log("# tests 1\\n# pass 1"), 1200)'], tests: true }], requireTests: false } });
  await wait('check', () => x.orch.store.procs().some((p) => /check/.test(p.what)));
  x.cfg.controls.readOnly = true;
  await wait('the step is over', () => !x.orch.jobs.size);
  assert.equal(x.orch.store.all('attempts', x.id).length, 0);
  assert.equal(x.orch.store.run(x.id).job, null, 'nothing was cut off');
  x.cfg.controls.readOnly = false;
  x.orch.tick();
  assert.equal((await until(x.orch, x.id, ['awaiting_approval', 'blocked'])).state, 'awaiting_approval');
  assert.equal(x.orch.store.all('checks', x.id).filter((c) => c.candidate === null).length, 1, 'the first checks are not repeated');
});

test('both AIs are told what is missing in the copy, but not the names of protected files', async () => {
  const x = await start({ files: { 'src/settings.ts': 'export const key = "sk-ant-' + 'a1'.repeat(20) + '";\n', 'secrets/id_rsa': 'x' } });
  const before = fingerprint(x.dir);
  await until(x.orch, x.id, ['awaiting_approval', 'blocked']);
  for (const p of [x.prompt('claude', 'work'), x.prompt('codex', 'review')]) {
    assert.match(p, /src\/settings\.ts/);
    assert.match(p, /1 file that is private \(not listed\)/);
    assert.ok(!p.includes('id_rsa') && !p.includes('a1a1a1'));
  }
  assert.equal(fingerprint(x.dir), before);
});

test('a run with a leaveOut list: neither AI gets the files or their names, a repair neither', async () => {
  const x = await start({ files: { 'dump/customers.sql': 'Ms Example' }, project: { leaveOut: ['dump'] } });
  await until(x.orch, x.id, ['awaiting_approval', 'blocked']);
  assert.equal(x.orch.store.run(x.id).state, 'awaiting_approval');
  for (const [p, r, n] of [['claude', 'work', 1], ['codex', 'review', 1], ['claude', 'work', 2], ['codex', 'review', 2]]) {
    assert.ok(!x.seen(p, r, n).files.some((f) => /dump|customers/.test(f)), `${p} ${r} ${n}`);
    assert.match(x.prompt(p, r, n), /1 file that is private \(not listed\)/);
    assert.ok(!/customers|Ms Example/.test(x.prompt(p, r, n)));
  }
});

test('messages of an unexpected form and long lines do no harm', async () => {
  const cmd = (script) => ({ file: process.execPath, args: ['-e', script], cwd: '/', env: { PATH: process.env.PATH } });
  const r = await launch(cmd(`console.log(JSON.stringify({ type: 'x' })); console.log('{"boom":1}')`), { schema: { type: 'object', required: [], properties: {} }, limits: { stepMinutes: 1, outputMB: 5 }, prompt: '', parse: (j) => { if (j.boom) null.x; } }).done;
  assert.equal(r.status, 'malformed');
  const lines = [];
  const t = performance.now();
  await runProgram({ ...cmd(`process.stdout.write('x'.repeat(2e7) + '\\nä\\nend')`), timeoutMs: 30000, maxBytes: 3e7, onLine: (l) => lines.push(l.length > 10 ? l.length : l) }).done;
  assert.deepEqual(lines, [2e7, 'ä', 'end']);
  assert.ok(performance.now() - t < 8000);
});

test('"Needs you" on the other pages works although the orchestrator\'s database does not', () => {
  assert.deepEqual(needsYou({ store: { runs() { throw new Error('disk I/O error'); } } }), []);
});

test('the memory limit of a service: the tightest group counts, cache is given back, no limit = null', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-cgroup-'));
  const self = path.join(root, 'self');
  const group = (dir, max, current, cache = 0) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    for (const [f, v] of [['memory.max', max], ['memory.current', current], ['memory.stat', `anon 5\ninactive_file ${cache}\n`]]) fs.writeFileSync(path.join(root, dir, f), `${v}\n`);
  };
  try {
    fs.writeFileSync(self, '0::/user.slice/app.slice/coord-dash.service\n');
    group('user.slice', 'max', 9000);
    group('user.slice/app.slice', 5000, 1000);
    group('user.slice/app.slice/coord-dash.service', 'max', 800);
    assert.deepEqual(groupMemory({ root, self }), { limit: 5000, free: 4000 });
    group('user.slice/app.slice/coord-dash.service', 200, 150, 40);
    assert.deepEqual(groupMemory({ root, self }), { limit: 200, free: 90 });
    for (const d of ['user.slice/app.slice', 'user.slice/app.slice/coord-dash.service']) group(d, 'max', 800);
    assert.equal(groupMemory({ root, self }), null);
    fs.writeFileSync(self, '0::/../../x\n');
    assert.equal(groupMemory({ root, self }), null);
    assert.equal(groupMemory({ root, self: path.join(root, 'none') }), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
