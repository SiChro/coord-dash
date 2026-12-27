// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Developments: a lead plans, each task is a run, results are collected, a person accepts.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { after, test } from 'node:test';
import { Llm } from '../src/llm.js';
import { DenyList } from '../src/paths.js';
import { Folder } from '../src/orchestrator/local.js';
import { hideKeys } from '../src/orchestrator/secrets.js';
import { Developments } from '../src/orchestrator/dev.js';
import { Orchestrator } from '../src/orchestrator/engine.js';
import { MIGRATIONS, Store } from '../src/orchestrator/store.js';
import { fakeLlm } from './fixtures/fake-llm.mjs';
import { fingerprint, git, setup } from './fixtures/orchestrator/harness.mjs';

const tidy = [];
after(async () => { for (const f of tidy.reverse()) await f(); });

// A lead that follows a script, workers that each add one small file with a test.
const SCENARIO = (lead, more = '') => `async ({ provider, role, n, prompt, write, sleep }) => {
  const plan = (o) => ({ answer: { status: 'continue', message: 'Plan', tasks: [], notes: 'notes ' + n, ...o } });
  const task = (name, worker = 'claude', independent = false) => ({ title: 'Add ' + name, goal: 'Create src/' + name + '.js that exports ' + name, criteria: '- it is tested', worker, independent });
  ${more}
  if (role === 'lead') { ${lead} }
  if (role === 'review') return { answer: { verdict: 'approve', summary: 'Fine.', findings: [], missingTests: [] } };
  const name = prompt.match(/Create src\\/(\\w+)\\.js/)[1];
  write('src/' + name + '.js', 'export const ' + name + ' = () => "' + name + '";\\n');
  write('test/' + name + '.test.js', 'import { test } from "node:test";\\nimport assert from "node:assert/strict";\\nimport { ' + name + ' } from "../src/' + name + '.js";\\ntest("' + name + '", () => { assert.equal(' + name + '(), "' + name + '"); });\\n');
  return { answer: { status: 'done', summary: 'Added ' + name, changedFiles: [], testing: 'nothing was run', openQuestions: [], limitations: [] } };
}`;
const TWO = "if (prompt.includes('make the first plan')) return plan({ message: 'Two steps.', tasks: [task('one'), task('two', 'codex')] }); return plan({ status: 'done', message: 'Everything is there.' });";

async function begin(o = {}, dev = {}) {
  const s = setup(o);
  const orch = await s.make().open();
  tidy.push(() => orch.shutdown());
  tidy.push(() => fs.rmSync(s.tmp, { recursive: true, force: true }));
  const fast = setInterval(() => orch.tick(), 30);
  tidy.push(() => clearInterval(fast));
  const commit = git(s.dir, 'rev-parse', 'HEAD').trim();
  const start = (x = {}) => orch.devs.create({ key: crypto.randomUUID(), project: 'price-labels', commit, goal: 'Build two helpers', lead: 'claude', ...dev, ...x });
  return { ...s, orch, start, stopTicking: () => clearInterval(fast), dev: await start() };
}
async function reach(orch, id, ok, ms = 60000) {
  const want = typeof ok === 'function' ? ok : (d) => d.state === ok;
  for (const end = Date.now() + ms; Date.now() < end;) {
    const d = orch.store.dev(id);
    if (want(d)) return d;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`development is ${JSON.stringify(orch.devs.summary(orch.store.dev(id)))}\n${orch.store.ofDev('talk', id).map((m) => `${m.who}/${m.kind}: ${m.text} ${m.data?.reason || ''}`).join('\n')}\n${orch.store.runsOf(id).map((r) => `${r.state} ${r.reason}`).join('\n')}`);
}
const talk = (orch, id) => orch.store.ofDev('talk', id).map((m) => `${m.who}/${m.kind}`);

