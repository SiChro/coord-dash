// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — the plan's allowance (src/usage.js), the script Claude Code runs for it
// (scripts/claude-usage.mjs) and the switch in Claude Code's settings (setup-claude.js).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { currentWindows, readUsageFiles, Usage } from '../src/usage.js';
import { TranscriptSummary } from '../src/transcripts.js';
import { tasksOf } from '../src/claude.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const ID2 = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const NOW = Date.parse('2026-12-08T09:00:00Z');
const H = 3600e3;
let tmp;
before(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-usage-'))); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const folder = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
const put = (dir, id, d) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(d));
const file = (at, five, week, more = {}) => ({ at, five_hour: five, seven_day: week, ...more });

test('windows: the newest answer counts, a window that ended starts again, a reached limit is shown until it ends', () => {
  const five = (used, inH) => ({ used, resetsAt: NOW + inH * H });
  const files = [file(NOW - 10e3, five(12, 3), five(40, 90)), file(NOW - 2 * H, five(90, 3), five(39, 90))];
  let [f, w] = currentWindows(files, [], NOW);
  assert.deepEqual([f.used, f.resetsAt, f.limited, f.ended], [12, NOW + 3 * H, false, false]);
  assert.equal(w.used, 40);
  // the window is over: nothing used since
  [f, w] = currentWindows([file(NOW - 4 * H, five(90, -1), five(39, 90))], [], NOW);
  assert.deepEqual([f.used, f.ended, f.resetsAt], [null, true, null], 'nothing is known about the new one');
  // numbers of unknown age don't replace known ones, whether their window is over or not
  const known = file(NOW - H, five(85, 2), five(70, 50));
  for (const old of [five(99, -30), five(30, 2)]) assert.deepEqual(currentWindows([known, file(NOW, old, five(20, 50), { unsure: true })], [], NOW).map((x) => x.used), [85, 70]);
  assert.deepEqual(currentWindows([file(NOW, five(30, 2), null, { unsure: true }), file(NOW - 1, five(40, 2), null, { unsure: true })], [], NOW).map((x) => [x.used, x.unsure]), [[40, true], [null, false]]);
  assert.equal(currentWindows([known, file(NOW, five(99, -1), null)], [], NOW)[0].used, 85);
  assert.equal(w.used, 39);
  // a limit from a transcript: also without any file; an older or finished one doesn't count
  const hit = { type: 'five_hour', resetsAt: NOW + H, time: NOW - 1000 };
  [f, w] = currentWindows([], [hit], NOW);
  assert.deepEqual([f.used, f.limited, f.resetsAt, w.used], [100, true, NOW + H, null]);
  assert.equal(currentWindows(files, [hit], NOW)[0].limited, true);
  assert.equal(currentWindows(files, [{ ...hit, time: NOW - 20e3 }], NOW)[0].limited, false, 'an agent got an answer after it');
  assert.equal(currentWindows([], [{ ...hit, resetsAt: NOW - 1 }], NOW)[0].used, null);
  // one window can be missing
  assert.deepEqual(currentWindows([file(NOW, null, five(5, 9))], [], NOW).map((x) => x.used), [null, 5]);
});

test('files: odd, foreign and linked files are skipped, values are kept between 0 and 100', () => {
  const dir = folder('files');
  put(dir, ID, { v: 1, at: NOW - 1000, five_hour: { used: 130, resetsAt: 1000 }, seven_day: { used: 'x' }, context: { used: 4, size: 200000 } });
  fs.writeFileSync(path.join(dir, `${ID2}.json`), '{ half');
  fs.writeFileSync(path.join(dir, 'notes.json'), '{"at":1}');
  put(dir, 'cccccccc-3333', { at: NOW + H }); // from the future
  fs.symlinkSync(path.join(dir, `${ID}.json`), path.join(dir, 'dddddddd-4444.json'));
  assert.deepEqual(readUsageFiles(dir, NOW), [{ id: ID, at: NOW - 1000, unsure: false, five_hour: { used: 100, resetsAt: 1000e3 }, seven_day: null, context: { used: 4, size: 200000 } }]);
  assert.deepEqual(readUsageFiles(path.join(tmp, 'none'), NOW), []);
});

