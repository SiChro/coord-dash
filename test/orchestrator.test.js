// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: whole runs with simulated `claude` and `codex` programs (no AI, no account).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv } from '../src/orchestrator/proc.js';
import { Orchestrator } from '../src/orchestrator/engine.js';
import { allowed, TRANSITIONS } from '../src/orchestrator/states.js';
import { few, fingerprint, git, request, setup, until } from './fixtures/orchestrator/harness.mjs';

const FIX = `const fixed = "export function formatAmount(cents: number): string {\\n  return (cents / 100).toFixed(2) + ' €';\\n}\\n";
const more = (t) => "import { test } from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { formatAmount } from '../src/format.ts';\\ntest('two digits of cents', () => {\\n  assert.equal(formatAmount(1234), '12.34 €');\\n});\\n" + t;
const extra = (name, a, b) => "test('" + name + "', () => { assert.equal(formatAmount(" + a + "), '" + b + "'); });\\n";
const done = { status: 'done', summary: 'Fixed.', changedFiles: ['src/format.ts', 'test/format.test.ts'], testing: 'All tests pass, I promise.', openQuestions: [], limitations: [] };
const yes = { verdict: 'approve', summary: 'Good.', findings: [], missingTests: [] };
const no = { verdict: 'request_changes', summary: 'Not yet.', findings: [{ severity: 'major', file: 'src/format.ts', line: 2, title: 'Wrong', detail: 'Fix it.' }], missingTests: [] };
const good = (write, n = 1) => { write('src/format.ts', fixed); write('test/format.test.ts', more(extra('few', 5, '0.05 €') + (n > 1 ? extra('round ' + n, n, '0.0' + n + ' €') : ''))); return { answer: done }; };`;
const scenario = (body) => `async ({ role, n, write, sleep, provider, prompt }) => { ${FIX} ${body} }`;

test('each provider step checks both the saved starting tree and candidate tree', async () => {
  const source = fs.realpathSync('.');
  for (const state of ['implementing', 'repairing', 'reviewing']) for (const hidden of ['base', 'candidate']) {
    const checked = [];
    const run = { id: 'run', project: 'p', state, source_path: source, profile: { leaveOut: [] }, snapshot: { tree: 'base' }, candidate: 1 };
    const orch = Object.create(Orchestrator.prototype);
    Object.assign(orch, {
      store: { run: () => run, candidate: () => ({ tree: 'candidate' }) }, project: () => ({ path: source, leaveOut: [] }),
      preflight: async () => ({ problems: [] }), hold: () => null,
      space: { forbidden: async (_id, _source, tree) => { checked.push(tree); return tree === hidden ? ['private.txt'] : []; } },
      end: (_id, _from, to, row) => Object.assign(run, row, { state: to }),
      implement: async () => assert.fail('implementation started'), review: async () => assert.fail('review started'),
    });
    await orch.work(run.id, { cancelled: false });
    assert.equal(run.state, 'blocked', state);
    assert.match(run.reason, /may not be shown to the AIs any more/);
    assert.ok(checked.includes(hidden));
  }
});

test('resumed single runs check their saved trees against current exclusions', async (t) => {
  const s = setup({ files: { 'private.txt': 'Private material' } });
  const orch = await s.make().open();
  t.after(async () => { await orch.shutdown(); orch.store.close(); fs.rmSync(s.tmp, { recursive: true, force: true }); });
  orch.tick = () => {};
  orch.capabilities = async () => ({ sandbox: { problems: [] }, providers: {} });
  const commit = git(s.dir, 'rev-parse', 'HEAD').trim();
  for (const state of ['implementing', 'repairing', 'reviewing']) {
    s.cfg.files.deny = [];
    const { run } = await orch.create(request({ commit }));
    const made = await orch.space.create(run.id, s.dir, commit);
    orch.store.set(run.id, { snapshot: made, state: 'interrupted', resume_state: state });
    s.cfg.files.deny = ['private.txt'];
    assert.deepEqual((await orch.preflight('price-labels')).problems, [], 'the newly filtered source is safe');
    orch.resume(run.id);
    let started = false;
    orch.implement = orch.review = async () => { started = true; };
    await orch.work(run.id, { cancelled: false });
    assert.equal(started, false, state);
    assert.equal(orch.store.run(run.id).state, 'blocked');
    assert.match(orch.store.run(run.id).reason, /may not be shown to the AIs any more/);
  }
  s.cfg.files.deny = [];
  const { run } = await orch.create(request({ commit }));
  const made = await orch.space.create(run.id, s.dir, commit);
  orch.store.set(run.id, { snapshot: made, state: 'repairing' });
  orch.conf.projects['price-labels'].leaveOut = ['private.txt'];
  await orch.work(run.id, { cancelled: false });
  assert.match(orch.store.run(run.id).reason, /Files left out.*changed/);
});

