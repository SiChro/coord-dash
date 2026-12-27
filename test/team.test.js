// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Developments with a team of your own, and with several tasks at the same time.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Llm } from '../src/llm.js';
import { FIELDS, validate } from '../src/settings.js';
import { leadPrompt, PLAN_SCHEMA, planSchema, schemaProblem } from '../src/orchestrator/prompts.js';
import { orchestratorRoutes } from '../src/orchestrator/routes.js';
import { MIGRATIONS, Store } from '../src/orchestrator/store.js';
import { KINDS, remap } from '../src/orchestrator/team.js';
import { fakeLlm } from './fixtures/fake-llm.mjs';
import { fingerprint, git, setup } from './fixtures/orchestrator/harness.mjs';

const tidy = [];
after(async () => { for (const f of tidy.reverse()) await f(); });
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// A lead that follows a script; workers that each add one small file with a test.
const SCENARIO = (lead, more = '') => `async ({ provider, role, n, prompt, write, sleep }) => {
  const fs = require('node:fs');
  const plan = (o) => ({ answer: { status: 'continue', message: 'Plan', tasks: [], notes: 'notes', ...o } });
  const task = (name, worker = 'claude', o = {}) => ({ title: 'Add ' + name, goal: 'Create src/' + name + '.js that exports ' + name, criteria: '- it is tested', worker, kind: 'feature', independent: false, after: [], ...o });
  const done = (summary) => ({ answer: { status: 'done', summary, changedFiles: [], testing: '', openQuestions: [], limitations: [] } });
  const first = prompt.includes('make the first plan');
  const name = prompt.match(/Create src\\/(\\w+)\\.js/)?.[1];
  ${more}
  if (role === 'lead') { ${lead} }
  if (role === 'review') return { answer: { verdict: 'approve', summary: 'Fine.', findings: [], missingTests: [] } };
  write('src/' + name + '.js', 'export const ' + name + ' = () => "' + name + '";\\n');
  write('test/' + name + '.test.js', 'import { test } from "node:test";\\nimport assert from "node:assert/strict";\\nimport { ' + name + ' } from "../src/' + name + '.js";\\ntest("' + name + '", () => { assert.equal(' + name + '(), "' + name + '"); });\\n');
  return done('Added ' + name);
}`;
const plans = (tasks) => `if (first) return plan({ tasks: [${tasks}] }); return plan({ status: 'done', message: 'Everything is there.' });`;
const worker = (id, provider, o = {}) => ({ id, name: `Worker ${id}`, provider, ...o });
const CATALOG = {
  models: {
    claude: [{ value: 'default', label: 'Usual', isDefault: true, efforts: ['low', 'high'] }, { value: 'fast', label: 'Fast', description: 'Quick and cheap', efforts: ['low'] }, { value: 'old', label: 'Old', older: true, efforts: [] }, { value: 'dear', label: 'Dear', credits: true, efforts: [] }],
    codex: [{ value: 'gpt', label: 'GPT', isDefault: true, efforts: ['medium', 'high'] }],
  },
  async list() { return Object.fromEntries(Object.entries(this.models).map(([p, models]) => [p, { models, error: null }])); },
  async find(p, v) { const m = this.models[p].find((x) => x.value === v); if (!m) throw Object.assign(new Error('This model is not available right now.'), { status: 400 }); return m; },
};