test('Usage: strip items with a warning from 80 %, tokens of today, old files removed but nothing else', () => {
  const cfg = normalizeConfig({ stateDir: folder('state'), timeZone: 'UTC' });
  const dir = folder('state/usage');
  put(dir, ID, file(NOW - 1000, { used: 81.4, resetsAt: NOW / 1000 + 600 }, { used: 20, resetsAt: NOW / 1000 + 6000 }, { context: { used: 10, size: 1000000 } }));
  put(dir, ID2, file(NOW - 20 * 86400e3, { used: 1, resetsAt: 5 }, null));
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'mine');
  for (const n of [`${ID2}.json`, 'keep.txt']) fs.utimesSync(path.join(dir, n), new Date(NOW - 20 * 86400e3), new Date(NOW - 20 * 86400e3));
  fs.utimesSync(path.join(dir, `${ID}.json`), new Date(NOW), new Date(NOW));
  const samples = [];
  const u = new Usage(cfg, { monitor: { snapshot: () => ({ cards: [{ outputToday: 5 }, { outputToday: null }, { outputToday: 7, limit: null }] }) }, history: { usageSample: (w) => samples.push(w.map((x) => x.used)) } });
  assert.deepEqual(u.items(NOW).map((i) => [i.label, i.value, i.level]), [['Claude 5 h', '81%', 'warn'], ['Claude week', '20%', 'ok']]);
  assert.equal(u.get(NOW).tokensToday, 12);
  assert.deepEqual(u.contextOf(ID, NOW), { used: 10, size: 1000000 });
  assert.equal(u.contextOf('nope', NOW), null);
  u.tick(NOW);
  assert.deepEqual(samples, [[81.4, 20]]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${ID}.json`, 'keep.txt']);
});

const status = (over = {}) => ({
  session_id: ID, cwd: '/home/me/secret-project', transcript_path: '/home/me/t.jsonl', cost: { total_api_duration_ms: 500, total_cost_usd: 1 },
  context_window: { used_percentage: 4, context_window_size: 1000000 },
  rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1796720400 }, seven_day: { used_percentage: 41, resets_at: 1797000000 } }, ...over,
});
const run = (dir, input) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'claude-usage.mjs'), dir], { input, encoding: 'utf8' });

test('claude-usage.mjs: keeps only the numbers, prints nothing, and never fails, whatever it is given', () => {
  const dir = path.join(tmp, 'script', 'usage');
  const f = path.join(dir, `${ID}.json`);
  let r = run(dir, JSON.stringify(status()));
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  const one = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual({ ...one, at: 0 }, { v: 1, api: 500, at: 0, unsure: true, five_hour: { used: 23.5, resetsAt: 1796720400 }, seven_day: { used: 41, resetsAt: 1797000000 }, context: { used: 4, size: 1000000 } });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.ok(!fs.readFileSync(f, 'utf8').includes('secret-project'));
  // called again without a new answer: the numbers don't get younger
  fs.writeFileSync(f, JSON.stringify({ ...one, at: 1234 }));
  run(dir, JSON.stringify(status()));
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).at, 1234);
  run(dir, JSON.stringify(status({ cost: { total_api_duration_ms: 900 } })));
  assert.ok(JSON.parse(fs.readFileSync(f, 'utf8')).at > 1234);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).unsure, undefined, 'a new answer: known age');
  // before the first answer there are no limits yet
  run(dir, JSON.stringify(status({ session_id: ID2, rate_limits: undefined })));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${ID2}.json`), 'utf8')).five_hour, null);
  const before = fs.readdirSync(dir);
  for (const bad of ['', 'not json', '[]', 'null', JSON.stringify(status({ session_id: '../../evil' })), `"${'x'.repeat(2e6)}"`]) {
    r = run(dir, bad);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], bad.slice(0, 30));
  }
  r = run('/dev/null/no', JSON.stringify(status()));
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.deepEqual(fs.readdirSync(dir), before);
});