// start one run and wait until it needs a decision or is over
async function go(o = {}, req = {}, states = ['awaiting_approval', 'blocked', 'failed']) {
  const s = setup(o);
  const before = fingerprint(s.dir);
  const orch = await s.make().open();
  const pre = await orch.preflight('price-labels');
  const { run } = await orch.create(request({ commit: pre.commit, ...req }));
  const r = await until(orch, run.id, states);
  const unchanged = () => assert.equal(fingerprint(s.dir), before, 'the project folder is exactly as before');
  return { ...s, orch, r, id: run.id, unchanged, cand: () => orch.store.candidate(orch.store.run(run.id).candidate), all: (t) => orch.store.all(t, run.id) };
}

test('both directions: fix, missing test found, repaired, approved, accepted, patch applies', async () => {
  await few([['claude', 'codex'], ['codex', 'claude']], async ([implementer, reviewer]) => {
    const x = await go({}, { implementer, reviewer });
    assert.equal(x.r.state, 'awaiting_approval', x.r.reason);
    assert.equal(x.r.repairs, 1);
    assert.deepEqual(x.all('attempts').map((a) => [a.role, a.provider, a.state]), [['work', implementer, 'done'], ['review', reviewer, 'done'], ['work', implementer, 'done'], ['review', reviewer, 'done']]);
    assert.deepEqual(x.all('verdicts').map((v) => v.verdict), ['request_changes', 'approve']);
    assert.deepEqual(x.all('checks').map((c) => [c.candidate === null, c.status, c.tests.total]), [[true, 'passed', 1], [false, 'passed', 2], [false, 'passed', 3]]);
    // the reviewer got the exact patch, the task and the results; the repair got the findings
    const c = x.cand();
    assert.ok(x.prompt(reviewer, 'review', 2).includes(Buffer.from(c.patch).toString()));
    assert.match(x.prompt(reviewer, 'review', 2), /tests \(required\): passed, 3 of 3/);
    assert.match(x.prompt(implementer, 'work', 2), /Negative amounts are not tested/);
    // fresh folders without Git data, and a small environment
    assert.ok(!x.seen(implementer, 'work').files.some((f) => f.includes('.git')));
    assert.deepEqual(x.seen(implementer, 'work').env.filter((k) => /KEY|TOKEN|SSH|SECRET/.test(k)), []);
    // usage as reported, nothing made up
    const usage = x.all('attempts').map((a) => a.usage);
    assert.equal(usage[0].inputTokens, implementer === 'claude' ? 1200 : 1500);
    assert.equal(x.all('attempts').find((a) => a.provider === 'codex').limits, null, 'Codex reports none: unknown');
    assert.throws(() => x.orch.patch(x.id), /Only an accepted patch/);
    const r = x.orch.decide(x.id, { decision: 'accept', sha256: c.sha256, who: 'me' });
    assert.equal(r.state, 'accepted');
    x.unchanged();
    const clone = path.join(x.tmp, 'clone');
    git(x.tmp, 'clone', '-q', x.dir, clone);
    fs.writeFileSync(path.join(x.tmp, 'p.patch'), x.orch.patch(x.id).body);
    git(clone, 'apply', path.join(x.tmp, 'p.patch'));
    assert.match(fs.readFileSync(path.join(clone, 'test/format.test.ts'), 'utf8'), /negative amounts/);
    await Promise.all(x.orch.cleaning);
    assert.ok(!fs.existsSync(x.orch.space.dir(x.id)), 'the copies are deleted');
    assert.deepEqual(x.notes, ['needsYou:awaiting_approval'], 'one notification');
  });
});