async function begin({ options = {}, lead = 'claude', runs = 2, catalog = null, started = true, local = null, limits = {}, ...o } = {}) {
  let more = {};
  if (local) {
    const fake = await fakeLlm({ llama: [{ id: 'tiny' }, { id: 'other' }], ctx: 32768, plan: local });
    tidy.push(fake.close);
    more = { fake, raw: { ask: { ollama: '', llamaCpp: fake.url } }, llm: (cfg) => new Llm(cfg), orchestrator: { local: { model: 'llama.cpp:tiny' } } };
  }
  const s = setup({ ...more, ...o, limits: { runs, ...limits } });
  tidy.push(() => fs.rmSync(s.tmp, { recursive: true, force: true }));
  const open = async () => {
    const orch = s.make();
    orch.catalog = catalog;
    await orch.open();
    tidy.push(() => orch.shutdown());
    const t = setInterval(() => orch.tick(), 30);
    tidy.push(() => clearInterval(t));
    return { orch, stopTicking: () => clearInterval(t) };
  };
  const { orch, stopTicking } = await open();
  const commit = git(s.dir, 'rev-parse', 'HEAD').trim();
  const start = (x = {}) => orch.devs.create({ key: crypto.randomUUID(), project: 'price-labels', commit, goal: 'Build helpers', lead, options, rules: o.rules, ...x });
  return { ...s, ...more, orch, open, start, stopTicking, dev: started ? await start() : null };
}
async function reach(orch, id, ok, ms = 60000) {
  const want = typeof ok === 'function' ? ok : (d) => d.state === ok;
  for (const end = Date.now() + ms; Date.now() < end;) {
    const d = orch.store.dev(id);
    if (want(d)) return d;
    await sleep(20);
  }
  throw new Error(`development is ${JSON.stringify(orch.devs.summary(orch.store.dev(id)))}\n${orch.store.ofDev('talk', id).map((m) => `${m.who}/${m.kind}: ${m.text} ${m.data?.reason || ''}`).join('\n')}\n${orch.store.runsOf(id).map((r) => `${r.state} ${r.reason}`).join('\n')}`);
}
const who = (orch, id) => orch.store.runsOf(id).map((r) => [r.state, r.implementer, r.reviewer]);
const talk = (orch, id, kind) => orch.store.ofDev('talk', id).filter((m) => m.kind === kind);
const option = (seen, name) => { const i = seen.args.indexOf(name); return i < 0 ? null : seen.args[i + 1]; };
async function api(orch, cfg) {
  const log = [];
  const server = http.createServer((req, res) => { orchestratorRoutes(req, res, new URL(req.url, 'http://x'), { orch, cfg, actions: { write: (r, e) => log.push(e) }, sameOrigin: () => true, files: { roots: async () => [] } }); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  tidy.push(() => { server.closeAllConnections(); server.close(); });
  return { log, call: async (p, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/orch${p}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...await r.json() }; } };
}

test('pick: the lead chooses a worker, whose model and effort are used for its steps; the reviewer has its own', async () => {
  const team = { mode: 'pick', workers: [worker('w1', 'claude', { name: 'Quick', model: 'fast', effort: 'low', about: 'small things' }), worker('w2', 'codex', { name: 'Thorough', effort: 'high' })] };
  const no = "if (role === 'review' && n === 1 && provider === 'codex') return { answer: { verdict: 'request_changes', summary: 'No.', findings: [{ severity: 'major', file: null, line: null, title: 'More', detail: 'More' }], missingTests: [] } }; if (role === 'work' && provider === 'claude' && n === 2) { write('src/' + name + '.js', '// better\\nexport const ' + name + ' = () => \"' + name + '\";\\n'); return done('Better'); }";
  const { orch, dev, seen, prompt, cfg } = await begin({ runs: 1, catalog: CATALOG, options: { team, parallel: 1 }, scenario: SCENARIO(plans("task('one', 'w1', { kind: 'fix' }), task('two', 'w2')"), no) });
  assert.deepEqual(dev.options.team.workers[0], { id: 'w1', name: 'Quick', provider: 'claude', model: 'fast', label: 'Fast', effort: 'low', context: null, about: 'small things' });
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id), [['collected', 'claude', 'codex'], ['collected', 'codex', 'claude']]);
  assert.match(prompt('claude', 'lead'), /w1: “Quick”, Claude Code, Fast, effort low\. Good for: small things[\s\S]*w2: “Thorough”, Codex, effort high/);
  for (const n of [1, 2]) assert.deepEqual([option(seen('claude', 'work', n), '--model'), option(seen('claude', 'work', n), '--effort')], ['fast', 'low'], 'also for the repair');
  assert.equal(option(seen('claude', 'lead'), '--model'), null, 'the lead is not a worker');
  assert.ok(seen('codex', 'review').args.includes('model_reasoning_effort="high"') && !seen('codex', 'review').args.includes('-m'));
  assert.equal(option(seen('claude', 'review'), '--model'), 'fast');
  const { call } = await api(orch, cfg);
  const d = (await call(`/dev?id=${dev.id}`)).dev;
  const [one] = d.tasks;
  assert.deepEqual([one.kind, one.worker, one.workerName, one.model, one.effort, one.reviewer.name, one.reviewer.effort], ['fix', 'claude', 'Quick', 'Fast', 'low', 'Thorough', 'high']);
  assert.deepEqual([d.options.team.mode, d.options.parallel, d.current, d.running], ['pick', 1, null, []]);
});

test('rules: the kind decides, a worker at its limit is passed over, and the first possible reviewer is taken', async () => {
  const at = Date.now() + 3600e3;
  let full = ['claude'];
  const team = { mode: 'rules', workers: [worker('w1', 'claude'), worker('w2', 'codex'), worker('w3', 'codex', { model: 'gpt' })], rules: { docs: ['w1', 'w2'], fix: ['w1'], review: ['w3', 'w1'] } };
  const { orch, dev, prompt, stopTicking } = await begin({ runs: 1, catalog: CATALOG, lead: 'codex', options: { team, reserve: 0 }, plan: (p) => (full.includes(p) ? [{ name: 'Week', usedPercent: 100, resetsAt: at }] : []),
    scenario: SCENARIO(plans("task('one', 'w1', { kind: 'docs' }), task('two', 'w2', { kind: 'fix', independent: true }), task('three', 'w2', { kind: 'feature', independent: true })")) });
  await reach(orch, dev.id, () => orch.store.ofDev('tasks', dev.id).length === 3);
  stopTicking();
  assert.match(prompt('codex', 'lead'), /fix: “Worker w1”; docs: “Worker w1”\. For these kinds coord-dash chooses/);
  const d = orch.store.dev(dev.id);
  const [one, two, three] = orch.store.ofDev('tasks', dev.id);
  const r = (t) => { const x = orch.devs.roles(d, t); return [x.work.id, x.review.id, x.limit?.why.match(/Claude|Codex/)[0] ?? null]; };
  assert.deepEqual(r(one), ['w2', 'w1', 'Claude'], 'Claude Code is at its limit: the next one works; only another program may review, so it waits');
  assert.deepEqual(r(two), ['w1', 'w3', 'Claude'], 'nobody else is in the rule');
  assert.deepEqual(r(three), ['w2', 'w1', 'Claude'], 'without a rule the choice of the lead counts');
  full = ['codex'];
  assert.deepEqual(r(one), ['w1', 'w3', 'Codex']);
  full = [];
  assert.deepEqual([r(one), r(two), r(three)], [['w1', 'w3', null], ['w1', 'w3', null], ['w2', 'w1', null]]);
});