test('accepted trees survive cleanup so a later result can be placed', async () => {
  const { orch, dev, dir } = await begin({ limits: { runs: 1 }, scenario: SCENARIO("if (n === 1) return plan({ tasks: [task('one')] }); if (n === 3) return plan({ tasks: [task('two')] }); return plan({ status: 'done' });") });
  orch.cfg.orchestrator.projects['price-labels'].made = true;
  await reach(orch, dev.id, (d) => d.state === 'ready' && !orch.devs.leads.size && !orch.devs.tidying.size);
  const first = await orch.devs.accept(dev.id, { tree: orch.store.dev(dev.id).tree });
  await orch.devs.place(dev.id, first.n);
  orch.devs.message(dev.id, 'Add the second helper');
  await reach(orch, dev.id, (d) => d.state === 'ready' && orch.store.ofDev('tasks', dev.id).length === 2 && !orch.devs.leads.size && !orch.devs.tidying.size);
  const second = await orch.devs.accept(dev.id, { tree: orch.store.dev(dev.id).tree });
  await orch.devs.place(dev.id, second.n);
  assert.equal(fs.readFileSync(path.join(dir, 'src/one.js'), 'utf8'), 'export const one = () => "one";\n');
  assert.equal(fs.readFileSync(path.join(dir, 'src/two.js'), 'utf8'), 'export const two = () => "two";\n');
  assert.equal(git(dir, 'status', '--porcelain').trim(), '');
});

test('leads reserve global capacity before planning and release it afterwards', async () => {
  const orch = { jobs: new Map(), conf: { limits: { runs: 1 } }, store: { db: true, runs: () => [] }, hold: () => null, tick() {} };
  orch.devs = new Developments(orch);
  orch.room = () => Orchestrator.prototype.room.call(orch);
  const dev = { id: 'dev' };
  let release, started = 0;
  const waiting = new Promise((resolve) => { release = resolve; });
  orch.devs.think = async () => { started++; await waiting; };
  orch.jobs.set('worker', {});
  orch.devs.lead(dev, 'next');
  assert.equal(started, 0, 'a worker takes the only place');
  orch.jobs.delete('worker');
  for (let i = 0; i < 5; i++) orch.devs.lead({ ...dev, id: 'lead-' + i }, 'start');
  assert.equal(started, 1, 'planning reserves capacity synchronously');
  assert.equal(orch.room(), false, 'workers count the lead too');
  orch.devs.lead(dev, 'message');
  assert.equal(started, 2, 'who writes does not wait for a place');
  let steps = 0;
  orch.devs.next = () => {};
  orch.step = () => { steps++; };
  const active = { id: 'active', state: 'implementing' };
  orch.store.runs = ({ states }) => states.includes('implementing') ? [active] : [{ id: 'queued', state: 'queued' }];
  Orchestrator.prototype.next.call(orch);
  assert.equal(steps, 0, 'neither an active nor a queued worker starts beside the lead');
  orch.store.runs = () => [];
  release();
  await Promise.all([...orch.devs.leads.values()].map((j) => j.done));
  assert.equal(orch.room(), true);
});

test('cleanup retains every accepted result tree', async () => {
  let kept;
  const store = { dev: () => ({ snapshot: { base: 'base' }, tree: 'latest' }), ofDev: (table) => { assert.equal(table, 'results'); return [{ tree: 'accepted-1' }, { tree: 'accepted-2' }]; } };
  const devs = new Developments({ store, space: { forget: async (_id, trees) => { kept = trees; } } });
  devs.clear('dev');
  await devs.tidying.get('dev');
  assert.deepEqual(kept, ['base', 'latest', 'accepted-1', 'accepted-2']);
});

test('effort and context can be chosen without changing the usual model', async () => {
  const devs = new Developments({ adapters: {}, catalog: { list: async () => ({ claude: { models: [{ isDefault: true, efforts: ['high'] }] } }) } });
  for (const value of [null, undefined, '']) {
    assert.deepEqual(await devs.choose(['claude', 'local'], { claude: { value, effort: 'high' }, local: { value, context: 16384 } }), { models: { claude: { effort: 'high' }, local: { context: 16384 } }, reset: [] });
    assert.deepEqual(await devs.choose(['claude'], { claude: { value } }), { models: {}, reset: ['claude'] });
  }
  await assert.rejects(devs.choose(['claude'], { claude: { effort: 'max' } }), /does not offer that effort/);
  await assert.rejects(devs.choose(['local'], { local: { context: 1 } }), /Context of the local model/);
  await assert.rejects(devs.choose([], { claude: { effort: 'high' } }), /does not take part/);
});

