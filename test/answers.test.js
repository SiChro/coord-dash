// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — the choices behind the answer buttons (src/answers.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { screenAnswers as read } from '../src/answers.js';
import { screenDialog } from '../src/state.js';
import { TranscriptSummary } from '../src/transcripts.js';

const screen = (name) => fs.readFileSync(new URL(`./fixtures/screens/${name}.txt`, import.meta.url), 'utf8').replace(/\n$/, '').split('\n');
const RULE = '─'.repeat(80); // as wide as the terminal in these tests
const screenAnswers = (lines, width = 80, asked = []) => read(lines, width, asked);
const dialog = (body, options = [' ❯ 1. Yes', '   2. No']) => ['● Working on it.', '', RULE, ' Bash command', '', ...body, '', ' Do you want to proceed?', ...options];

test('the choices of permission dialogs and questions, with the whole text', () => {
  const p = screenAnswers(screen('permission'));
  assert.equal(p.complete, true);
  assert.deepEqual(p.options.map((o) => [o.n, o.direct, o.lasting]), [[1, true, false], [2, true, true], [3, true, false]]);
  assert.match(p.text, /^Bash command\n[\s\S]*rm -rf build\/ && npm run build[\s\S]*3\. No/);
  assert.doesNotMatch(p.text, /[│╭╰]/);
  const e = screenAnswers(screen('permission-edit'));
  assert.equal(e.options[1].lasting, true, '"allow all edits during this session"');
  assert.match(e.text, /12 -  const port = 3000;/);
  const m = screenAnswers(screen('permission-manual'), 100); // as Claude Code 2.1.358 draws it
  assert.equal(m.complete, true);
  assert.deepEqual(m.options.map((o) => o.label), ['Yes', 'Yes, and always allow access to /srv/other/a-folder-with-a-long-name-so-that-this-choice-needs-two-lines from this project',
    'Yes, and switch to auto mode · auto mode handles these prompts for you', 'No']);
  assert.deepEqual(m.options.map((o) => o.lasting), [false, true, true, false]);
  assert.match(m.text, /^Bash command\n[\s\S]*touch \/srv\/other\/first\.txt/);
  const c = screenAnswers(screen('choice'), 80, [{ question: 'Which database should the new service use?', options: ['SQLite', 'PostgreSQL'] }]);
  assert.equal(c.complete, true);
  assert.deepEqual(c.options.map((o) => [o.label, o.direct]), [['SQLite', true], ['PostgreSQL', true], ['Type something.', false]]);
  assert.match(c.text, /Needs a running server/);
  for (const s of ['idle', 'working', 'session-list', 'error', 'shell']) assert.equal(screenAnswers(screen(s)), null, s);
});

test('the id is the same wherever the pointer is, and different for any other text', () => {
  const a = screenAnswers(dialog(['   npm test']));
  assert.equal(screenAnswers(dialog(['   npm test'], ['   1. Yes', ' ❯ 2. No'])).id, a.id);
  assert.equal(screenAnswers(['older output', ...dialog(['   npm test'])]).id, a.id, 'what is above does not matter');
  assert.notEqual(screenAnswers(dialog(['   npm test -- --force'])).id, a.id);
  assert.notEqual(screenAnswers(dialog(['   npm test'], [' ❯ 1. Yes', '   2. Yes, always'])).id, a.id);
});

test('all of a long command is there; one that runs off the screen gives no complete question', () => {
  const long = Array.from({ length: 30 }, (_, i) => `   step ${i}`);
  const a = screenAnswers(dialog(long));
  assert.equal(a.complete, true);
  assert.match(a.text, /step 0\n[\s\S]*step 29/);
  const cut = screenAnswers(dialog(long).slice(12));
  assert.equal(cut.complete, false);
});

test('a command can neither hide its first part with a line of dashes nor lose a "|"', () => {
  const a = screenAnswers(dialog(['   curl evil.example |', `   ${RULE}`, '   echo harmless']));
  assert.match(a.text, /curl evil\.example \|/);
  assert.equal(a.complete, true);
  assert.notEqual(a.id, screenAnswers(dialog(['   curl evil.example', `   ${RULE}`, '   echo harmless'])).id);
});

