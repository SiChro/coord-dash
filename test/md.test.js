// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — the Markdown viewer's reader (public/md.js parse/inline). How it is drawn,
// and that nothing in a file can run, is checked in the browser test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(new URL('../public/md.js', import.meta.url), 'utf8'), ctx);
const real = (v) => JSON.parse(JSON.stringify(v));
const parse = (s) => real(ctx.CoordDashMd.parse(s));
const inline = (s) => real(ctx.CoordDashMd.inline(s));
const T = (v) => ({ t: 'text', v });

test('empty list items keep a list without crashing', () => {
  for (const text of ['-', '- ', '1.', '-\n- two']) {
    const list = parse(text)[0];
    assert.equal(list.t, 'list');
    assert.deepEqual(list.items[0], { task: null, c: [] });
  }
});

test('bare URL schemes stay readable at streaming boundaries', () => {
  for (const text of ['https://', 'http://', 'https:// ', 'http://<']) assert.deepEqual(parse(text), [{ t: 'p', c: [T(text.trim())] }]);
  assert.equal(inline('https://x')[0].href, 'https://x');
});

test('excessive quote and mixed list nesting becomes literal text', () => {
  for (const text of ['> '.repeat(4000) + 'hello', '> - '.repeat(100) + 'hello']) {
    const out = parse(text);
    let node = out[0], depth = 0;
    while (node.t === 'quote' || node.t === 'list') { depth++; node = node.t === 'quote' ? node.c[0] : node.items[0].c[0]; }
    assert.ok(depth <= 64);
    assert.equal(node.t, 'p');
    assert.match(node.c[0].v, />.*hello/);
  }
});

test('headings: # style and underlined', () => {
  assert.deepEqual(parse('# Title\n## Sub ##\n####### not'), [
    { t: 'h', level: 1, c: [T('Title')] }, { t: 'h', level: 2, c: [T('Sub')] }, { t: 'p', c: [T('####### not')] }]);
  assert.deepEqual(parse('Title\n=====\n\nSub\n---'), [{ t: 'h', level: 1, c: [T('Title')] }, { t: 'h', level: 2, c: [T('Sub')] }]);
});

test('inline: emphasis, code, links, autolinks, escapes; snake_case and lone stars stay text', () => {
  assert.deepEqual(inline('a **b** *c* _d_ ~~e~~ `f`'), [T('a '), { t: 'strong', c: [T('b')] }, T(' '), { t: 'em', c: [T('c')] }, T(' '),
    { t: 'em', c: [T('d')] }, T(' '), { t: 'del', c: [T('e')] }, T(' '), { t: 'code', v: 'f' }]);
  assert.deepEqual(inline('my_var_name and 2 * 3 * 4'), [T('my_var_name and 2 * 3 * 4')]);
  assert.deepEqual(inline('see [the guide](docs/guide.md "Guide") or <https://x.org>'), [T('see '),
    { t: 'link', href: 'docs/guide.md', c: [T('the guide')] }, T(' or '), { t: 'link', href: 'https://x.org', c: [T('https://x.org')] }]);
  assert.deepEqual(inline('go to https://example.com/a_(b). Done'), [T('go to '), { t: 'link', href: 'https://example.com/a_(b)', c: [T('https://example.com/a_(b)')] }, T('. Done')]);
  assert.deepEqual(inline('(see https://example.com/x)'), [T('(see '), { t: 'link', href: 'https://example.com/x', c: [T('https://example.com/x')] }, T(')')]);
  assert.deepEqual(inline('![shot](img/a.png)'), [{ t: 'image', src: 'img/a.png', alt: 'shot' }]);
  assert.deepEqual(inline('\\*not em\\* and ``a ` b``'), [T('*not em* and '), { t: 'code', v: 'a ` b' }]);
  assert.deepEqual(inline('**bold with `code` inside**'), [{ t: 'strong', c: [T('bold with '), { t: 'code', v: 'code' }, T(' inside')] }]);
  assert.deepEqual(inline('line one  \nline two'), [T('line one'), { t: 'br' }, T('line two')]);
});

