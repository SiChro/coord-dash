// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Developments that the local model leads: completely local, or with Claude Code and Codex as helpers.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { after, test } from 'node:test';
import { Llm, person } from '../src/llm.js';
import { leadPrompt, workPrompt } from '../src/orchestrator/prompts.js';
import { failureKind } from '../src/orchestrator/provider.js';
import { orchestratorRoutes } from '../src/orchestrator/routes.js';
import { fakeLlm } from './fixtures/fake-llm.mjs';
import { fingerprint, git, setup } from './fixtures/orchestrator/harness.mjs';

const tidy = [];
after(async () => { for (const f of tidy.reverse()) await f(); });

const answer = (o) => ({ action: 'answer', answer: o });
const plan = (o) => answer({ status: 'continue', message: 'Plan', tasks: [], notes: 'notes', ...o });
const task = (name, worker = 'local', independent = false) => ({ title: `Add ${name}`, goal: `Create src/${name}.js that exports ${name}`, criteria: '- it is tested', worker, independent });
const APPROVE = { verdict: 'approve', summary: 'Fine.', findings: [], missingTests: [] };
const first = (body) => body.messages[1].content;
const turn = (body) => body.messages.filter((m) => m.role === 'assistant').length;
const roleOf = (body) => ({ planner: 'lead', 'code reviewer': 'review', programmer: 'work' })[body.messages[0].content.match(/careful (planner|code reviewer|programmer)/)[1]];
const READ = { action: 'read', path: 'README.md', from: 1 };

// A pretend local model: as the lead it reads once, then does what lead(body, how often it was asked) says.
function brain({ lead, review = () => answer(APPROVE), work = null }) {
  const asked = [];
  const n = { lead: 0, review: 0, work: 0 };
  const say = (body) => {
    const role = roleOf(body);
    if (!turn(body)) asked.push({ role, model: body.model, prompt: first(body), n: ++n[role] });
    if (role === 'lead') return turn(body) ? lead(body, n.lead) : READ;
    if (role === 'review') return turn(body) ? review(body, n.review) : { action: 'search', text: 'export', path: 'src' };
    if (work) { const w = work(body, n.work); if (w) return w; }
    const name = first(body).match(/Create src\/(\w+)\.js/)[1];
    return [
      { action: 'write', path: `src/${name}.js`, content: `export const ${name} = () => "${name}";\n` },
      { action: 'write', path: `test/${name}.test.js`, content: `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { ${name} } from "../src/${name}.js";\ntest("${name}", () => { assert.equal(${name}(), "${name}"); });\n` },
      { action: 'finish', status: 'done', summary: `Added ${name}`, problems: '' },
    ][turn(body)];
  };
  return { say, asked, n };
}
const twoSteps = (tasks) => (body, n) => (n === 1 ? plan({ tasks }) : plan({ status: 'done', message: 'Everything is there.' }));

// The simulated claude and codex, when they are helpers: they add the file too, and approve.
const HELPERS = (more = '') => `async ({ provider, role, n, prompt, write }) => {
  ${more}
  if (role === 'review') return { answer: ${JSON.stringify(APPROVE)} };
  const name = prompt.match(/Create src\\/(\\w+)\\.js/)[1];
  write('src/' + name + '.js', 'export const ' + name + ' = () => "' + name + '";\\n');
  write('test/' + name + '.test.js', 'import { test } from "node:test";\\nimport assert from "node:assert/strict";\\nimport { ' + name + ' } from "../src/' + name + '.js";\\ntest("' + name + '", () => { assert.equal(' + name + '(), "' + name + '"); });\\n');
  return { answer: { status: 'done', summary: 'Added ' + name, changedFiles: [], testing: '', openQuestions: [], limitations: [] } };
}`;

