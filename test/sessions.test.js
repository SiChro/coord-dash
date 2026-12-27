// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { Input } from '../src/input.js';
import { placesOf, sessionName, Sessions, trustQuestion } from '../src/sessions.js';
import { checkTmuxArgs, listSessions, START_SCRIPT } from '../src/tmux.js';

let hasTmux = true;
try { execFileSync('tmux', ['-V']); } catch { hasTmux = false; }
const until = async (fn) => { for (let i = 0; i < 50; i++) { const v = await fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 100); }); } return null; };

test('session names: from the first words, never one that exists', () => {
  assert.equal(sessionName('Fix the login page, please!', 'claude', new Set()), 'fix-the-login-page-please');
  assert.equal(sessionName('Fix it', 'claude', new Set(['fix-it', 'fix-it-2'])), 'fix-it-3');
  assert.equal(sessionName('Über Größe', 'codex', new Set()), 'uber-gro-e');
  assert.equal(sessionName('こんにちは', 'codex', new Set()), 'codex-chat');
});

test('tmux: only a detached session with the own start script', () => {
  const ok = ['new-session', '-d', '-P', '-F', '#{session_id} #{session_created}', '-s', 'a', '-x', '160', '-y', '48', '-c', '/tmp/p', 'bash', '-l', START_SCRIPT, '/s/starts/00000000-0000-4000-8000-000000000000'];
  checkTmuxArgs(ok);
  const bad = (i, v) => { const a = [...ok]; a[i] = v; assert.throws(() => checkTmuxArgs(a), JSON.stringify(v)); };
  bad(1, '-A'); bad(4, '#(id)'); bad(6, 'a:b'); bad(12, '/tmp/#(id)'); bad(12, 'tmp'); bad(13, 'sh'); bad(15, '/tmp/x.sh'); bad(16, '/etc/passwd');
  assert.throws(() => checkTmuxArgs([...ok, 'more']));
  assert.throws(() => checkTmuxArgs(['kill-session', '-t', '=a:']));
});

test('environments, projects and known folders are offered once each', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const n of ['made', 'proj', 'seen']) fs.mkdirSync(path.join(dir, n));
  const at = (n) => path.join(dir, n);
  const list = await placesOf({
    files: { deny: { check: () => null }, roots: async () => [{ path: at('proj'), kind: 'project' }, { path: at('seen'), kind: 'project' }] },
    environments: { list: () => [{ name: 'made', folder: at('made') }] }, projects: { p1: { path: at('proj') }, made: { path: at('made') } }, sessions: [{ folder: at('seen'), place: 'seen' }, { folder: at('gone'), place: 'gone' }],
  });
  assert.deepEqual(list.map((p) => [p.name, p.project, p.made]), [['made', 'made', true], ['p1', 'p1', false], ['seen', null, false]]);
});

test('the trust question is recognised only for this folder', () => {
  const s = (f) => ['─'.repeat(40), ' Trust this folder?', ` ${f}`, ' Files here can run code without asking. Learn more', ' ❯ No, exit', '   Yes, I trust this folder', ' enter to confirm · esc to cancel'];
  assert.ok(trustQuestion(s('/p/a'), '/p/a'));
  assert.ok(!trustQuestion(s('/p/b'), '/p/a'));
  assert.ok(!trustQuestion(['Yes, I trust this folder'], '/p/a'));
});

