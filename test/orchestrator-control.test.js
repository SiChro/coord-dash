// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: starting, pausing, cancelling, emergency stop, restarts, and the web API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../server.js';
import { Notifier } from '../src/notify.js';
import { processInfo } from '../src/orchestrator/proc.js';
import { fingerprint, git, request, setup, until } from './fixtures/orchestrator/harness.mjs';

const HANG = `async ({ role, n, write, sleep }) => { if (role === 'work' && n === 1) { write('src/half.ts', '1'); return { hang: true }; } return require(${JSON.stringify(path.resolve('test/fixtures/orchestrator/demo.cjs'))})({ role, n: role === 'work' ? n - 1 : n, write, sleep }); }`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function start(o = {}, req = {}) {
  const s = setup(o);
  const before = fingerprint(s.dir);
  const orch = await s.make().open();
  const commit = git(s.dir, 'rev-parse', 'HEAD').trim();
  const { run } = await orch.create(request({ commit, ...req }));
  return { ...s, orch, commit, id: run.id, unchanged: () => assert.equal(fingerprint(s.dir), before) };
}
async function workerPid(x, n = 1) {
  for (let i = 0; i < 400; i++) { try { return x.seen('claude', 'work', n).pid; } catch { await sleep(25); } }
  throw new Error('the worker never started');
}

test('refused before anything starts', async () => {
  const s = setup();
  const orch = await s.make().open();
  const commit = git(s.dir, 'rev-parse', 'HEAD').trim();
  const no = (req, why) => assert.rejects(orch.create(request({ commit, ...req })), why);
  await no({ reviewer: 'claude' }, /different provider/);
  await no({ implementer: 'gpt' }, /Choose who/);
  await no({ goal: '  ' }, /fill in: goal/);
  await no({ criteria: undefined }, /acceptance criteria/);
  await no({ project: '../etc' }, /not approved/);
  await no({ project: 'constructor' }, /not approved/);
  await no({ commit: '0'.repeat(40) }, /new commit since you looked/);
  await no({ repairs: 50 }, /0 to 4/);
  await no({ key: 'x' }, /bad key/);
  s.cfg.controls.readOnly = true;
  await no({}, /read-only mode is on/);
  s.cfg.controls.readOnly = false;
  assert.equal(orch.store.runs().length, 0);
  assert.throws(() => orch.store.insert('runs', { id: 'x', key: 'k', project: 'p', source_path: '/', source_commit: 'c', goal: 'g', criteria: 'c', implementer: 'claude', reviewer: 'claude', profile: {}, limits: {}, state: 'queued', created: 1, since: 1 }), /CHECK/, 'self-review is impossible in the database too');
});

test('preflight explains what is missing', async () => {
  const problems = async (o, change = () => {}) => { const s = setup(o); change(s); const p = await (await s.make().open()).preflight('price-labels'); return { ...p, text: p.problems.join('\n') }; };
  assert.match((await problems({ project: { providers: ['claude'] } })).text, /Sending this project's files to Codex is not allowed yet/);
  assert.match((await problems({ project: { checks: [] } })).text, /no required check/);
  assert.match((await problems({ project: { path: '/no/such/folder' } })).text, /no such folder/);
  assert.match((await problems({}, (s) => { s.adapters.codex.bin = '/no/such/codex'; })).text, /Codex is not installed/);
  assert.match((await problems({}, (s) => { const f = s.adapters.claude.bin; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('exec ', 'case "$1" in auth) echo \'{"loggedIn":true,"authMethod":"api_key"}\'; exit;; esac\nexec ')); })).text, /does not use API keys/);
  assert.match((await problems({ memory: () => 300 * 1024 * 1024 })).text, /Only 300 MB of memory is free/);
  assert.equal((await problems({ memory: () => 4 * 1024 ** 3 })).text, '');
  assert.match((await problems({ project: { leaveOut: ['dmup'] } })).text, /“dmup” matches no file of this commit, so it protects nothing/);
  const some = await problems({ files: { 'dump/a.sql': 'x' }, project: { leaveOut: ['dump'] } });
  assert.deepEqual([some.text, some.excluded.leftOut], ['', 1]);
  // the limit of the service counts too, however much the computer has
  const MB = 1024 ** 2;
  assert.match((await problems({ memory: () => 4 * 1024 ** 3, group: () => ({ limit: 200 * MB, free: 120 * MB }) })).text, /may use only 200 MB of memory together.* 120 MB of it is free/);
  assert.equal((await problems({ group: () => ({ limit: 4096 * MB, free: 3900 * MB }) })).text, '');
  const box = { kind: 'x', selfTest: async () => ({ ok: false, problems: ['the sandbox does not hold: read got through'] }) };
  assert.match((await problems({ sandbox: box })).text, /Isolation: the sandbox does not hold/);
  const p = await problems({}, (s) => { fs.writeFileSync(path.join(s.dir, 'new.txt'), 'x'); fs.appendFileSync(path.join(s.dir, 'README.md'), 'x'); });
  assert.deepEqual([p.uncommitted, p.files, p.text], [2, 4, '']);
  const hidden = setup({ raw: { files: { hardDeny: { paths: [], names: ['price-*'] } } } });
  assert.match((await (await hidden.make().open()).preflight('price-labels')).problems.join(), /protected/);
});