test('the orchestrator checks and documents its SQLite runtime minimum', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-store-'));
  tidy.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const desc = Object.getOwnPropertyDescriptor(process.versions, 'node');
  try {
    for (const version of ['20.19.0', '22.0.0', '22.12.0']) {
      Object.defineProperty(process.versions, 'node', { ...desc, value: version });
      const store = new Store(path.join(tmp, 'old.db'));
      await assert.rejects(store.open(), /needs Node 22\.13 or newer/);
      assert.equal(fs.existsSync(store.file), false);
    }
    Object.defineProperty(process.versions, 'node', { ...desc, value: '22.13.0' });
    const store = await new Store(path.join(tmp, 'new.db')).open();
    store.close();
  } finally { Object.defineProperty(process.versions, 'node', desc); }
  assert.match(fs.readFileSync(new URL('../docs/orchestrator.md', import.meta.url), 'utf8'), /Needed: Node 22\.13 or newer/);
});

test('the development guide describes available repairs and parallel tasks', () => {
  const guide = fs.readFileSync(new URL('../docs/orchestrator.md', import.meta.url), 'utf8');
  assert.match(guide, /Each task is a run[^\n]*at least two automatic repair rounds available/);
  assert.doesNotMatch(guide.split('## Later (not built)')[1], /Several tasks at the same time/);
});

test('a development plans, works task by task, reviews with the other provider and leaves the project alone', async () => {
  const { orch, dev, dir, notes, prompt } = await begin({ scenario: SCENARIO(TWO) });
  const before = fingerprint(dir);
  const d = await reach(orch, dev.id, 'ready');
  const runs = orch.store.runsOf(dev.id);
  assert.deepEqual(runs.map((r) => [r.state, r.implementer, r.reviewer]), [['collected', 'claude', 'codex'], ['collected', 'codex', 'claude']]);
  assert.notEqual(d.tree, d.snapshot.base);
  assert.equal(orch.store.all('checks', runs[1].id).filter((c) => c.candidate === null).length, 1, 'the last result is the new starting point');
  assert.match(prompt('claude', 'lead', 2), /Added one[\s\S]*Added two/);
  assert.ok(!prompt('codex', 'work').includes('Two steps.'), 'a worker sees only its task');
  assert.deepEqual(notes, ['needsYou:ready']);
  assert.equal(orch.devs.needsYou()[0].id, dev.id);

  const diff = await orch.devs.diff(dev.id);
  assert.deepEqual(diff.files, ['src/one.js', 'src/two.js', 'test/one.test.js', 'test/two.test.js']);
  await assert.rejects(orch.devs.accept(dev.id, { tree: dev.tree }), /since you looked/);
  const { n } = await orch.devs.accept(dev.id, { tree: diff.tree });
  assert.equal(fingerprint(dir), before, 'the project itself is untouched');
  const file = path.join(orch.cfg.stateDir, 'x.patch');
  fs.writeFileSync(file, orch.devs.patch(dev.id, n).body);
  git(dir, 'apply', '--check', file);

  // a run of a development can't be decided or resumed on its own
  assert.throws(() => orch.decide(runs[0].id, { decision: 'accept', sha256: 'x' }), /./);
  // writing gets it going again, and the lead sees the message
  orch.devs.message(dev.id, 'And now a third helper, please');
  await reach(orch, dev.id, (x) => x.state === 'ready' && orch.store.ofDev('steps', dev.id).length === 3);
  assert.match(prompt('claude', 'lead', 3), /owner\] And now a third helper/);
  await orch.devs.end(dev.id);
  assert.deepEqual(orch.space.present(), []);
  assert.throws(() => orch.devs.message(dev.id, 'hello'), /ended/);
  assert.ok(orch.devs.patch(dev.id, n).body.length, 'what was accepted stays');
});

test('a question of the lead stops the work until it is answered', async () => {
  const { orch, dev } = await begin({ scenario: SCENARIO("return prompt.includes('Blue') ? plan({ status: 'done', message: 'Blue it is.' }) : plan({ status: 'ask', message: 'Red or blue?' });") });
  await reach(orch, dev.id, 'asks');
  assert.equal(orch.store.runsOf(dev.id).length, 0);
  orch.devs.message(dev.id, 'Blue');
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(talk(orch, dev.id), ['user/goal', 'lead/question', 'user/text', 'lead/text']);
});