test('only one program in the team: it reviews in a new session, but only if you named it for that', async () => {
  const workers = [worker('w1', 'claude'), worker('w2', 'claude', { name: 'Critic', effort: 'high' })];
  const { orch, start, seen } = await begin({ started: false, runs: 1, project: { providers: ['claude'] }, scenario: SCENARIO(plans("task('one', 'w1')")) });
  await assert.rejects(start({ options: { team: { mode: 'pick', workers } } }), /Nobody could review what “Worker w1” does[\s\S]*Review/);
  const dev = await start({ options: { team: { mode: 'pick', workers, rules: { review: ['w2'] } } } });
  assert.deepEqual(orch.devs.team(dev), ['claude']);
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id), [['collected', 'claude', 'claude']]);
  assert.equal(option(seen('claude', 'review'), '--effort'), 'high');
  assert.throws(() => seen('codex', 'review'));
  const [run] = orch.store.runsOf(dev.id);
  assert.match(orch.store.all('events', run.id).map((e) => e.text).join('\n'), /Critic \(Claude Code\) also reviews this, in a new session/);
  assert.equal(talk(orch, dev.id, 'started')[0].data.same, true);
  // the database itself refuses it without that mark
  assert.throws(() => orch.store.set(run.id, { same: 0 }), /CHECK/);
  // with another program in the team there is no reason for it
  const two = { mode: 'pick', workers: [...workers, worker('w3', 'codex')], rules: { review: ['w2'] } };
  const as = { lead: 'claude', options: { team: await orch.devs.parse(two, 'claude') } };
  assert.deepEqual(orch.devs.reviewers(as, { provider: 'claude' }).map((w) => [w.id, !!w.same]), [['w3', false]]);
});

test('auto: the lead may name a model and an effort from the list it gets; anything else becomes the usual one, with a note', async () => {
  const { orch, dev, prompt, seen } = await begin({ runs: 1, catalog: CATALOG, scenario: SCENARIO(plans("task('one', 'claude', { model: 'fast', effort: 'low' }), task('two', 'claude', { model: 'old', effort: null }), task('three', 'claude', { model: null, effort: 'high' })")) });
  await reach(orch, dev.id, 'ready');
  const p = prompt('claude', 'lead');
  assert.match(p, /fast: Quick and cheap \[effort: low\]/);
  assert.ok(!/\bold\b[^\n]*\[effort|Dear|dear/.test(p), 'nothing older, nothing that costs extra');
  const used = [1, 2, 3].map((n) => [option(seen('claude', 'work', n), '--model'), option(seen('claude', 'work', n), '--effort')]);
  assert.deepEqual(used, [['fast', 'low'], [null, null], [null, 'high']]);
  assert.match(talk(orch, dev.id, 'note')[0].text, /not offered, so the usual one is used: Claude Code has no model “old”/);
  assert.equal(dev.options.parallel, 2);
  // a model you have chosen for a program counts: the lead gets no others for it
  assert.deepEqual(Object.keys(await orch.devs.offers({ ...dev, options: { ...dev.options, models: { claude: { value: 'fast' } } } })), ['codex']);
  assert.equal((await orch.devs.offers({ ...dev, options: { ...dev.options, team: { mode: 'pick', workers: [worker('w1', 'codex')], rules: {} } } })).codex, undefined);
});

test('a model the lead chose and that is refused: the usual one goes on', async () => {
  const { orch, dev, seen } = await begin({ runs: 1, catalog: CATALOG, scenario: SCENARIO(plans("task('one', 'claude', { model: 'fast' })"), "if (role === 'work' && n === 1) return { error: \"There's an issue with the selected model (fast). It may not exist or you may not have access to it.\", subtype: 'success' };") });
  await reach(orch, dev.id, 'ready');
  assert.deepEqual([1, 2].map((n) => option(seen('claude', 'work', n), '--model')), ['fast', null]);
  assert.equal(orch.store.ofDev('tasks', dev.id)[0].who.model, null);
});

const both = (more = '') => `if (role === 'work') { fs.writeFileSync(__filename + '.at.' + name, ''); for (let i = 0; i < 400 && !['one', 'two'].every((x) => fs.existsSync(__filename + '.at.' + x)); i++) await sleep(25); } ${more}`;

test('two independent tasks run at the same time, are put together, and the whole is checked', async () => {
  const { orch, dev, dir } = await begin({ scenario: SCENARIO(plans("task('one'), task('two', 'claude', { independent: true }), task('three', 'codex', { after: [1, 2] })"), both()) });
  const before = fingerprint(dir);
  let most = 0;
  let seen = null;
  const d = await reach(orch, dev.id, (x) => { const n = orch.devs.currents(dev.id).length; if (n > most) { most = n; seen = orch.devs.summary(x); } return x.state === 'ready'; });
  assert.equal(most, 2, 'both waited for each other, so they ran at the same time; also with the same subscription');
  assert.equal(seen.waiting, null);
  const runs = orch.store.runsOf(dev.id);
  assert.deepEqual(runs.map((r) => [r.state, r.implementer]), [['collected', 'claude'], ['collected', 'claude'], ['collected', 'codex']]);
  assert.equal(runs[0].snapshot.tree, runs[1].snapshot.tree);
  const merged = runs.filter((r) => r.merged);
  assert.equal(merged.length, 1);
  assert.equal(runs[2].snapshot.tree, merged[0].merged, 'the third began when both were there');
  const checks = orch.store.all('checks', merged[0].id).at(-1);
  assert.deepEqual([checks.status, checks.tests.passed], ['passed', 3], 'the tests of both');
  assert.equal(orch.store.all('checks', runs[2].id)[0].tests.passed, 3, '… and that is what the next one starts from');
  const diff = await orch.devs.diff(dev.id);
  assert.deepEqual(diff.files, ['one', 'three', 'two'].map((x) => `src/${x}.js`).concat(['one', 'three', 'two'].map((x) => `test/${x}.test.js`)));
  const { n } = await orch.devs.accept(dev.id, { tree: d.tree });
  const file = path.join(orch.cfg.stateDir, 'x.patch');
  fs.writeFileSync(file, orch.devs.patch(dev.id, n).body);
  git(dir, 'apply', '--check', file);
  assert.equal(fingerprint(dir), before, 'the project itself is untouched');
});

test('results that do not fit together: the task is done again on the new state, after two times alone', async () => {
  // every worker writes the same file, so two at a time never fit
  const all = "if (role === 'work') { fs.writeFileSync(__filename + '.at.' + name, ''); for (let i = 0; i < 400 && !['one', 'two', 'three'].every((x) => fs.existsSync(__filename + '.at.' + x)); i++) await sleep(25); if (prompt.includes('already done once')) await sleep(800); write('NOTES.md', 'by ' + name + '\\n'); }";
  const { orch, dev, prompt } = await begin({ runs: 3, options: { parallel: 3 }, scenario: SCENARIO(plans("task('one'), task('two', 'claude', { independent: true }), task('three', 'claude', { independent: true })"), all) });
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id).map(([s]) => s).sort(), ['cancelled', 'cancelled', 'cancelled', 'collected', 'collected', 'collected']);
  const again = talk(orch, dev.id, 'again');
  assert.deepEqual(again.map((m) => /this time alone/.test(m.text)), [false, false, true]);
  assert.match(again[0].data.reason, /same places in: NOTES\.md/);
  assert.match(prompt('claude', 'work', 4), /already done once[\s\S]*did not fit together[\s\S]*NOTES\.md/);
  assert.deepEqual(orch.store.ofDev('tasks', dev.id).map((t) => t.clashes).sort(), [0, 1, 2]);
  assert.equal(orch.store.runsOf(dev.id).at(-1).merged, null, 'alone there is nothing to put together');
  assert.equal(orch.store.dev(dev.id).fails, 0, 'that is nobody’s failure');
});

