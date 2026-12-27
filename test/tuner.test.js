// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { estimate, Tuner } from '../src/tuner.js';
const G = 1024 ** 3, M = 1024 ** 2;
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
async function model(file, { weights = 4 * G, experts = 0, layers = 8, max = 32768, arch = 'test', split = 1, embedding = 256, later = false } = {}) {
  const meta = later ? [Buffer.concat([str('split.count'), u32(4), u32(split)])] : [Buffer.concat([str('general.architecture'), u32(8), str(arch)]), ...Object.entries({ block_count: layers, context_length: max, embedding_length: embedding, 'attention.head_count': 4, 'attention.head_count_kv': 2, expert_count: experts ? 8 : 0, expert_used_count: experts ? 2 : 0 }).map(([k, v]) => Buffer.concat([str(`${arch}.${k}`), u32(4), u32(v)])), Buffer.concat([str('split.count'), u32(4), u32(split)])];
  let offset = 0; const ts = [];
  for (let i = 0; i < layers; i++) for (const [kind, size] of [['attn', (weights - experts) / layers], ['ffn_exps', experts / layers]]) if (size) { ts.push(Buffer.concat([str(`blk.${i}.${kind}.weight`), u32(1), u64(size / 2), u32(1), u64(offset)])); offset += size; }
  await fs.writeFile(file, Buffer.concat([Buffer.from('GGUF'), u32(3), u64(ts.length), u64(meta.length), ...meta, ...ts]));
  await fs.truncate(file, weights);
}
const options = ['model', 'host', 'port', 'api-key-file', 'offline', 'no-ui', 'parallel', 'ctx-size', 'flash-attn', 'cache-type-k', 'cache-type-v', 'n-gpu-layers', 'tensor-split', 'ubatch-size', 'batch-size', 'threads', 'threads-batch', 'cpu-moe', 'n-cpu-moe', 'n-cpu-ffn', 'moe-cache-mib', 'moe-cache-cpu-share', 'spec-type', 'spec-draft-n-max', 'spec-draft-model', 'mmproj', 'fit', 'load-mode', 'split-mode', 'spec-default', 'kv-offload', 'no-kv-offload'];
const immediate = () => new Promise((resolve) => setImmediate(resolve));
async function fixture(t, config = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tuner-test-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'model.gguf'); await model(file, config);
  const machine = config.hardware || { platform: 'linux', cpu: { name: 'Example CPU', cores: 4, threads: 8 }, ram: { total: 40 * G, free: 32 * G }, gpus: [{ index: 0, name: 'Example GPU', total: (config.gpuTotal || 16) * G, free: (config.gpuFree || 14) * G }], unified: false };
  let time = 0, active = null, helpCalls = 0, routerReads = 0, sequence = 20000;
  const children = [], commands = [], requests = [], kills = [], events = [], keys = [], unloads = [], waits = [];
  // The fake server runs the same argument-dependent program for every injected spawn.
  function fakeServer(command, argv, spawnOptions) {
    assert.equal(command, path.join(dir, 'llama-server')); assert.equal(spawnOptions.shell, false); assert.equal(spawnOptions.detached, true);
    assert.ok(Object.keys(spawnOptions.env).every((k) => ['PATH', 'HOME', 'LD_LIBRARY_PATH', 'CUDA_VISIBLE_DEVICES'].includes(k)));
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.ended = false;
    child.end = () => { if (!child.ended) { child.ended = true; if (active === child) active = null; child.emit('exit', 0); } };
    child.kill = (sig) => { kills.push(sig); if (!config.stubborn || sig === 'SIGKILL') child.end(); };
    children.push(child);
    if (config.groups) child.pid = 40000 + children.length;
    if (config.spawnError) { child.ended = true; queueMicrotask(() => child.emit('error', new Error('The program could not start.'))); return child; }
    if (argv[0] === '--help') { helpCalls++; queueMicrotask(() => { if (config.helpHang) return; child.stdout.emit('data', (config.options || options).map((k) => `--${k}`).join('\n') + (config.helpTail || '')); child.end(); }); return child; }
    assert.equal(active, null, 'the previous child has exited');
    const args = {}; for (let i = 0; i < argv.length; i++) { assert.ok(argv[i].startsWith('--')); const key = argv[i].slice(2); assert.ok((config.options || options).includes(key)); args[key] = argv[i + 1]?.startsWith('--') || i + 1 === argv.length ? true : argv[++i]; }
    commands.push(args); child.args = args; active = child;
    assert.equal(args.host, '127.0.0.1'); assert.equal(args.parallel, '1'); assert.equal(args.offline, true); assert.equal(args['no-ui'], (config.options || options).includes('no-ui') ? true : undefined);
    const key = syncFs.readFileSync(args['api-key-file'], 'utf8').trim(); keys.push(key);
    assert.equal(syncFs.statSync(args['api-key-file']).mode & 0o777, 0o600); assert.equal(syncFs.statSync(path.dirname(args['api-key-file'])).mode & 0o777, 0o700); assert.ok(!argv.includes(key));
    const weights = config.weights || 4 * G, experts = config.experts || 0, layers = config.layers || 8;
    const ngl = args['n-gpu-layers'] === 'all' || args['n-gpu-layers'] === undefined ? layers : +args['n-gpu-layers'];
    const cpu = args['cpu-moe'] ? layers : +(args['n-cpu-moe'] || 0), ffn = +(args['n-cpu-ffn'] || 0);
    const cache = +args['ctx-size'] * layers * 256 * (args['cache-type-k'] === 'f16' ? 2 : 34 / 32);
    child.used = Math.max(0, weights * ngl / layers - experts * cpu / layers - weights * 0.65 * ffn / layers) + +(args['moe-cache-mib'] || 0) * M + cache + +(args['ubatch-size'] || 512) * 1024;
    const capacity = machine.gpus.reduce((n, g) => n + g.free, 0);
    if (config.crash || (capacity && child.used > capacity - 400 * M)) queueMicrotask(() => { child.stderr.emit('data', config.earlyOom ? 'error: out of memory\n' : 'loading\n'); child.stderr.emit('data', 'x'.repeat(240 * 1024) + (config.earlyOom ? '\nclosing\n' : '\nerror: out of memory\n')); child.end(); });
    return child;
  }
  const response = (data) => ({ ok: true, json: async () => data });
  const fetch = async (input, init = {}) => {
    const url = new URL(input); requests.push([url.pathname + url.search, init]);
    if (url.hostname === 'router.invalid') {
      assert.equal(init.headers.Authorization, 'Bearer router-key');
      if (url.pathname === '/models/unload') { assert.equal(url.search, '?wait=1'); assert.equal(init.method, 'POST'); unloads.push(JSON.parse(init.body).model); return response({ success: true }); }
      if (url.pathname === '/slots') { assert.equal(url.searchParams.get('autoload'), 'false'); const slots = config.routerSlots?.(url.searchParams.get('model')); return slots ? response(slots) : { ok: false, status: 501 }; }
      routerReads++; return response({ data: config.routerModels ? config.routerModels(routerReads, unloads) : [] });
    }
    assert.ok(active && !active.ended); assert.equal(init.headers.Authorization, `Bearer ${keys.at(-1)}`);
    if (url.pathname === '/health') { if (config.hang) throw new Error('not ready'); return response({ status: 'ok' }); }
    assert.equal(url.pathname, '/completion'); assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body); assert.equal(body.cache_prompt, false); assert.equal(body.temperature, 0); assert.equal(body.ignore_eos, true); assert.equal(body.stream, false);
    assert.equal(body.n_predict, body.prompt.length < 100 ? 8 : 160);
    if (body.n_predict === 160) { assert.ok(body.prompt.includes('const item')); config.onMeasure?.(active); time += config.measureMs || 1000; }
    if (init.signal?.aborted) throw new Error('aborted');
    if (config.completionCrash && body.n_predict === 160) { active.stderr.emit('data', 'fatal: failed during measurement'); active.end(); return new Promise(() => {}); }
    if (config.completionHang && body.n_predict === 160) return new Promise(() => {});
    const a = active.args, ub = +(a['ubatch-size'] || 512), fraction = Math.min(1, active.used / weightsForSpeed());
    function weightsForSpeed() { return config.weights || 4 * G; }
    let read = (500 + fraction * 500) * ({ 512: 1, 1024: 1.15, 2048: 1.2 }[ub] || 1), write = (20 + fraction * 80) * ({ 512: 1, 1024: 1.1, 2048: 0.98 }[ub] || 1);
    if (a['cpu-moe']) { read = 350; write = 45 + +(a['moe-cache-mib'] || 0) / 100 + +(a['moe-cache-cpu-share'] || 0) * 25; }
    if (+a.threads === machine.cpu.threads && +a.threads > machine.cpu.cores) { read *= 1.02; write *= 1.06; }
    if (a['cache-type-k'] === 'f16') { read *= 0.98; write *= 0.98; }
    if (a['spec-type'] !== 'none' && a['spec-type']) write *= config.draftGain ?? (+a['spec-draft-n-max'] === 4 ? 1.18 : 1.08);
    write *= 1 - (config.contextLoss ?? 0.18) * Math.max(0, +a['ctx-size'] / 4096 - 1);
    if (config.speed) [read, write] = config.speed(a, read, write, body.n_predict);
    return response({ timings: { prompt_per_second: read, predicted_per_second: Math.max(1, write) } });
  };
  t.mock.method(net, 'createServer', () => { const socket = new EventEmitter(); socket.listen = (_p, _host, fn) => { queueMicrotask(fn); }; socket.address = () => ({ port: sequence++ }); socket.close = (fn) => queueMicrotask(fn); return socket; });
  if (config.groups) t.mock.method(process, 'kill', (pid, sig) => { assert.ok(pid < 0); const child = children.find((c) => c.pid === -pid); assert.ok(child, 'only a group started here can be stopped'); child.kill(sig); return true; });
  const sleep = async (ms, signal) => { waits.push(ms); await immediate(); if (signal?.aborted) throw new Error('stopped'); time += ms; };
  const tuner = new Tuner({ server: path.join(dir, 'llama-server'), presets: path.join(dir, 'presets.ini'), stateDir: dir, spawn: fakeServer, fetch, now: () => time, sleep, detect: async () => ({ ...structuredClone(machine), ram: { ...machine.ram, free: active && config.lowRam ? G : machine.ram.free } }), gpuUse: config.gpuUse || (async () => machine.gpus.map((g) => ({ index: g.index, used: config.lowGpu && active ? g.total - 200 * M : g.total - g.free + (active?.used || 0) * g.free / Math.max(1, machine.gpus.reduce((n, gpu) => n + gpu.free, 0)) }))), router: config.routerModels ? { url: 'http://router.invalid', key: () => 'router-key' } : null });
  const tune = (extra = {}) => tuner.tune({ file, context: 4096, use: 'chat', onEvent: (e) => events.push(e), ...extra });
  t.after(() => { assert.ok(children.every((c) => c.ended), 'every fake child has exited'); assert.equal(active, null); });
  return { dir, file, tuner, tune, machine, children, commands, requests, kills, events, keys, unloads, waits, helpCalls: () => helpCalls, time: () => time };
}
test('estimate accounts for margins, head arrays, explicit lengths and unified memory', () => {
  const header = { layers: 2, embedding: 128, heads: 4, headsKv: 2, tensors: { perLayer: [{ experts: 10 }] } }, hardware = { ram: { free: 8 * G }, gpus: [{ free: 6 * G }] };
  const e = estimate({ header, bytes: 3 * G, hardware, context: 1024 }); assert.equal(e.fits, 'gpu'); assert.equal(e.experts, 10); assert.equal(e.cache, 278528);
  assert.equal(estimate({ header, bytes: 20 * G, hardware, context: 1024 }).fits, 'no');
  assert.equal(estimate({ header, bytes: 8 * G, hardware, context: 1024 }).fits, 'gpu+ram');
  assert.equal(estimate({ header, bytes: 2 * G, hardware: { ram: hardware.ram, gpus: [] }, context: 1024 }).fits, 'ram');
  assert.equal(estimate({ header, bytes: 6 * G, hardware: { ...hardware, unified: true }, context: 1024 }).fits, 'no');
  assert.equal(estimate({ header: { ...header, headsKv: [2, 1], keyLength: 16, valueLength: 32 }, bytes: 1, hardware, context: 1024 }).cache, 156672);
  assert.equal(estimate({ header: { layers: 4 }, bytes: 1, hardware, context: 1024 }).cache, null);
});
test('dense model that fits searches batches, measures repeat finalists and keeps the best score', async (t) => {
  const f = await fixture(t); const r = await f.tune();
  assert.equal(r.ok, true); assert.equal(r.context, 4096); assert.equal(r.args['ubatch-size'], 1024); assert.equal(r.args['cache-type-k'], 'q8_0');
  assert.ok([512, 1024, 2048].every((n) => r.trials.some((x) => x.args['ubatch-size'] === n)));
  assert.ok(r.trials.some((x) => x.args['cache-type-k'] === 'f16')); assert.ok(r.trials.length <= 16); assert.equal(f.helpCalls(), 1);
  assert.equal(new Set(f.keys).size, f.keys.length); assert.ok(r.speed.read > 0 && r.speed.write > 0);
  assert.ok(r.trials.every((x) => x.gpu.length === 1 && x.ram > 0 && x.seconds > 0));
  assert.ok(f.events.some((e) => e.result && /reads.*writes/.test(e.text))); assert.ok(Object.keys(r.args).every((k) => !['model', 'api-key-file', 'host', 'port', 'mmproj', 'spec-draft-model'].includes(k)));
  assert.ok((await fs.readdir(f.dir)).every((n) => !n.startsWith('coord-tune-')));
  await f.tune(); assert.equal(f.helpCalls(), 1);
});
test('dense model too large for graphics memory searches computed layers and CPU threads', async (t) => {
  const f = await fixture(t, { weights: 8 * G, gpuTotal: 6, gpuFree: 5 }); const r = await f.tune();
  assert.equal(r.ok, true); assert.ok(r.trials.some((x) => Number.isInteger(x.args['n-gpu-layers']) && x.args['n-gpu-layers'] > 0));
  assert.ok(r.trials.some((x) => x.args['n-cpu-ffn'] > 0)); assert.ok(r.trials.some((x) => x.args.threads === 8)); assert.ok(r.trials.some((x) => !x.ok && /memory/.test(x.why)));
  assert.ok(r.trials.length <= 16);
});
test('MoE compares expert placement, two cache sizes, CPU shares and threads', async (t) => {
  const f = await fixture(t, { weights: 12 * G, experts: 10 * G, gpuTotal: 8, gpuFree: 7 }); const r = await f.tune();
  assert.equal(r.ok, true); assert.ok(r.trials.some((x) => x.args['n-cpu-moe'] > 0));
  const caches = r.trials.filter((x) => x.args['cpu-moe']); assert.equal(new Set(caches.map((x) => x.args['moe-cache-mib'])).size, 2);
  assert.deepEqual([...new Set(caches.map((x) => x.args['moe-cache-cpu-share']))].sort(), [0, 0.5]); assert.equal(r.args['cpu-moe'], true); assert.equal(r.args['moe-cache-cpu-share'], 0.5);
  assert.ok(r.trials.some((x) => x.args.threads === 8)); assert.ok(r.trials.length <= 16);
});
test('drafting is tried with two and four tokens and kept only after a five percent gain', async (t) => {
  const f = await fixture(t); const draft = path.join(f.dir, 'draft.gguf'); await model(draft, { weights: M });
  const r = await f.tune({ draft }); assert.equal(r.ok, true); assert.equal(r.args['spec-type'], 'draft-simple'); assert.equal(r.args['spec-draft-n-max'], 4);
  assert.ok(f.commands.some((a) => a['spec-draft-model'] === draft)); assert.ok(r.trials.some((x) => x.args['spec-draft-n-max'] === 2));
});
test('slow drafts are discarded and MTP draft metadata selects draft-mtp', async (t) => {
  const f = await fixture(t, { draftGain: 1.03 }); const draft = path.join(f.dir, 'draft.gguf'); await model(draft, { weights: M, arch: 'test-mtp' });
  const r = await f.tune({ draft }); assert.equal(r.args['spec-type'], 'none'); assert.ok(r.trials.some((x) => x.args['spec-type'] === 'draft-mtp' && /five percent/.test(x.why)));
});
test('a larger context is proposed when writing loses less than eight percent', async (t) => {
  const f = await fixture(t, { contextLoss: 0.025 }); const r = await f.tune(); assert.equal(r.context, 8192); assert.ok(r.notes.some((n) => /eight percent/.test(n)));
});
test('tries one-and-a-half context when twice the context loses too much speed', async (t) => {
  const f = await fixture(t, { contextLoss: 0.12 }); const r = await f.tune(); assert.equal(r.context, 6144);
});
test('context rounds up and respects the model limit', async (t) => {
  const f = await fixture(t, { max: 8192 }); const r = await f.tune({ context: 9000 }); assert.equal(r.context, 8192); assert.ok(r.notes.some((n) => /model limit/.test(n)));
  const second = await f.tune({ context: 4100 }); assert.ok(second.trials.every((x) => x.args['ctx-size'] % 1024 === 0)); assert.equal(second.trials[0].args['ctx-size'], 5120);
});
test('a model that cannot fit never starts a program', async (t) => {
  const f = await fixture(t, { weights: 64 * G }); const r = await f.tune(); assert.equal(r.ok, false); assert.equal(f.children.length, 0); assert.match(r.notes.join(' '), /does not appear to fit/);
});
test('abort during measurement leaves no child or private folder, and releases the lock', async (t) => {
  const controller = new AbortController(); const f = await fixture(t, { onMeasure: () => controller.abort() });
  const r = await f.tune({ signal: controller.signal }); assert.equal(r.ok, false); assert.match(r.notes.join(' '), /stopped/); assert.ok(f.kills.includes('SIGTERM'));
  assert.ok(f.children.every((c) => c.ended)); assert.equal(f.tuner.running, false); assert.ok((await fs.readdir(f.dir)).every((n) => !n.startsWith('coord-tune-')));
});
test('a concurrent tune is rejected; a pre-aborted tune starts nothing', async (t) => {
  const f = await fixture(t); const promise = f.tune(); await assert.rejects(f.tune(), /already running/); await promise;
  const count = f.children.length, controller = new AbortController(); controller.abort(); const r = await f.tune({ signal: controller.signal }); assert.equal(r.ok, false); assert.equal(f.children.length, count);
});
test('a startup crash reports the bounded useful out-of-memory line', async (t) => {
  const f = await fixture(t, { crash: true }); const r = await f.tune(); assert.equal(r.ok, false); assert.ok(r.trials.length > 0); assert.ok(r.trials.every((x) => /not enough memory/.test(x.why))); assert.ok(r.trials.every((x) => x.why.length < 400));
});
test('a hanging start times out with injected waits and stops each child', async (t) => {
  const f = await fixture(t, { hang: true }); const r = await f.tune({ minutes: 6 }); assert.equal(r.ok, false); assert.ok(f.time() >= 300000); assert.ok(f.kills.includes('SIGTERM')); assert.ok(r.trials.every((x) => /time/.test(x.why)));
});
test('an uncooperative child gets SIGKILL after fifteen seconds', async (t) => {
  const f = await fixture(t, { stubborn: true }); const r = await f.tune({ minutes: 2 }); assert.equal(r.ok, true); assert.ok(f.waits.includes(15000)); assert.ok(f.kills.includes('SIGKILL'));
});
test('completion crash is caught without leaving a pending request or child', async (t) => {
  const f = await fixture(t, { completionCrash: true }); const r = await f.tune(); assert.equal(r.ok, false); assert.ok(r.trials.some((x) => /failed during measurement/.test(x.why)));
});
test('memory headroom is checked while loaded', async (t) => {
  const f = await fixture(t, { lowRam: true }); const r = await f.tune(); assert.equal(r.ok, false); assert.ok(r.trials.some((x) => /main memory free/.test(x.why)));
});
test('graphics headroom below 400 MiB is refused', async (t) => {
  const f = await fixture(t, { lowGpu: true }); const r = await f.tune(); assert.equal(r.ok, false); assert.ok(r.trials.some((x) => /graphics memory free/.test(x.why)));
});
test('router unloads an idle model and waits for confirmation before spawning', async (t) => {
  const f = await fixture(t, { routerModels: (_n, unloads) => unloads.length ? [] : [{ id: 'existing', status: { value: 'loaded', serving: false } }] });
  const r = await f.tune(); assert.equal(r.ok, true); assert.deepEqual(f.unloads, ['existing']); assert.ok(f.requests.some(([url]) => url === '/models/unload?wait=1'));
});
test('router serving a request is given five minutes and is never unloaded', async (t) => {
  const f = await fixture(t, { routerModels: () => [{ id: 'existing', status: { value: 'loaded', serving: true } }] }); const r = await f.tune();
  assert.equal(r.ok, false); assert.equal(f.children.length, 0); assert.deepEqual(f.unloads, []); assert.ok(f.time() >= 300000); assert.match(r.notes.join(' '), /still serving/); assert.ok(f.events.some((e) => e.kind === 'wait'));
});
test('router that finishes serving becomes eligible for unloading', async (t) => {
  const f = await fixture(t, { routerModels: (n, unloaded) => unloaded.length ? [] : [{ id: 'existing', status: { value: n < 3 ? 'serving' : 'loaded', serving: n < 3 } }] }); const r = await f.tune(); assert.equal(r.ok, true); assert.deepEqual(f.unloads, ['existing']);
});
test('unsupported options are omitted and help is parsed once', async (t) => {
  const omitted = ['no-ui', 'cache-type-v', 'spec-type', 'n-cpu-ffn']; const f = await fixture(t, { options: options.filter((k) => !omitted.includes(k)) }); const r = await f.tune();
  assert.equal(r.ok, true); assert.ok(r.trials.every((x) => omitted.every((k) => !(k in x.args)))); assert.equal(f.helpCalls(), 1); assert.ok(r.notes.some((n) => /cache-type-v/.test(n)));
});
test('missing private-server options prevent all model starts', async (t) => {
  const f = await fixture(t, { options: options.filter((k) => k !== 'api-key-file') }); const r = await f.tune(); assert.equal(r.ok, false); assert.equal(f.commands.length, 0); assert.match(r.notes.join(' '), /private measurement/);
});
test('several GPUs get a split proportional to memory, without double-counting unified RAM', async (t) => {
  const hardware = { platform: 'linux', cpu: { cores: 4, threads: 8 }, ram: { total: 32 * G, free: 24 * G }, gpus: [{ index: 0, total: 8 * G, free: 7 * G }, { index: 1, total: 4 * G, free: 3 * G }] };
  const f = await fixture(t, { hardware }); const r = await f.tune(); assert.equal(r.ok, true); const [a, b] = r.args['tensor-split'].split(',').map(Number); assert.equal(a / b, 7 / 3); assert.ok(r.trials.every((x) => x.gpu.length === 2));
});
test('all parts of a split model contribute to the fit check', async (t) => {
  const f = await fixture(t); const first = path.join(f.dir, 'parts-00001-of-00002.gguf'), second = path.join(f.dir, 'parts-00002-of-00002.gguf'); await model(first, { weights: 32 * G, split: 2 }); await model(second, { weights: 32 * G, split: 2 });
  const r = await f.tune({ file: first }); assert.equal(r.ok, false); assert.equal(f.children.length, 0); assert.match(r.notes.join(' '), /does not appear to fit/);
});
test('preset writing preserves every unrelated byte, mode, collisions and replacement', async (t) => {
  const f = await fixture(t); const ini = f.tuner.presets, original = Buffer.concat([Buffer.from('; untouched\r\n'), Buffer.from([255]), Buffer.from('\r\n[*]\r\ncpu-moe = true\r\nn-cpu-moe = 7\r\nmoe-cache-mib = 1024\r\nreasoning = yes\r\n[existing]\r\nmodel = elsewhere\r\n')]);
  await fs.writeFile(ini, original, { mode: 0o640 }); await assert.rejects(f.tuner.preset({ name: 'existing', file: f.file, args: {} }), /already in use/);
  const saved = await f.tuner.preset({ name: 'model-a', file: f.file, args: { 'ctx-size': 4096 } }); let data = await fs.readFile(ini);
  assert.ok(data.subarray(0, original.length).equals(original)); assert.ok((await fs.readFile(saved.backup)).equals(original)); assert.equal((await fs.stat(ini)).mode & 0o777, 0o640);
  assert.match(data.toString(), /cpu-moe = false/); assert.match(data.toString(), /n-cpu-moe = 0/); assert.match(data.toString(), /moe-cache-mib = 0/); assert.equal((data.toString().match(/reasoning/g) || []).length, 1);
  assert.deepEqual(f.tuner.sections().find((s) => s.name === 'model-a'), { name: 'model-a', model: f.file, own: true });
  await f.tuner.preset({ name: 'model-a', file: f.file, args: { 'ctx-size': 8192 } }); data = await fs.readFile(ini); assert.equal((data.toString().match(/\[model-a\]/g) || []).length, 1); assert.ok(data.subarray(0, original.length).equals(original));
  await assert.rejects(f.tuner.remove('existing'), /Only presets/); await f.tuner.remove('model-a'); assert.ok((await fs.readFile(ini)).equals(original));
});
test('global aliases cannot change the measured settings', async (t) => {
  const f = await fixture(t); await fs.writeFile(f.tuner.presets, '[*]\nc = 9000\nngl = 0\nLLAMA_ARG_UBATCH = 42\nno-kv-offload = true\nreasoning = yes\n');
  await f.tuner.preset({ name: 'model-a', file: f.file, args: { 'ctx-size': 4096, 'n-gpu-layers': 'all', 'kv-offload': true } }); const text = await fs.readFile(f.tuner.presets, 'utf8');
  assert.match(text, /c = 4096/); assert.match(text, /ngl = all/); assert.match(text, /LLAMA_ARG_UBATCH = 512/); assert.match(text, /no-kv-offload = false/);
});
test('preset reload failure restores the exact backup and reloads again', async (t) => {
  const f = await fixture(t); const original = '; keep\n[*]\nreasoning = yes\n'; await fs.writeFile(f.tuner.presets, original); let calls = 0;
  f.tuner.router = { url: 'http://router.invalid', key: () => 'router-key' }; f.tuner.runner.fetch = async (url, init) => { assert.equal(new URL(url).pathname + new URL(url).search, '/models?reload=1'); assert.equal(init.headers.Authorization, 'Bearer router-key'); calls++; return { ok: true, json: async () => ({ data: [] }) }; };
  await assert.rejects(f.tuner.preset({ name: 'model-a', file: f.file, args: {} }), /restored/); assert.equal(await fs.readFile(f.tuner.presets, 'utf8'), original); assert.equal(calls, 2);
});
test('successful preset reload lists the name and keeps only five backups', async (t) => {
  const f = await fixture(t); await fs.writeFile(f.tuner.presets, '[*]\n'); f.tuner.router = { url: 'http://router.invalid', key: () => 'router-key' };
  f.tuner.runner.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'model-a' }] }) });
  for (let i = 0; i < 7; i++) await f.tuner.preset({ name: 'model-a', file: f.file, args: { 'ctx-size': 4096 + i * 1024 } });
  assert.equal((await fs.readdir(f.dir)).filter((n) => n.includes('.before-coord-dash-')).length, 5); assert.equal(f.tuner.sections().length, 1);
});
test('preset validation prevents names, paths and argument injection', async (t) => {
  const f = await fixture(t); await fs.writeFile(f.tuner.presets, '[*]\n');
  for (const name of ['x', '../x', 'bad\nname', 'UPPER', 'x'.repeat(82)]) await assert.rejects(f.tuner.preset({ name, file: f.file, args: {} }), /valid preset/);
  for (const file of [undefined, '', 'relative.gguf', f.dir, f.file + '\n', path.join(f.dir, 'missing')]) await assert.rejects(f.tuner.preset({ name: 'model-a', file, args: {} }), /regular file/);
  for (const args of [{ model: f.file }, { 'ctx-size': '42\nmodel = bad' }, { 'tensor-split': '/bad' }, { 'cache-type-k': 'unknown' }, { 'ctx-size': Infinity }, { 'ctx-size': -1 }]) await assert.rejects(f.tuner.preset({ name: 'model-a', file: f.file, args }), /cannot be saved/);
});
test('turn scoring changes with coding, chat and long reading', async (t) => {
  const f = await fixture(t, { max: 4096, speed: (a) => a['cache-type-k'] === 'f16' ? [100, 10] : +a['ubatch-size'] === 1024 ? [2000, 60] : +a['ubatch-size'] === 512 ? [500, 100] : [100, 50] });
  assert.equal((await f.tune({ use: 'coding' })).args['ubatch-size'], 1024);
  assert.equal((await f.tune({ use: 'chat' })).args['ubatch-size'], 512);
  assert.equal((await f.tune({ use: 'long' })).args['ubatch-size'], 1024);
});
test('within three percent the setting with more memory free wins', async (t) => {
  const f = await fixture(t, { max: 4096, speed: (a) => [1000, a['cache-type-k'] === 'f16' ? 70 : +a['ubatch-size'] === 1024 ? 102 : 100] });
  const r = await f.tune(); assert.equal(r.args['ubatch-size'], 512); assert.equal(r.args['cache-type-k'], 'q8_0');
});
test('final speed is the median of three runs and trial records retain their own speeds', async (t) => {
  let samples = 0;
  const f = await fixture(t, { max: 4096, speed: (a, _r, _w, predict) => { if (a['cache-type-k'] === 'f16') return [1000, 70]; if (+a['ubatch-size'] !== 1024) return [1000, 90]; return [1000, predict === 160 ? [120, 90, 110][samples++] : 120]; } });
  const r = await f.tune(); assert.equal(r.speed.write, 110); assert.deepEqual(r.trials.filter((x) => x.args['cache-type-k'] === 'q8_0' && x.args['ubatch-size'] === 1024).map((x) => x.write), [120, 90, 110]);
});
test('time limit stops the search and keeps the safe measurements already finished', async (t) => {
  const f = await fixture(t, { measureMs: 20000 }); const r = await f.tune({ minutes: 1 }); assert.equal(r.ok, true); assert.ok(r.notes.some((n) => /time limit/.test(n))); assert.ok(r.trials.length <= 3); assert.ok(f.children.every((c) => c.ended));
});
test('a hanging help command and a spawn error both leave no child', async (t) => {
  const hanging = await fixture(t, { helpHang: true }); const r = await hanging.tune(); assert.equal(r.ok, false); assert.equal(hanging.commands.length, 0); assert.match(r.notes.join(' '), /provide its options/);
  const failed = await fixture(t, { spawnError: true }); const s = await failed.tune(); assert.equal(s.ok, false); assert.equal(failed.commands.length, 0);
});
test('process group signals only target children started by this tuner', async (t) => {
  const f = await fixture(t, { groups: true, stubborn: true }); const r = await f.tune(); assert.equal(r.ok, true); assert.ok(f.kills.includes('SIGTERM')); assert.ok(f.kills.includes('SIGKILL'));
});
test('help descriptions do not accidentally enable an unsupported option', async (t) => {
  const f = await fixture(t, { options: options.filter((k) => k !== 'cache-type-v'), helpTail: '\nThis release does not support --cache-type-v.\n' }); const r = await f.tune(); assert.equal(r.ok, true); assert.ok(r.trials.every((x) => !('cache-type-v' in x.args)));
});
test('failed option validation is never cached as a successful help result', async (t) => {
  const f = await fixture(t, { options: options.filter((k) => k !== 'api-key-file') }); await f.tune(); const r = await f.tune(); assert.equal(r.ok, false); assert.equal(f.commands.length, 0); assert.equal(f.helpCalls(), 2);
});
test('a loaded state with no activity information never permits an unload', async (t) => {
  const f = await fixture(t, { routerModels: () => [{ id: 'existing', status: { value: 'loaded' } }] }); const r = await f.tune(); assert.equal(r.ok, false); assert.deepEqual(f.unloads, []); assert.equal(f.children.length, 0); assert.match(r.notes.join(' '), /not confirmed/);
});
test('MoE, drafts, context extensions and repeats together stay within sixteen trials', async (t) => {
  const f = await fixture(t, { weights: 12 * G, experts: 10 * G, gpuTotal: 8, gpuFree: 7, contextLoss: 0.12 }); const draft = path.join(f.dir, 'draft.gguf'); await model(draft, { weights: M });
  const r = await f.tune({ draft }); assert.equal(r.ok, true); assert.ok(r.trials.length <= 16); assert.equal(r.context, 6144); assert.equal(r.args['spec-type'], 'draft-simple');
});
test('MoE caching is still compared when partial expert placement is unavailable', async (t) => {
  const f = await fixture(t, { weights: 12 * G, experts: 10 * G, gpuTotal: 8, gpuFree: 7, options: options.filter((k) => k !== 'n-cpu-moe') }); const r = await f.tune(); assert.equal(r.ok, true); assert.ok(r.trials.some((x) => x.args['moe-cache-mib'] > 0)); assert.ok(r.trials.every((x) => !('n-cpu-moe' in x.args)));
});
test('unknown attention memory is reported and real trial headroom is still checked', async (t) => {
  const f = await fixture(t, { embedding: 0 }); const r = await f.tune(); assert.equal(r.ok, true); assert.ok(r.notes.some((n) => /attention memory/.test(n))); assert.ok(r.trials.every((x) => x.ram > 0));
});
test('the model context limit takes precedence when it is not a multiple of 1024', async (t) => {
  const f = await fixture(t, { max: 6000 }); const r = await f.tune({ context: 5500 }); assert.equal(r.ok, true); assert.equal(r.context, 6000);
});
test('RAM-only computers and Apple unified memory can both be measured', async (t) => {
  const hardware = { platform: 'linux', cpu: { cores: 4, threads: 8 }, ram: { total: 40 * G, free: 32 * G }, gpus: [], unified: false };
  const f = await fixture(t, { hardware }); const r = await f.tune(); assert.equal(r.ok, true); assert.equal(r.args['n-gpu-layers'], 0); assert.ok(r.trials.every((x) => x.gpu.length === 0));
  const apple = await fixture(t, { hardware: { ...hardware, platform: 'darwin', unified: true } }); const a = await apple.tune(); assert.equal(a.ok, true); assert.equal(a.args['n-gpu-layers'], 'all');
});
test('a vision file is passed separately and never appears in measured args', async (t) => {
  const f = await fixture(t); const vision = path.join(f.dir, 'vision.gguf'); await fs.writeFile(vision, 'projector'); const r = await f.tune({ vision }); assert.equal(r.ok, true); assert.ok(f.commands.every((a) => a.mmproj === vision)); assert.ok(!('mmproj' in r.args));
  await fs.writeFile(f.tuner.presets, '[*]\nmm = previous\nmd = previous\n'); await f.tuner.preset({ name: 'model-a', file: f.file, vision, args: r.args }); const text = await fs.readFile(f.tuner.presets, 'utf8'); assert.ok(text.includes(`mmproj = ${vision}`)); assert.ok(text.includes(`mm = ${vision}`)); assert.match(text, /md = \n/);
});
test('unrelated comments and following sections survive replacing and removing an owned section', async (t) => {
  const f = await fixture(t); const prefix = Buffer.from('\uFEFF[*]\r\ncpu-moe = true\r\n'), suffix = Buffer.from('\r\n; next model comment\r\n[ other ]\r\nmodel = elsewhere\r\n'); await fs.writeFile(f.tuner.presets, prefix);
  await f.tuner.preset({ name: 'model-a', file: f.file, args: { 'ctx-size': 4096 } }); await fs.appendFile(f.tuner.presets, suffix);
  await f.tuner.preset({ name: 'model-a', file: f.file, args: { 'ctx-size': 8192 } }); const data = await fs.readFile(f.tuner.presets); assert.ok(data.subarray(-suffix.length).equals(suffix)); assert.ok(data.subarray(0, prefix.length).equals(prefix)); assert.match(data.toString(), /cpu-moe = false/);
  await assert.rejects(f.tuner.preset({ name: 'other', file: f.file, args: {} }), /already in use/); await f.tuner.remove('model-a'); assert.ok((await fs.readFile(f.tuner.presets)).equals(Buffer.concat([prefix, suffix])));
});
test('shared settings which cannot be reset safely never produce a misleading preset', async (t) => {
  const f = await fixture(t); const original = '[*]\ndevice = Example0\n'; await fs.writeFile(f.tuner.presets, original); await assert.rejects(f.tuner.preset({ name: 'model-a', file: f.file, args: {} }), /cannot be reset/); assert.equal(await fs.readFile(f.tuner.presets, 'utf8'), original);
});
test('router activity that starts during a measurement invalidates the trial', async (t) => {
  let busy = false; const f = await fixture(t, { onMeasure: () => { busy = true; }, routerModels: () => busy ? [{ id: 'existing', status: { value: 'serving' } }] : [] }); const r = await f.tune(); assert.equal(r.ok, false); assert.ok(r.trials.some((x) => /loaded during/.test(x.why))); assert.deepEqual(f.unloads, []);
});
test('a pending completion is cancelled on abort', async (t) => {
  const controller = new AbortController(); const f = await fixture(t, { completionHang: true, onMeasure: () => setImmediate(() => controller.abort()) }); const r = await f.tune({ signal: controller.signal }); assert.equal(r.ok, false); assert.ok(f.kills.includes('SIGTERM')); assert.match(r.notes.join(' '), /stopped/);
});
test('out-of-memory detection survives output which scrolls beyond the log limit', async (t) => {
  const f = await fixture(t, { crash: true, earlyOom: true }); const r = await f.tune(); assert.equal(r.ok, false); assert.ok(r.trials.every((x) => /not enough memory/.test(x.why)));
});
test('aborting a hanging memory probe still stops the owned server', async (t) => {
  const controller = new AbortController(); const f = await fixture(t, { gpuUse: () => { setImmediate(() => controller.abort()); return new Promise(() => {}); } }); const r = await f.tune({ signal: controller.signal }); assert.equal(r.ok, false); assert.ok(f.kills.includes('SIGTERM')); assert.ok(f.children.every((c) => c.ended));
});
test('a completion which never answers times out and releases its process', async (t) => {
  const f = await fixture(t, { completionHang: true }); const r = await f.tune({ minutes: 0.0002 }); assert.equal(r.ok, false); assert.ok(r.trials.some((x) => /too long/.test(x.why))); assert.ok(f.children.every((c) => c.ended));
});
test('a GPU without the one GiB reserve starts with all layers in main memory', async (t) => {
  const hardware = { platform: 'linux', cpu: { cores: 4, threads: 8 }, ram: { total: 40 * G, free: 32 * G }, gpus: [{ index: 0, total: G, free: 600 * M }], unified: false };
  const f = await fixture(t, { hardware }); const r = await f.tune(); assert.equal(r.ok, true); assert.equal(r.args['n-gpu-layers'], 0); assert.ok(r.trials.every((x) => x.args['n-gpu-layers'] === 0));
});
test('later parts of a split model need no description of their own, as in real files', async (t) => {
  const f = await fixture(t); const first = path.join(f.dir, 'real-00001-of-00002.gguf'), second = path.join(f.dir, 'real-00002-of-00002.gguf'); await model(first, { split: 2 }); await model(second, { split: 2, later: true });
  const r = await f.tune({ file: first }); assert.equal(r.ok, true, r.notes.join(' '));
});
test('two changes of the list at the same time are both kept', async (t) => {
  const f = await fixture(t); await fs.writeFile(f.tuner.presets, '; mine\n[*]\n');
  const other = new f.tuner.constructor({ server: f.tuner.server, presets: f.tuner.presets, stateDir: f.dir });
  other.runner.help = f.tuner.runner.help.bind(f.tuner.runner);
  await Promise.all([f.tuner.preset({ name: 'model-a', file: f.file, args: { 'ctx-size': 4096 } }), other.preset({ name: 'model-b', file: f.file, args: { 'ctx-size': 8192 } })]);
  assert.deepEqual(f.tuner.sections().map((s) => s.name), ['model-a', 'model-b']);
  await Promise.all([f.tuner.remove('model-a'), other.remove('model-b')]);
  assert.equal(await fs.readFile(f.tuner.presets, 'utf8'), '; mine\n[*]\n');
});
test('taking a preset out tells the router too', async (t) => {
  const f = await fixture(t); await fs.writeFile(f.tuner.presets, '[*]\n'); let calls = 0;
  await f.tuner.preset({ name: 'model-a', file: f.file, args: { 'ctx-size': 4096 } });
  f.tuner.router = { url: 'http://router.invalid', key: () => 'k' }; f.tuner.runner.fetch = async (url) => { assert.equal(new URL(url).search, '?reload=1'); calls++; return { ok: true, json: async () => ({ data: [] }) }; };
  await f.tuner.remove('model-a'); assert.equal(calls, 1); assert.deepEqual(f.tuner.sections().filter((x) => x.name === 'model-a'), []);
});
test('a loaded model is asked whether it answers somebody, and only unloaded if not', async (t) => {
  let asked = 0;
  const f = await fixture(t, { routerModels: (_n, unloads) => unloads.length ? [] : [{ id: 'a b', status: { value: 'loaded' } }], routerSlots: (id) => { assert.equal(id, 'a b'); asked++; return [{ is_processing: false }, { is_processing: asked < 3 }]; } });
  const r = await f.tune(); assert.equal(r.ok, true, r.notes.join(' ')); assert.equal(asked, 3); assert.deepEqual(f.unloads, ['a b']);
  const g = await fixture(t, { routerModels: () => [{ id: 'x', status: { value: 'loaded' } }] }); const q = await g.tune();
  assert.equal(q.ok, false); assert.deepEqual(g.unloads, []); assert.match(q.notes.join(' '), /not confirmed/); assert.ok(g.time() > 300000, 'long enough for a server that sleeps after five minutes');
});
