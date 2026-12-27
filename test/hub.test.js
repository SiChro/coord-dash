// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Hub } from '../src/hub.js';

const repo = 'example/tiny-gguf', revision = 'a'.repeat(40);
const digest = (s) => crypto.createHash('sha256').update(s).digest('hex');
const file = (p = 'tiny-Q4_K_M.gguf', data = 'tiny model') => ({ path: p, bytes: Buffer.byteLength(data), sha256: digest(data) });
const treeFile = (f) => ({ type: 'file', path: f.path, size: 9999, lfs: { size: f.bytes, oid: f.sha256 } });
const json = (v, headers = {}) => new Response(JSON.stringify(v), { headers });
const tick = () => new Promise((ok) => setTimeout(ok, 2));
async function until(fn) {
  const end = Date.now() + 3000;
  while (Date.now() < end) { const result = fn(); if (result) return result; await tick(); }
  assert.fail('The download did not reach the expected state.');
}
const terminal = (hub, id) => until(() => hub.list().find((j) => j.id === id && ['done', 'failed'].includes(j.state)));
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hub-test-'));
  const dir = path.join(root, 'models'), stateDir = path.join(root, 'state');
  const hubs = [];
  const make = (extra = {}) => { const h = new Hub({ dir, stateDir, freeBytes: async () => 1e12, waits: [1], stallMs: 1500, ...options, ...extra }); hubs.push(h); return h; };
  t.after(async () => { for (const h of hubs) h.close(); for (const h of hubs) if (h._worker) await h._worker; fs.rmSync(root, { recursive: true, force: true }); });
  return { root, dir, stateDir, make, target: (p) => path.join(dir, repo.replace('/', '--'), p) };
}
function site({ files = [file()], data = 'tiny model', meta = {}, tree, readme = '# A tiny model', download, links } = {}) {
  const calls = [];
  const fetch = async (input, options) => {
    const u = new URL(input); calls.push({ url: u, ...options });
    assert.equal(options.redirect, 'manual'); assert.equal(options.credentials, 'omit');
    assert.equal(options.headers['User-Agent'], 'coord-dash');
    assert.equal(Object.keys(options.headers).some((k) => /authorization|cookie/i.test(k)), false);
    if (u.pathname === `/api/models/${repo}`) return json({ sha: revision, gated: false, cardData: { license: 'apache-2.0' }, ...meta });
    if (u.pathname.includes('/tree/')) return json(tree || files.map(treeFile), links ? { Link: links } : {});
    if (u.pathname.endsWith('/README.md')) return new Response(readme);
    if (u.pathname.includes('/resolve/')) return download ? download(u, options, calls) : new Response(data);
    assert.fail(`Unexpected fake request: ${u.pathname}`);
  };
  return { fetch, calls, downloads: () => calls.filter((c) => c.url.pathname.includes('/resolve/') && !c.url.pathname.endsWith('/README.md')) };
}
async function begin(h, files = [file()], extra = {}) {
  await h.files(repo); return h.start({ repo, revision, files, keep: 0, ...extra });
}
function seed(fx, f = file(), part = 'tiny', state = 'running', extra = {}) {
  fs.mkdirSync(fx.stateDir, { recursive: true }); fs.mkdirSync(path.dirname(fx.target(f.path)), { recursive: true });
  fs.writeFileSync(`${fx.target(f.path)}.part`, part);
  const id = '11111111-1111-4111-8111-111111111111';
  fs.writeFileSync(path.join(fx.stateDir, 'downloads.json'), JSON.stringify({ version: 1, downloads: [{ id, repo, revision, files: [{ ...f, done: Buffer.byteLength(part) }], keep: 0, state, error: '', started: 100, finished: null, ...extra }] }), { mode: 0o600 });
  return id;
}