async function begin(b, { options = {}, catalog = null, models = [{ id: 'tiny' }, { id: 'other' }], started = true, ...o } = {}) {
  const fake = await fakeLlm({ llama: models, ctx: 32768, plan: b.say });
  tidy.push(fake.close);
  const s = setup({ raw: { ask: { ollama: '', llamaCpp: fake.url } }, llm: (cfg) => new Llm(cfg), scenario: HELPERS(), ...o, orchestrator: { local: { model: 'llama.cpp:tiny' }, ...o.orchestrator } });
  const ran = []; // every start of the real programs' stand-ins, also only for their version
  for (const p of ['claude', 'codex']) {
    const a = s.adapters[p];
    const { capabilities, start } = Object.getPrototypeOf(a);
    a.capabilities = function f(...x) { ran.push(`${p} capabilities`); return capabilities.apply(this, x); };
    a.start = function f(x) { ran.push(`${p} ${x.role} ${x.model || '-'}`); return start.call(this, x); };
  }
  const open = async () => { const orch = s.make(); orch.catalog = catalog; await orch.open(); tidy.push(() => orch.shutdown()); const t = setInterval(() => orch.tick(), 30); tidy.push(() => clearInterval(t)); return { orch, stopTicking: () => clearInterval(t) }; };
  const { orch, stopTicking } = await open();
  tidy.push(() => fs.rmSync(s.tmp, { recursive: true, force: true }));
  const commit = git(s.dir, 'rev-parse', 'HEAD').trim();
  const start = (x = {}) => orch.devs.create({ key: crypto.randomUUID(), project: 'price-labels', commit, goal: 'Build two helpers', lead: 'local', options, ...x });
  return { ...s, fake, orch, open, stopTicking, start, ran, dev: started ? await start() : null };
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
const who = (orch, id) => orch.store.runsOf(id).map((r) => [r.state, r.implementer, r.reviewer]);

test('completely local: the local model leads, works and reviews; claude and codex are never started, even if it asks for them', async () => {
  const b = brain({ lead: twoSteps([task('one', 'claude'), task('two', 'codex')]) });
  const { orch, dev, dir, ran, prompt } = await begin(b, { project: { providers: [] } }); // sending to them is not even allowed
  const before = fingerprint(dir);
  const d = await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id), [['collected', 'local', 'local'], ['collected', 'local', 'local']]);
  assert.deepEqual(orch.store.ofDev('tasks', dev.id).map((t) => t.worker), ['local', 'local']);
  assert.deepEqual(ran, []);
  assert.throws(() => prompt('claude', 'work'));
  assert.equal(fingerprint(dir), before);
  assert.deepEqual((await orch.devs.diff(dev.id)).files, ['src/one.js', 'src/two.js', 'test/one.test.js', 'test/two.test.js']);
  assert.ok((await orch.devs.accept(dev.id, { tree: d.tree })).sha256);
  // the reviewer is a new session: it gets the change, not the conversation of the one who wrote it
  const review = b.asked.find((x) => x.role === 'review');
  assert.match(review.prompt, /export const one/);
  assert.match(b.asked[0].prompt, /small models like you[\s\S]*There is nobody else/);
  assert.equal(orch.store.stepsSince(dev.id, 0), 0, 'no step of the plans');
});

test('a run can’t start an AI outside its development’s team, whatever the database says', async () => {
  const b = brain({ lead: twoSteps([task('one')]) });
  const { orch, dev, ran } = await begin(b);
  const { begin: real } = orch.devs;
  orch.devs.begin = function f(x, l) { return real.call(this, x, { ...l, implementer: 'claude', reviewer: 'codex' }); };
  const d = await reach(orch, dev.id, 'blocked');
  assert.match(d.reason, /Claude Code does not take part in this development/);
  assert.deepEqual(ran, []);
  assert.equal(orch.store.all('attempts', orch.store.runsOf(dev.id)[0].id).length, 0);
});

test('with a helper: heavy tasks go to it, the local model reviews; with two, the other one does', async () => {
  const b = brain({ lead: twoSteps([task('one', 'claude'), task('two'), task('three', 'codex')]) });
  const { orch, dev, ran } = await begin(b, { options: { helpers: ['claude'] }, project: { providers: ['claude'] } });
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id), [['collected', 'claude', 'local'], ['collected', 'local', 'local'], ['collected', 'local', 'local']]);
  assert.ok(ran.includes('claude work -') && !ran.some((x) => x.startsWith('codex')));
  assert.match(b.asked[0].prompt, /claude: Claude Code[^\n]*heavy tasks/);
  assert.ok(!b.asked[0].prompt.includes('codex: Codex'));

  const c = brain({ lead: twoSteps([task('one', 'claude')]) });
  const two = await begin(c, { options: { helpers: ['codex', 'claude'] } });
  await reach(two.orch, two.dev.id, 'ready');
  assert.deepEqual(who(two.orch, two.dev.id), [['collected', 'claude', 'codex']]);
  // the helper and its reviewer also get the owner's own words; the local model's tasks stay as they are
  assert.deepEqual(orch.store.runsOf(dev.id).map((r) => [r.implementer, r.profile.wish]), [['claude', 'Build two helpers'], ['local', undefined], ['local', undefined]]);
});