test('both fit together, but the checks fail on the whole: treated like a conflict', async () => {
  // a test that allows only one more file in src
  const guard = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\ntest('few files', () => { assert.ok(fs.readdirSync('src').length <= 2, 'too many files'); });\n";
  const { orch, dev } = await begin({ files: { 'test/guard.test.js': guard }, scenario: SCENARIO("if (first) return plan({ tasks: [task('one'), task('two', 'claude', { independent: true })] }); return plan({ status: 'ask', message: 'Hm?' });", both("if (role === 'work' && prompt.includes('already done once')) return { answer: { status: 'blocked', summary: 'No room.', changedFiles: [], testing: '', openQuestions: ['Only one fits'], limitations: [] } };")) });
  const d = await reach(orch, dev.id, 'asks');
  const again = talk(orch, dev.id, 'again');
  assert.equal(again.length, 1);
  assert.match(again[0].data.reason, /do not pass with both changes together[\s\S]*too many files/);
  const done = orch.store.runsOf(dev.id).filter((r) => r.state === 'collected');
  assert.equal(done.length, 1);
  assert.equal(orch.store.candidate(done[0].candidate).tree, d.tree, 'the tree whose checks failed was never taken');
  assert.ok((await orch.devs.accept(dev.id, { tree: d.tree })).sha256);
});

test('which task may begin beside others', async () => {
  const { orch, dev, stopTicking } = await begin({ runs: 4, options: { parallel: 3 }, scenario: SCENARIO("return plan({ status: 'ask', message: 'Hm?' });") });
  await reach(orch, dev.id, 'asks');
  stopTicking();
  const { store, devs } = orch;
  const add = (n, o = {}) => store.insert('tasks', { dev: dev.id, n, title: `t${n}`, goal: 'g', criteria: 'c', worker: 'codex', alone: false, state: 'todo', created: 1, ...o });
  const next = (runs = []) => devs.nextTask(store.dev(dev.id), runs, store.openTasks(dev.id))?.task?.n ?? null;
  const ids = [add(1), add(2), add(3, { alone: true }), add(4, { needs: [1] })];
  assert.equal(next(), 1);
  store.update('tasks', ids[0], { state: 'doing' });
  assert.equal(next([{ implementer: 'codex' }]), 3, '2 needs all before it, 4 needs 1');
  store.update('tasks', ids[2], { state: 'doing' });
  assert.equal(next([{}, {}]), null);
  store.update('tasks', ids[0], { state: 'done' });
  assert.equal(next([{}]), 2);
  store.update('tasks', ids[1], { state: 'doing' });
  assert.equal(next([{}, {}]), 4);
  assert.equal(next([{}, {}, {}]), null, 'at most three');
  store.update('tasks', ids[3], { clashes: 2, needs: null, alone: true });
  add(5, { alone: true });
  assert.equal(next([{}]), null, 'one that must run alone waits, and nothing starts before it');
  for (const i of [1, 2]) store.update('tasks', ids[i], { state: 'done' });
  assert.equal(next(), 4);
  store.update('tasks', ids[3], { state: 'doing' });
  assert.equal(next([{}]), null);
  // steps per day: one that is about to start counts already
  store.update('devs', dev.id, { options: { ...dev.options, perDay: 2 } });
  assert.equal(devs.brake(store.dev(dev.id)), null);
  orch.jobs.set('x', { dev: dev.id, ai: true, begun: false, stop() {} });
  assert.match(devs.brake(store.dev(dev.id)).why, /2 steps/);
  orch.jobs.delete('x');
  // the limit of the whole orchestrator holds
  orch.conf.limits.runs = 1;
  assert.equal(devs.lanes(store.dev(dev.id)), 1);
});