test('search shortens an empty multiword search, maps metadata, and bounds stranger text', async (t) => {
  const queries = [], sorts = [];
  const fx = fixture(t), h = fx.make({ fetch: async (url) => {
    const u = new URL(url); queries.push(u.searchParams.get('search')); sorts.push(u.searchParams.get('sort'));
    assert.equal(u.searchParams.get('filter'), 'gguf'); assert.equal(u.searchParams.get('full'), 'true'); assert.equal(u.searchParams.get('direction'), '-1'); assert.equal(u.searchParams.get('limit'), '12');
    return json(queries.length < 3 ? [] : [{ id: repo, downloads: 10, likes: 3, lastModified: '2026-01-01\x00', gated: 'auto', tags: ['license:mit', 'base_model:example/base', 'base_model:quantized:example/original', 'tag\x01', ...Array(20).fill('x'.repeat(500))] }, { id: '../bad' }]);
  } });
  const result = await h.search({ query: 'small useful model', sort: 'trending' });
  assert.deepEqual(queries, ['small useful model', 'small useful', 'small']); assert.deepEqual(sorts, Array(3).fill('trendingScore')); assert.equal(result.searched, 'small');
  assert.equal(result.length, 1); assert.deepEqual({ ...result[0], tags: [] }, { repo, downloads: 10, likes: 3, updated: '2026-01-01', gated: true, license: 'mit', base: 'example/original', tags: [] });
  assert.equal(result[0].tags.length, 12); assert.equal(result[0].tags[0], 'tag'); assert.equal(result[0].tags[1].length, 200);
  await assert.rejects(h.search({ query: 'tiny', sort: 'toString' }), /sort order/);
});

test('search has at most three tries and supports every sort', async (t) => {
  const sorts = [], fx = fixture(t), h = fx.make({ fetch: async (url) => { sorts.push(new URL(url).searchParams.get('sort')); return json([]); } });
  const empty = await h.search({ query: 'one two three four' }); assert.equal(empty.searched, 'one two'); assert.equal(sorts.length, 3);
  for (const sort of ['downloads', 'likes', 'newest']) await h.search({ query: 'tiny', sort });
  assert.deepEqual(sorts.slice(3), ['downloads', 'likes', 'lastModified']);
});

