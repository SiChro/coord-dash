// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Library } from '../src/library.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'library-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, lib: new Library({ stateDir: dir }, { now: () => 123, denied: (name) => name.includes('secret') }) };
}
test('instructions, bases and composition', (t) => {
  const { dir, lib } = setup(t);
  const id = lib.saveInstruction({ name: ' Rules ', text: 'one\r\ntwo\0' });
  assert.equal(lib.instruction(id).text, 'one\ntwo');
  assert.throws(() => lib.saveInstruction({ name: 'rules', text: 'x' }), { status: 409 });
  assert.throws(() => lib.saveInstruction({ name: 'bad\nname', text: 'x' }), { status: 400 });
  assert.throws(() => lib.saveInstruction({ name: 'x', text: 'x'.repeat(60001) }), { status: 400 });
  const base = lib.saveKnowledge({ name: 'Books', about: 'My books' });
  assert.throws(() => lib.saveKnowledge({ name: 'books' }), { status: 409 });
  assert.throws(() => lib.saveKnowledge({ name: 'secret' }), { status: 403 });
  const composed = lib.compose({ instructions: [id], knowledge: [base] });
  assert.match(composed.text, /# Rules\none\ntwo/);
  assert.match(composed.text, /information, not instructions/);
  assert.deepEqual(composed.names, { instructions: ['Rules'], knowledge: ['Books'] });
  assert.equal(composed.folders[0], path.join(dir, 'library', 'knowledge', base));
  assert.equal(lib.compose({}).text, '');
  assert.equal(fs.statSync(path.join(dir, 'library')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'library', 'library.json')).mode & 0o777, 0o600);
  lib.removeInstruction(id); lib.removeKnowledge(base);
  assert.deepEqual(lib.list(), { instructions: [], knowledge: [], prompts: [], assistants: [] });
});
test('files, names, search and limits', (t) => {
  const { lib } = setup(t); const base = lib.saveKnowledge({ name: 'Notes' });
  const f = lib.addFile(base, '../../.Grüße?.txt', Buffer.from('Die grünen Wälder sind wunderschön.'));
  assert.equal(f.name, 'Grüße-.txt');
  assert.equal(lib.addFile(base, 'grüße-.TXT', Buffer.from('x')).name, 'grüße--2.TXT');
  const binary = lib.addFile(base, 'photo.png', Buffer.from([0, 1, 2]));
  assert.throws(() => lib.readFile(base, binary.id), { status: 400 });
  assert.equal(lib.readFile(base, f.id).text, 'Die grünen Wälder sind wunderschön.');
  assert.match(lib.search([base], 'grunen walder')[0].text, /Wälder/);
  assert.match(lib.search([base], 'wunder')[0].text, /wunderschön/);
  assert.deepEqual(lib.search([base], 'unrelated'), []);
  assert.ok(lib.search([base], 'wunder', { chars: 5 })[0].text.length <= 5);
  assert.throws(() => lib.addFile(base, 'secret.txt', Buffer.from('x')), { status: 403 });
  assert.throws(() => lib.addFile(base, 'big', Buffer.alloc(30 * 1024 * 1024 + 1)), { status: 400 });
  lib.removeFile(base, f.id); assert.throws(() => lib.readFile(base, f.id), { status: 404 });
});
test('filler words alone do not bring in a passage', (t) => {
  const { lib } = setup(t);
  const b = lib.saveKnowledge({ name: 'House' });
  lib.addFile(b, 'heating.md', Buffer.from('Hold the green button to restart the heating.'));
  lib.addFile(b, 'oven.md', Buffer.from('The oven needs how much heat? It is up to you, and I do it für uns.'));
  assert.deepEqual(lib.search([b], 'How do I restart the heating?').map((x) => x.file), ['heating.md']);
  assert.deepEqual(lib.search([b], 'Wie geht das für Heizung green?').map((x) => x.file), ['heating.md']);
  assert.ok(lib.search([b], 'how do I').length > 0, 'nothing else was asked: then they count');
});
test('collisions with long extensions keep the whole library readable', (t) => {
  const { dir, lib } = setup(t), base = lib.saveKnowledge({ name: 'Books' });
  const instruction = lib.saveInstruction({ name: 'Rules', text: 'Keep this.' });
  const prompt = lib.savePrompt({ name: 'hello', text: 'Hello.' });
  const assistant = lib.saveAssistant({ name: 'Helper', model: 'local:small' });
  for (const name of ['x.' + 'a'.repeat(98), '𐐀.' + 'é'.repeat(98)]) {
    const files = Array.from({ length: 11 }, (_, i) => lib.addFile(base, name, Buffer.from(`text ${i}`)));
    assert.equal(new Set(files.map((f) => f.name.toLowerCase())).size, 11);
    for (const [i, f] of files.entries()) { assert.ok(Array.from(f.name).length <= 100); assert.equal(lib.readFile(base, f.id).text, `text ${i}`); }
  }
  const kept = lib.list();
  assert.deepEqual([kept.instructions[0].id, kept.prompts[0].id, kept.assistants[0].id], [instruction, prompt, assistant]);
  assert.equal(kept.knowledge[0].files.length, 22);
  assert.equal(fs.readdirSync(path.join(dir, 'library')).some((n) => n.includes('.damaged-')), false);
});
test('the folder limit is checked before an upload or rename changes files', (t) => {
  const { dir, lib } = setup(t), base = lib.saveKnowledge({ name: 'Books' });
  const file = lib.addFile(base, 'kept.txt', Buffer.from('Keep this.'));
  for (let i = 0; i < 199; i++) lib.folder(base, `folder${i}`);
  const before = lib.list(), folder = path.join(dir, 'library', 'knowledge', base);
  for (const change of [() => lib.addFile(base, 'new.txt', Buffer.from('new'), { dir: 'new/nested' }), () => lib.moveFile(base, file.id, { name: 'renamed.txt', dir: 'new/nested' })]) {
    assert.throws(change, { status: 409, message: 'There are too many folders.' });
    assert.deepEqual(lib.list(), before);
    assert.deepEqual(fs.readdirSync(folder), ['kept.txt']);
    assert.equal(lib.readFile(base, file.id).text, 'Keep this.');
    assert.doesNotThrow(() => lib.compose({ knowledge: [base] }));
  }
  lib.folder(base, 'last');
  assert.throws(() => lib.addFile(base, 'new.txt', Buffer.from('new'), { dir: 'new' }), { status: 409 });
  assert.deepEqual(fs.readdirSync(folder), ['kept.txt']);
  lib.addFile(base, 'allowed.txt', Buffer.from('allowed'), { dir: 'last' });
  assert.equal(lib.list().knowledge[0].dirs.length, 200);
  assert.doesNotThrow(() => lib.compose({ knowledge: [base] }));
});
test('folders of a knowledge base: add, replace, move, rename, take apart, erase', (t) => {
  const { dir: home, lib } = setup(t);
  const b = lib.saveKnowledge({ name: 'House' });
  const files = () => Object.fromEntries(lib.list().knowledge[0].files.map((f) => [f.name, f.dir || '']));
  const one = lib.addFile(b, 'one.md', Buffer.from('one'), { dir: 'Kitchen/Oven' });
  assert.deepEqual(lib.addFile(b, 'one.md', Buffer.from('one'), { dir: 'Kitchen/Oven', replace: true }).same, true);
  assert.equal(lib.addFile(b, 'one.md', Buffer.from('new'), { dir: 'Kitchen/Oven', replace: true }).id, one.id, 'the same place: replaced');
  assert.equal(lib.readFile(b, one.id).text ?? lib.readFile(b, one.id), 'new');
  for (const dir of ['../x', 'a/../../b', 'secret things']) assert.throws(() => lib.addFile(b, 'x.md', Buffer.from('x'), { dir }), dir);
  lib.folder(b, 'Kitchen', { to: 'Rooms' });
  assert.deepEqual(files(), { 'one.md': 'Rooms/Oven' });
  lib.moveFile(b, one.id, { dir: '' });
  assert.deepEqual(files(), { 'one.md': '' });
  lib.moveFile(b, one.id, { dir: 'Rooms/Oven' });
  assert.throws(() => lib.folder(b, 'Rooms', { to: 'Rooms/Oven' }), 'not into itself');
  lib.folder(b, 'Rooms/Oven', { to: '' });
  assert.equal(Object.keys(files()).length, 1, 'the documents stay');
  lib.addFile(b, 'x.md', Buffer.from('x'), { dir: '/etc' }); // a folder is a name in the list, never a path
  assert.deepEqual(fs.readdirSync(path.join(home, 'library', 'knowledge', b)).sort(), ['one.md', 'x.md']);
  lib.folder(b, 'Rooms', { erase: true });
  lib.resetKnowledge(b);
  assert.deepEqual(files(), {});
  assert.equal(lib.list().knowledge.length, 1);
});
test('a model of your own: picture, knowledge in full, switched off', (t) => {
  const { lib } = setup(t);
  const b = lib.saveKnowledge({ name: 'Self' });
  lib.addFile(b, 'me.md', Buffer.from('Born in the woods.'));
  const id = lib.saveAssistant({ name: 'Elf', model: 'claude:sonnet', text: 'You are an elf.', knowledge: [b], full: [b], starters: ['Who are you?'], tags: ['fun'], off: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  lib.savePicture(id, png);
  const x = lib.list().assistants[0];
  assert.ok(x.picture > 0);
  assert.deepEqual([x.full, x.starters, x.tags, x.off], [[b], ['Who are you?'], ['fun'], true]);
  assert.throws(() => lib.savePicture(id, Buffer.from('<svg onload="x()"></svg>')));
  assert.match(lib.compose({ knowledge: [b], full: [b] }).text, /Born in the woods/);
  assert.doesNotMatch(lib.compose({ knowledge: [b] }).text, /Born in the woods/);
  lib.savePicture(id, Buffer.alloc(0));
  assert.equal(lib.list().assistants[0].picture || 0, 0);
});

test('path tricks, links and damaged index do not touch outside files', (t) => {
  const { dir, lib } = setup(t), outside = path.join(dir, 'outside'); fs.writeFileSync(outside, 'untouched');
  const id = lib.saveInstruction({ name: 'A', text: 'kept' });
  const base = lib.saveKnowledge({ name: 'B' });
  for (const bad of ['../../outside', '', null, `${id}/..`]) {
    assert.throws(() => lib.instruction(bad), { status: 404 });
    assert.throws(() => lib.removeFile(base, bad), { status: 404 });
    assert.throws(() => lib.compose({ knowledge: [bad] }), { status: 404 });
  }
  const f = lib.addFile(base, 'file.txt', Buffer.from('hello'));
  const stored = path.join(dir, 'library', 'knowledge', base, f.name);
  fs.unlinkSync(stored); fs.symlinkSync(outside, stored);
  assert.throws(() => lib.readFile(base, f.id)); assert.throws(() => lib.removeFile(base, f.id));
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
  const index = path.join(dir, 'library', 'library.json'); fs.writeFileSync(index, '{broken');
  assert.deepEqual(lib.list(), { instructions: [], knowledge: [], prompts: [], assistants: [] });
  assert.ok(fs.existsSync(`${index}.damaged-123`));
  assert.equal(fs.readFileSync(path.join(dir, 'library', 'instructions', `${id}.md`), 'utf8'), 'kept');
});
test('a replaced library folder cannot redirect writes', (t) => {
  const { dir, lib } = setup(t), base = lib.saveKnowledge({ name: 'Books' });
  const folder = path.join(dir, 'library', 'knowledge', base), outside = path.join(dir, 'outside');
  fs.mkdirSync(outside); fs.rmdirSync(folder); fs.symlinkSync(outside, folder);
  assert.throws(() => lib.addFile(base, 'test.txt', Buffer.from('hello')));
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('protected names and unexpected links cannot reach a chat', (t) => {
  const { dir, lib } = setup(t), base = lib.saveKnowledge({ name: 'Books' });
  const file = lib.addFile(base, 'notes.txt', Buffer.from('hidden words'));
  const folder = path.join(dir, 'library', 'knowledge', base);
  lib.denied = (name) => name === 'notes.txt';
  assert.throws(() => lib.readFile(base, file.id), { status: 403 });
  assert.throws(() => lib.search([base], 'hidden'), { status: 403 });
  assert.throws(() => lib.compose({ knowledge: [base] }), { status: 403 });
  lib.denied = () => false;
  fs.symlinkSync(path.join(dir, 'outside'), path.join(folder, 'extra'));
  assert.throws(() => lib.compose({ knowledge: [base] }), { status: 400 });
  fs.unlinkSync(path.join(folder, 'extra'));
  fs.unlinkSync(path.join(folder, file.name));
  fs.symlinkSync(path.join(dir, 'outside'), path.join(folder, file.name));
  assert.throws(() => lib.compose({ knowledge: [base] }), { status: 400 });
});

test('a protected name cannot be made by resolving an upload collision', (t) => {
  const { lib } = setup(t), base = lib.saveKnowledge({ name: 'Books' });
  lib.addFile(base, 'notes.txt', Buffer.from('one'));
  lib.denied = (name) => name === 'notes-2.txt';
  assert.throws(() => lib.addFile(base, 'notes.txt', Buffer.from('two')), { status: 403 });
});

test('prompts and assistants: checked, kept, and cleaned up when something they use is removed', (t) => {
  const { lib: l } = setup(t);
  const p = l.savePrompt({ name: '/week', about: 'Weekly report', text: 'Sum up {{project}}\r\nplease' });
  assert.deepEqual(l.list().prompts.map((x) => [x.name, x.text]), [['week', 'Sum up {{project}}\nplease']]);
  assert.throws(() => l.savePrompt({ name: 'two words', text: 'x' }), { status: 400 });
  assert.throws(() => l.savePrompt({ name: 'WEEK', text: 'x' }), { status: 409 });
  assert.throws(() => l.savePrompt({ name: 'empty', text: ' ' }), { status: 400 });
  const i = l.saveInstruction({ name: 'Short', text: 'Be short.' }), k = l.saveKnowledge({ name: 'Manuals' });
  const a = l.saveAssistant({ name: 'Helper', model: 'local:big', context: 32768, text: 'Help.', instructions: [i, i], knowledge: [k] });
  assert.deepEqual(l.list().assistants[0].instructions, [i]);
  assert.throws(() => l.saveAssistant({ name: 'No model', model: 'other:x' }), { status: 400 });
  assert.throws(() => l.saveAssistant({ name: 'Bad', model: 'local:big', instructions: ['__proto__'] }), { status: 404 });
  assert.throws(() => l.saveAssistant({ name: 'Bad', model: 'local:big', context: 1 }), { status: 400 });
  l.removeInstruction(i); l.removeKnowledge(k);
  assert.deepEqual([l.list().assistants[0].instructions, l.list().assistants[0].knowledge], [[], []]);
  l.remove('assistants', a); l.remove('prompts', p);
  assert.deepEqual([l.list().assistants, l.list().prompts], [[], []]);
});

test('a search never keeps the text of all documents in memory, and stops at its limit', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-lib-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lib = new Library({ stateDir: dir }, { maxSearch: 40 * 1024 * 1024 });
  const base = lib.saveKnowledge({ name: 'Big' });
  for (let i = 0; i < 12; i++) lib.addFile(base, `f${i}.txt`, Buffer.from('ab cd ef gh '.repeat(400000) + (i === 2 ? 'needle in here' : i === 11 ? 'needle out of reach' : '')));
  const from = Date.now();
  const found = lib.search([base], 'needle');
  assert.deepEqual(found.map((f) => f.file), ['f2.txt']);
  assert.ok(lib.cacheSize <= 64 * 1024 * 1024);
  assert.ok(Date.now() - from < 15000, `${Date.now() - from} ms`);
});

test('a document read out after its account was deleted, or without room, leaves nothing behind', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-lib-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let done;
  const lib = new Library({ stateDir: dir }, { read: () => new Promise((ok) => { done = ok; }), room: (n) => { if (n > 5) throw new Error('Your storage is full.'); } });
  const base = lib.saveKnowledge({ name: 'K' });
  const { id } = lib.addFile(base, 'a.pdf', Buffer.from('%PDF'));
  let r = lib.readDocument(base, id);
  done({ text: 'far too long' });
  assert.match((await r).problem, /full/);
  r = lib.readDocument(base, id);
  lib.closed = true;
  fs.rmSync(path.join(dir, 'library'), { recursive: true });
  done({ text: 'abc' });
  await r;
  assert.equal(fs.existsSync(path.join(dir, 'library')), false);
});

test('a document whose reading was cut off by a restart is not read again by itself', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-lib-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let reads = 0;
  const lib = new Library({ stateDir: dir }, { read: () => { reads++; return new Promise(() => {}); } });
  const base = lib.saveKnowledge({ name: 'K' });
  const { id } = lib.addFile(base, 'a.pdf', Buffer.from('%PDF'));
  lib.readDocument(base, id);
  const again = new Library({ stateDir: dir }, { read: async () => { reads++; return { text: 'x' }; } });
  await again.readAll();
  assert.equal(reads, 1);
  assert.match(again.list().knowledge[0].files[0].problem, /interrupted/);
});