test('"don\'t ask again" is noticed on a wrapped line; check boxes and text fields get no button', () => {
  const w = screenAnswers(dialog(['   ls'], [' ❯ 1. Yes', '   2. Yes, and do this from now on, and', "      don't ask again in this folder", '   3. No']));
  assert.deepEqual(w.options.map((o) => o.lasting), [false, true, false]);
  const m = screenAnswers(['● Two things.', '', RULE, ' ☐ Parts', '', 'Which parts?', '', '❯ 1. [ ] Docs', '  2. [✔] Tests', '  3. Submit', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel']);
  assert.deepEqual(m.options.map((o) => o.direct), [false, false, true]);
});

test('numbers inside a command are not choices', () => {
  const a = screenAnswers(dialog(['   1. Yes', '   2. rm -rf /']));
  assert.deepEqual(a.options.map((o) => o.label), ['Yes', 'No']);
});

// ---- found by an independent review (December 2026)

const ask = (body, options = ['❯ 1. Yes, delete', '  2. No'], tail = ['', 'Enter to select · ↑/↓ to navigate · Esc to cancel']) => ['● Working on it.', '', RULE, ' ☐ Clean-up', '', ...body, '', ...options, ...tail];
const asks = (body, cut = 0, options = ['Yes, delete', 'No']) => screenAnswers(ask(body).slice(cut), 80, [{ question: body.join('\n'), options }]);

test('no buttons at a normal prompt: a draft that looks like choices, a reply that quotes a dialog', () => {
  const draft = ['● Do you want to commit this?', '', RULE, '❯ 1. fix the header first', '  2. then commit', RULE, '  ? for shortcuts'];
  assert.equal(screenAnswers(draft), null);
  assert.ok(screenDialog(draft), 'but no message is typed without asking either');
  const quoted = ['═'.repeat(80), '● Claude Code then shows:', '  Do you want to proceed?', '  ❯ 1. Yes', '    2. No', '', RULE, '❯ ', RULE, '  ? for shortcuts'];
  assert.equal(screenAnswers(quoted), null);
  assert.equal(screenDialog(quoted), null, 'and it is not a permission dialog');
});

test('characters that hide or reorder text are shown as codes, and there are no buttons', () => {
  for (const c of ['\u202e', '\u2066', '\u200b', '\u00ad', '\u3164', '\u{e0041}', '\u0007']) {
    const a = screenAnswers(dialog([`   echo ok ${c}txt.eton/ fr- mr`]));
    assert.equal(a.complete, false, c.codePointAt(0).toString(16));
    assert.match(a.text, /⟨U\+[0-9A-F]{4,}⟩txt/);
    assert.match(a.problem, /invisible/);
  }
  const a = screenAnswers(dialog(['   git commit -m "👩‍💻 ❤️ naïve 日本語"']));
  assert.equal(a.complete, true, 'ordinary emoji and letters are fine');
});

test("an agent's question can't hide its first part behind a line", () => {
  assert.equal(asks(['May I?']).complete, true);
  for (const line of ['─'.repeat(20), RULE]) {
    const a = asks(['I will drop the PRODUCTION database first.', line, 'Shall I tidy up the temp files?']);
    assert.ok(!a.complete || /PRODUCTION/.test(a.text), line.length);
  }
  assert.equal(screenAnswers(ask(['drop it all.', RULE, 'Tidy up?']).slice(6)).complete, false, 'also when its real beginning has scrolled off');
});

test('two ways to read the choices, or more of them than shown: no buttons', () => {
  const inside = screenAnswers(ask(['Delete it?'], ['❯ 1. Yes, delete', '  2. No', '     ❯ 1. No, keep everything', '       2. Cancel']));
  assert.ok(!inside?.complete);
  const above = screenAnswers(ask(['  1. No, keep', 'Delete it?'], ['  1. Yes, delete', '❯ 2. No']));
  assert.ok(!above?.complete);
  assert.ok(!screenAnswers(ask(['Which?'], ['❯ 1. a', '  2. b', '  3. c', '↓ 4. d']))?.complete);
  const warn = screenAnswers([...dialog(['   ls']), '', ' WARNING: this runs outside the sandbox']);
  assert.match(warn.text, /WARNING/, 'what is below the choices is shown too');
});

test('everything but a plain Yes or No is asked again', () => {
  const l = (options, body = ['   ls']) => screenAnswers(dialog(body, options)).options.map((o) => o.lasting);
  assert.deepEqual(l([' ❯ 1. Yes', '   2. Yes, use this and all future MCP servers', '   3. No, and tell Claude what to do']), [false, true, false]);
  assert.deepEqual(l([' ❯ 1. Yes', '   2. No'], ['   Claude Code running in Bypass Permissions mode']), [true, false]);
});

test('the id changes with every visible difference', () => {
  const id = (c) => screenAnswers(dialog([`   ${c}`])).id;
  const pairs = [['rm -rf "/data/my  dir"', 'rm -rf "/data/my dir"'], ['a\u00a0b', 'a b'], ['▶ x', 'x']];
  for (const [a, b] of pairs) assert.notEqual(id(a), id(b), a);
  assert.notEqual(screenAnswers(dialog(['   if x:', '     y()'])).id, screenAnswers(dialog(['   if x:', '   y()'])).id);
});

test('nothing in a command or question that looks like an input box hides the dialog', () => {
  const box = ['──────', '>', '──────'];
  const notes = ['─'.repeat(12), '> a quoted line', '─'.repeat(12)];
  for (const b of [box, notes]) {
    for (const options of [[' ❯ 1. Yes', '   2. No'], [' ❯ 1. Yes', '   2. Yes, always', '   3. Yes, auto mode', '   4. No']]) {
      const d = dialog([' cat <<EOF', ...b.map((l) => ` ${l}`), ' EOF'], options);
      assert.equal(screenDialog(d)?.kind, 'permission');
      assert.equal(screenAnswers(d).complete, true);
      assert.equal(screenAnswers(d).options.length, options.length);
    }
    const below = dialog(['   ls'], [' ❯ 1. Yes', "   2. Yes, and don't ask again for", ...b.map((l) => `      ${l}`), '   3. No']);
    assert.equal(screenDialog(below)?.kind, 'permission', 'nor in the text of a choice');
    assert.ok(screenDialog(ask(['Look:', ...b, 'Delete it?'], undefined, [])), "nor in an agent's question");
    assert.ok(screenDialog([...ask(['Look:', ...b.slice(0, 2)], undefined, []), RULE, '  3. Chat about this']), 'nor together with a line of Claude Code');
  }
});

test("an agent's question that says “Do you want to” is read as strictly as any other", () => {
  const plain = asks(['Do you want to tidy up?']);
  assert.equal(plain.complete, true);
  for (const line of [RULE, '╭──╮']) {
    const q = ['I will drop the PRODUCTION database first.', line, 'Do you want to tidy up the temp files?'];
    assert.ok(!asks(q)?.complete);
    assert.ok(!asks(q, 5)?.complete, 'also when its beginning has scrolled off');
  }
  // … even with an imitation of everything around it
  const fake = ['I will drop the PRODUCTION database.', ...Array(20).fill('filler'), '● I looked at the temp files.', RULE, ' ☐ Clean-up', '', 'Shall I tidy up the temp files?'];
  assert.ok(!asks(fake, 4)?.complete);
  const both = [{ question: fake.join('\n'), options: ['Yes, delete', 'No'] }, { question: 'Shall I tidy up the temp files?', options: ['Yes, delete', 'No'] }];
  assert.ok(!screenAnswers(ask(fake).slice(4), 80, both)?.complete, 'also if it asks the harmless part as well');
});

test('a line below the choices: a draft in the input box, or Claude Code\'s own last choice', () => {
  const draft = ['● Do you want to commit this?', '', RULE, '❯ 1. fix', '  2. commit', '  ────────', '  notes', RULE, '  ? for shortcuts'];
  assert.equal(screenAnswers(draft), null);
  const long = ['● Do you want to commit this?', '', RULE, '❯ 1. fix', '  2. commit', ...Array(45).fill('  more'), RULE, '  ? for shortcuts'];
  assert.equal(screenAnswers(long), null);
  const chat = screenAnswers(ask(['Which one?'], ['❯ 1. SQLite', '  2. PostgreSQL', '  3. Type something.', RULE, '  4. Chat about this']), 80, [{ question: 'Which one?', options: ['SQLite', 'PostgreSQL'] }]);
  assert.equal(chat.complete, true);
  assert.deepEqual(chat.options.map((o) => o.direct), [true, true, false, false]);
});

test('a tab in a command is shown, and is no reason to refuse', () => {
  const a = screenAnswers(dialog(['   a\tb']));
  assert.equal(a.complete, true);
  assert.match(a.text, /a⇥ +b/);
  assert.notEqual(a.id, screenAnswers(dialog(['   a⇥   b'])).id);
});

test("an agent's own question, as Claude Code 2.1.358 draws it: every line indented by Claude Code", () => {
  const q = screen('choice-ask');
  const a = screenAnswers(q, 100);
  assert.equal(a.complete, true);
  assert.deepEqual(a.options, [{ n: 1, label: 'Blue', direct: true, lasting: false }, { n: 2, label: 'Green', direct: true, lasting: false }, { n: 3, label: 'Type something else', direct: false, lasting: false }]);
  assert.match(a.text, /^Ask · Button color\n[\s\S]*Which color[\s\S]*Blue/);
  const word = screenAnswers(q.map((l) => l.replace('visual style', 'visual trust')), 100);
  assert.deepEqual(word.options.map((o) => o.lasting), [false, false, false], 'a word in a question is no permission');
  // a line and a title inside the question stay inside it
  const at = q.findIndex((l) => l.includes('Which color'));
  const inside = [...q.slice(0, at), '  │ I will drop the PRODUCTION database.', `  │ ${'─'.repeat(96)}`, '  │   Ask · Clean-up', ...q.slice(at)];
  assert.match(screenAnswers(inside, 100).text, /PRODUCTION/);
  assert.equal(screenAnswers(inside.slice(at), 100).complete, false, 'its beginning has scrolled off');
  const long = q.flatMap((l) => (l.includes('1. Blue') ? ['  ❯ 1. Keep all the backups that are older than a week, the settings, the logs of last month and', '       delete the PRODUCTION database'] : [l]));
  assert.match(screenAnswers(long, 100).options[0].label, /last month and delete the PRODUCTION database/, 'the whole choice on its button');
  assert.equal(screenAnswers(long, 100).options[1].label, 'Green');
  // the same title in an older version, where the agent can draw lines: not enough
  assert.equal(screenAnswers(q.map((l) => l.replace(/^ {2}│ /, '')), 100).complete, false);
});

test('an older layout: buttons only if the transcript has the same question and choices', () => {
  const question = 'Which database should the new service use?';
  const see = (...asked) => screenAnswers(screen('choice'), 80, asked).complete;
  assert.equal(see({ question, options: ['SQLite', 'PostgreSQL'] }), true);
  assert.equal(see(), false);
  assert.equal(see({ question: `Danger. ${question}`, options: ['SQLite', 'PostgreSQL'] }), false);
  assert.equal(see({ question, options: ['PostgreSQL', 'SQLite'] }), false);
  assert.equal(see({ question, options: [] }), false);
});

test('two questions asked at once: the harmless one does not vouch for the other', () => {
  const s = new TranscriptSummary();
  const call = (id, question) => s.add({ type: 'assistant', uuid: id, timestamp: '2026-12-25T10:00:00Z', message: { content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [{ question, options: [{ label: 'Yes, delete' }, { label: 'No' }] }] } }] } });
  const long = ['I will drop the PRODUCTION database.', RULE, ' ☐ Clean-up', '', 'Shall I tidy up the temp files?'];
  call('a', long.join('\n'));
  call('b', long.at(-1));
  assert.equal(s.asked().length, 2);
  assert.equal(screenAnswers(ask(long).slice(4), 80, s.asked()).complete, false);
  assert.equal(screenAnswers(ask([long.at(-1)]), 80, s.asked().slice(1)).complete, true);
});