test('files groups complete splits, vision, draft and other parts and removes unsafe entries', async (t) => {
  const paths = ['tiny-Q4_K_M-00002-of-00002.gguf', 'tiny-Q4_K_M-00001-of-00002.gguf', 'mmproj-F16.gguf', 'draft/tiny-IQ4_XS.gguf', 'mtp-Q8_0.gguf', 'eagle/tiny-BF16.gguf', 'tiny-dflash-Q4_0.gguf', 'engram.gguf_file', 'tiny-UD-Q4_K_XL.gguf', 'unquantized.gguf', 'incomplete-Q8_0-00001-of-00002.gguf'];
  const entries = paths.map((p, i) => treeFile(file(p, 'x'.repeat(i + 1))));
  entries.push(...['../escape.gguf', '/absolute.gguf', '.hidden.gguf', 'folder/.hidden/a.gguf', 'folder\\escape.gguf', 'bad\x01.gguf', 'x'.repeat(201) + '.gguf', 'a//b.gguf'].map((p) => treeFile(file(p))));
  entries.push({ type: 'file', path: 'no-checksum.gguf', size: 20 }, treeFile({ ...file('wrong-checksum.gguf'), sha256: 'sha256:' + 'b'.repeat(64) }));
  const s = site({ tree: entries, readme: '---\nlicense: mit\n---\n# Model\n<!-- hidden -->\n<b>Useful</b>\x00' + 'x'.repeat(6000), meta: { cardData: { license: 'mit\x01' } } });
  const fx = fixture(t), h = fx.make({ fetch: s.fetch }), result = await h.files(repo);
  assert.equal(result.revision, revision); assert.equal(result.license, 'mit'); assert.equal(result.about.length, 5000); assert.match(result.about, /^# Model\n\nUseful/); assert.doesNotMatch(result.about, /license:|hidden|<|\x00/);
  assert.equal(result.groups.length, 9); assert.equal(result.groups.filter((g) => g.kind === 'draft').length, 4);
  assert.equal(result.groups.find((g) => g.kind === 'vision').quant, 'F16'); assert.equal(result.groups.find((g) => g.kind === 'other').id, 'engram.gguf_file');
  const split = result.groups.find((g) => g.files.length === 2); assert.equal(split.id, paths[1]); assert.equal(split.bytes, 3); assert.equal(split.quant, 'Q4_K_M');
  assert.equal(result.groups.find((g) => g.id.includes('UD-')).quant, 'UD-Q4_K_XL');
  assert.equal(result.groups.find((g) => g.id === 'unquantized.gguf').quant, 'unknown');
  assert.deepEqual(result.groups.map((g) => [g.kind, g.bytes]), [...result.groups].sort((a, b) => a.kind.localeCompare(b.kind) || a.bytes - b.bytes).map((g) => [g.kind, g.bytes]));
});

test('files follows next pages on the same host and can omit a missing README', async (t) => {
  let pages = 0;
  const s = site(), fx = fixture(t), h = fx.make({ fetch: async (url, opts) => {
    if (new URL(url).pathname.includes('/tree/')) { pages++; return json([treeFile(file(`part-Q4_K_M-0000${pages}-of-00002.gguf`))], pages === 1 ? { Link: `</api/models/${repo}/tree/${revision}?cursor=2>; rel="next"` } : {}); }
    if (url.endsWith('README.md')) return new Response('', { status: 404 });
    return s.fetch(url, opts);
  } });
  const result = await h.files(repo); assert.equal(pages, 2); assert.equal(result.groups[0].files.length, 2); assert.equal(result.about, '');
});

test('files refuses foreign pagination and more than ten pages', async (t) => {
  for (const link of ['https://foreign.invalid/list', `https://huggingface.co/api/models/${repo}/tree/${revision}?cursor=next`]) {
    let pages = 0; const s = site(), fx = fixture(t), h = fx.make({ fetch: (url, opts) => {
      if (url.includes('/tree/')) { pages++; return json([], { Link: `<${link}>; rel=next` }); }
      return s.fetch(url, opts);
    } });
    await assert.rejects(h.files(repo), /unsafe address|too many pages/); assert.ok(pages <= 10);
  }
});

test('range checks status, Content-Range, limits, and the shorter final part', async (t) => {
  let response = () => new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 2-4/5' } });
  const fx = fixture(t), h = fx.make({ fetch: async (url, opts) => { assert.equal(opts.headers.Range, 'bytes=2-11'); return response(); } });
  assert.deepEqual(await h.range(repo, revision, 'tiny.gguf', 2, 10), Buffer.from('abc'));
  response = () => new Response('abc'); await assert.rejects(h.range(repo, revision, 'tiny.gguf', 2, 10), /wrong part/);
  response = () => new Response('ab', { status: 206, headers: { 'Content-Range': 'bytes 2-4/5' } }); await assert.rejects(h.range(repo, revision, 'tiny.gguf', 2, 10), /incomplete/);
  response = () => new Response('abcd', { status: 206, headers: { 'Content-Range': 'bytes 2-4/5' } }); await assert.rejects(h.range(repo, revision, 'tiny.gguf', 2, 10), /too much/);
  await assert.rejects(h.range(repo, revision, 'tiny.gguf', 0, 32 * 1024 * 1024 + 1), /32 MB/);
  await assert.rejects(h.range(repo, 'main', '../tiny.gguf', 0, 1), /revision/);
});

test('downloads a checked file, reports progress, saves private state, and deduplicates starts', async (t) => {
  const s = site(), fx = fixture(t), states = [], h = fx.make({ fetch: s.fetch, onChange: () => states.push(h.list()[0]?.state) });
  await h.files(repo);
  const args = { repo, revision, files: [file()], keep: 0 }, [id, duplicate] = await Promise.all([h.start(args), h.start(args)]);
  assert.equal(id, duplicate); const result = await terminal(h, id); assert.equal(result.state, 'done'); assert.equal(result.done, 10); assert.equal(result.bytes, 10); assert.equal(result.files[0].done, 10); assert.ok(result.finished >= result.started); assert.equal(result.folder, path.dirname(fx.target(file().path)));
  assert.equal(fs.readFileSync(fx.target(file().path), 'utf8'), 'tiny model'); assert.ok(states.includes('checking')); assert.equal(s.downloads().length, 1);
  assert.equal(fs.existsSync(`${fx.target(file().path)}.part`), false); assert.equal(fs.statSync(fx.target(file().path)).mode & 0o777, 0o644);
  h.close(); const record = path.join(fx.stateDir, 'downloads.json'); assert.equal(fs.statSync(record).mode & 0o777, 0o600); assert.equal(JSON.parse(fs.readFileSync(record)).downloads[0].state, 'done');
  result.files[0].done = 0; assert.equal(h.list()[0].done, 10); h.forget(id); assert.equal(h.list().length, 0); assert.equal(fs.existsSync(fx.target(file().path)), true);
});

test('starting the same failed download retries it with the same id', async (t) => {
  let attempts = 0;
  const s = site({ download: () => ++attempts === 1 ? new Response('', { status: 404 }) : new Response('tiny model') });
  const fx = fixture(t), h = fx.make({ fetch: s.fetch }), id = await begin(h);
  assert.equal((await terminal(h, id)).state, 'failed'); assert.equal(attempts, 1);
  assert.equal(await h.start({ repo, revision, files: [file()], keep: 0 }), id);
  const result = await terminal(h, id);
  assert.equal(result.state, 'done'); assert.equal(result.error, ''); assert.equal(attempts, 2);
  assert.equal(h.list().length, 1); assert.equal(fs.readFileSync(fx.target(file().path), 'utf8'), 'tiny model');
});

test('starting the same paused download resumes its partial file', async (t) => {
  const fx = fixture(t), id = seed(fx, file(), 'tiny', 'paused');
  const s = site({ download: (u, opts) => { assert.equal(opts.headers.Range, 'bytes=4-'); return new Response(' model', { status: 206, headers: { 'Content-Range': 'bytes 4-9/10' } }); } });
  const h = fx.make({ fetch: s.fetch });
  assert.equal(await h.start({ repo, revision, files: [file()], keep: 0 }), id);
  assert.notEqual(h.list()[0].state, 'paused');
  assert.equal((await terminal(h, id)).state, 'done'); assert.equal(s.downloads().length, 1);
  assert.equal(fs.readFileSync(fx.target(file().path), 'utf8'), 'tiny model');
});

test('start refreshes missing metadata, compares all fields, and protects cached answers', async (t) => {
  const s = site(), fx = fixture(t), h = fx.make({ fetch: s.fetch });
  await assert.rejects(h.start({ repo, revision, files: [{ ...file(), bytes: 11 }], keep: 0 }), /do not match/);
  const answer = await h.files(repo); answer.groups[0].files[0].sha256 = digest('wrong data');
  await assert.rejects(h.start({ repo, revision, files: answer.groups[0].files, keep: 0 }), /do not match/);
  await assert.rejects(h.start({ repo: '../bad', revision, files: [file()], keep: 0 }), /repository/);
  await assert.rejects(h.start({ repo, revision, files: [file('../bad.gguf')], keep: 0 }), /unsafe name/);
  const id = await h.start({ repo, revision, files: [file()], keep: 0 }); assert.equal((await terminal(h, id)).state, 'done');
});

test('gated models explain website license acceptance', async (t) => {
  const s = site({ meta: { gated: 'auto' } }), fx = fixture(t), h = fx.make({ fetch: s.fetch });
  await assert.rejects(begin(h), /acceptance.*license.*website/); assert.equal(s.downloads().length, 0);
});

test('start requires all split parts', async (t) => {
  const files = [file('tiny-Q4_K_M-00001-of-00002.gguf'), file('tiny-Q4_K_M-00002-of-00002.gguf')];
  const s = site({ files }), fx = fixture(t), h = fx.make({ fetch: s.fetch });
  await assert.rejects(begin(h, [files[0]]), /all parts/);
});

test('resume uses a 206 answer with the right Content-Range and hashes the entire file', async (t) => {
  const fx = fixture(t), id = seed(fx), s = site({ download: (u, opts) => { assert.equal(opts.headers.Range, 'bytes=4-'); return new Response(' model', { status: 206, headers: { 'Content-Range': 'bytes 4-9/10', 'Content-Length': '6' } }); } });
  const h = fx.make({ fetch: s.fetch }); assert.equal(h.list()[0].state, 'running'); await h.resumeAll(); assert.equal((await terminal(h, id)).state, 'done'); assert.equal(fs.readFileSync(fx.target(file().path), 'utf8'), 'tiny model');
});

test('resume restarts the file when the server answers 200', async (t) => {
  const fx = fixture(t), id = seed(fx), s = site({ download: (u, opts) => { assert.equal(opts.headers.Range, 'bytes=4-'); return new Response('tiny model', { headers: { 'Content-Length': '10' } }); } });
  const h = fx.make({ fetch: s.fetch }); await h.resumeAll(); assert.equal((await terminal(h, id)).state, 'done'); assert.equal(fs.readFileSync(fx.target(file().path), 'utf8'), 'tiny model');
});

test('resume rejects a wrong Content-Range without appending', async (t) => {
  const fx = fixture(t), id = seed(fx), s = site({ download: () => new Response(' model', { status: 206, headers: { 'Content-Range': 'bytes 0-5/10' } }) });
  const h = fx.make({ fetch: s.fetch }); await h.resumeAll(); assert.equal((await terminal(h, id)).state, 'failed'); assert.equal(fs.readFileSync(`${fx.target(file().path)}.part`, 'utf8'), 'tiny');
});

test('wrong checksums and wrong sizes are removed and tried only once more', async (t) => {
  for (const data of ['bad! model', 'short', 'tiny model plus extra']) {
    const s = site({ data }), fx = fixture(t), h = fx.make({ fetch: s.fetch }), id = await begin(h);
    const result = await terminal(h, id); assert.equal(result.state, 'failed'); assert.match(result.error, /checksum|size|more bytes/); assert.equal(s.downloads().length, 2); assert.equal(fs.existsSync(`${fx.target(file().path)}.part`), false); assert.equal(fs.existsSync(fx.target(file().path)), false);
  }
});

test('a bad checksum can recover on the second attempt', async (t) => {
  let n = 0; const s = site({ download: () => new Response(++n === 1 ? 'bad! model' : 'tiny model') }), fx = fixture(t), h = fx.make({ fetch: s.fetch }), id = await begin(h);
  assert.equal((await terminal(h, id)).state, 'done'); assert.equal(n, 2);
});

test('redirects are manual, reject foreign hosts, and allow only HTTPS model hosts', async (t) => {
  for (const location of ['https://foreign.invalid/model', 'http://huggingface.co/model', 'https://huggingface.co:444/model', 'https://user:pass@huggingface.co/model', 'https://huggingface.co.foreign.invalid/model', 'https://hf.co/model']) {
    const calls = [], fx = fixture(t), h = fx.make({ fetch: async (url) => { calls.push(url); return new Response('', { status: 302, headers: { Location: location } }); } });
    await assert.rejects(h.search({ query: 'tiny' }), /unsafe address/); assert.equal(calls.length, 1);
  }
  let n = 0; const fx = fixture(t), h = fx.make({ fetch: async (url) => { n++; if (n === 1) return new Response('', { status: 302, headers: { Location: 'https://cdn.hf.co/model' } }); assert.equal(new URL(url).hostname, 'cdn.hf.co'); return json([]); } });
  await h.search({ query: 'tiny' }); assert.equal(n, 2);
});

test('redirect loops stop after five follows', async (t) => {
  let n = 0; const fx = fixture(t), h = fx.make({ fetch: async () => { n++; return new Response('', { status: 307, headers: { Location: 'https://huggingface.co/again' } }); } });
  await assert.rejects(h.search({ query: 'tiny' }), /too many redirects/); assert.equal(n, 6);
});

test('website failures use plain messages', async (t) => {
  for (const [status, message] of [[401, /account.*website/], [403, /acceptance/], [404, /does not exist/], [429, /wait/]]) {
    const fx = fixture(t), h = fx.make({ fetch: async () => new Response('', { status }) }); await assert.rejects(h.search({ query: 'tiny' }), message);
  }
});

test('JSON answers are bounded even without Content-Length', async (t) => {
  const fx = fixture(t), h = fx.make({ fetch: async () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 21; i++) c.enqueue(Buffer.alloc(1024 * 1024, 32)); c.close(); } })) });
  await assert.rejects(h.search({ query: 'tiny' }), /too much information/);
});