test('double submissions and two clicks at once', async () => {
  const s = setup({ limits: { runs: 1 } });
  const orch = await s.make().open();
  const req = request({ commit: git(s.dir, 'rev-parse', 'HEAD').trim() });
  const rs = await Promise.all([orch.create(req), orch.create(req), orch.create(req)]);
  assert.equal(new Set(rs.map((r) => r.run.id)).size, 1);
  assert.equal(orch.store.runs().length, 1);
  await orch.create({ ...req, key: crypto.randomUUID() });
  assert.equal(orch.store.runs({ states: ['queued'] }).length >= 1, true, 'the second run waits for the first');
  const id = rs[0].run.id;
  await until(orch, id, ['awaiting_approval']);
  const sha256 = orch.store.candidate(orch.store.run(id).candidate).sha256;
  const tries = [1, 2, 3].map(() => { try { return orch.decide(id, { decision: 'accept', sha256 }).state; } catch (e) { return e.status; } });
  assert.deepEqual(tries, ['accepted', 409, 409]);
  assert.equal(orch.store.all('decisions', id).length, 1);
  const work = JSON.parse(JSON.stringify(orch.store.all('attempts', id)));
  assert.equal(work.length, 4, 'every step ran once');
});

test('cancel: stops the program, deletes the copy, touches nothing else', async () => {
  const x = await start({ scenario: HANG });
  const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' }); // stands for the user's own programs
  const pid = await workerPid(x);
  const [a, b] = await Promise.allSettled([x.orch.cancel(x.id), x.orch.cancel(x.id)]);
  assert.deepEqual([a.value.state, b.status], ['cancelled', 'rejected']);
  assert.equal(await processInfo(pid), null, 'the worker is gone');
  assert.ok(await processInfo(other.pid), 'the other program still runs');
  process.kill(other.pid);
  assert.ok(!fs.existsSync(x.orch.space.dir(x.id)));
  assert.equal(x.orch.store.all('attempts', x.id)[0].state, 'cancelled');
  x.unchanged();
  assert.throws(() => x.orch.resume(x.id));
  assert.deepEqual(x.notes, []);
});

test('pause: the current step finishes, the next one waits; read-only mode holds runs too', async () => {
  const x = await start();
  await workerPid(x);
  x.orch.pause(x.id, true);
  await until(x.orch, x.id, ['validating']);
  await sleep(400);
  assert.equal(x.orch.jobs.size, 0);
  assert.equal(x.orch.store.run(x.id).state, 'validating');
  x.cfg.controls.readOnly = true;
  x.orch.pause(x.id, false);
  x.orch.tick();
  await sleep(300);
  assert.equal(x.orch.store.run(x.id).state, 'validating', 'read-only mode: nothing starts');
  x.cfg.controls.readOnly = false;
  x.orch.tick();
  assert.equal((await until(x.orch, x.id, ['awaiting_approval', 'blocked'])).state, 'awaiting_approval');
});

test('emergency stop: stops workers, stays on across a restart, runs ask what to do', async () => {
  const x = await start({ scenario: HANG });
  const pid = await workerPid(x);
  assert.equal(await x.orch.stopAll(), 1);
  assert.equal(await processInfo(pid), null);
  const r = x.orch.store.run(x.id);
  assert.deepEqual([r.state, r.resume_state], ['interrupted', 'implementing']);
  await assert.rejects(x.orch.create(request({ commit: x.commit })), /emergency stop is on/);
  x.orch.store.close();
  const again = await x.make().open();
  assert.ok(again.stopped);
  again.resume(x.id);
  await sleep(200);
  assert.equal(again.jobs.size, 0, 'nothing starts while it is on');
  again.allowAgain();
  assert.equal((await until(again, x.id, ['awaiting_approval', 'blocked'])).state, 'awaiting_approval');
  x.unchanged();
});