test('setup-claude.js: only looks by default, changes only its own two entries, keeps a copy, refuses what it can’t do safely', () => {
  const home = folder('claude home'); // with a space: must be quoted in the command
  const conf = path.join(tmp, 'config.json');
  fs.writeFileSync(conf, JSON.stringify({ stateDir: path.join(tmp, "it's state") }), { mode: 0o600 });
  const f = path.join(home, 'settings.json');
  const setup = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'setup-claude.js'), ...a], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: home, COORD_DASH_CONFIG: conf, COORD_DASH_STATE: '' } });
  assert.match(setup().stdout, /usage display: off[\s\S]*task lists: {4}off[\s\S]*Nothing was changed/);
  assert.equal(fs.existsSync(f), false);
  const mine = '{"theme":"dark","env":{"MY":"1"},"permissions":{"deny":["Read(x)"]}}';
  fs.writeFileSync(f, mine, { mode: 0o640 });
  assert.match(setup('--usage', '--tasks').stdout, /usage display: on[\s\S]*task lists: {4}on[\s\S]*Saved/);
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual([s.theme, s.permissions, s.env], ['dark', { deny: ['Read(x)'] }, { MY: '1', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }]);
  assert.equal(fs.statSync(f).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(`${f}.before-coord-dash`, 'utf8'), mine);
  // the command works as a shell runs it
  const r = spawnSync('sh', ['-c', s.statusLine.command], { input: JSON.stringify(status()), encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.ok(fs.existsSync(path.join(tmp, "it's state", 'usage', `${ID}.json`)));
  assert.match(setup('--usage').stdout, /Already so/);
  setup('--remove-usage', '--remove-tasks');
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), JSON.parse(mine));
  // each earlier version is kept, the first one under the plain name
  assert.equal(fs.readFileSync(`${f}.before-coord-dash`, 'utf8'), mine);
  assert.equal(fs.readdirSync(home).filter((n) => /before-coord-dash-\d{17}$/.test(n)).length, 1);
  assert.doesNotMatch(s.statusLine.command.split("' '")[0], /Cellar/);
  // a status line of the user's own stays, also one that runs our script too
  const both = JSON.stringify({ statusLine: { type: 'command', command: `tee >(${s.statusLine.command}) | my-line` } });
  fs.writeFileSync(f, both);
  assert.match(setup().stdout, /on, inside a status line of your own/);
  assert.equal(setup('--usage').status, 1);
  setup('--remove-usage');
  assert.equal(fs.readFileSync(f, 'utf8'), both);
  const own = '{"statusLine":{"type":"command","command":"my-line"}}';
  fs.writeFileSync(f, own);
  let bad = setup('--usage');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /already has a status line/);
  setup('--remove-usage');
  assert.equal(fs.readFileSync(f, 'utf8'), own);
  for (const broken of ['{ "a": 1, }', '[]', '{"env":[]}']) {
    fs.writeFileSync(f, broken);
    bad = setup('--tasks');
    assert.equal(bad.status, 1, broken);
    assert.equal(fs.readFileSync(f, 'utf8'), broken);
  }
  assert.equal(setup('--taks').status, 1);
  // a link stays a link
  fs.renameSync(f, path.join(tmp, 'real.json'));
  fs.writeFileSync(path.join(tmp, 'real.json'), '{}');
  fs.symlinkSync(path.join(tmp, 'real.json'), f);
  setup('--tasks');
  assert.ok(fs.lstatSync(f).isSymbolicLink());
  assert.match(fs.readFileSync(path.join(tmp, 'real.json'), 'utf8'), /TODO_TOOLS/);
  fs.unlinkSync(path.join(tmp, 'real.json'));
  assert.match(setup('--tasks').stderr, /a link to a file that does not exist/);
  assert.ok(fs.lstatSync(f).isSymbolicLink());
  fs.unlinkSync(f);
  // a relative state folder; a broken configuration
  fs.writeFileSync(conf, '{"stateDir":"state"}');
  setup('--usage');
  assert.ok(JSON.parse(fs.readFileSync(f, 'utf8')).statusLine.command.endsWith(`'${path.join(ROOT, 'state', 'usage')}'`));
  fs.writeFileSync(conf, '{ broken');
  assert.match(setup('--usage').stderr, /Cannot read .*config\.json/);
});