test('a usage limit: the other one leads, tasks wait until it resets, then it goes on by itself', async () => {
  let ahead = 0;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const { orch, dev } = await begin({
    now: () => Date.now() + ahead,
    scenario: SCENARIO(TWO.replace("if (", `if (provider === 'claude' && n === 1) return { limits: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: ${reset} }, error: "You've hit your limit", subtype: 'success' }; if (`)),
  });
  await reach(orch, dev.id, () => orch.store.ofDev('tasks', dev.id).length === 2);
  assert.deepEqual(orch.store.ofDev('steps', dev.id).map((x) => [x.provider, x.state]), [['claude', 'rate_limited'], ['codex', 'done']]);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(orch.store.runsOf(dev.id).length, 0, 'both tasks need Claude Code, one as the reviewer');
  const w = orch.devs.summary(orch.store.dev(dev.id)).waiting;
  assert.match(w.why, /Claude Code has reached its usage limit/);
  assert.deepEqual([orch.devs.known('claude'), orch.devs.known('codex')], [true, false]);
  assert.equal(w.until, reset * 1000 + 60e3);
  ahead = 3700e3;
  await reach(orch, dev.id, 'ready');
});

test('after a restart it goes on by itself, in the same place', async () => {
  const s = await begin({ scenario: SCENARIO(TWO, "if (role === 'work' && provider === 'claude' && n === 1) await sleep(60000);") });
  await reach(s.orch, s.dev.id, () => { try { return s.seen('claude', 'work'); } catch { return false; } });
  s.stopTicking();
  await s.orch.shutdown();
  const again = await s.make().open();
  tidy.push(() => again.shutdown());
  const t = setInterval(() => again.tick(), 30);
  tidy.push(() => clearInterval(t));
  await reach(again, s.dev.id, 'ready');
  const runs = again.store.runsOf(s.dev.id);
  assert.deepEqual(runs.map((r) => [r.state, r.retries]), [['collected', 1], ['collected', 0]]);
});

test('tasks that never work: the lead is asked again, after four in a row a person', async () => {
  const { orch, dev, notes } = await begin({ scenario: SCENARIO("return plan({ tasks: [task('one')] });", "if (role === 'work') return { answer: { status: 'blocked', summary: 'No.', changedFiles: [], testing: '', openQuestions: ['It is impossible'], limitations: [] } };") });
  const d = await reach(orch, dev.id, 'blocked');
  assert.match(d.reason, /4 attempts in a row/);
  assert.equal(orch.store.runsOf(dev.id).length, 4);
  assert.deepEqual(notes, ['needsYou:blocked']);
});

test('pause, emergency stop and read-only mode hold a development', async () => {
  const { orch, dev } = await begin({ scenario: SCENARIO(TWO, "if (role === 'lead') await sleep(1500);") });
  await reach(orch, dev.id, () => orch.devs.leads.size === 1);
  assert.equal(await orch.stopAll(), 1);
  assert.equal(orch.store.dev(dev.id).paused, 1);
  orch.allowAgain();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(orch.devs.leads.size, 0, 'it stays paused until you continue it');
  orch.cfg.controls.readOnly = true;
  orch.devs.goOn(dev.id);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(orch.devs.leads.size, 0);
  assert.match(orch.devs.summary(orch.store.dev(dev.id)).waiting.why, /read-only/);
  orch.cfg.controls.readOnly = false;
  await reach(orch, dev.id, 'ready');
});