test('a plan: what a task needs is kept by number, nonsense means everything before it', async () => {
  const { orch, dev, stopTicking } = await begin({ scenario: SCENARIO("return plan({ status: 'ask', message: 'Hm?' });") });
  await reach(orch, dev.id, 'asks');
  stopTicking();
  const { store, devs } = orch;
  store.update('devs', dev.id, { state: 'working', paused: true });
  store.insert('tasks', { dev: dev.id, n: 1, title: 'old', goal: 'g', criteria: 'c', worker: 'codex', state: 'done', created: 1 });
  const t = (o) => ({ title: 't', goal: 'g', criteria: 'c', worker: 'codex', independent: false, ...o });
  devs.apply(dev.id, 'claude', { status: 'continue', message: '', notes: '', tasks: [t({ independent: true }), t({ title: '' }), t({ after: [1] }), t({ after: [1, 3], independent: true, kind: 'review' }), t({ after: [2] }), t({ after: [9] }), t({ after: [], kind: 'fix' })] });
  assert.deepEqual(store.ofDev('tasks', dev.id).slice(1).map((x) => [x.n, x.alone, x.needs, x.kind]), [[2, 1, null, null], [3, 0, [2], null], [4, 0, [2, 3], null], [5, 0, null, null], [6, 0, null, null], [7, 0, null, 'fix']]);
  const text = leadPrompt(store.dev(dev.id), { why: 'message', talk: [], tasks: store.ofDev('tasks', dev.id), current: [{ n: 8, title: 'x', goal: 'gx' }, { n: 9, title: 'y', goal: 'gy' }], workers: ['w'], limits: { files: 4 }, now: 'now', lanes: 2 });
  assert.match(text, /"independent":false,"after":\[1,2\]/, 'told as places in the list');
  assert.match(text, /#8 x[\s\S]*#9 y/);
  assert.match(text, /up to 2 at the same time/);
  // answers without the new fields are still understood; the programs are asked for all of them
  const old = { status: 'continue', message: '', notes: '', tasks: [{ title: 't', goal: 'g', criteria: 'c', worker: 'codex', independent: true }] };
  assert.equal(schemaProblem(old, PLAN_SCHEMA), null);
  assert.match(schemaProblem({ ...old, tasks: [{ title: 't' }] }, PLAN_SCHEMA), /goal is missing/);
  const sent = JSON.parse(JSON.stringify(planSchema({ workers: ['w1'], models: true }))).properties.tasks.items;
  assert.deepEqual([sent.required.includes('after'), sent.required.includes('model'), sent.loose, sent.properties.worker.enum], [true, true, undefined, ['w1']]);
});

const HANG = "if (role === 'work' && !fs.existsSync(__filename + '.go')) { fs.writeFileSync(__filename + '.at.' + name, ''); await sleep(60000); }";
const underWay = (s, file) => reach(s.orch, s.dev.id, () => ['one', 'two'].every((x) => fs.existsSync(`${file}.at.${x}`)));
const TWO = plans("task('one'), task('two', 'codex', { independent: true })");

test('emergency stop, pause and a restart hold and continue both tasks', async () => {
  const s = await begin({ scenario: SCENARIO(TWO, HANG) });
  await underWay(s, s.scenarioFile);
  const { call } = await api(s.orch, s.cfg);
  const d = (await call(`/dev?id=${s.dev.id}`)).dev;
  assert.deepEqual([d.running.map((r) => [r.task, r.implementer, r.state]), d.current.id, d.lanes], [[[1, 'claude', 'implementing'], [2, 'codex', 'implementing']], d.running[0].id, 2]);
  assert.equal(await s.orch.stopAll(), 2);
  assert.deepEqual(s.orch.store.runsOf(s.dev.id).map((r) => r.state), ['interrupted', 'interrupted']);
  assert.equal(s.orch.store.procs().length, 0);
  s.orch.allowAgain();
  await sleep(150);
  assert.equal(s.orch.jobs.size, 0, 'paused');
  for (const x of ['one', 'two']) fs.rmSync(`${s.scenarioFile}.at.${x}`);
  s.orch.devs.goOn(s.dev.id);
  await underWay(s, s.scenarioFile);
  // cut off in the middle of both
  s.stopTicking();
  await s.orch.shutdown();
  fs.writeFileSync(`${s.scenarioFile}.go`, '');
  const { orch } = await s.open();
  assert.deepEqual(orch.store.runsOf(s.dev.id).map((r) => r.state), ['interrupted', 'interrupted']);
  await reach(orch, s.dev.id, 'ready');
  const runs = orch.store.runsOf(s.dev.id);
  assert.deepEqual(runs.map((r) => r.state), ['collected', 'collected'], 'nothing was done twice from the beginning');
  assert.equal(runs.filter((r) => r.merged).length, 1);
  // everything of old tasks is cleared up when nothing runs any more
  await reach(orch, s.dev.id, () => !orch.devs.tidying.size && !orch.devs.untidy.size);
  assert.deepEqual(fs.readdirSync(path.join(orch.space.dir(s.dev.id), 'git')).filter((n) => n.startsWith('index-')), []);
});

test('“End” with two tasks under way stops both and leaves nothing behind', async () => {
  const s = await begin({ scenario: SCENARIO(TWO, HANG) });
  await underWay(s, s.scenarioFile);
  await s.orch.devs.end(s.dev.id);
  assert.deepEqual(s.orch.store.runsOf(s.dev.id).map((r) => r.state), ['cancelled', 'cancelled']);
  assert.deepEqual([s.orch.jobs.size, s.orch.store.procs(), s.orch.space.present()], [0, [], []]);
});

test('cut off while two results are put together: that is simply repeated; if it can’t be done, it is tried again later', async () => {
  let ahead = 0;
  const s = await begin({ now: () => Date.now() + ahead, scenario: SCENARIO(TWO, both()) });
  const real = s.orch.space.merge;
  let asked = 0;
  s.orch.space.merge = async () => { asked++; throw new Error('ENOSPC: no space left'); };
  const waits = () => s.orch.store.runsOf(s.dev.id).find((r) => r.state === 'awaiting_approval' && r.until);
  await reach(s.orch, s.dev.id, () => waits() && s.orch.jobs.size === 0);
  await sleep(200);
  assert.equal(asked, 1, 'not again and again');
  assert.match(s.orch.devs.summary(s.orch.store.dev(s.dev.id)).waiting.why, /is finished, but can’t be put together[\s\S]*no space/);
  let merging = null;
  s.orch.space.merge = () => { merging = true; return new Promise(() => {}); }; // cut off here
  ahead = 10 * 60e3;
  await reach(s.orch, s.dev.id, () => merging);
  s.stopTicking();
  s.orch.space.merge = real;
  s.orch.closing = true;
  clearInterval(s.orch.timer);
  s.orch.jobs.clear();
  s.orch.store.setMeta('owner', '');
  const { orch } = await s.open();
  await reach(orch, s.dev.id, 'ready');
  assert.equal(orch.store.runsOf(s.dev.id).filter((r) => r.merged).length, 1);
});

test('another team on the way: from the next task on, and what somebody has begun who is gone is done anew', async () => {
  const s = await begin({ catalog: CATALOG, scenario: SCENARIO(TWO, HANG) });
  await underWay(s, s.scenarioFile);
  const { call, log } = await api(s.orch, s.cfg);
  const team = { mode: 'pick', workers: [worker('w1', 'claude', { name: 'Only one', model: 'fast' })], rules: { review: ['w1'] } };
  assert.equal((await call('/dev-team', { id: s.dev.id, team: { mode: 'pick', workers: [] } })).status, 400);
  assert.equal((await call('/dev-team', { id: s.dev.id, parallel: 9 })).status, 400);
  fs.writeFileSync(`${s.scenarioFile}.go`, '');
  const r = await call('/dev-team', { id: s.dev.id, team, parallel: 3 });
  assert.deepEqual([r.status, r.dev.options.team.mode, r.dev.options.parallel], [200, 'pick', 3]);
  assert.deepEqual(log.at(-1), { action: 'orch-dev-team', dev: s.dev.id, project: 'price-labels', mode: 'pick', workers: 1, parallel: 3 });
  assert.match(talk(s.orch, s.dev.id, 'note')[0].text, /Team from the next task on: the lead picks from Only one \(Claude Code, Fast\)\. Review: Only one\. Tasks at the same time: 3/);
  const [one, two] = s.orch.store.runsOf(s.dev.id);
  assert.deepEqual([one.state, one.reviewer, one.same], ['implementing', 'claude', 1], 'Claude Code goes on, and Codex will not review');
  assert.equal(two.state, 'cancelled', 'Codex is not in the team any more');
  assert.equal(talk(s.orch, s.dev.id, 'dropped').length, 0);
  await s.orch.cancel(one.id); // it hangs in this test
  await reach(s.orch, s.dev.id, (d) => d.state === 'ready' || talk(s.orch, s.dev.id, 'done').length === 1);
  assert.deepEqual(who(s.orch, s.dev.id)[2], ['collected', 'claude', 'claude']);
  s.cfg.controls.readOnly = true;
  assert.equal((await call('/dev-team', { id: s.dev.id, team })).status, 423);
  s.cfg.controls.readOnly = false;
  // somebody new must be allowed to see the project
  s.cfg.orchestrator.projects['price-labels'].providers = ['claude'];
  const more = await call('/dev-team', { id: s.dev.id, team: { mode: 'pick', workers: [worker('w1', 'codex')] } });
  assert.deepEqual([more.status, /Codex is not allowed yet/.test(more.error)], [409, true]);
  const info = await call('');
  assert.deepEqual([info.kinds, info.parallel], [KINDS, { max: 4, default: 2 }]);
});

test('the local model leads a team: only its workers take part, each with its own model and context', async () => {
  const asked = [];
  const local = (body) => {
    const turn = body.messages.filter((m) => m.role === 'assistant').length;
    const role = body.messages[0].content.match(/careful (planner|code reviewer|programmer)/)[1];
    if (!turn) asked.push([role, body.model]);
    if (role === 'planner') {
      if (!turn) return { action: 'read', path: 'README.md', from: 1 };
      const t = (name, worker, kind) => ({ title: `Add ${name}`, goal: `Create src/${name}.js that exports ${name}`, criteria: '- tested', worker, kind, independent: true, after: [] });
      return { action: 'answer', answer: asked.filter(([r]) => r === 'planner').length === 1 ? { status: 'continue', message: 'Plan', notes: '', tasks: [t('one', 'w1', 'feature'), t('two', 'w1', 'docs')] } : { status: 'done', message: 'Done', notes: '', tasks: [] } };
    }
    if (role === 'code reviewer') return turn ? { action: 'answer', answer: { verdict: 'approve', summary: 'Fine.', findings: [], missingTests: [] } } : { action: 'list', path: '' };
    const name = body.messages[1].content.match(/Create src\/(\w+)\.js/)[1];
    return [{ action: 'write', path: `src/${name}.js`, content: `export const ${name} = 1;\n` }, { action: 'write', path: `test/${name}.test.js`, content: `import { test } from "node:test";\nimport { ${name} } from "../src/${name}.js";\ntest("${name}", () => { if (${name} !== 1) throw new Error(); });\n` }, { action: 'finish', status: 'done', summary: 'x', problems: '' }][turn];
  };
  const team = { mode: 'rules', workers: [worker('w1', 'local', { model: 'llama.cpp:other', context: 16384 }), worker('w2', 'codex')], rules: { docs: ['w2'] } };
  const { orch, dev, start } = await begin({ local, lead: 'local', project: { providers: ['codex'] }, options: { team, helpers: ['claude'] }, scenario: SCENARIO('') });
  assert.deepEqual([orch.devs.team(dev), dev.options.helpers, dev.options.parallel], [['local', 'codex'], ['codex'], 2], 'Claude Code is no worker, so it takes no part');
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id).sort(), [['collected', 'codex', 'local'], ['collected', 'local', 'local']]);
  assert.deepEqual([...new Set(asked.map((x) => x.join(' ')))].sort(), ['code reviewer tiny', 'planner tiny', 'programmer other']);
  assert.equal(orch.devs.model(dev, 'local', orch.store.runsOf(dev.id).find((r) => r.implementer === 'local').who.work).contextTokens, 16384);
  // completely local: one after the other; and only the local model leading may review
  const alone = await start({ options: { team: { mode: 'pick', workers: [worker('w1', 'local')] } } });
  assert.deepEqual([alone.options.parallel, orch.devs.lanes({ ...alone, options: { ...alone.options, parallel: 4 } }), orch.devs.team(alone)], [1, 1, ['local']]);
  await orch.devs.end(alone.id);
  await assert.rejects(orch.devs.parse({ mode: 'rules', workers: [worker('w1', 'local'), worker('w2', 'codex')], rules: { review: ['w1'] } }, 'codex'), /reviews only in a development that it leads/);
});

