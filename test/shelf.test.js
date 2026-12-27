// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Shelf } from '../src/shelf.js';
import { toMarkdown, toJson, fromJson, fileName } from '../src/export.js';

const status = (n) => (e) => e.status === n && typeof e.message === 'string';
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, shelf: new Shelf({ stateDir: dir }, { now: () => 1000 }) };
}
test('folders, marks, persistence and safe keys', (t) => {
  const { dir, shelf: s } = setup(t);
  const a = s.saveFolder({ name: 'Work' }), b = s.saveFolder({ name: 'Home', open: false });
  assert.throws(() => s.saveFolder({ name: 'work' }), status(409));
  s.saveFolder({ id: a, open: false }); s.moveFolder(b, a);
  assert.deepEqual(s.all().folders.map((x) => x.id), [b, a]);
  for (const name of ['__proto__', 'constructor']) s.mark(`agent:${name}`, { folder: a, pinned: true, tags: ['One'] });
  const before = s.all();
  assert.throws(() => s.mark('agent:constructor', { pinned: false, tags: ['X', 'x'] }), status(400));
  assert.deepEqual(s.all(), before);
  assert.throws(() => s.mark('agent:bad/name', { pinned: true }), status(400));
  assert.throws(() => s.mark('chat:no', { pinned: true }), status(400));
  assert.throws(() => s.mark('agent:x', { folder: 'missing' }), status(404));
  assert.throws(() => s.mark('agent:x', { title: 'x'.repeat(121) }), status(400));
  assert.throws(() => s.mark('agent:x', { tags: ['x'.repeat(31)] }), status(400));
  assert.throws(() => s.mark('agent:x', { archived: 1 }), status(400));
  assert.equal(fs.statSync(path.join(dir, 'shelf.json')).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'shelf.json'))).marks['agent:constructor'].changed, 1000);
  assert.deepEqual(new Shelf({ stateDir: dir }).all(), s.all());
  s.removeFolder(a); assert.equal(s.all().marks['agent:constructor'].folder, undefined);
  s.mark('agent:constructor', { pinned: false, tags: [] }); assert.equal(s.all().marks['agent:constructor'], undefined);
  s.forget('agent:__proto__'); assert.deepEqual(s.all().marks, {});
  assert.throws(() => s.removeFolder(a), status(404));
});
test('damaged files and limits', (t) => {
  const { dir, shelf } = setup(t), file = path.join(dir, 'shelf.json');
  fs.writeFileSync(file, '{'); new Shelf({ stateDir: dir }, { now: () => 1000 });
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('shelf.json.damaged-')));
  for (let i = 0; i < 100; i++) shelf.saveFolder({ name: `Folder ${i}` });
  assert.throws(() => shelf.saveFolder({ name: 'Extra' }), status(409));
  shelf.marks = new Map(Array.from({ length: 5000 }, (_, i) => [`agent:a${i}`, { archived: true, changed: 1 }]));
  assert.throws(() => shelf.mark('agent:extra', { pinned: true }), status(409));
  assert.equal(shelf.marks.size, 5000);
});
test('repeated damaged files are kept separately', (t) => {
  const { dir } = setup(t), file = path.join(dir, 'shelf.json');
  for (const text of ['first', 'second']) {
    fs.writeFileSync(file, text);
    new Shelf({ stateDir: dir }, { now: () => 1000 });
  }
  const backups = fs.readdirSync(dir).filter((n) => n.startsWith('shelf.json.damaged-'));
  assert.equal(backups.length, 2);
  assert.deepEqual(backups.map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).sort(), ['first', 'second']);
});
test('exports, text and imports', () => {
  const chat = { title: 'Hello', kind: 'chat', started: 0, messages: [{ who: 'user', time: 0, text: '# Heading\n```js\nlong\n' }, { who: 'assistant', text: 'answer' }] };
  const md = toMarkdown(chat); assert.match(md, /# Heading\n```js\nlong\n```\n\n## assistant/);
  assert.deepEqual(fromJson(toJson(chat)).messages.map((x) => x.text), chat.messages.map((x) => x.text));
  assert.equal(fromJson(JSON.stringify([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }])).messages[0].text, 'hello');
  const history = { chat: { title: 'Tree', history: { currentId: 'constructor', messages: JSON.parse('{"__proto__":{"id":"__proto__","parentId":null,"role":"user","content":"first"},"constructor":{"id":"constructor","parentId":"__proto__","role":"assistant","content":"second"}}') } } };
  assert.deepEqual(fromJson(JSON.stringify(history)).messages.map((x) => x.text), ['first', 'second']);
  assert.equal(fromJson(JSON.stringify([{ messages: [] }, { messages: [] }])).length, 2);
  assert.throws(() => fromJson('x'.repeat(50 * 1024 * 1024 + 1)), status(400));
  assert.throws(() => fromJson(JSON.stringify({ messages: Array(5001).fill({ role: 'user', content: 'a' }) })), status(400));
  assert.throws(() => fromJson(JSON.stringify(Array(2001).fill({ messages: [] }))), status(400));
  assert.deepEqual(fromJson(JSON.stringify({ messages: [{ role: 'system', content: 'a' }, { role: 'user', content: 'b', timestamp: 1700000000 }] })).messages, [{ role: 'user', text: 'b', time: 1700000000000 }]);
  assert.throws(() => fromJson(JSON.stringify({ messages: [{ content: 'a' }] })), status(400));
  // ChatGPT: only the branch that was shown last; Claude: sender and text
  const say = (id, parent, role, text) => [id, { id, parent, message: role && { author: { role }, content: { content_type: 'text', parts: [text] }, create_time: 5e8 } }];
  assert.deepEqual(fromJson(JSON.stringify([{ title: 'Tree', current_node: 'd', mapping: Object.fromEntries([say('a', null), say('b', 'a', 'user', 'Q'), say('c', 'b', 'assistant', 'old'), say('d', 'b', 'assistant', 'new')]) }])), [{ title: 'Tree', messages: [{ role: 'user', text: 'Q', time: 5e11 }, { role: 'assistant', text: 'new', time: 5e11 }] }]);
  assert.deepEqual(fromJson(JSON.stringify([{ name: 'C', chat_messages: [{ sender: 'human', text: 'Q', created_at: '2026-01-01T00:00:00Z' }, { sender: 'assistant', text: '', content: [{ type: 'text', text: 'A' }] }] }])), [{ title: 'C', messages: [{ role: 'user', text: 'Q', time: Date.parse('2026-01-01T00:00:00Z') }, { role: 'assistant', text: 'A', time: null }] }]);
  assert.equal(fileName('../../你好!', 'md'), '你好.md');
  assert.equal(fileName('???', '.json'), 'chat.json');
  assert.equal(fileName('a'.repeat(100), 'md'), `${'a'.repeat(80)}.md`);
});