test('what the local model does not manage goes to a helper; without one back to the lead, and in the end to a person', async () => {
  const giveUp = () => ({ action: 'finish', status: 'blocked', summary: 'No.', problems: 'Too hard for me' });
  const b = brain({ lead: twoSteps([task('one')]), work: giveUp });
  const { orch, dev } = await begin(b, { options: { helpers: ['codex'] } });
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id), [['cancelled', 'local', 'local'], ['collected', 'codex', 'local']]);
  assert.match(orch.store.ofDev('talk', dev.id).find((m) => m.kind === 'handed').text, /Codex takes it over/);

  const c = brain({ lead: () => plan({ tasks: [task('one')] }), work: giveUp });
  const alone = await begin(c);
  const d = await reach(alone.orch, alone.dev.id, 'blocked');
  assert.match(d.reason, /4 attempts in a row[\s\S]*Too hard for me/);
  assert.equal(alone.orch.store.runsOf(alone.dev.id).length, 4);
  assert.match(c.asked.filter((x) => x.role === 'lead')[1].prompt, /tasks-that-did-not-work[\s\S]*Too hard for me[\s\S]*describe it better, split it/);
  assert.deepEqual(alone.ran, []);
});

test('helpers at their limit: local tasks go on, and the local model reviews instead', async () => {
  const at = Date.now() + 3600e3;
  const b = brain({ lead: twoSteps([task('one', 'claude'), task('two', 'local', true)]) });
  const { orch, dev } = await begin(b, { options: { helpers: ['claude', 'codex'], reserve: 0 }, plan: () => [{ name: 'Week', usedPercent: 100, resetsAt: at }] });
  await reach(orch, dev.id, () => who(orch, dev.id)[0]?.[0] === 'collected');
  assert.deepEqual(who(orch, dev.id), [['collected', 'local', 'local']]);
  await new Promise((r) => setTimeout(r, 200));
  const { waiting } = orch.devs.summary(orch.store.dev(dev.id));
  assert.match(waiting.why, /allowance/);
  orch.devs.plan = (p) => (p === 'codex' ? [{ name: 'Week', usedPercent: 100, resetsAt: at }] : []);
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id)[1], ['collected', 'claude', 'local']);
});

test('the local reviewer: faults go back for repair, no usable verdict is asked for once more, too much is refused', async () => {
  const no = { verdict: 'request_changes', summary: 'Not yet.', findings: [{ severity: 'major', file: 'src/one.js', line: 1, title: 'Add a comment', detail: 'Say what it is for.' }], missingTests: [] };
  const b = brain({
    lead: twoSteps([task('one')]),
    review: (body, n) => (n === 1 ? answer({ verdict: 'maybe' }) : n === 2 ? answer(no) : answer(APPROVE)),
    work: (body, n) => (n === 2 && !turn(body) ? { action: 'write', path: 'src/one.js', content: '// for the labels\nexport const one = () => "one";\n' } : n === 2 ? { action: 'finish', status: 'done', summary: 'Comment', problems: '' } : null),
  });
  const { orch, dev, adapters } = await begin(b);
  await reach(orch, dev.id, 'ready');
  const [run] = orch.store.runsOf(dev.id);
  assert.deepEqual(orch.store.all('attempts', run.id).map((a) => [a.role, a.state]), [['work', 'done'], ['review', 'malformed'], ['review', 'done'], ['work', 'done'], ['review', 'done']]);
  const limits = { stepMinutes: 1, turns: 10 };
  const model = { model: 'llama.cpp:tiny', contextTokens: 8192 };
  const o = { cwd: orch.space.dir(dev.id), schema: {}, limits, model };
  const big = await adapters.local.start({ ...o, role: 'review', prompt: 'x'.repeat(30000) }).done;
  assert.deepEqual([big.status, /too big/.test(big.error)], ['malformed', true]);
  const lead = await adapters.local.start({ ...o, role: 'lead', prompt: () => 'x'.repeat(30000) }).done;
  assert.deepEqual([lead.status, /contextTokens/.test(lead.error)], ['model', true]);
});