test('stalled response bodies and stalled fetches are retried eight times with short injected waits', async (t) => {
  for (const stuck of ['body', 'fetch']) {
    let n = 0; const s = site({ download: () => { n++; return stuck === 'fetch' ? new Promise(() => {}) : new Response(new ReadableStream({ start() {} })); } });
    const fx = fixture(t), h = fx.make({ fetch: s.fetch, stallMs: 5 }), id = await begin(h);
    const result = await terminal(h, id); assert.equal(result.state, 'failed'); assert.match(result.error, /connection keeps breaking/); assert.equal(n, 8);
  }
});

test('network loss keeps bytes and resumes from disk rather than starting over', async (t) => {
  let n = 0; const s = site({ download: (u, opts) => {
    if (++n === 1) return new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('tiny')); }, pull(c) { c.error(Object.assign(new Error('connection lost'), { code: 'ECONNRESET' })); } }));
    assert.equal(opts.headers.Range, 'bytes=4-'); return new Response(' model', { status: 206, headers: { 'Content-Range': 'bytes 4-9/10' } });
  } });
  const fx = fixture(t), h = fx.make({ fetch: s.fetch }), id = await begin(h); assert.equal((await terminal(h, id)).state, 'done'); assert.equal(n, 2);
});

test('disk space includes the reserve and the remaining bytes', async (t) => {
  const s = site(), fx = fixture(t), h = fx.make({ fetch: s.fetch, freeBytes: async () => 29 });
  await assert.rejects(begin(h, [file()], { keep: 20 }), /not enough free space/); assert.equal(s.downloads().length, 0);
  const id = await h.start({ repo, revision, files: [file()], keep: 19 }); assert.equal((await terminal(h, id)).state, 'done');
});