test('what the local worker does not manage goes to the next one in the rule', async () => {
  const { orch, dev } = await begin({ runs: 1, local: 'no idea', options: { team: { mode: 'rules', workers: [worker('w1', 'local'), worker('w2', 'claude'), worker('w3', 'codex')], rules: { feature: ['w1', 'w3'] } } }, scenario: SCENARIO(plans("task('one', 'w1')")) });
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id), [['cancelled', 'local', 'claude'], ['collected', 'codex', 'claude']]);
  assert.match(talk(orch, dev.id, 'handed')[0].text, /Worker w3 \(Codex\) takes it over/);
});

test('a team that makes no sense is refused in plain words', async () => {
  const { orch, start } = await begin({ started: false, catalog: CATALOG, scenario: SCENARIO('') });
  const w = worker('w1', 'claude');
  const no = async (team, why) => assert.rejects(orch.devs.parse(team, 'claude'), (e) => e.status === 400 && why.test(e.message), JSON.stringify(team));
  await no([], /choose whether/);
  await no({ mode: 'x' }, /choose whether/);
  await no({ mode: 'pick' }, /at least one worker/);
  await no({ mode: 'pick', workers: Array.from({ length: 13 }, (_, i) => worker(`w${i + 1}`, 'claude')) }, /at most 12/);
  await no({ mode: 'pick', workers: [w, { ...w, name: 'x' }] }, /own number/);
  await no({ mode: 'pick', workers: [w, { ...w, id: 'w2', name: 'worker W1' }] }, /two workers called/);
  await no({ mode: 'pick', workers: [{ ...w, name: ' ' }] }, /1 to 40/);
  await no({ mode: 'pick', workers: [{ ...w, name: 'x'.repeat(41) }] }, /1 to 40/);
  await no({ mode: 'pick', workers: [{ ...w, provider: 'sh' }] }, /choose Claude Code/);
  await no({ mode: 'pick', workers: [{ ...w, provider: 'local' }] }, /not set up/);
  await no({ mode: 'pick', workers: [{ ...w, about: 'x'.repeat(201) }] }, /200/);
  await no({ mode: 'pick', workers: [{ ...w, model: 'gone' }] }, /“Worker w1”: This model is not available/);
  await no({ mode: 'pick', workers: [{ ...w, model: 'fast', effort: 'high' }] }, /does not offer that effort/);
  await no({ mode: 'pick', workers: [{ ...w, effort: 'medium' }] }, /does not offer that effort/);
  await no({ mode: 'pick', workers: [{ ...w, context: 9000 }] }, /Context/);
  await no({ mode: 'rules', workers: [w], rules: { nonsense: ['w1'] } }, /no kind of task/);
  await no({ mode: 'rules', workers: [w], rules: { fix: ['w2'] } }, /not in the list/);
  await no({ mode: 'rules', workers: [w], rules: { fix: ['w1', 'w1'] } }, /not in the list, or one twice/);
  assert.deepEqual((await orch.devs.parse({ mode: 'pick', workers: [{ name: 'A', provider: 'claude' }, worker('w1', 'codex')], rules: { docs: [] } }, 'claude')).workers.map((x) => x.id), ['w2', 'w1']);
  await assert.rejects(start({ options: { parallel: 5 } }), /from 1 to 4/);
  assert.equal(orch.store.devs().length, 0);
  const [a, b] = [{ mode: 'pick', workers: [worker('w1', 'claude'), worker('w2', 'codex')], rules: {} }, { mode: 'pick', workers: [worker('w1', 'codex'), worker('w3', 'claude')], rules: {} }];
  assert.deepEqual([remap('w1', a, b), remap('w2', a, b), remap('w2', a, { mode: 'auto', workers: [], rules: {} }), remap('codex', { mode: 'auto', workers: [] }, a)], ['w3', 'w1', 'codex', 'w2']);
});