test('as lead and reviewer it can change nothing, and a plan made without reading is sent back once', async () => {
  const said = [];
  const steps = [
    plan({ status: 'done', message: 'I guess it is done.' }),
    { action: 'write', path: 'src/evil.js', content: 'x' },
    { action: 'read', path: '../../orchestrator.db', from: 1 },
    { action: 'read', path: 'README.md', from: 1 },
    plan({ status: 'ask', message: 'What next?' }),
  ];
  const { orch, dev } = await begin({ say: (body) => { said.push(body.messages.at(-1).content); return steps[turn(body)]; } });
  await reach(orch, dev.id, 'asks');
  assert.match(said[1], /not read any file yet/);
  assert.match(said[2], /Unknown action. Use one of: list, search, read, answer/);
  assert.match(said[3], /not a path in this project/);
  assert.match(said[4], /README\.md, lines 1/);
  assert.equal(orch.store.dev(dev.id).tree, dev.tree);
});

test('chosen models are used for every role, and can be changed on the way', async () => {
  const catalog = { find: async (p, v) => { if (v === 'gone') throw Object.assign(new Error(`${p} does not offer “gone” any more`), { status: 409 }); return { value: `${v}-1`, label: `Name of ${v}` }; } };
  const b = brain({ lead: (body, n) => (n === 1 ? plan({ status: 'ask', message: 'Ready?' }) : n === 2 ? plan({ tasks: [task('one', 'claude')] }) : plan({ status: 'done' })) });
  const { orch, dev, start, ran } = await begin(b, { catalog, options: { helpers: ['claude'], models: { claude: 'opus', local: 'llama.cpp:other' } } });
  assert.deepEqual(dev.options.models, { claude: { value: 'opus-1', label: 'Name of opus' }, local: { value: 'llama.cpp:other', label: 'other' } });
  await reach(orch, dev.id, 'asks');
  await assert.rejects(orch.devs.models(dev.id, { codex: 'x' }), /Codex does not take part/);
  await assert.rejects(orch.devs.models(dev.id, { claude: 'gone' }), { status: 409, message: /does not offer/ });
  await assert.rejects(orch.devs.models(dev.id, { local: 'llama.cpp:none' }), { status: 409 });
  await assert.rejects(start({ options: { models: { claude: 'opus' } } }), /Claude Code does not take part/);
  await assert.rejects(start({ options: { helpers: ['local'] } }), /may help/);
  assert.equal(orch.store.devs().length, 1);
  await orch.devs.models(dev.id, { claude: 'sonnet', local: null });
  assert.match(orch.store.ofDev('talk', dev.id).at(-1).text, /Claude Code: Name of sonnet, Local model: its default/);
  orch.devs.message(dev.id, 'Yes');
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(ran.filter((x) => !x.includes('capabilities')), ['claude work sonnet-1']);
  assert.deepEqual(b.asked.map((x) => `${x.role} ${x.model}`), ['lead other', 'lead tiny', 'review tiny', 'lead tiny']);

  orch.catalog = null; // without a list: only what can be a name, never an option of the program
  for (const v of ['--dangerous', 'a b', '', '-x', 'a/../b'].filter(Boolean)) await assert.rejects(orch.devs.choose(['claude'], { claude: v }), /not the name/);
  assert.deepEqual((await orch.devs.choose(['claude'], { claude: 'opus[1m]' })).models, { claude: { value: 'opus[1m]', label: 'opus[1m]' } });
  assert.equal(orch.devs.model(null, 'claude'), null, 'a single run keeps the config file’s');
});