test('a chat runs in its own tmux session, survives, ends and goes on', { skip: !hasTmux && 'needs tmux' }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cds-')));
  const sock = path.join(dir, 't');
  const work = path.join(dir, 'project');
  const more = path.join(dir, 'more');
  fs.mkdirSync(work);
  fs.mkdirSync(more);
  const out = path.join(dir, 'args.json');
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\nlet n = 0; process.on('SIGINT', () => { if (++n > 1) process.exit(0); }); console.log('ready'); setInterval(() => {}, 1000);\n`, { mode: 0o755 });
  const cfg = { ...normalizeConfig({ stateDir: path.join(dir, 'state') }), stateDir: path.join(dir, 'state'), tmuxSocket: sock, claudeHome: path.join(dir, 'home') };
  const make = () => new Sessions(cfg, {
    models: { find: async (p, v) => { if (v === 'gone') throw Object.assign(new Error('not offered'), { status: 400 }); return v ? { value: v, label: 'Big', efforts: ['low', 'high'] } : null; } },
    places: async () => [{ id: 'env:a', name: 'project', folder: work }, { id: 'env:b', name: 'more', folder: more }], input: new Input(cfg), find: () => bin, freeMemory: () => 8e9,
  });
  const s = make();
  const text = 'Hello; $(touch x) `id` "quotes"\nsecond line \u00e9;';
  await assert.rejects(s.start({ provider: 'claude', place: 'env:a', text }), /tmux is not running/, 'never starts a tmux server');
  assert.ok(!fs.existsSync(sock));
  execFileSync('tmux', ['-S', sock, '-f', '/dev/null', 'new-session', '-d', '-s', 'mine', 'sh']);
  t.after(() => { try { execFileSync('tmux', ['-S', sock, 'kill-server']); } catch { /* over */ } fs.rmSync(dir, { recursive: true, force: true }); });

  await assert.rejects(s.start({ provider: 'claude', place: '/etc', text }), /Choose a folder/);
  await assert.rejects(s.start({ provider: 'sh', place: 'env:a', text }), /Choose Claude/);
  await assert.rejects(s.start({ provider: 'claude', place: 'env:a', model: 'gone', text }), /not offered/);
  await assert.rejects(s.start({ provider: 'claude', place: 'env:a', mode: 'bypassPermissions', text }), /permission modes on offer/);
  await assert.rejects(s.start({ provider: 'claude', place: 'env:a', mode: 'constructor', text }), /permission modes on offer/);
  await assert.rejects(s.start({ provider: 'claude', place: 'env:a', model: 'big', effort: 'ultra', text }), /does not offer that effort/);
  await assert.rejects(s.start({ provider: 'claude', place: 'env:a', dirs: ['/etc'], text }), /Choose a folder/);
  const c = await s.start({ provider: 'claude', place: 'env:a', model: 'big', effort: 'high', mode: 'plan', dirs: ['env:b', 'env:a', 'env:b'], text });
  const got = JSON.parse(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8')));
  assert.deepEqual(got, { args: ['--model', 'big', '--effort', 'high', '--permission-mode', 'plan', '--add-dir', more, '--session-id', c.conversation, '--', text], cwd: work }, 'the message arrives as it is, and nothing in it runs');
  assert.deepEqual(fs.readdirSync(work), []);
  assert.deepEqual(fs.readdirSync(path.join(cfg.stateDir, 'starts')), [], 'the message does not stay on disk');

  const again = make(); // coord-dash restarted
  assert.equal((await again.list())[0].running, true);
  await assert.rejects(again.resume(c.id), /already open/);
  await assert.rejects(again.forget(c.id), /End this chat first/);
  await again.end(c.id);
  assert.deepEqual(await listSessions(cfg), ['mine'], 'only its own session is gone');
  assert.equal((await again.list())[0].running, false);
  fs.rmSync(out);
  await again.resume(c.id);
  assert.deepEqual(JSON.parse(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8'))).args, ['--resume', c.conversation, '--effort', 'high', '--permission-mode', 'plan', '--add-dir', more], 'it goes on with the same limits');

  // what it is told at the start comes back when it goes on
  fs.rmSync(out);
  const b = await again.start({ provider: 'claude', place: 'env:a', text: 'Second', brief: { text: 'Be "brief".\nAlways.', folders: ['/lib/k'], names: { assistant: '', instructions: ['Tone'], knowledge: ['K'] } } });
  const told = JSON.parse(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8'))).args;
  const file = told[told.indexOf('--append-system-prompt-file') + 1];
  assert.equal(fs.readFileSync(file, 'utf8'), 'Be "brief".\nAlways.');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(told[told.indexOf('--add-dir') + 1], '/lib/k');
  assert.deepEqual((await again.list()).find((x) => x.id === b.id).told.instructions, ['Tone']);
  await again.end(b.id);
  fs.rmSync(out);
  await again.resume(b.id);
  assert.ok(JSON.parse(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8'))).args.includes(file));
  await again.end(b.id);
  await again.forget(b.id);
  assert.ok(!fs.existsSync(file));
  assert.deepEqual(again.told({ id: 'none', provider: 'codex', told: {} }), []);
  fs.writeFileSync(path.join(cfg.stateDir, 'briefs', 'x.md'), 'a "b"\n\\c');
  assert.deepEqual(again.told({ id: 'x', provider: 'codex', told: {} }), ['-c', 'developer_instructions="a \\"b\\"\\n\\\\c"']);

  // somebody closes it and opens another session of the same name: not this chat any more
  const tmux = (...a) => execFileSync('tmux', ['-S', sock, ...a]);
  tmux('kill-session', '-t', `=${c.session}`);
  tmux('new-session', '-d', '-s', c.session, 'cat');
  assert.equal((await again.list())[0].running, false);
  await again.end(c.id);
  await assert.rejects(again.trust(c.id), /not open any more/);
  await assert.rejects(again.resume(c.id), /another tmux session/);
  assert.ok((await listSessions(cfg)).includes(c.session), 'it is left alone');

  cfg.controls.readOnly = true;
  await assert.rejects(again.start({ provider: 'claude', place: 'env:a', text }), /Read-only/);
});