test('what the programs are started with: no way to write for reviewers, no shell for Claude, no bypass', async () => {
  const x = await go();
  const [cw, xr] = [x.seen('claude', 'work').args, x.seen('codex', 'review').args];
  const tools = (a) => a[a.indexOf('--tools') + 1];
  assert.equal(tools(cw), 'Read,Glob,Grep,Edit,Write');
  for (const f of ['--restricted', '--strict-mcp-config', '--no-session-persistence']) assert.ok(cw.includes(f), f);
  assert.ok(xr.includes('--ignore-user-config') && xr.includes('--ephemeral') && xr.some((a) => /coord_review\.filesystem=.*"\."="read"/.test(a)) && xr.includes('forced_login_method="chatgpt"') && xr.includes('approval_policy="never"'));
  const y = await go({}, { implementer: 'codex', reviewer: 'claude' });
  assert.equal(tools(y.seen('claude', 'review').args), 'Read,Glob,Grep');
  assert.ok(y.seen('codex', 'work').args.some((a) => /coord_work\.filesystem=.*"\."="write"/.test(a)));
  for (const a of [xr, y.seen('codex', 'work').args]) assert.ok(a.includes('shell_environment_policy.set={OPENSSL_CONF="/dev/null"}'), 'Node starts in the sandbox of Codex');
  for (const a of [cw, xr, y.seen('claude', 'review').args, y.seen('codex', 'work').args]) {
    assert.doesNotMatch(a.join(' '), /dangerously|bypass|danger-full|yolo|--sandbox|sandbox_mode/i);
    assert.ok(!a.join(' ').includes('Amounts below ten cents'), 'the task is not visible in the process list');
  }
  assert.ok(!Object.keys(cleanEnv()).some((k) => /^(ANTHROPIC|OPENAI|SSH_|AWS_)/.test(k)));
});

test('blocked, with a reason: tests fail, tests missing, weakened, reviewer never satisfied', async () => {
  const cases = [
    ['wrong fix', scenario(`if (role === 'review') return { answer: yes }; write('src/format.ts', 'export const formatAmount = (c: number) => String(' + n + ');\\n'); write('test/format.test.ts', more(extra('few', 5, '0.05 €'))); return { answer: done };`), /Check "tests" failed\. It passed before this change/, 0],
    ['no test', scenario(`if (role === 'review') return { answer: yes }; write('src/format.ts', fixed + '// ' + n + '\\n'); return { answer: done };`), /No test was added/, 0],
    ['test deleted', scenario(`if (role === 'review') return { answer: yes }; write('src/format.ts', fixed + '// ' + n); require('fs').rmSync('test/format.test.ts', { force: true }); write('test/other.test.ts', more('')); return { answer: done };`), /Tests were deleted/, 0],
    ['reviewer', scenario(`return role === 'review' ? { answer: no } : good(write, n);`), /Still not good after 1 repair\. Codex asks for changes/, 2],
    ['approve, but with a major finding', scenario(`return role === 'review' ? { answer: { ...no, verdict: 'approve' } } : good(write, n);`), /asks for changes/, 2],
    ['approve, but with a missing test', scenario(`return role === 'review' ? { answer: { ...yes, missingTests: ['zero'] } } : good(write, n);`), /asks for changes/, 2],
    ['bad file name, twice', scenario(`if (role === 'review') return { answer: yes }; write('src/a\\\\b' + n + '.ts', '1'); return good(write);`), /not allowed: src/, 0],
    ['useless repair', scenario(`return role === 'review' ? { answer: no } : good(write);`), /changed nothing/, 1],
    ['nothing done', scenario(`return { answer: done };`), /patch is empty|changed nothing/, 0],
    ['worker says no', scenario(`return { answer: { ...done, status: 'blocked', openQuestions: ['Which currency?'] } };`), /Which currency/, 0],
  ];
  await few(cases, async ([name, code, reason, reviews]) => {
    const x = await go({ scenario: code });
    assert.equal(x.r.state, 'blocked', name);
    assert.match(x.r.reason, reason, name);
    assert.equal(x.all('verdicts').length, reviews, `${name}: reviews`);
    assert.ok(x.all('attempts').filter((a) => a.role === 'work').length <= 2, `${name}: at most one repair`);
    const c = x.cand();
    assert.throws(() => x.orch.decide(x.id, { decision: 'accept', sha256: c?.sha256 ?? null }), /not waiting for your decision|no patch/, name);
    assert.deepEqual(x.notes, ['needsYou:blocked'], name);
    x.orch.decide(x.id, { decision: 'reject', sha256: null });
    assert.equal(x.orch.store.run(x.id).state, 'rejected');
    x.unchanged();
  });
});