test('restart in the middle of a step: interrupted, worker stopped, nothing repeated by itself', async () => {
  // a separate process plays coord-dash and is killed hard, so that it can't tidy up
  const s = setup({ scenario: HANG });
  const before = fingerprint(s.dir);
  const code = `import { setup, request } from ${JSON.stringify(path.resolve('test/fixtures/orchestrator/harness.mjs'))};
    const s = setup({ tmp: ${JSON.stringify(s.tmp)}, scenario: ${JSON.stringify(HANG)} }); const o = await s.make().open();
    const { run } = await o.create(request({ commit: ${JSON.stringify(git(s.dir, 'rev-parse', 'HEAD').trim())} })); console.log(run.id); setInterval(() => {}, 1000);`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const id = await new Promise((ok) => p.stdout.once('data', (d) => ok(String(d).trim())));
  const pid = await workerPid(s);
  for (let i = 0; i < 100; i++) { const db = execFileSync(process.execPath, ['--no-warnings', '-e', `const {DatabaseSync:D}=require('node:sqlite');console.log(new D(${JSON.stringify(path.join(s.cfg.stateDir, 'orchestrator.db'))}).prepare('select pid p from procs').get()?.p||'')`], { encoding: 'utf8' }).trim(); if (db) break; await sleep(20); }
  p.kill('SIGKILL');
  await sleep(200);
  assert.ok(await processInfo(pid), 'the worker survived the crash');
  const orch = await s.make().open();
  assert.equal(await processInfo(pid), null, 'and is stopped now');
  const r = orch.store.run(id);
  assert.deepEqual([r.state, r.resume_state, orch.store.all('attempts', id)[0].state], ['interrupted', 'implementing', 'interrupted']);
  orch.tick();
  await sleep(200);
  assert.equal(orch.store.all('attempts', id).length, 1, 'no prompt is sent again without you');
  assert.deepEqual(s.notes, ['needsYou:interrupted']);
  orch.store.close();
  const third = await s.make().open();
  assert.deepEqual(s.notes, ['needsYou:interrupted'], 'no second notification for the same thing');
  third.resume(id);
  assert.equal((await until(third, id, ['awaiting_approval', 'blocked'])).state, 'awaiting_approval');
  assert.equal(fingerprint(s.dir), before);
});

test('a pid that belongs to somebody else now is left alone', async () => {
  const x = await start({ scenario: HANG });
  await workerPid(x);
  await x.orch.stopAll();
  const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  x.orch.store.set(x.id, { state: 'implementing', job: { state: 'implementing' } });
  assert.deepEqual(x.orch.store.procs(), [], 'nothing is recorded as running any more');
  x.orch.store.insert('procs', { run: x.id, pid: other.pid, spawned_from: 1, spawned_to: 2, what: 'Claude Code' });
  await x.orch.reconcile();
  assert.deepEqual(x.orch.store.procs(), []);
  assert.equal(x.orch.store.run(x.id).state, 'interrupted');
  assert.ok(await processInfo(other.pid));
  process.kill(other.pid);
});

test('crash while a check runs: the check is stopped too; if the system gives no answer, it says so', async () => {
  const x = await start({ project: { checks: [{ id: 'slow', argv: ['sleep', '30'], timeoutSec: 60 }] } });
  let rec;
  for (let i = 0; i < 400 && !rec; i++) { [rec] = x.orch.store.procs(); await sleep(25); }
  assert.match(rec.what, /check "slow"/);
  // as after a crash: nobody waits for the step any more
  x.orch.jobs.get(x.id).cancelled = true;
  const PATH = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try { await x.orch.reconcile(); } finally { process.env.PATH = PATH; }
  assert.match(x.orch.store.run(x.id).reason, new RegExp(`the check "slow" \\(process ${rec.pid}\\) may still be running`));
  assert.equal(x.orch.store.procs().length, 1, 'tried again at the next start');
  await x.orch.reconcile();
  assert.equal(await processInfo(rec.pid), null);
  assert.deepEqual(x.orch.store.procs(), []);
});