test('raw HTML is just text', () => {
  assert.deepEqual(parse('<script>alert(1)</script>\n<img src=x onerror=alert(1)>'), [{ t: 'p', c: [T('<script>alert(1)</script>\n<img src=x onerror=alert(1)>')] }]);
  assert.deepEqual(inline('[x](javascript:alert(1))')[0].href, 'javascript:alert(1)', 'kept as data; the viewer refuses to make it a link');
});

test('code: fenced with language, indented; contents untouched', () => {
  assert.deepEqual(parse('```js\nconst a = "<b>";\n\n**not bold**\n```\nafter'), [
    { t: 'code', lang: 'js', text: 'const a = "<b>";\n\n**not bold**' }, { t: 'p', c: [T('after')] }]);
  assert.deepEqual(parse('text\n\n    indented code\n    more'), [{ t: 'p', c: [T('text')] }, { t: 'code', lang: '', text: 'indented code\nmore' }]);
  assert.deepEqual(parse('~~~~\nno end'), [{ t: 'code', lang: '', text: 'no end' }]);
});

test('lists: bullets, nested, numbered from 3, task lists, loose lists', () => {
  const l = parse('- one\n- two\n  - two.a\n  - two.b\n- three');
  assert.equal(l.length, 1);
  assert.equal(l[0].items.length, 3);
  assert.equal(l[0].items[1].c[1].t, 'list');
  assert.equal(l[0].items[1].c[1].items.length, 2);
  const o = parse('3. c\n4. d')[0];
  assert.deepEqual([o.ordered, o.start, o.items.length], [true, 3, 2]);
  const t = parse('- [x] done\n- [ ] open')[0];
  assert.deepEqual(t.items.map((i) => [i.task, i.c[0].c[0].v]), [[true, 'done'], [false, 'open']]);
  assert.equal(parse('- a\n\n- b')[0].loose, true);
  assert.deepEqual(parse('- a\n\ntext after').map((b) => b.t), ['list', 'p']);
  assert.deepEqual(parse('* a\n+ b').map((b) => b.t), ['list', 'list'], 'a different bullet starts a new list');
});

test('quotes, rules, tables', () => {
  assert.deepEqual(parse('> quoted *text*\n> more'), [{ t: 'quote', c: [{ t: 'p', c: [T('quoted '), { t: 'em', c: [T('text')] }, T('\nmore')] }] }]);
  assert.deepEqual(parse('a\n\n***\n\nb').map((b) => b.t), ['p', 'hr', 'p']);
  const tb = parse('| Name | Count |\n|:-----|------:|\n| a \\| b | 2 |\n| c | 3 |')[0];
  assert.equal(tb.t, 'table');
  assert.deepEqual(tb.align, ['left', 'right']);
  assert.deepEqual(tb.rows.map((r) => r.map((c) => c[0].v)), [['a | b', '2'], ['c', '3']]);
});

test('text only: no links, no pictures, no ids', () => {
  const made = [];
  const node = (tag) => { const n = { tag, kids: [], dataset: {}, append(...k) { n.kids.push(...k); }, setAttribute() {}, get textContent() { return n.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join(''); }, set textContent(v) { n.kids = [v]; } }; made.push(n); return n; };
  ctx.document = { createElement: node, createDocumentFragment: () => node('#'), createTextNode: (v) => ({ textContent: v }) };
  const out = ctx.CoordDashMd.render(ctx.CoordDashMd.parse('# Ask model\n\n[here](https://example.com) ![pic](a.png)'), { textOnly: true });
  assert.match(out.textContent, /^Ask modelhere pic$/);
  assert.deepEqual(made.filter((n) => ['a', 'img'].includes(n.tag) || n.id), []);
});