test('a refused model stops the development with the reason; another one gets it going', async () => {
  const b = brain({ lead: twoSteps([task('one', 'claude')]) });
  const { orch, dev, fake } = await begin(b, { options: { helpers: ['claude'], models: { claude: 'old' } }, scenario: HELPERS("if (role === 'work' && n === 1) return { error: \"There's an issue with the selected model (old). It may not exist or you may not have access to it.\", subtype: 'success' };") });
  const d = await reach(orch, dev.id, 'blocked');
  assert.match(d.reason, /Claude Code does not offer the chosen model[\s\S]*selected model \(old\)[\s\S]*Choose another model/);
  fake.state.llama = [{ id: 'other' }]; // and now the local one is gone too
  await orch.devs.models(dev.id, { claude: 'new' });
  assert.equal(orch.store.dev(dev.id).state, 'working');
  await reach(orch, dev.id, (x) => x.state === 'blocked' && /(tiny is not offered|offer tiny)\. Choose another model for/.test(x.reason));
  await orch.devs.models(dev.id, { local: 'llama.cpp:other' });
  await reach(orch, dev.id, 'ready');
  assert.deepEqual(who(orch, dev.id), [['collected', 'claude', 'local']]);

  // also when it leads
  const c = await begin(brain({ lead: twoSteps([]) }), { started: false, scenario: "async () => ({ error: \"The 'x' model is not supported when using Codex with a ChatGPT account.\" })" });
  const led = await c.start({ lead: 'codex', options: { models: { codex: 'x' } } });
  assert.match((await reach(c.orch, led.id, 'blocked')).reason, /Codex can’t lead with the chosen model/);
  assert.equal(failureKind('The model is temporarily not available, over capacity'), 'failed');
  assert.equal(failureKind('usage limit reached for this model, not available'), 'rate_limited');
});

test('a local AI that is off: it waits and tries again, nothing is counted against the task', async () => {
  let ahead = 0;
  const b = brain({ lead: twoSteps([task('one')]) });
  const { orch, dev, fake } = await begin(b, { now: () => Date.now() + ahead });
  await reach(orch, dev.id, () => b.n.lead === 1 && orch.store.ofDev('tasks', dev.id).length === 1);
  fake.state.limit = true; // busy with another model
  await reach(orch, dev.id, () => orch.store.runsOf(dev.id)[0]?.until);
  const run = orch.store.runsOf(dev.id)[0];
  assert.equal(run.block, 'passing');
  fake.state.limit = false;
  ahead = 10 * 60e3;
  await reach(orch, dev.id, 'ready');
  assert.equal(orch.store.runsOf(dev.id).length, 1);
});

test('emergency stop, pause, read-only mode, quiet hours, a person’s question and a restart hold a local lead', async () => {
  const b = brain({ lead: twoSteps([task('one')]) });
  const s = await begin(b, { started: false });
  let { orch } = s;
  const over = person.begin(); // somebody waits for an answer: the model is theirs
  const dev = await s.start();
  await reach(orch, dev.id, () => orch.devs.leads.get(dev.id)?.procs.size);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(b.n.lead, 0);
  assert.equal(await orch.stopAll(), 1);
  over();
  assert.equal(orch.store.ofDev('steps', dev.id)[0].state, 'cancelled');
  orch.allowAgain();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(b.n.lead, 0, 'paused by the emergency stop');
  orch.cfg.controls.readOnly = true;
  orch.devs.goOn(dev.id);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(b.n.lead, 0);
  orch.conf.quiet.push({ from: '00:00', to: '12:00' }, { from: '12:00', to: '00:00' });
  orch.cfg.controls.readOnly = false;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(b.n.lead, 0);
  assert.match(orch.devs.summary(orch.store.dev(dev.id)).waiting.why, /quiet hours/);
  orch.conf.quiet.length = 0;
  // cut off by a restart while it reviews
  let held;
  const { say } = b;
  s.fake.state.plan = (body) => { if (roleOf(body) === 'review' && !held) { held = true; person.n = 1; } return say(body); };
  await reach(orch, dev.id, () => held);
  s.stopTicking();
  await orch.shutdown();
  person.n = 0;
  ({ orch } = await s.open());
  await reach(orch, dev.id, 'ready');
  const [run] = orch.store.runsOf(dev.id);
  assert.deepEqual([run.state, run.reviewer, run.retries], ['collected', 'local', 1]);
});

test('the check before the start looks only at the AIs that take part', async () => {
  const { orch, start } = await begin(brain({ lead: twoSteps([]) }), { started: false, project: { providers: ['codex'] } });
  orch.adapters.claude.capabilities = async () => ({ ok: false, problems: ['Claude Code is not signed in.'] });
  const text = async (team) => (await orch.preflight('price-labels', team ? { team } : {})).problems.join(' ');
  assert.match(await text(), /not signed in[\s\S]*Claude Code is not allowed yet/);
  assert.equal(await text(['local']), '');
  assert.equal(await text(['local', 'codex']), '');
  assert.match(await text(['local', 'claude']), /not signed in/);
  await assert.rejects(start({ options: { helpers: ['claude'] } }), /not signed in/);
  await assert.rejects(start({ lead: 'claude' }), /not signed in/);
  delete orch.adapters.local;
  assert.match(await text(['local']), /not set up/);
  await assert.rejects(start(), /Choose who leads/);
});