test('restart resumes waiting and checking entries but leaves paused downloads alone', async (t) => {
  for (const state of ['waiting', 'checking', 'paused']) {
    const fx = fixture(t), id = seed(fx, file(), 'tiny', state), s = site({ download: () => new Response(' model', { status: 206, headers: { 'Content-Range': 'bytes 4-9/10' } }) }), h = fx.make({ fetch: s.fetch });
    await h.resumeAll();
    if (state === 'paused') { await tick(); assert.equal(h.list()[0].state, 'paused'); assert.equal(s.downloads().length, 0); h.resume(id); }
    assert.equal((await terminal(h, id)).state, 'done');
  }
});

test('close keeps active progress for a new Hub and does not fetch again until resumeAll', async (t) => {
  let arrived = false;
  const s = site({ download: () => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('tiny')); arrived = true; } })) });
  const fx = fixture(t), h = fx.make({ fetch: s.fetch }), id = await begin(h); await until(() => arrived && h.list()[0].done === 4); h.close(); if (h._worker) await h._worker;
  const nextSite = site({ download: (u, opts) => { assert.equal(opts.headers.Range, 'bytes=4-'); return new Response(' model', { status: 206, headers: { 'Content-Range': 'bytes 4-9/10' } }); } });
  const next = fx.make({ fetch: nextSite.fetch }); assert.equal(nextSite.calls.length, 0); await next.resumeAll(); assert.equal((await terminal(next, id)).state, 'done');
});

