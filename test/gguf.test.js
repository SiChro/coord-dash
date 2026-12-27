// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readGguf, fileReader } from '../src/gguf.js';
import { hardware } from '../src/hardware.js';
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const kv = (k, t, v) => Buffer.concat([str(k), u32(t), v]);
const tensor = (name, elements, type, offset) => Buffer.concat([str(name), u32(1), u64(elements), u32(type), u64(offset)]);
function fixture(version = 3, last = 1) {
  const meta = [kv('general.architecture', 8, str('test')), kv('general.name', 8, str('Example')), ...Object.entries({ block_count: 2, context_length: 8192, embedding_length: 128, 'attention.head_count': 4, 'attention.key_length': 32, 'attention.value_length': 48, expert_count: 8, expert_used_count: 2 }).map(([k, v]) => kv('test.' + k, 4, u32(v))), kv('test.attention.head_count_kv', 9, Buffer.concat([u32(4), u64(2), u32(2), u32(1)])), kv('general.file_type', 4, u32(2)), kv('split.count', 4, u32(1)), kv('tokenizer.chat_template', 8, str('template')), kv('tokenizer.ggml.tokens', 9, Buffer.concat([u32(8), u64(3), str('one'), str('two'), str('three')]))];
  return Buffer.concat([Buffer.from('GGUF'), u32(version), u64(3), u64(meta.length), ...meta, tensor('blk.1.ffn_exps.weight', 32, 2, 64), tensor('blk.0.attn.weight', 16, 0, 0), tensor('output.weight', 16, last, 96)]);
}
const read = (b, chunk = Infinity) => async (start, length) => b.subarray(start, start + Math.min(length, chunk));
test('v2 and v3, partial ranged reads, arrays, expert layers and neighbouring offsets', async () => {
  for (const version of [2, 3]) {
    const h = await readGguf(read(fixture(version), 7));
    assert.deepEqual({ ...h, tensors: undefined }, { version, arch: 'test', name: 'Example', parameters: 64, layers: 2, contextMax: 8192, embedding: 128, heads: 4, headsKv: [2, 1], keyLength: 32, valueLength: 48, experts: 8, expertsUsed: 2, hasTemplate: true, fileType: 2, splitCount: 1, tensors: undefined, vocab: 3 });
    assert.deepEqual(h.tensors, { count: 3, bytes: 128, perLayer: [{ all: 64, experts: 0 }, { all: 32, experts: 32 }], other: 32 });
  }
  assert.equal((await readGguf(read(fixture(3, 999)))).tensors.other, 0);
});
test('every truncated length is a plain error, including short reads', async () => {
  const data = fixture();
  for (let i = 0; i < data.length; i++) await assert.rejects(readGguf(read(data.subarray(0, i))), (e) => e.constructor === Error && /damaged/.test(e.message));
});
test('damaged types, dimensions, offsets, UTF-8, counts and oversized strings stay bounded', async () => {
  const prefix = (n, k = 0, version = 3) => Buffer.concat([Buffer.from('GGUF'), u32(version), u64(n), u64(k)]);
  const cases = [Buffer.from('NOPE'), prefix(0, 0, 1), prefix(100000001), prefix(0, 100000001), prefix(2n ** 63n), Buffer.concat([prefix(0, 1), u64(49 * 1024 ** 2)]), Buffer.concat([prefix(0, 1), str('bad'), u32(99)]), Buffer.concat([prefix(0, 1), str('bad'), u32(9), u32(9), u64(1)]), Buffer.concat([prefix(0, 1), str('bad'), u32(9), u32(0), u64(10000001)]), Buffer.concat([prefix(1), str('x'), u32(5)]), Buffer.concat([prefix(1), tensor('blk.999999.x', 32, 1, 0)]), Buffer.concat([prefix(1), tensor('x', 0, 1, 0)]), Buffer.concat([prefix(2), tensor('x', 32, 1, 0), tensor('y', 32, 1, 0)]), Buffer.concat([prefix(1), str('x'), u32(2), u64(2n ** 40n), u64(2n ** 40n)]), Buffer.concat([prefix(0, 1), u64(1), Buffer.from([255]), u32(0), Buffer.from([1])])];
  for (const b of cases) { let requested = 0; await assert.rejects(readGguf(async (start, length) => { requested += length; assert.ok(length <= 1024 ** 2); return b.subarray(start, start + length); }), Error); assert.ok(requested < 3 * 1024 ** 2); }
  for (const response of [null, 'bad', Buffer.alloc(0)]) await assert.rejects(readGguf(async () => response), Error);
  await assert.rejects(readGguf(async () => { throw new RangeError('read failed'); }), (e) => e.constructor === Error);
});
test('large tokenizer arrays are skipped through bounded, growing windows', async () => {
  const count = 140000, tokens = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(2), kv('tokenizer.ggml.tokens', 9, Buffer.concat([u32(8), u64(count), ...Array.from({ length: count }, () => str('generated'))])), kv('unneeded.array', 9, Buffer.concat([u32(4), u64(300000), Buffer.alloc(1200000)]))]);
  const requests = []; const h = await readGguf(async (start, length) => { requests.push(length); return tokens.subarray(start, start + length); });
  assert.equal(h.vocab, count); assert.ok(requests.length > 4); assert.ok(Math.max(...requests) <= 1024 ** 2); assert.ok(requests[0] < Math.max(...requests));
  const giant = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(1), str('skip'), u32(9), u32(12), u64(7000000)]);
  await assert.rejects(readGguf(read(giant)), Error);
});
test('fileReader closes handles and validates ranges', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gguf-test-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'model.gguf'); await fs.writeFile(file, fixture()); assert.equal((await readGguf(fileReader(file))).name, 'Example');
  await assert.rejects(fileReader(file)(-1, 8), Error); await assert.rejects(fileReader(file)(0, 49 * 1024 ** 2), Error);
});
const fakeOs = { cpus: () => Array.from({ length: 4 }, () => ({ model: 'Example CPU' })), totalmem: () => 16 * 1024 ** 3, freemem: () => 4 * 1024 ** 3 };
test('Linux detects physical cores, available page cache, NVIDIA and AMD without programs', async () => {
  const calls = [];
  const h = await hardware({ platform: 'linux', os: fakeOs, run: async (cmd, args) => { calls.push([cmd, args]); return '0, Example GPU, 8192, 6144\n'; }, readdir: async () => ['card1', 'card1-HDMI-A-1'], readFile: async (file) => file.endsWith('meminfo') ? 'MemTotal: 16777216 kB\nMemFree: 1 kB\nMemAvailable: 12582912 kB\n' : file.endsWith('cpuinfo') ? [0, 1, 2, 3].map((n) => `processor : ${n}\nmodel name : Example CPU\nphysical id : 0\ncore id : ${n % 2}\n`).join('\n') : file.endsWith('_total') ? String(4 * 1024 ** 3) : String(1024 ** 3) });
  assert.deepEqual(h.cpu, { name: 'Example CPU', cores: 2, threads: 4 }); assert.equal(h.ram.free, 12 * 1024 ** 3);
  assert.deepEqual(h.gpus.map((g) => [g.total, g.free]), [[8 * 1024 ** 3, 6 * 1024 ** 3], [4 * 1024 ** 3, 3 * 1024 ** 3]]); assert.equal(calls[0][0], 'nvidia-smi');
});
test('macOS uses sysctl and reclaimable memory; missing system tools never fail', async () => {
  const values = { 'machdep.cpu.brand_string': 'Example CPU', 'hw.physicalcpu': '6', 'hw.logicalcpu': '12', 'hw.memsize': String(32 * 1024 ** 3), 'hw.optional.arm64': '1' };
  const h = await hardware({ platform: 'darwin', os: fakeOs, run: async (cmd, args) => cmd === 'sysctl' ? values[args[1]] : 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100.\nPages inactive: 200.\nPages speculative: 50.\nPages purgeable: 10.' });
  assert.equal(h.unified, true); assert.equal(h.cpu.cores, 6); assert.equal(h.cpu.threads, 12); assert.equal(h.ram.free, 360 * 16384);
  const fail = () => { throw new Error('unavailable'); }; const missing = await hardware({ platform: 'linux', os: { cpus: fail, totalmem: fail, freemem: fail }, run: fail, readFile: fail, readdir: fail });
  assert.deepEqual(missing.gpus, []); assert.equal(missing.cpu.cores, 1); assert.equal(missing.ram.total, 0);
});
