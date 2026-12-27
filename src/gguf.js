// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs/promises';
const LIMIT = 48 * 1024 * 1024;
const bad = () => new Error('This model file is damaged or unsupported.');
export function fileReader(path) {
  return async (start, length) => { if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 0 || length > LIMIT || !Number.isSafeInteger(start + length)) throw bad(); const f = await fs.open(path, 'r'); try { const b = Buffer.alloc(length); const { bytesRead } = await f.read(b, 0, length, start); return b.subarray(0, bytesRead); } finally { await f.close(); } };
}
export async function readGguf(read) {
  let buf = Buffer.alloc(0), pos = 0, base = 0, step = 4096;
  async function need(n) {
    if (!Number.isSafeInteger(n) || n < 0 || base + pos + n > LIMIT) throw bad();
    if (pos + n <= buf.length) return;
    base += pos; buf = buf.subarray(pos); pos = 0;
    while (n > buf.length) { const size = Math.min(LIMIT - base - buf.length, Math.max(n - buf.length, step)); const b = await read(base + buf.length, size); if (!Buffer.isBuffer(b) || !b.length || b.length > size) throw bad(); buf = Buffer.concat([buf, b]); step = Math.min(1024 * 1024, step * 2); }
  }
  async function skip(n) { if (!Number.isSafeInteger(n) || n < 0 || base + pos + n > LIMIT) throw bad(); while (n) { const take = Math.min(n, 65536); await need(take); pos += take; n -= take; } }
  async function num(n, method) { await need(n); const v = buf[method](pos); pos += n; return v; }
  async function u64() { const n = await num(8, 'readBigUInt64LE'); if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw bad(); return Number(n); }
  async function str(keep = true, max = 1024 * 1024) { const n = await u64(); if (!keep) { await skip(n); return n > 0; } if (n > max) throw bad(); await need(n); const v = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(pos, pos + n)); pos += n; return v; }
  const sizes = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];
  async function value(type, keep = true) {
    if (type === 8) return str(keep);
    if (type === 9) { const t = await num(4, 'readUInt32LE'), count = await u64(); if (t === 9 || t > 12 || count > 10000000 || keep === 'count' && t !== 8) throw bad(); if (!keep && sizes[t]) { await skip(count * sizes[t]); return null; } if (keep === 'count') { for (let i = 0; i < count; i++) await value(t, false); return count; } if (keep && count > 65536) throw bad(); const a = keep ? [] : null; for (let i = 0; i < count; i++) { const v = await value(t, keep); if (keep) a.push(v); } return a; }
    const methods = ['readUInt8', 'readInt8', 'readUInt16LE', 'readInt16LE', 'readUInt32LE', 'readInt32LE', 'readFloatLE', 'readUInt8', null, null, 'readBigUInt64LE', 'readBigInt64LE', 'readDoubleLE'];
    if (!sizes[type] || !methods[type]) throw bad(); const v = await num(sizes[type], methods[type]); if (typeof v === 'bigint') { if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) throw bad(); return Number(v); } if (!Number.isFinite(v) || (type === 7 && v > 1)) throw bad(); return type === 7 ? !!v : v;
  }
  try {
    await need(4); if (buf.toString('ascii', 0, 4) !== 'GGUF') throw bad(); pos = 4;
    const version = await num(4, 'readUInt32LE'); if (version !== 2 && version !== 3) throw bad();
    const count = await u64(), kvCount = await u64(); if (count > 100000 || kvCount > 100000) throw bad(); const meta = Object.create(null);
    for (let i = 0; i < kvCount; i++) { const key = await str(true, 4096); if (Object.hasOwn(meta, key)) throw bad(); const type = await num(4, 'readUInt32LE'); if (key === 'tokenizer.chat_template') { if (type !== 8) throw bad(); meta[key] = await str(false); continue; } if (key === 'tokenizer.ggml.tokens' && type !== 9) throw bad(); const keep = key === 'tokenizer.ggml.tokens' ? 'count' : /^(general\.(architecture|name|file_type|alignment)|split\.count)$/.test(key) || /\.(block_count|context_length|embedding_length|head_count|head_count_kv|key_length|value_length|expert_count|expert_used_count)$/.test(key); const v = await value(type, keep); if (keep) meta[key] = v; }
    let parameters = 0; const ts = [];
    const names = new Set();
    for (let i = 0; i < count; i++) { const name = await str(true, 4096); if (names.has(name)) throw bad(); names.add(name); const dims = await num(4, 'readUInt32LE'); if (!dims || dims > 4) throw bad(); let elements = 1; for (let j = 0; j < dims; j++) { const d = await u64(); if (!d || !Number.isSafeInteger(elements *= d)) throw bad(); } const type = await num(4, 'readUInt32LE'), offset = await u64(); parameters += elements; if (!Number.isSafeInteger(parameters)) throw bad(); ts.push({ name, offset, elements, type }); }
    ts.sort((a, b) => a.offset - b.offset);
    const blocks = { 0: [1, 4], 1: [1, 2], 2: [32, 18], 3: [32, 20], 6: [32, 22], 7: [32, 24], 8: [32, 34], 9: [32, 40], 10: [256, 84], 11: [256, 110], 12: [256, 144], 13: [256, 176], 14: [256, 210], 15: [256, 292], 24: [1, 1], 25: [1, 2], 26: [1, 4], 27: [1, 8], 28: [1, 8], 30: [1, 2] };
    const perLayer = []; let other = 0, bytes = 0;
    const alignment = meta['general.alignment'] ?? 32;
    if (!Number.isSafeInteger(alignment) || alignment < 1 || alignment > 65536 || (alignment & (alignment - 1))) throw bad();
    for (let i = 0; i < ts.length; i++) { const t = ts[i], spec = blocks[t.type], computed = spec ? Math.ceil(t.elements / spec[0]) * spec[1] : 0, size = i + 1 < ts.length ? ts[i + 1].offset - t.offset : computed; if (size < computed || !Number.isSafeInteger(t.offset + size) || t.offset % alignment || (spec && t.elements % spec[0]) || (i && t.offset === ts[i - 1].offset)) throw bad(); bytes += size; if (!Number.isSafeInteger(bytes)) throw bad(); const m = /^blk\.(\d+)\./.exec(t.name); if (m) { const n = Number(m[1]); if (n >= 65536) throw bad(); perLayer[n] ||= { all: 0, experts: 0 }; perLayer[n].all += size; if (t.name.includes('_exps')) perLayer[n].experts += size; } else other += size; }
    const arch = meta['general.architecture'] || null, get = (s) => meta[`${arch}.${s}`] ?? null;
    if (arch !== null && (typeof arch !== 'string' || !arch.length) || meta['general.name'] !== undefined && typeof meta['general.name'] !== 'string' || meta['general.file_type'] !== undefined && (!Number.isSafeInteger(meta['general.file_type']) || meta['general.file_type'] < 0)) throw bad();
    for (const suffix of ['block_count', 'context_length', 'embedding_length', 'attention.head_count', 'attention.head_count_kv', 'attention.key_length', 'attention.value_length', 'expert_count', 'expert_used_count']) { const v = get(suffix); if (v !== null && (Array.isArray(v) && !['attention.head_count', 'attention.head_count_kv'].includes(suffix) || !(Array.isArray(v) ? v : [v]).every((n) => Number.isSafeInteger(n) && n >= 0))) throw bad(); }
    if (get('block_count') > 65536 || !Number.isSafeInteger(meta['split.count'] ?? 1) || (meta['split.count'] ?? 1) < 1 || (meta['split.count'] ?? 1) > 1024) throw bad();
    return { version, arch, name: meta['general.name'] ?? null, parameters, layers: get('block_count'), contextMax: get('context_length'), embedding: get('embedding_length'), heads: get('attention.head_count'), headsKv: get('attention.head_count_kv'), keyLength: get('attention.key_length'), valueLength: get('attention.value_length'), experts: get('expert_count'), expertsUsed: get('expert_used_count'), hasTemplate: !!meta['tokenizer.chat_template'], fileType: meta['general.file_type'] ?? null, splitCount: meta['split.count'] ?? 1, tensors: { count, bytes, perLayer: Array.from({ length: perLayer.length }, (_, i) => perLayer[i] || { all: 0, experts: 0 }), other }, vocab: meta['tokenizer.ggml.tokens'] ?? null };
  } catch { throw bad(); }
}