test('pause preserves partial data; cancel stops work and removes only unfinished files', async (t) => {
  const s = site({ download: () => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('tiny')); } })) });
  const fx = fixture(t), h = fx.make({ fetch: s.fetch }), id = await begin(h); await until(() => h.list()[0].done === 4); h.pause(id); await until(() => !h._items[0]._active);
  assert.equal(h.list()[0].state, 'paused'); assert.equal(fs.readFileSync(`${fx.target(file().path)}.part`, 'utf8'), 'tiny');
  const unrelated = fx.target('finished-Q8_0.gguf'); fs.writeFileSync(unrelated, 'keep'); await h.cancel(id);
  assert.equal(h.list().length, 0); assert.equal(fs.existsSync(`${fx.target(file().path)}.part`), false); assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
});

test('cancel during transfer and during a retry delay is immediate', async (t) => {
  for (const retry of [false, true]) {
    const s = site({ download: () => { if (retry) throw new Error('offline'); return new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('tiny')); } })); } });
    const fx = fixture(t), h = fx.make({ fetch: s.fetch, waits: [60000] }), id = await begin(h);
    await until(() => retry ? s.downloads().length === 1 && h.list()[0].state === 'waiting' : h.list()[0].done === 4);
    await h.cancel(id); assert.equal(h.list().length, 0); assert.equal(fs.existsSync(`${fx.target(file().path)}.part`), false);
  }
});