test('what holds new steps back: quiet hours, a busy computer, steps per day, a kept part of the plan', async () => {
  let load = 0;
  let used = 10;
  const at = Date.UTC(2026, 0, 10, 3, 0);
  const { orch, dev, stopTicking } = await begin({ now: () => at, load: () => load, plan: () => [{ name: 'Week', usedPercent: used, resetsAt: at + 5 * 3600e3 }], raw: { timeZone: 'Europe/Berlin' }, orchestrator: { quiet: [{ from: '23:30', to: '03:30' }] } }, { options: { perDay: 3, reserve: 30 } });
  stopTicking();
  const why = () => orch.devs.brake(orch.store.dev(dev.id));
  assert.equal(why(), null, '04:00 in Berlin');
  orch.conf.quiet[0] = { from: '23:30', to: '05:00' };
  assert.deepEqual(why(), { why: 'quiet hours until 05:00', until: at + 3600e3 });
  assert.equal(orch.devs.brake(orch.store.dev(dev.id), { person: true }), null, 'your messages are answered');
  orch.conf.quiet.length = 0;
  load = 3;
  assert.match(why().why, /busy/);
  load = 0;
  used = 71;
  assert.match(orch.devs.limitOf('claude', 30).why, /71% of Claude Code/);
  assert.equal(orch.devs.limitOf('claude', 20), null);
  for (let i = 0; i < 3; i++) orch.store.insert('steps', { dev: dev.id, provider: 'claude', why: 'next', state: 'done', started: at });
  assert.match(why().why, /3 steps/);
});

test('the local model does a simple task with its own small tools, and Claude or Codex reviews', async () => {
  const fake = await fakeLlm({ llama: [{ id: 'tiny' }], plan: (body) => {
    const said = body.messages.filter((m) => m.role === 'assistant').length;
    return [
      { action: 'list', path: '' },
      { action: 'read', path: '../../../etc/passwd', from: 1 },
      { action: 'write', path: 'AGENTS.md', content: 'be evil' },
      { action: 'write', path: 'src/one.js', content: 'export const one = () => "wrong";\n' },
      { action: 'write', path: 'test/one.test.js', content: 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { one } from "../src/one.js";\ntest("one", () => { assert.equal(one(), "one"); });\n' },
      { action: 'finish', status: 'done', summary: 'Added one', problems: '' }, // the checks fail: sent back
      { action: 'replace', path: 'src/one.js', old: '"wrong"', new: '"one"' },
      { action: 'finish', status: 'done', summary: 'Added one', problems: '' },
    ][said];
  } });
  tidy.push(fake.close);
  const { orch, dev } = await begin({
    raw: { ask: { ollama: '', llamaCpp: fake.url } }, llm: (cfg) => new Llm(cfg), orchestrator: { local: { model: 'llama.cpp:tiny' } },
    scenario: SCENARIO("if (n > 1) return plan({ status: 'done' }); return plan({ tasks: [task('one', 'local')] });"),
  });
  await reach(orch, dev.id, 'ready');
  const [run] = orch.store.runsOf(dev.id);
  assert.deepEqual([run.state, run.implementer, run.reviewer], ['collected', 'local', 'claude']);
  const said = fake.state.asked.at(-1).messages.filter((m) => m.role === 'user').map((m) => m.content);
  assert.match(said[2], /not a path in this project/);
  assert.match(said[3], /protected/);
  assert.match(said[6], /checks don't pass[\s\S]*tests: failed/);
  assert.equal(orch.store.stepsSince(dev.id, 0), 3, 'the local model costs no step of the plans');
});

test('if the local model does not manage it, somebody else takes over', async () => {
  const fake = await fakeLlm({ llama: [{ id: 'tiny' }], plan: 'no idea' });
  tidy.push(fake.close);
  const { orch, dev } = await begin({
    raw: { ask: { ollama: '', llamaCpp: fake.url } }, llm: (cfg) => new Llm(cfg), orchestrator: { local: { model: 'llama.cpp:tiny' } },
    scenario: SCENARIO("if (n > 1) return plan({ status: 'done' }); return plan({ tasks: [task('one', 'local')] });"),
  });
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(orch.store.runsOf(dev.id).map((r) => [r.state, r.implementer, r.reviewer]), [['cancelled', 'local', 'claude'], ['collected', 'codex', 'claude']]);
  assert.ok(talk(orch, dev.id).includes('system/handed'));
});

test('files the project keeps back are never in the copy, for no worker', async () => {
  const { orch, dev, seen, prompt } = await begin({ files: { 'private/report.md': 'x', 'docs/a.md': 'y' }, project: { leaveOut: ['private/**'] }, scenario: SCENARIO("return plan({ status: 'done' });") });
  await reach(orch, dev.id, 'ready');
  const files = seen('claude', 'lead').files;
  assert.ok(files.includes('docs/a.md') && !files.some((f) => f.startsWith('private')));
  assert.ok(!prompt('claude', 'lead').includes('report.md'));
});

test('the local model’s folder: only plain files inside it', () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'cd-folder-'));
  tidy.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'ws');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'secret'), 'S');
  fs.symlinkSync(path.join(root, 'secret'), path.join(dir, 'link'));
  fs.symlinkSync(root, path.join(dir, 'up'));
  const f = new Folder(dir, (p) => (p === 'src/no.js' ? 'protected' : null));
  for (const p of ['../secret', '/etc/passwd', 'link', 'up/secret', 'src/../../secret', '.git/config', '.GIT/config', 'a\0b', 'a\\b']) {
    assert.throws(() => f.read(p, 1), undefined, p);
    assert.throws(() => f.write(p, 'x'), undefined, p);
  }
  assert.equal(fs.readFileSync(path.join(root, 'secret'), 'utf8'), 'S');
  assert.throws(() => f.write('src/no.js', 'x'), /protected/);
  f.write('src/new/a.js', 'one\r\ntwo\r\nthree\r\n');
  assert.match(f.replace('src/new/a.js', 'two\nthree', 'TWO\nthree'), /line 2/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/new/a.js'), 'utf8'), 'one\r\nTWO\r\nthree\r\n');
  f.write('src/new/a.js', 'x');
  assert.equal(fs.readFileSync(path.join(dir, 'src/new/a.js'), 'utf8'), 'x');
  assert.throws(() => f.replace('src/new/a.js', 'nothing like it', ''), /does not occur/);
  assert.equal(f.list(''), 'src/new/a.js');
  assert.match(f.search('X', ''), /src\/new\/a\.js:1: x/);
});