test('the web API: who can lead, the team of the check, the models', async () => {
  const b = brain({ lead: () => plan({ status: 'ask', message: 'Well?' }) });
  const { orch, dev, cfg } = await begin(b, { options: { helpers: ['codex'] } });
  await reach(orch, dev.id, 'asks');
  const log = [];
  const server = http.createServer((req, res) => { orchestratorRoutes(req, res, new URL(req.url, 'http://x'), { orch, cfg, actions: { write: (r, e) => log.push(e) }, sameOrigin: () => true, files: { roots: async () => [] } }); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  tidy.push(() => { server.closeAllConnections(); server.close(); });
  const call = async (p, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/orch${p}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...await r.json() }; };
  const all = await call('');
  assert.deepEqual(all.leads, [{ id: 'claude', title: 'Claude Code' }, { id: 'codex', title: 'Codex' }, { id: 'local', title: 'Local model' }]);
  assert.deepEqual(all.providers.map((p) => p.id), ['claude', 'codex']);
  const pre = await call('/preflight?project=price-labels&team=local');
  assert.deepEqual([pre.problems, Object.keys(pre.providers), pre.local.ok], [[], [], true]);
  assert.equal((await call('/preflight?project=price-labels&team=local,sh')).status, 400);
  const r = await call('/dev-models', { id: dev.id, models: { codex: 'some-model' } });
  assert.deepEqual([r.dev.lead, r.dev.options.helpers, r.dev.options.models], ['local', ['codex'], { codex: { value: 'some-model', label: 'some-model' } }]);
  assert.deepEqual(log.at(-1), { action: 'orch-dev-models', dev: dev.id, project: 'price-labels', models: 'some-model' });
  const one = await call(`/dev?id=${dev.id}`);
  assert.deepEqual([one.dev.used.local.steps, one.dev.used.local.title, one.dev.options.helpers], [1, 'Local model', ['codex']]);
  cfg.controls.readOnly = true;
  assert.equal((await call('/dev-models', { id: dev.id, models: {} })).status, 423);
  cfg.controls.readOnly = false;
});

test('the lead’s text stays short enough for a small context, with every new message in it', () => {
  const long = 'word '.repeat(2000);
  const dev = { lead: 'local', goal: 'Build it', options: {}, notes: long, snapshot: {}, profile: { checks: [], protect: [], scope: [] } };
  const t = (state, n) => ({ n, title: `t${n}`, goal: long, criteria: long, state, result: { summary: long, reason: long } });
  const tasks = [...Array.from({ length: 80 }, (_, i) => t('done', i)), ...Array.from({ length: 12 }, (_, i) => t('failed', 100 + i)), ...Array.from({ length: 8 }, (_, i) => t('todo', 200 + i))];
  const talk = [...Array.from({ length: 24 }, () => ({ who: 'lead', text: long })), ...Array.from({ length: 10 }, (_, i) => ({ who: 'user', seen: 0, text: `wish ${i}. ${long}` }))];
  const o = { why: 'next', talk, tasks, current: t('doing', 300), workers: [], limits: { files: 40 }, now: 'now' };
  const room = Math.floor((25600 - 8000) * 3 * 0.6);
  const text = leadPrompt(dev, { ...o, room });
  assert.ok(text.length < room * 1.2, `${text.length} of ${room}`);
  for (let i = 0; i < 10; i++) assert.ok(text.includes(`wish ${i}.`));
  for (let i = 0; i < 8; i++) assert.ok(text.includes(`"t${200 + i}"`));
  assert.match(text, /It replaces your old notes\.$/);
});

test('where the small model described a task wrongly, the owner\'s words count', () => {
  const run = { goal: 'parse prices', criteria: '- 1.23 is wrong', profile: { wish: 'Read prices like 1.23', checks: [], protect: [], scope: [] } };
  const text = workPrompt(run, { baseline: [], project: run.profile });
  assert.match(text, /name="owner-wish">\nRead prices like 1\.23/);
  assert.match(text, /the owner's words count/);
  delete run.profile.wish;
  assert.doesNotMatch(workPrompt(run, { baseline: [], project: run.profile }), /small model/);
});