test('merging three trees without a working copy', async () => {
  const { orch, dev } = await begin({ files: { 'a.txt': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n', 'b.bin': 'x\0y', 'c.txt': 'c\n', 'ä ö.txt': 'u\n' }, scenario: SCENARIO("return plan({ status: 'ask', message: 'Hm?' });") });
  await reach(orch, dev.id, 'asks');
  const { space } = orch;
  let n = 0;
  const make = async (files) => { // a tree with these changes to the start
    const ws = await space.checkout(dev.id, dev.tree, `made-${++n}`);
    for (const [f, text] of Object.entries(files)) { fs.rmSync(path.join(ws, f), { recursive: true, force: true }); if (text !== null) { fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true }); fs.writeFileSync(path.join(ws, f), text); } }
    return (await space.capture(dev.id, dev.tree, ws, { project: orch.cfg.orchestrator.projects['price-labels'].path, maxPatch: 1e6, maxFiles: 100 })).tree;
  };
  const a = (from, to) => `one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n`.replace(from, to);
  const merge = async (x, y) => space.merge(dev.id, dev.tree, await make(x), await make(y));
  const files = async (m) => (await space.diff(dev.id, dev.tree, m.tree)).files;
  assert.deepEqual(await files(await merge({ 'x/1.txt': '1' }, { 'x/2.txt': '2', 'c.txt': null })), ['c.txt', 'x/1.txt', 'x/2.txt']);
  const m = await merge({ 'a.txt': a('one', 'ONE'), 'ä ö.txt': 'v\n' }, { 'a.txt': a('eight', 'EIGHT') });
  assert.equal(m.tree, await make({ 'a.txt': a('one', 'ONE').replace('eight', 'EIGHT'), 'ä ö.txt': 'v\n' }), 'different places of one file');
  assert.equal((await merge({ 'n.txt': 'n' }, { 'n.txt': 'n' })).tree, await make({ 'n.txt': 'n' }), 'the same change twice');
  assert.deepEqual(await merge({ 'a.txt': a('two', '2'), 'ok.txt': '1' }, { 'a.txt': a('two', 'zwei') }), { conflicts: ['a.txt'] });
  assert.deepEqual(await merge({ 'n.txt': 'n' }, { 'n.txt': 'm' }), { conflicts: ['n.txt'] });
  assert.deepEqual(await merge({ 'c.txt': null }, { 'c.txt': 'changed\n' }), { conflicts: ['c.txt'] });
  assert.deepEqual(await merge({ 'b.bin': 'x\0z' }, { 'b.bin': 'x\0w' }), { conflicts: ['b.bin'] });
  assert.ok((await merge({ d: 'a file' }, { 'd/e': 'in a folder' })).conflicts.length);
  // several at once don't disturb each other
  const trees = await Promise.all(['p', 'q', 'r', 's'].map((x) => make({ [`${x}.txt`]: x })));
  assert.equal(new Set(trees).size, 4);
  for (const [i, x] of ['p', 'q', 'r', 's'].entries()) assert.deepEqual((await space.diff(dev.id, dev.tree, trees[i])).files, [`${x}.txt`]);
  assert.deepEqual(fs.readdirSync(space.dir(dev.id)).filter((x) => x.startsWith('merge-')), []);
});

test('a database from before teams is taken over, and its developments go on as before', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-store-'));
  tidy.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'o.db');
  const db = new DatabaseSync(file);
  db.exec(MIGRATIONS.slice(0, 3).join(''));
  db.exec('PRAGMA user_version = 3');
  db.exec("INSERT INTO devs (id, key, title, project, source_path, source_commit, goal, lead, options, profile, snapshot, tree, state, created, since) VALUES ('d', 'k', 't', 'p', '/p', 'c', 'g', 'claude', '{\"reserve\":0,\"perDay\":0,\"helpers\":[]}', '{}', '{}', 'tree', 'working', 1, 1)");
  db.exec("INSERT INTO runs (id, key, project, source_path, source_commit, goal, criteria, implementer, reviewer, state, profile, limits, created, since, finished, dev, task, candidate) VALUES ('a', 'k', 'p', '/p', 'c', 'g', 'c', 'claude', 'codex', 'collected', '{}', '{}', 1, 1, 2, 'd', 1, 1)");
  db.exec("INSERT INTO attempts (run, n, role, provider, state, started) VALUES ('a', 1, 'work', 'claude', 'done', 1)");
  db.exec("INSERT INTO candidates (run, attempt, n, tree, sha256, patch, files, problems, warnings, created) VALUES ('a', 1, 1, 'tree', 's', 'p', '[]', '[]', '[]', 1)");
  db.exec("INSERT INTO tasks (dev, n, title, goal, criteria, worker, state, run, created) VALUES ('d', 1, 't', 'g', 'c', 'claude', 'done', 'a', 1)");
  db.close();
  const s = await new Store(file).open();
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual([s.run('a').same, s.run('a').who, s.run('a').merged, s.collected('d', 'tree').id, s.collected('d', 'x')], [0, null, null, 'a', null]);
  const [t] = s.ofDev('tasks', 'd');
  assert.deepEqual([t.kind, t.needs, t.wish, t.who, t.clashes], [null, null, null, null, 0]);
  s.close();
  const { orch } = await begin({ started: false, runs: 4, scenario: SCENARIO('') });
  const old = { id: 'd', lead: 'claude', state: 'working', options: { reserve: 0, perDay: 0, helpers: [] } };
  assert.deepEqual([orch.devs.lanes(old), orch.devs.options(old).team.mode, orch.devs.options(old).parallel], [1, 'auto', 1]);
  assert.deepEqual([orch.devs.whoDoes(old, t).provider, orch.devs.whoDoes(old, t).name], ['claude', null]);
});