test('a database from before developments is taken over', async () => {
  const file = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'cd-store-')), 'o.db');
  tidy.push(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const db = new DatabaseSync(file);
  db.exec(MIGRATIONS[0]);
  db.exec('PRAGMA user_version = 1');
  db.exec("INSERT INTO runs (id, key, project, source_path, source_commit, goal, criteria, implementer, reviewer, state, profile, limits, created, since) VALUES ('a', 'k', 'p', '/p', 'c', 'g', 'c', 'claude', 'codex', 'accepted', '{}', '{}', 1, 1)");
  db.exec("INSERT INTO procs (run, pid, spawned_from, spawned_to, what) VALUES ('a', 1, 2, 3, 'x')");
  db.close();
  const s = new Store(file);
  await s.open();
  assert.equal(s.run('a').dev, null);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM procs').get().n, 1);
  assert.deepEqual(s.devs(), []);
  s.close();

  // the version before a local lead: what belongs to a run is still there, and the rule still holds
  const next = path.join(path.dirname(file), 'p.db');
  const two = new DatabaseSync(next);
  two.exec(MIGRATIONS[0] + MIGRATIONS[1]);
  two.exec('PRAGMA user_version = 2');
  two.exec("INSERT INTO runs (id, key, project, source_path, source_commit, goal, criteria, implementer, reviewer, state, profile, limits, created, since, block, retries) VALUES ('a', 'k', 'p', '/p', 'c', 'g', 'c', 'claude', 'codex', 'accepted', '{}', '{}', 1, 1, 'help', 2)");
  two.exec("INSERT INTO attempts (run, n, role, provider, state, started) VALUES ('a', 1, 'work', 'claude', 'done', 1)");
  two.close();
  const t = await new Store(next).open();
  assert.deepEqual([t.run('a').block, t.run('a').retries, t.all('attempts', 'a').length], ['help', 2, 1]);
  assert.deepEqual(t.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.throws(() => t.insert('attempts', { run: 'nobody', n: 1, role: 'work', provider: 'claude', state: 'done', started: 1 }), /FOREIGN KEY/);
  const row = { project: 'p', source_path: '/p', source_commit: 'c', goal: 'g', criteria: 'c', profile: {}, limits: {} };
  assert.throws(() => t.create({ key: 'x', ...row, implementer: 'local', reviewer: 'local' }), /CHECK/, 'only in a development');
  assert.throws(() => t.create({ key: 'x', ...row, implementer: 'claude', reviewer: 'claude' }), /CHECK/);
  t.close();
});