test('existing matching files count as done; different files and orphan parts stay untouched', async (t) => {
  for (const content of ['tiny model', 'wrong data', 'short']) {
    const s = site(), fx = fixture(t); fs.mkdirSync(path.dirname(fx.target(file().path)), { recursive: true }); fs.writeFileSync(fx.target(file().path), content);
    const h = fx.make({ fetch: s.fetch });
    if (content === 'tiny model') { const id = await begin(h); assert.equal((await terminal(h, id)).state, 'done'); }
    else await assert.rejects(begin(h), /different file/);
    assert.equal(fs.readFileSync(fx.target(file().path), 'utf8'), content); assert.equal(s.downloads().length, 0);
  }
  const fx = fixture(t); fs.mkdirSync(path.dirname(fx.target(file().path)), { recursive: true }); fs.writeFileSync(`${fx.target(file().path)}.part`, 'leave');
  const h = fx.make({ fetch: site().fetch }); await assert.rejects(begin(h), /unfinished file/); assert.equal(fs.readFileSync(`${fx.target(file().path)}.part`, 'utf8'), 'leave');
});

test('a link anywhere in the target or state path is refused', async (t) => {
  for (const location of ['folder', 'file', 'part']) {
    const fx = fixture(t), s = site(), h = fx.make({ fetch: s.fetch }), elsewhere = path.join(fx.root, 'elsewhere'); fs.mkdirSync(elsewhere); fs.writeFileSync(path.join(elsewhere, 'keep'), 'safe');
    if (location === 'folder') fs.symlinkSync(elsewhere, path.dirname(fx.target(file().path)));
    else { fs.mkdirSync(path.dirname(fx.target(file().path))); fs.symlinkSync(path.join(elsewhere, 'keep'), fx.target(file().path) + (location === 'part' ? '.part' : '')); }
    await assert.rejects(begin(h), /link.*in the way/); assert.equal(s.downloads().length, 0); assert.equal(fs.readFileSync(path.join(elsewhere, 'keep'), 'utf8'), 'safe');
  }
  const fx = fixture(t), elsewhere = path.join(fx.root, 'elsewhere'); fs.mkdirSync(elsewhere); fs.symlinkSync(elsewhere, fx.stateDir);
  assert.throws(() => fx.make({ fetch: site().fetch }), /link.*in the way/);
});

test('files are transferred one at a time across downloads', async (t) => {
  const a = file('a-Q4_K_M.gguf'), b = file('b-Q8_0.gguf'); let first;
  const s = site({ files: [a, b], download: (u) => u.pathname.endsWith(a.path) ? new Response(new ReadableStream({ start(c) { first = c; c.enqueue(Buffer.from('tiny')); } })) : new Response('tiny model') });
  const fx = fixture(t), h = fx.make({ fetch: s.fetch }), one = await begin(h, [a]), two = await h.start({ repo, revision, files: [b], keep: 0 });
  await until(() => first && h.list()[0].done === 4); assert.equal(s.downloads().length, 1); assert.equal(h.list().find((j) => j.id === two).state, 'waiting');
  first.enqueue(Buffer.from(' model')); first.close(); assert.equal((await terminal(h, one)).state, 'done'); assert.equal((await terminal(h, two)).state, 'done'); assert.equal(s.downloads().length, 2);
});

test('a file appearing during transfer is never overwritten', async (t) => {
  const fx = fixture(t), s = site({ download: () => { fs.writeFileSync(fx.target(file().path), 'keep'); return new Response('tiny model'); } }), h = fx.make({ fetch: s.fetch }), id = await begin(h);
  assert.equal((await terminal(h, id)).state, 'failed'); assert.equal(fs.readFileSync(fx.target(file().path), 'utf8'), 'keep');
});

test('saved progress is throttled and close flushes the latest state', async (t) => {
  let clock = 100; const s = site(), fx = fixture(t), h = fx.make({ fetch: s.fetch, now: () => clock }), id = await begin(h); await terminal(h, id);
  const record = path.join(fx.stateDir, 'downloads.json'); assert.equal(JSON.parse(fs.readFileSync(record)).downloads[0].state, 'waiting');
  clock = 200; h.close(); assert.equal(JSON.parse(fs.readFileSync(record)).downloads[0].state, 'done'); assert.deepEqual(fs.readdirSync(fx.stateDir), ['downloads.json']);
});