test('only as many runs as allowed work at once, also after "request changes"', async () => {
  const x = await start({ limits: { runs: 1 } });
  await until(x.orch, x.id, ['awaiting_approval']);
  const { run } = await x.orch.create(request({ commit: x.commit }));
  await until(x.orch, run.id, ['implementing']);
  let most = 0;
  const watch = setInterval(() => { most = Math.max(most, x.orch.jobs.size); }, 5);
  x.orch.decide(x.id, { decision: 'changes', sha256: x.orch.store.candidate(x.orch.store.run(x.id).candidate).sha256, note: 'Please rename it.' });
  await Promise.all([x.id, run.id].map((id) => until(x.orch, id, ['awaiting_approval', 'blocked'])));
  clearInterval(watch);
  assert.equal(most, 1);
});

test('a second coord-dash on the same data stays out; a project moved in the config file is not sent', async () => {
  const x = await start({ scenario: HANG });
  const pid = await workerPid(x);
  const code = `import { setup } from ${JSON.stringify(path.resolve('test/fixtures/orchestrator/harness.mjs'))};
    const s = setup({ tmp: ${JSON.stringify(x.tmp)}, scenario: ${JSON.stringify(HANG)} }); try { await s.make().open(); console.log('opened'); } catch (e) { console.log(e.message); }`;
  assert.match(execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { encoding: 'utf8' }), new RegExp(`another coord-dash \\(process ${process.pid}\\) is using it`));
  assert.ok(await processInfo(pid), 'the worker goes on');
  await x.orch.stopAll();
  const other = path.join(x.tmp, 'other');
  git(x.tmp, 'clone', '-q', x.dir, other);
  x.cfg.orchestrator.projects['price-labels'].path = other;
  x.orch.allowAgain();
  x.orch.resume(x.id);
  assert.match((await until(x.orch, x.id, ['blocked', 'awaiting_approval'])).reason, /folder of this project was changed/);
  assert.equal(x.orch.store.all('attempts', x.id).length, 1);
});

test('permission for the project withdrawn during a run: the next step does not start', async () => {
  const x = await start();
  await workerPid(x);
  x.cfg.orchestrator.projects['price-labels'].providers = ['claude'];
  const r = await until(x.orch, x.id, ['blocked', 'awaiting_approval']);
  assert.equal(r.state, 'blocked');
  assert.match(r.reason, /Codex is not allowed yet/);
  assert.equal(x.orch.store.all('attempts', x.id).length, 1);
});