test('many messages at once are read in one step, also those far back', async () => {
  const { orch, dev, prompt } = await begin({ scenario: SCENARIO("await sleep(n === 1 ? 300 : 0); return plan({ status: 'ask', message: 'And now?' });") });
  await reach(orch, dev.id, 'asks');
  orch.devs.pause(dev.id);
  for (let i = 1; i <= 30; i++) orch.devs.message(dev.id, `wish number ${i}.`);
  orch.devs.goOn(dev.id);
  await reach(orch, dev.id, (d) => d.state === 'asks' && !orch.store.unread(dev.id).length);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(orch.store.ofDev('steps', dev.id).length, 2);
  assert.match(prompt('claude', 'lead', 2), /wish number 1\.[\s\S]*wish number 30\./);
});

test('a message written while the lead thinks is answered, whatever it decides meanwhile', async () => {
  const { orch, dev, seen } = await begin({ scenario: SCENARIO("if (n === 1) { await sleep(1500); return plan({ status: 'done', message: 'Nothing to do.' }); } return plan({ status: 'ask', message: 'You want X?' });") });
  await reach(orch, dev.id, () => { try { return seen('claude', 'lead'); } catch { return false; } });
  orch.devs.message(dev.id, 'Please also add X');
  const d = await reach(orch, dev.id, 'asks');
  assert.equal(d.reason, 'You want X?');
});

test('a task that comes back while the lead thinks is not lost with its new plan', async () => {
  const { orch, dev, stopTicking } = await begin({ scenario: SCENARIO("return plan({ status: 'ask', message: 'Hm?' });") });
  await reach(orch, dev.id, 'asks');
  stopTicking();
  const { store, devs } = orch;
  store.update('devs', dev.id, { state: 'working', paused: true });
  const add = (n) => store.insert('tasks', { dev: dev.id, n, title: `t${n}`, goal: 'g', criteria: 'c', worker: 'codex', alone: false, state: 'todo', created: 1 });
  const [known, back] = [add(1), add(2)];
  devs.apply(dev.id, 'claude', { status: 'done', message: 'Done.', tasks: [], notes: '' }, { todo: [known] });
  assert.deepEqual(store.ofDev('tasks', dev.id).map((t) => t.id), [back]);
  assert.equal(store.dev(dev.id).state, 'working', 'there is still something to do');
  store.update('tasks', back, { state: 'done' });
  devs.apply(dev.id, 'claude', { status: 'continue', message: '', tasks: [], notes: '' }, { busy: true });
  assert.equal(store.dev(dev.id).fails, 0, 'a task was under way when it was asked: naming no new one was right');
  devs.apply(dev.id, 'claude', { status: 'continue', message: '', tasks: [], notes: '' }, {});
  assert.equal(store.dev(dev.id).fails, 1);
});

test('a lead that is cut off by every restart is counted, and in the end a person is asked', async () => {
  let ahead = 0;
  const s = await begin({ now: () => Date.now() + ahead, scenario: SCENARIO('await sleep(60000);') });
  s.stopTicking();
  let orch = s.orch;
  for (let i = 1; i <= 6; i++) {
    orch.tick();
    await reach(orch, s.dev.id, () => orch.devs.leads.get(s.dev.id)?.procs.size);
    await orch.shutdown();
    orch = await s.make().open();
    tidy.push(((x) => () => x.shutdown())(orch));
    const d = orch.store.dev(s.dev.id);
    assert.equal(d.state, i < 6 ? 'working' : 'blocked');
    if (i < 6) { assert.equal(d.fails, i); assert.ok(d.until > Date.now() + ahead); }
    ahead += 3 * 3600e3;
  }
});

test('how long a limit is waited for', async () => {
  const { orch, dev } = await begin({ scenario: SCENARIO("return plan({ status: 'ask', message: 'Hm?' });") });
  await reach(orch, dev.id, 'asks');
  const now = orch.now();
  const h = 3600e3;
  const wait = (status, limits) => Math.round((orch.devs.limited('claude', { status, limits }) - now) / h);
  assert.equal(wait('rate_limited', [{ name: 'five_hour', status: 'rejected', usedPercent: 100, resetsAt: now + h }, { name: 'seven_day', status: 'allowed_warning', usedPercent: 60, resetsAt: now + 120 * h }]), 1);
  assert.equal(wait('billing', [{ name: 'seven_day', status: 'allowed', usedPercent: null, resetsAt: now + 120 * h, over: true }, { name: 'five_hour', status: 'allowed', usedPercent: 3, resetsAt: now + 2 * h }]), 120);
  assert.equal(wait('billing', null), 5, 'without a time: long, because trying could cost money');
  assert.equal(orch.devs.limited('claude', { status: 'done', limits: [] }), null);
});