test('the provider fails: malformed, limits, billing, permission, not signed in, foreign tool, silence', async () => {
  const as = (o) => scenario(`if (role === 'work' && n === 1) return ${o}; return role === 'review' ? { answer: yes } : good(write);`);
  const cases = [
    ['no JSON', 'claude', as(`{ raw: 'hello', silent: true }`), /unusable answer/],
    ['wrong form', 'claude', as(`{ answer: { status: 'done' } }`), /summary is missing/],
    ['wrong form', 'codex', as(`{ answer: { ...done, extra: 1 } }`), /extra is not expected/],
    ['text instead of JSON', 'codex', as(`{ raw: { type: 'item.completed', item: { type: 'agent_message', text: 'I am done!' } } }`), /unusable answer/],
    ['usage limit', 'claude', as(`{ error: "You've hit your usage limit", limits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1893456000 } }`), /reached a usage limit.*resets at 2030-01-01 00:00 UTC/],
    ['usage limit', 'codex', as(`{ error: "You've hit your usage limit." }`), /reached a usage limit/],
    ['paid extra usage', 'claude', as(`{ limits: { status: 'allowed', isUsingOverage: true }, hang: true }`), /would cost extra/],
    ['permission', 'claude', as(`{ denials: [{ tool_name: 'Bash', tool_input: {} }] }`), /asked for a permission.*Refused: Bash/],
    ['signed out', 'claude', as(`{ error: 'Not logged in · Please run /login' }`), /not signed in any more/],
    ['foreign tool', 'claude', as(`{ tools: ['Read', 'Bash'], hang: true }`), /tools that were not allowed \(Bash\)/],
    ['crash', 'codex', as(`{ exit: 3, stderr: 'boom', silent: true }`), /failed\. boom/],
    ['claims success, exits with an error', 'claude', as(`{ answer: done, exit: 1 }`), /failed/],
  ];
  await few(cases, async ([name, implementer, code, reason]) => {
    const x = await go({ scenario: code }, { implementer, reviewer: implementer === 'claude' ? 'codex' : 'claude' });
    assert.equal(x.r.state, 'blocked', name);
    assert.match(x.r.reason, reason, name);
    assert.equal(x.all('attempts').length, 1, `${name}: nothing is tried again by itself, and nobody else takes over`);
    if (name === 'permission') assert.match(x.all('events').map((e) => e.text).join('\n'), /asked for permission and was refused: Bash/);
    // a person may repeat the step
    x.orch.resume(x.id);
    assert.equal((await until(x.orch, x.id, ['awaiting_approval', 'blocked', 'failed'])).state, 'awaiting_approval', name);
    x.unchanged();
  });
});