test('a reached limit in the transcript: which one and until when', () => {
  const s = new TranscriptSummary();
  const err = (info) => ({ type: 'assistant', timestamp: '2026-12-08T09:00:00Z', uuid: 'e', isApiErrorMessage: true, message: { model: '<synthetic>', content: [{ type: 'text', text: 'You have hit your limit' }] }, ...info });
  s.add(err({}));
  assert.equal(s.limit, null);
  s.add(err({ apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1796730000, rateLimitType: 'five_hour' } } }));
  assert.deepEqual(s.limit, { type: 'five_hour', resetsAt: 1796730000e3, time: NOW });
});

test('task lists: from Claude Code’s own files in the order made, else from the transcript', () => {
  const home = folder('home');
  assert.equal(tasksOf(home, ID), null);
  const dir = folder(`home/tasks/${ID}`);
  assert.equal(tasksOf(home, ID), null, 'an empty folder');
  const task = (n, o) => fs.writeFileSync(path.join(dir, `${n}.json`), typeof o === 'string' ? o : JSON.stringify({ id: String(n), blocks: [], blockedBy: [], ...o }));
  task(10, { subject: 'Check the links', status: 'pending' });
  task(2, { subject: 'Write the summary', activeForm: 'Writing the summary', status: 'in_progress' });
  task(1, { subject: 'Read the notes', status: 'completed' });
  task(3, '{ half');
  task(4, { subject: '', status: 'pending' });
  task(5, { subject: 'New kind', status: 'blocked' });
  fs.writeFileSync(path.join(dir, '.lock'), '');
  fs.symlinkSync('/etc/hosts', path.join(dir, '6.json'));
  assert.deepEqual(tasksOf(home, ID), [
    { text: 'Read the notes', doing: 'Read the notes', status: 'completed' },
    { text: 'Write the summary', doing: 'Writing the summary', status: 'in_progress' },
    { text: 'New kind', doing: 'New kind', status: 'pending' },
    { text: 'Check the links', doing: 'Check the links', status: 'pending' },
  ]);
  // from the transcript, as Claude Code 2.1.358 writes it
  const s = new TranscriptSummary();
  const use = (id, name, input) => s.add({ type: 'assistant', uuid: id, timestamp: '2026-12-08T09:00:00Z', message: { content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use' } });
  const result = (id, content) => s.add({ type: 'user', uuid: `r${id}`, timestamp: '2026-12-08T09:00:00Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  use('a', 'TaskCreate', { subject: 'Read the notes', description: 'x' });
  result('a', 'Task #1 created successfully: Read the notes');
  use('b', 'TaskCreate', { subject: 'Old name', activeForm: 'Doing it' });
  result('b', 'Task #2 created successfully: Old name');
  use('c', 'TaskCreate', { subject: 'Not needed' });
  result('c', 'Task #3 created successfully: Not needed');
  use('d', 'TaskUpdate', { taskId: '1', status: 'completed' });
  use('e', 'TaskUpdate', { taskId: 2, status: 'in_progress', subject: 'New name' });
  use('f', 'TaskUpdate', { taskId: '3', status: 'deleted' });
  assert.deepEqual(s.taskList(), [{ text: 'Read the notes', doing: 'Read the notes', status: 'completed' }, { text: 'New name', doing: 'Doing it', status: 'in_progress' }]);
  assert.deepEqual(s.currentTask(), { from: 'tasks', text: 'Doing it' });
});