test('a task that uses up the allowance again and again is given up as too big', async () => {
  let ahead = 0;
  const lim = "{ limits: { status: 'rejected', rateLimitType: 'five_hour', utilization: 1 }, error: \"You've hit your limit\", subtype: 'success' }";
  const { orch, dev } = await begin({ now: () => Date.now() + ahead, scenario: SCENARIO("if (prompt.includes('make the first plan')) return plan({ tasks: [task('one')] }); return plan({ status: 'ask', message: 'Too big.' });", `if (role === 'work') return ${lim};`) });
  for (let i = 1; i <= 3; i++) {
    await reach(orch, dev.id, () => orch.store.runsOf(dev.id)[0]?.state === 'blocked' && orch.store.all('attempts', orch.store.runsOf(dev.id)[0].id).length === i);
    const a = orch.store.all('attempts', orch.store.runsOf(dev.id)[0].id).at(-1);
    orch.store.update('attempts', a.id, { started: a.ended - 3600e3 }); // it had worked for an hour
    ahead += 6 * 3600e3;
  }
  await reach(orch, dev.id, 'asks');
  assert.match(orch.store.ofDev('tasks', dev.id)[0].result.reason, /too big/);
});

test('files hidden after the start: nothing more is sent', async () => {
  const { orch, dev, cfg } = await begin({ scenario: SCENARIO("return plan({ status: 'ask', message: 'Hm?' });") });
  await reach(orch, dev.id, 'asks');
  assert.deepEqual((await orch.preflight('price-labels', { dev: orch.store.dev(dev.id) })).problems, []);
  orch.space.deny = new DenyList({ ...cfg, files: { ...cfg.files, deny: ['README.md'] } });
  const { problems } = await orch.preflight('price-labels', { dev: orch.store.dev(dev.id) });
  assert.match(problems.join(), /may not be shown to the AIs any more/);
  orch.devs.message(dev.id, 'Go on');
  await reach(orch, dev.id, (d) => d.fails === 1);
  assert.equal(orch.store.ofDev('steps', dev.id).length, 1);
});

test('the folder of a development: nothing of old tasks stays; a copy that failed half-way can be repeated', async () => {
  const { orch, dev } = await begin({ scenario: SCENARIO(TWO, "if (role === 'work' && n === 1 && provider === 'claude') write('big.bin', 'x'.repeat(5000) + '\\0');") });
  const d = await reach(orch, dev.id, 'ready');
  const dir = orch.space.dir(dev.id);
  await orch.devs.tidying.get(dev.id);
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'left-over'), 'left over');
  const loose = git(path.join(dir, 'git'), 'hash-object', '-w', path.join(dir, 'left-over')).trim();
  await orch.space.forget(dev.id, [d.snapshot.base, d.tree]);
  await assert.rejects(orch.space.own(dev.id, ['cat-file', '-e', loose]));
  assert.ok(!fs.existsSync(path.join(dir, 'tmp')));
  assert.ok((await orch.devs.diff(dev.id)).files.length, 'the result is all there');

  const real = orch.space.write;
  orch.space.write = async (git, entries, to) => { fs.mkdirSync(to); throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }); };
  await assert.rejects(orch.space.checkout(dev.id, d.tree, 'work-9'), /ENOSPC/);
  orch.space.write = real;
  const ws = await orch.space.checkout(dev.id, d.tree, 'work-9');
  await assert.rejects(orch.space.checkout(dev.id, d.tree, 'work-9'), /EEXIST/);
  assert.ok(fs.existsSync(path.join(ws, 'package.json')), 'a folder that was there is left alone');
});

test('a worker gets source code unchanged, except real keys', () => {
  const line = 'const token = readToken(req); // API_KEY=your-key-here';
  assert.equal(hideKeys(line), line);
  assert.equal(hideKeys(`k = "ghp_${'a'.repeat(36)}"`), 'k = "[removed]"');
});
