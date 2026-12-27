// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — typing into agents (src/input.js) with a real tmux of its own and a pretend
// Claude Code: nothing may ever approve a dialog, run in a shell or reach the wrong agent by
// accident. Skipped when tmux is not installed.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { screenAnswers } from '../src/answers.js';
import { Input } from '../src/input.js';

const HAVE_TMUX = !spawnSync('tmux', ['-V']).error;
const AGENT = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'input-agent.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('typing into agents', { skip: !HAVE_TMUX && 'needs tmux', concurrency: true }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-in-'));
  const sock = path.join(dir, 's');
  const home = path.join(dir, 'home');
  const tm = (...a) => execFileSync('tmux', ['-S', sock, '-f', '/dev/null', ...a], { encoding: 'utf8' });
  const cfg = normalizeConfig({ tmuxSocket: sock, stateDir: path.join(dir, 'state'), claudeHome: home });
  const input = new Input(cfg);
  const log = (s) => { try { return fs.readFileSync(path.join(dir, `${s}.log`), 'utf8'); } catch { return ''; } };
  const until = async (fn, what) => {
    for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(100); }
    assert.fail(`timeout: ${what}`);
  };
  const screen = (s) => tm('capture-pane', '-p', '-t', `=${s}:`);
  const shell = (s) => {
    fs.mkdirSync(path.join(dir, s));
    tm('new-session', '-d', '-s', s, '-x', '100', '-y', '30', '-c', path.join(dir, s), "env PS1='$ ' bash --norc --noprofile");
  };
  const agent = async (s, scenario = 'std') => {
    shell(s);
    tm('send-keys', '-t', `=${s}:`, '-l', '--', `'${process.execPath}' '${AGENT}' '${home}' ${randomUUID()} ${scenario} '${dir}/${s}.log'`);
    tm('send-keys', '-t', `=${s}:`, 'Enter');
    await until(() => log(s).includes('START'), `${s} starts`);
    await sleep(200);
  };
  const refused = (code) => (e) => { assert.equal(e.code, code, e.message); return true; };
  before(() => { tm('new-session', '-d', '-s', 'keep', 'sleep 600'); });
  after(() => { try { tm('kill-server'); } catch { /* gone */ } });

  test('a plain prompt: text, a last ";", several lines and very long text all arrive', async () => {
    await agent('plain');
    for (const t of ['hello', 'select 1;', ';', 'one\ntwo;', 'あ'.repeat(6000)]) {
      await input.send('plain', t, true);
      await until(() => log('plain').includes(`SUBMIT ${JSON.stringify(t)}\n`), `arrives: ${t.slice(0, 20)}`);
    }
  });

  test('a dialog: a message is refused and nothing is typed; it only goes in when confirmed', async () => {
    await agent('ask');
    await input.send('ask', 'dialog please', true);
    await until(() => log('ask').includes('DIALOG'), 'dialog');
    await sleep(100);
    await assert.rejects(input.send('ask', 'no, stop, do not run that', true), (e) => refused('dialog')(e) && /rm -rf/.test(e.question));
    assert.match(await input.queued('ask', 'next task'), /question/);
    assert.doesNotMatch(log('ask'), /APPROVED/);
    await input.send('ask', 'x', true, ['dialog']);
    await until(() => log('ask').includes('APPROVED'), 'approved after confirming');
  });

  test('permission mode: Shift+Tab until the screen shows it; not on offer, or a question: nothing changes', async () => {
    await agent('modes');
    assert.equal(await input.mode('modes', 'plan'), 'plan');
    assert.match(screen('modes'), /plan mode on/);
    assert.equal(await input.mode('modes', 'manual'), 'manual');
    await assert.rejects(input.mode('modes', 'auto'), (e) => refused('open')(e) && /not on offer/.test(e.message));
    assert.match(screen('modes'), /\? for shortcuts/, 'as it was before');
    await input.send('modes', 'dialog please', true);
    await until(() => log('modes').includes('DIALOG'), 'dialog');
    await sleep(100);
    await assert.rejects(input.mode('modes', 'plan'), refused('open'));
    shell('modesh');
    await sleep(300);
    await assert.rejects(input.mode('modesh', 'plan'), refused('open'));
  });

  test('a dialog that appears between a message and a queued one is not approved', async () => {
    await agent('race');
    await input.send('race', 'run the cleanup dialog', true);
    const end = Date.now() + 2500;
    while (Date.now() < end) { assert.notEqual(await input.queued('race', 'then commit it'), null); await sleep(50); }
    assert.doesNotMatch(log('race'), /APPROVED|then commit/);
  });

  const shown = async (s) => { const l = await input.look(s); return screenAnswers(l.screen, l.width); };
  const asks = async (s, scenario) => {
    await agent(s, scenario);
    await input.send(s, 'dialog please', true);
    await until(() => log(s).includes('DIALOG'), 'dialog');
    await sleep(100);
    return shown(s);
  };

  test('answer button: presses exactly the chosen number, once', async () => {
    const a = await asks('btn');
    assert.deepEqual(a.options.map((o) => [o.n, o.direct, o.lasting]), [[1, true, false], [2, true, true], [3, true, false]]);
    await input.answer('btn', a.id, 3);
    assert.match(log('btn'), /REFUSED/);
    assert.doesNotMatch(log('btn'), /APPROVED/);
    await assert.rejects(input.answer('btn', a.id, 1), refused('gone'), 'the dialog is closed');
    await sleep(200);
    assert.match(screen('btn'), /> *\n/, 'nothing typed into the prompt');
    assert.doesNotMatch(log('btn'), /APPROVED/);
  });

  test('answer button: never for another question, another program or in scroll mode', async () => {
    const a = await asks('other');
    const no = { from: a.id.slice(0, -1), last: a.id.at(-1) === '0' ? '1' : '0' };
    await assert.rejects(input.answer('other', no.from + no.last, 1), refused('changed'));
    await assert.rejects(input.answer('other', a.id, 7), refused('open'));
    tm('copy-mode', '-t', '=other:');
    await assert.rejects(input.answer('other', a.id, 1), refused('copymode'));
    shell('sh');
    await assert.rejects(input.answer('sh', a.id, 1), refused('gone'));
    await sleep(200);
    assert.doesNotMatch(log('other'), /APPROVED|REFUSED/);
    assert.doesNotMatch(screen('sh'), /1/);
  });

  test('answer button: two taps approve one dialog, not the same one asked again', async () => {
    const a = await asks('again', 'again');
    let clock = Date.now();
    const mine = new Input(cfg, { now: () => clock }); // so a busy computer doesn't decide how long "just now" is
    const [one, two] = await Promise.allSettled([mine.answer('again', a.id, 1), mine.answer('again', a.id, 1)]);
    assert.equal(one.status, 'fulfilled');
    assert.ok(['gone', 'twice'].includes(two.reason.code), two.reason.message);
    await until(() => (log('again').match(/DIALOG/g) || []).length === 2, 'asked again');
    await sleep(100);
    await assert.rejects(mine.answer('again', a.id, 1), refused('twice'));
    assert.equal(log('again').match(/APPROVED/g).length, 1);
    clock += 3000;
    await mine.answer('again', a.id, 1);
    assert.equal(log('again').match(/APPROVED/g).length, 2, 'a new, later tap does count');
  });

  test('a command that draws an input box does not hide its dialog: nothing is typed, nothing approved', async () => {
    const a = await asks('fakebox', 'fakebox');
    assert.equal(a.complete, true);
    assert.match(a.text, /cat <<EOF/);
    assert.match(await input.queued('fakebox', 'next task'), /question/);
    await assert.rejects(input.send('fakebox', 'next task', true), refused('dialog'));
    await sleep(200);
    assert.doesNotMatch(log('fakebox'), /APPROVED|next task/);
    await input.answer('fakebox', a.id, 3);
    await until(() => /REFUSED/.test(log('fakebox')), 'refused');
  });

  test('answer button: a dialog replaced while looking gets nothing; nor does read-only switched on meanwhile', async () => {
    const a = await asks('swap');
    const { look } = input;
    // the first look still sees the old dialog; by then it was answered at the terminal
    input.look = async function (n) {
      const l = await look.call(this, n);
      if (n === 'swap') { tm('send-keys', '-t', '=swap:', '-l', '3'); await until(() => /REFUSED/.test(log('swap')), 'answered there'); await sleep(100); }
      return l;
    };
    try { await assert.rejects(input.answer('swap', a.id, 1), refused('changed')); } finally { input.look = look; }
    await sleep(200);
    assert.match(screen('swap'), /> *\n/, 'nothing typed into the prompt');
    const b = await asks('lock');
    const first = input.exclusive('lock', () => sleep(300));
    const later = input.answer('lock', b.id, 1);
    cfg.controls.readOnlySessions = ['lock'];
    await first;
    try { await assert.rejects(later, refused('locked')); await assert.rejects(input.key('lock', 'Enter'), refused('locked')); } finally { cfg.controls.readOnlySessions = []; }
    assert.doesNotMatch(log('lock'), /APPROVED/);
  });

  test('answer button: none for a draft that looks like choices', async () => {
    await agent('draft');
    await input.send('draft', '1. fix the header first\n2. then commit', false, ['dialog']);
    await until(() => /then commit/.test(screen('draft')), 'draft');
    assert.equal(await shown('draft'), null);
    await assert.rejects(input.answer('draft', 'a'.repeat(24), 1), refused('gone'));
  });

  test('answer button: if the number does nothing, Enter is not tried and you are told', async () => {
    const a = await asks('deaf', 'deaf');
    await assert.rejects(input.answer('deaf', a.id, 1), refused('still'));
    assert.doesNotMatch(log('deaf'), /APPROVED/);
  });

  test('a question that wraps over two lines is still a dialog', async () => {
    await agent('wrap', 'wrap');
    await assert.rejects(input.send('wrap', 'now update the docs', true), refused('dialog'));
    assert.match(await input.queued('wrap', 'x'), /question/);
    assert.doesNotMatch(log('wrap'), /APPROVED/);
  });

  test('Claude Code paused with Ctrl+Z, quit, or another program in front: nothing runs there', async () => {
    await agent('paused');
    tm('send-keys', '-t', '=paused:', 'C-z');
    await until(() => /Stopped/.test(screen('paused')), 'paused');
    shell('repl');
    tm('send-keys', '-t', '=repl:', '-l', '--', `'${process.execPath}'`);
    tm('send-keys', '-t', '=repl:', 'Enter');
    await until(() => /Welcome to Node/.test(screen('repl')), 'node');
    shell('bare');
    for (const s of ['paused', 'repl', 'bare']) {
      const f = path.join(dir, `${s}-ran`);
      await assert.rejects(input.send(s, `touch ${f}`, true), refused('shell'), s);
      assert.match(await input.queued(s, `touch ${f}`), /not in front/, s);
      await sleep(200);
      assert.equal(fs.existsSync(f), false, s);
    }
    await input.send('bare', `touch ${dir}/bare-ran`, true, ['shell']);
    await until(() => fs.existsSync(path.join(dir, 'bare-ran')), 'a command you confirmed does run');
  });

  test('tmux scroll mode: refused, and after confirming the text reaches the agent', async () => {
    await agent('scrolled');
    tm('copy-mode', '-t', '=scrolled:');
    await assert.rejects(input.send('scrolled', 'do not touch it', true), refused('copymode'));
    await assert.rejects(input.key('scrolled', 'Down'), refused('copymode'));
    assert.match(await input.queued('scrolled', 'x'), /scroll mode/);
    await input.send('scrolled', 'line one\nline two', true, ['copymode']);
    await until(() => log('scrolled').includes('SUBMIT "line one\\nline two"'), 'arrives in one piece');
  });

  test('two at once: never mixed up, neither in one agent nor between two', async () => {
    await agent('a');
    await agent('b');
    await Promise.all([input.send('a', 'AAA first', true), input.send('a', 'BBB second', true)]);
    await until(() => log('a').includes('BBB'), 'both');
    assert.match(log('a'), /SUBMIT "AAA first"\nSUBMIT "BBB second"/);
    for (let i = 0; i < 6; i++) await Promise.all([input.send('a', `forA ${i}\nx`, true), input.send('b', `forB ${i}\nx`, true)]);
    await sleep(300);
    assert.equal((log('a').match(/forA/g) || []).length, 6);
    assert.equal((log('b').match(/forB/g) || []).length, 6);
    assert.doesNotMatch(log('a'), /forB/);
    assert.doesNotMatch(log('b'), /forA/);
  });

  test('a queued message waits for an empty prompt: not while working, not after a draft', async () => {
    await agent('queue');
    await input.send('queue', 'draft ', false);
    await until(() => /> draft/.test(screen('queue')), 'draft shown');
    assert.match(await input.queued('queue', 'x'), /unsent text/);
    await input.key('queue', 'Enter');
    await until(() => /Thinking/.test(screen('queue')), 'working');
    assert.match(await input.queued('queue', 'x'), /working/);
    await until(() => /ready/.test(screen('queue')), 'done');
    assert.equal(await input.queued('queue', 'x', () => false), 'no longer wanted');
    assert.equal(await input.queued('queue', 'the next task'), null);
    await until(() => log('queue').includes('SUBMIT "the next task"'), 'sent');
  });
});