test('web API: login, same origin, read-only mode, no commands, no paths, download only after accepting', async () => {
  const s = setup({ raw: { host: '127.0.0.1', port: 0, secureCookie: false } });
  const salt = crypto.randomBytes(16);
  Object.assign(s.cfg, { passwordHash: `scrypt$${salt.toString('base64')}$${crypto.scryptSync('pw', salt, 32).toString('base64')}`, cookieSecret: 'x'.repeat(40), tmuxSocket: path.join(s.tmp, 'none.sock') });
  const orch = await s.make().open();
  const server = createServer(s.cfg, { orchestrator: orch });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' };
  const raw = (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o });
  try {
    assert.equal((await raw('/api/orch')).status, 401);
    assert.equal((await raw('/orchestrator')).status, 302);
    const login = await raw('/api/login', { method: 'POST', headers: H, body: '{"password":"pw"}' });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const get = async (p) => { const r = await raw(`/api/orch${p}`, { headers: { cookie } }); return { status: r.status, body: await r.json().catch(() => null) }; };
    const post = async (p, body, headers = H) => { const r = await raw(`/api/orch${p}`, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    const pre = (await get('/preflight?project=price-labels')).body;
    assert.deepEqual(pre.problems, []);
    const req = request({ commit: pre.commit });
    assert.equal((await post('/start', req, { 'Content-Type': 'application/json' })).status, 403);
    assert.equal((await post('/start', req, { ...H, Origin: 'https://evil.example' })).status, 403);
    // extra fields that would be dangerous are ignored: commands come from the config file only
    const started = await post('/start', { ...req, checks: [{ id: 'x', argv: ['touch', '/tmp/pwned'] }], path: '/etc', profile: {} });
    assert.equal(started.status, 200);
    assert.equal((await post('/start', req)).body.duplicate, true);
    const id = started.body.run.id;
    assert.deepEqual(orch.store.run(id).profile.checks.map((c) => c.argv), [['node', '--test']]);
    await until(orch, id, ['awaiting_approval']);
    const st = await (await raw('/api/status', { headers: { cookie } })).json();
    assert.deepEqual(st.orchestrator.needsYou.map((r) => [r.id, r.label]), [[id, 'Waiting for your decision']]);
    const d = (await get(`/run?id=${id}`)).body.run;
    assert.deepEqual([d.candidate.n, d.candidate.diff.length, d.verdicts.length, d.owner, d.simulated], [2, 2, 2, 'you', true]);
    assert.equal((await get(`/patch?id=${id}`)).status, 409);
    assert.equal((await get('/run?id=../../etc')).status, 400);
    assert.equal((await get(`/run?id=${crypto.randomUUID()}`)).status, 404);
    s.cfg.controls.readOnly = true;
    for (const [p, b] of [['/start', { ...req, key: crypto.randomUUID() }], ['/decide', { id, decision: 'accept', sha256: d.candidate.sha256 }], ['/resume', { id }], ['/continue', { id }], ['/allow-again', {}]]) assert.equal((await post(p, b)).status, 423, p);
    assert.equal((await post('/stop-all', {})).status, 200, 'stopping is always possible');
    s.cfg.controls.readOnly = false;
    assert.equal((await post('/allow-again', {})).status, 200);
    assert.equal((await post('/decide', { id, decision: 'accept', sha256: 'f'.repeat(64) })).status, 409);
    assert.equal((await post('/decide', { id, decision: 'accept', sha256: d.candidate.sha256 })).body.run.state, 'accepted');
    const patch = await raw(`/api/orch/patch?id=${id}`, { headers: { cookie } });
    assert.match(patch.headers.get('content-disposition'), /attachment/);
    assert.equal(crypto.createHash('sha256').update(Buffer.from(await patch.arrayBuffer())).digest('hex'), d.candidate.sha256);
    const log = fs.readFileSync(path.join(s.cfg.stateDir, 'actions.log'), 'utf8');
    for (const a of ['orch-start', 'orch-decide', 'orch-stop-all', 'orch-download', 'blocked']) assert.match(log, new RegExp(`"action":"${a}"`));
    assert.ok(!log.includes('Amounts below ten'), 'the action log does not contain the task');
    // switched off: the page explains it, everything else answers 503
    const off = createServer({ ...s.cfg, orchestrator: { enabled: false, wanted: true, problems: ['a mistake'] } });
    await new Promise((ok) => off.listen(0, '127.0.0.1', ok));
    const o = `http://127.0.0.1:${off.address().port}`;
    assert.deepEqual(await (await fetch(`${o}/api/orch`, { headers: { cookie } })).json(), { enabled: false, wanted: true, problems: ['a mistake'] });
    assert.equal((await fetch(`${o}/api/orch/preflight?project=price-labels`, { headers: { cookie } })).status, 503);
    assert.equal((await (await fetch(`${o}/api/status`, { headers: { cookie } })).json()).orchestrator, undefined);
    off.close();
  } finally { server.close(); server.closeAllConnections?.(); }
});

test('notifications: rules and quiet hours apply, the task only with "details"', async () => {
  const sent = [];
  const cfg = { timeZone: 'UTC', notify: { enabled: true, server: 'http://n', topic: 't', token: '', link: 'https://d', details: false, events: { needsYou: true, error: true }, sessions: {} }, quiet: { enabled: false } };
  const n = new Notifier(cfg, { fetchFn: async (u, o) => { sent.push(o); return { ok: true }; } });
  const run = { id: 'abc', state: 'awaiting_approval', goal: 'Fix the ü label', reason: null };
  await n.run(run, 'needsYou');
  assert.deepEqual([sent[0].headers.Title, sent[0].headers.Click, sent[0].body], ['Orchestrator: a patch waits for your decision', 'https://d/orchestrator?run=abc', 'Open coord-dash to look at it.']);
  cfg.notify.details = true;
  await n.run(run, 'needsYou');
  assert.match(sent[1].body, /Fix the ü label/);
  cfg.quiet = { enabled: true, from: '00:00', to: '23:59', allowNeedsYou: false, allowError: false };
  n.now = () => Date.UTC(2026, 0, 1, 12);
  await n.run(run, 'needsYou');
  assert.equal(sent.length, 2);
  assert.equal(n.history[0].status, 'skipped');
});
