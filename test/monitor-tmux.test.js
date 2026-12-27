// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test (skipped without tmux; test/docker-test.sh runs it on Linux).
// The status monitor against a real tmux server of its own (private socket in a temp folder)
// and fake Claude Code processes (test/fixtures/fake-claude.cjs) in a fake ~/.claude: two
// sessions share one project folder, like two agents on one project.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { LogStore, MARK_RE } from '../src/logstore.js';
import { StatusMonitor } from '../src/monitor.js';
import { projectDirName } from '../src/claude.js';
import { History } from '../src/history.js';

let hasTmux = true;
try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); } catch { hasTmux = false; }
const skip = hasTmux ? false : 'tmux is not installed (run test/docker-test.sh)';

const FAKE = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'fake-claude.cjs');
const SCREENS = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'screens');
const ID = { alpha: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', beta: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb' };
let tmp, sock, home, proj, cfg;
const tmux = (...a) => execFileSync('tmux', ['-S', sock, ...a], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now() - 60e3;
const at = (s) => new Date(T0 + s * 1000).toISOString();
const rec = {
  prompt: (s, text) => ({ type: 'user', timestamp: at(s), uuid: `u${s}`, message: { role: 'user', content: text } }),
  text: (s, text) => ({ type: 'assistant', timestamp: at(s), uuid: `a${s}`, message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } }),
  tool: (s, id, name) => ({ type: 'assistant', timestamp: at(s), uuid: `t${s}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }], stop_reason: 'tool_use' } }),
};
const transcript = (who) => path.join(proj, `${ID[who]}.jsonl`);
const add = (who, ...rs) => fs.appendFileSync(transcript(who), rs.map((r) => `${JSON.stringify(r)}\n`).join(''));
const show = (who, fixture) => fs.copyFileSync(path.join(SCREENS, `${fixture}.txt`), path.join(tmp, `${who}.screen`));
async function shown(who, text) {
  for (let i = 0; i < 100; i++) {
    if (tmux('capture-pane', '-p', '-t', `=${who}:`).includes(text)) return;
    await sleep(50);
  }
  throw new Error(`${who} never showed "${text}"`);
}

before(async () => {
  if (!hasTmux) return;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-monitor-'));
  sock = path.join(tmp, 'tmux.sock');
  home = path.join(tmp, 'claude-home');
  const work = path.join(tmp, 'shared-project');
  fs.mkdirSync(work);
  proj = path.join(home, 'projects', projectDirName(fs.realpathSync(work)));
  fs.mkdirSync(proj, { recursive: true });
  for (const who of ['alpha', 'beta']) {
    fs.writeFileSync(transcript(who), '');
    show(who, 'idle');
    // a shell that runs the fake Claude as its child, like a person typing `claude`
    tmux('new-session', '-d', '-s', who, '-x', '100', '-y', '30', '-c', work,
      `bash -c '"${process.execPath}" "${FAKE}" "${home}" ${ID[who]} "${path.join(tmp, `${who}.screen`)}"; sleep 100000'`);
  }
  tmux('new-session', '-d', '-s', 'plain', '-c', work, 'bash --norc --noprofile');
  cfg = normalizeConfig({ tmuxSocket: sock, stateDir: path.join(tmp, 'state'), timeZone: 'UTC', claudeHome: home, sessions: ['alpha', 'beta', 'gone'] });
  // wait until both fake Claudes have written their status files (the folder may not exist yet)
  const count = () => { try { return fs.readdirSync(path.join(home, 'sessions')).length; } catch { return 0; } };
  for (let i = 0; i < 200 && count() < 2; i++) await sleep(50);
});
after(() => {
  if (!hasTmux) return;
  try { tmux('kill-server'); } catch { /* gone */ }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('states of two agents in one folder, a shell and a missing session; replies copied once', { skip }, async () => {
  const replies = new LogStore(cfg, { kind: 'replies', keep: { keepDays: 0, maxMB: 0 } });
  const history = await new History(cfg, { file: path.join(tmp, 'history.db') }).open();
  let mon = new StatusMonitor(cfg, replies, history);
  const changes = [];
  mon.onChange((c, prev) => changes.push(`${c.name}:${prev}→${c.state}`));
  const card = (n) => mon.snapshot().cards.find((c) => c.name === n);

  // alpha works on a tool, beta has answered with a question
  add('alpha', rec.prompt(0, 'Run the migration'), rec.tool(2, 'b1', 'Bash'));
  add('beta', rec.prompt(0, 'Check the logs'), rec.text(5, 'The logs look clean.\n\nShould I rotate them now?'));
  await shown('alpha', '? for shortcuts');
  await mon.tick();
  assert.equal(card('alpha').state, 'working');
  assert.equal(card('alpha').how, 'process');
  assert.equal(card('alpha').version, '9.9.9');
  assert.deepEqual(card('alpha').task, { from: 'prompt', text: 'Run the migration' });
  assert.equal(card('beta').state, 'question');
  assert.equal(card('beta').question, 'Should I rotate them now?');
  assert.equal(card('plain').state, 'no-claude');
  assert.equal(card('gone').state, 'missing');
  assert.deepEqual(mon.snapshot().needsYou.map((c) => c.name), ['beta']);

  // alpha now shows a permission dialog
  show('alpha', 'permission');
  await shown('alpha', 'Do you want to proceed?');
  await mon.tick();
  assert.equal(card('alpha').state, 'permission');
  assert.match(card('alpha').permission.context.join(' '), /npm run build/);
  assert.deepEqual(changes, ['alpha:working→permission']);

  // you answer beta; beta finishes
  add('beta', rec.prompt(30, 'Yes, rotate'), rec.text(40, 'Rotated. All done.'));
  await mon.tick();
  assert.equal(card('beta').state, 'idle');

  // replies: per session, in order, nothing from the other agent
  const read = (s) => replies.days(s).flatMap((d) => replies.readDay(s, d.date).split('\n'));
  const beta = read('beta');
  assert.deepEqual(beta.filter((l) => MARK_RE.test(l)).map((l) => l.match(MARK_RE)[3]), ['you', 'beta', 'you', 'beta']);
  assert.deepEqual(beta.filter((l) => l && !MARK_RE.test(l)), ['Check the logs', 'The logs look clean.', 'Should I rotate them now?', 'Yes, rotate', 'Rotated. All done.']);
  assert.deepEqual(read('alpha').filter((l) => l && !MARK_RE.test(l)), ['Run the migration']);

  // the history got the messages, the permission moment and a screen
  const today = history.days('alpha')[0].day;
  const ha = history.day('alpha', today);
  assert.deepEqual(ha.events.map((e) => [e.kind, e.title]), [['prompt', 'Run the migration'], ['attention', 'Needed permission']]);
  assert.ok(ha.snapshots.length >= 1, 'a screen snapshot');
  assert.deepEqual(history.day('beta', today).events.filter((e) => e.kind === 'reply').map((e) => e.title), ['The logs look clean.', 'Rotated. All done.']);

  // coord-dash restarts: nothing is copied twice, new records once
  mon = new StatusMonitor(cfg, replies, history);
  await mon.tick();
  add('beta', rec.prompt(50, 'Thanks'));
  await mon.tick();
  const again = read('beta').filter((l) => l && !MARK_RE.test(l));
  assert.deepEqual(again, ['Check the logs', 'The logs look clean.', 'Should I rotate them now?', 'Yes, rotate', 'Rotated. All done.', 'Thanks']);
  assert.equal(card('beta').state, 'working', 'after a restart the summary is rebuilt from the transcript');
  assert.equal(history.day('beta', today).events.filter((e) => e.kind === 'prompt').length, 3, 'prompts in the history once each');
  const mode = (f) => fs.statSync(f).mode & 0o777;
  assert.equal(mode(path.join(cfg.stateDir, 'replies', 'beta')), 0o700);
  assert.equal(mode(path.join(cfg.stateDir, 'replies', '.offsets.json')), 0o600);
});