test('pause followed immediately by resume safely hands the partial file back to the queue', async (t) => {
  let n = 0;
  const s = site({ download: (u, opts) => {
    if (++n === 1) return new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('tiny')); } }));
    assert.equal(opts.headers.Range, 'bytes=4-'); return new Response(' model', { status: 206, headers: { 'Content-Range': 'bytes 4-9/10' } });
  } });
  const fx = fixture(t), h = fx.make({ fetch: s.fetch }), id = await begin(h); await until(() => h.list()[0].done === 4);
  h.pause(id); h.resume(id); assert.equal((await terminal(h, id)).state, 'done'); assert.equal(n, 2);
});

test('a complete partial file is checked before any further request', async (t) => {
  for (const data of ['tiny model', 'bad! model']) {
    const fx = fixture(t), id = seed(fx, file(), data, 'checking'), s = site(), h = fx.make({ fetch: s.fetch });
    await h.resumeAll(); assert.equal((await terminal(h, id)).state, 'done'); assert.equal(s.downloads().length, data === 'tiny model' ? 0 : 1);
    assert.equal(fs.readFileSync(fx.target(file().path), 'utf8'), 'tiny model');
  }
});

test('cancel keeps completed files of the same download and of a reused download', async (t) => {
  const a = file('a-Q4_K_M.gguf'), b = file('b-Q8_0.gguf');
  const s = site({ files: [a, b], download: (u) => u.pathname.endsWith(b.path) ? new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('tiny')); } })) : new Response('tiny model') });
  const fx = fixture(t), h = fx.make({ fetch: s.fetch }), first = await begin(h, [a]); assert.equal((await terminal(h, first)).state, 'done');
  const second = await h.start({ repo, revision, files: [a, b], keep: 0 }); await until(() => h.list().find((j) => j.id === second)?.done === 14);
  await h.cancel(second); assert.equal(fs.readFileSync(fx.target(a.path), 'utf8'), 'tiny model'); assert.equal(fs.existsSync(`${fx.target(b.path)}.part`), false);
  await h.cancel(first); assert.equal(fs.readFileSync(fx.target(a.path), 'utf8'), 'tiny model');
});

test('records sharing a finished file survive restart', async (t) => {
  const a = file('a-Q4_K_M.gguf'), b = file('b-Q8_0.gguf'), s = site({ files: [a, b] }), fx = fixture(t), h = fx.make({ fetch: s.fetch });
  const one = await begin(h, [a]); assert.equal((await terminal(h, one)).state, 'done');
  const two = await h.start({ repo, revision, files: [a, b], keep: 0 }); assert.equal((await terminal(h, two)).state, 'done'); h.close();
  const next = fx.make({ fetch: async () => assert.fail('Completed files do not need another request.') });
  await next.resumeAll(); assert.equal(next.list().length, 2); assert.ok(next.list().every((j) => j.state === 'done'));
  await next.cancel(one); assert.equal(fs.readFileSync(fx.target(a.path), 'utf8'), 'tiny model');
});

test('space checks reserve unfinished downloads and their larger keep amount', async (t) => {
  const a = file('a-Q4_K_M.gguf'), b = file('b-Q8_0.gguf'), s = site({ files: [a, b], download: () => new Response(new ReadableStream({ start() {} })) });
  const fx = fixture(t), h = fx.make({ fetch: s.fetch, freeBytes: async () => 30, stallMs: 2000 });
  const id = await begin(h, [a], { keep: 20 }); h.pause(id);
  await assert.rejects(h.start({ repo, revision, files: [b], keep: 0 }), /not enough free space/);
  await h.cancel(id);
});

test('unsafe saved paths are rejected without touching anything outside the model folder', async (t) => {
  const fx = fixture(t); seed(fx);
  const record = path.join(fx.stateDir, 'downloads.json'), data = JSON.parse(fs.readFileSync(record)); data.downloads[0].files[0].path = '../escape.gguf'; fs.writeFileSync(record, JSON.stringify(data));
  assert.throws(() => fx.make({ fetch: async () => assert.fail('No request should be made.') }), /record cannot be read/);
  assert.equal(fs.existsSync(path.join(fx.root, 'escape.gguf')), false);
});

test('the module exports only Hub', async () => {
  assert.deepEqual(Object.keys(await import('../src/hub.js')), ['Hub']);
});
