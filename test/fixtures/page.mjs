// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Small DOM stand-in for page logic that does not need layout or a browser.
import fs from 'node:fs';
import vm from 'node:vm';

export class Node {
  constructor(tag = 'div') { this.tag = tag; this.children = []; this.dataset = {}; this.style = {}; this.listeners = {}; this.attrs = {}; this.value = ''; this.hidden = false; this.className = ''; }
  append(...kids) { this.children.push(...kids); }
  replaceChildren(...kids) { this.children = []; this.text = ''; this.append(...kids); }
  get textContent() { return (this.text || '') + this.children.map((x) => typeof x === 'string' ? x : x.textContent).join(''); }
  set textContent(v) { this.children = []; this.text = v; }
  get childNodes() { return this.children; }
  get lastChild() { return this.children.at(-1); }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); }
  async fire(k, e = {}) { for (const fn of this.listeners[k] || []) await fn({ target: this, preventDefault() {}, ...e }); }
  click() { return this.fire('click'); }
  focus() {}
  scrollIntoView() {}
  closest() { return this; }
  get classList() { return { add: (...xs) => { this.className += ' ' + xs.join(' '); }, remove() {}, contains: (x) => this.className.split(' ').includes(x), toggle() {} }; }
  querySelectorAll(sel) {
    const match = (n) => sel.startsWith('#') ? n.id === sel.slice(1) : sel.startsWith('.') ? n.className.split(' ').includes(sel.slice(1)) : n.tag === sel;
    return this.children.filter((n) => typeof n !== 'string').flatMap((n) => [...(match(n) ? [n] : []), ...n.querySelectorAll(sel)]);
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
export const el = (tag, props = {}, ...kids) => { const n = Object.assign(new Node(tag), props); n.append(...kids.flat(2).filter((x) => x !== null && x !== undefined && x !== false)); return n; };
export const source = (file) => fs.readFileSync(new URL(`../../public/${file}.js`, import.meta.url), 'utf8');
export function page(file, extra = {}) {
  const nodes = new Map();
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); }, createElement: (tag) => new Node(tag), createElementNS: (_, tag) => new Node(tag), createDocumentFragment: () => new Node('#'), createTextNode: (textContent) => el('#text', { textContent }), querySelectorAll: () => [], addEventListener() {} };
  document.body = new Node();
  const ctx = vm.createContext({ document, URLSearchParams, encodeURIComponent, CSS: { escape: (s) => s }, location: { pathname: '/', search: '' }, history: { replaceState() {}, pushState() {} }, localStorage: { getItem: () => null, setItem() {} }, CoordDash: { login() {}, startFailed() {} }, fetch: () => new Promise(() => {}), setTimeout, clearTimeout, ...extra });
  ctx.window = ctx;
  ctx.addEventListener = () => {};
  ctx.scrollTo = () => {};
  vm.runInContext(source(file), ctx);
  return { ctx, $: (id) => document.getElementById(id), run: (s) => vm.runInContext(s, ctx) };
}
export const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
export const response = (data) => ({ ok: true, status: 200, json: async () => data });