test('a patch that was too big can be repaired; a check that could not run is run again on "Repeat"', async () => {
  const big = await go({ limits: { patchKB: 10 }, scenario: scenario(`if (role === 'review') return { answer: yes }; const r = good(write); if (n === 1) write('src/table.ts', '// x\\n'.repeat(9000)); else require('fs').rmSync('src/table.ts', { force: true }); return r;`) });
  assert.equal(big.r.state, 'awaiting_approval', big.r.reason);
  assert.deepEqual(big.all('candidates').map((c) => c.problems.length), [1, 0]);
  // the baseline: without it, "fewer tests than before" could not be noticed
  const s = setup({ project: { checks: [{ id: 'tests', argv: ['./run-tests'], tests: true }] }, files: { 'run-tests': '#!/bin/sh\n[ -f "$READY" ] || exit 127\nexec node --test\n', 'test/more.test.ts': "import { test } from 'node:test';\ntest('a', () => {});\ntest('b', () => {});\n" }, scenario: scenario(`if (role === 'review') return { answer: yes }; write('test/more.test.ts', "import { test } from 'node:test';\\ntest('a', () => {});\\n// " + n); write('src/format.ts', fixed + '// ' + n); return { answer: done };`) });
  const ready = path.join(s.tmp, 'ready');
  s.cfg.orchestrator.projects['price-labels'].checks[0].env = { READY: ready };
  fs.chmodSync(path.join(s.dir, 'run-tests'), 0o755); git(s.dir, 'commit', '-qam', 'x');
  const orch = await s.make().open();
  const { run } = await orch.create(request({ commit: git(s.dir, 'rev-parse', 'HEAD').trim() }));
  assert.match((await until(orch, run.id, ['blocked', 'awaiting_approval'])).reason, /Required checks can't run here/);
  assert.equal(orch.store.all('attempts', run.id).length, 0, 'no AI was asked');
  fs.writeFileSync(ready, '');
  orch.resume(run.id);
  const r = await until(orch, run.id, ['blocked', 'awaiting_approval']);
  assert.equal(r.state, 'blocked');
  assert.match(r.reason, /fewer tests than before \(2 instead of 3\)/);
});

test('stale approval: a decision counts only for the patch that was looked at', async () => {
  const x = await go();
  const old = x.cand();
  assert.throws(() => x.orch.decide(x.id, { decision: 'accept', sha256: x.all('candidates')[0].sha256 }), /has changed since you looked/);
  assert.throws(() => x.orch.decide(x.id, { decision: 'changes', sha256: old.sha256, note: ' ' }), /write what should be changed/);
  // your own request makes a new patch: checks and review start over
  fs.writeFileSync(x.scenarioFile, `module.exports = ${scenario(`return role === 'review' ? { answer: yes } : good(write, n);`)};`);
  x.orch.decide(x.id, { decision: 'changes', sha256: old.sha256, note: 'Use toFixed.' });
  const mid = await until(x.orch, x.id, ['validating', 'reviewing']);
  assert.notEqual(mid.candidate, old.id);
  assert.notEqual(x.orch.store.notAcceptable(mid), null, 'the earlier approval does not carry over');
  assert.throws(() => x.orch.decide(x.id, { decision: 'accept', sha256: old.sha256 }));
  const r = await until(x.orch, x.id, ['awaiting_approval', 'blocked']);
  assert.equal(r.state, 'awaiting_approval', r.reason);
  assert.match(x.prompt('claude', 'work', 3), /Use toFixed\./);
  // tampering with the stored patch, the result or the reviewer is noticed
  const c = x.cand();
  x.orch.store.update('candidates', c.id, { patch: Buffer.from('other') });
  assert.throws(() => x.orch.decide(x.id, { decision: 'accept', sha256: c.sha256 }), /does not match its hash/);
  x.orch.store.update('candidates', c.id, { patch: c.patch });
  const v = x.all('verdicts').at(-1);
  x.orch.store.update('verdicts', v.id, { provider: 'claude' });
  assert.throws(() => x.orch.decide(x.id, { decision: 'accept', sha256: c.sha256 }), /provider that wrote the patch/);
  x.orch.store.update('verdicts', v.id, { provider: 'codex' });
  assert.equal(x.orch.decide(x.id, { decision: 'accept', sha256: c.sha256 }).state, 'accepted');
  assert.throws(() => x.orch.decide(x.id, { decision: 'accept', sha256: c.sha256 }), /not waiting/, 'only once');
});

test('only the listed steps exist, and workers can take none of them', () => {
  assert.ok(!allowed('awaiting_approval', 'accepted', 'system') && allowed('awaiting_approval', 'accepted', 'user'));
  for (const [from, to] of Object.entries(TRANSITIONS)) for (const [t, who] of Object.entries(to)) {
    assert.ok(TRANSITIONS[t], `${from} → ${t}`);
    if (['accepted', 'rejected'].includes(t)) assert.deepEqual(who, ['user'], `${from} → ${t}`);
    if (t === 'cancelled') assert.ok(who.every((w) => ['user', 'dev'].includes(w)), `${from} → ${t}`);
    if (t === 'collected') assert.deepEqual([from, who], ['awaiting_approval', ['dev']]);
    if (t === 'accepted') assert.equal(from, 'awaiting_approval');
  }
});