test('your own instructions reach the lead, the worker and the reviewer; the summary only names them', async () => {
  const { orch, dev, prompt } = await begin({ rules: { text: '# Plain words\nWrite every text in plain words.', names: ['Plain words'] }, scenario: SCENARIO(plans("task('one', 'claude')")) });
  await reach(orch, dev.id, 'ready');
  for (const [p, role] of [['claude', 'lead'], ['claude', 'work'], ['codex', 'review']]) assert.match(prompt(p, role), /owner-instructions[\s\S]*Write every text in plain words\./, role);
  assert.deepEqual(orch.devs.summary(orch.store.dev(dev.id)).options.instructions, ['Plain words']);
});

test('a standard team in Settings keeps its shape; anything else is refused', () => {
  const f = FIELDS.find((x) => x.key === 'dev.team');
  const team = { mode: 'rules', workers: [{ id: 'w1', name: 'Quick', provider: 'claude', model: 'fast', effort: 'low', context: null, about: '' }], rules: { tests: ['w1'] } };
  assert.deepEqual(validate(f, structuredClone(team)), team);
  assert.equal(validate(f, null), null);
  for (const wrong of ['x', [], { mode: 'other', workers: [], rules: {} }, { ...team, rules: { tests: ['w9'] } }, { ...team, workers: [{ ...team.workers[0], provider: 'sh' }] }, { ...team, workers: [{ ...team.workers[0], name: 'a\nb' }] }]) assert.throws(() => validate(f, wrong), /team/);
});
