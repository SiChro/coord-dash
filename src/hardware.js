// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs/promises';
import nodeOs from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile), MB = 1024 * 1024;
export async function hardware({ run = async (cmd, args) => (await exec(cmd, args, { timeout: 5000 })).stdout, platform = process.platform, os = nodeOs, readFile = fs.readFile, readdir = fs.readdir } = {}) {
  const safe = async (fn, fallback = '') => { try { return await fn(); } catch { return fallback; } };
  const output = async (cmd, args) => { const r = await safe(() => run(cmd, args)); return String(r?.stdout ?? r); };
  const cpus = await safe(() => os.cpus(), []), result = { platform, cpu: { name: cpus[0]?.model || 'Unknown', cores: cpus.length || 1, threads: cpus.length || 1 }, ram: { total: await safe(() => os.totalmem(), 0), free: await safe(() => os.freemem(), 0) }, gpus: [], unified: false };
  try { if (platform === 'linux') {
    const mem = await safe(() => readFile('/proc/meminfo', 'utf8')); const val = (s) => Number(new RegExp(`^${s}:\\s*(\\d+)`, 'm').exec(mem)?.[1] || 0) * 1024;
    result.ram.total = val('MemTotal') || result.ram.total;
    if (/^MemAvailable:/m.test(mem)) result.ram.free = val('MemAvailable');
    else if (/^MemFree:/m.test(mem)) result.ram.free = Math.max(0, val('MemFree') + val('Buffers') + val('Cached') + val('SReclaimable') - val('Shmem'));
    const cpu = await safe(() => readFile('/proc/cpuinfo', 'utf8')); const blocks = String(cpu).trim().split(/\n\s*\n/); const pairs = new Set();
    for (const b of blocks) { const p = /^physical id\s*:\s*(.+)$/m.exec(b)?.[1], c = /^core id\s*:\s*(.+)$/m.exec(b)?.[1]; if (p !== undefined && c !== undefined) pairs.add(`${p}:${c}`); }
    const sockets = new Set(blocks.map((b) => /^physical id\s*:\s*(.+)$/m.exec(b)?.[1]).filter((p) => p !== undefined));
    result.cpu.name = /^model name\s*:\s*(.+)$/m.exec(cpu)?.[1] || result.cpu.name; result.cpu.threads = blocks.filter((b) => /^processor\s*:/m.test(b)).length || result.cpu.threads; result.cpu.cores = pairs.size || Number(/^cpu cores\s*:\s*(\d+)/m.exec(cpu)?.[1]) * (sockets.size || 1) || result.cpu.cores;
    const nvidia = await output('nvidia-smi', ['--query-gpu=index,name,memory.total,memory.free', '--format=csv,noheader,nounits']);
    for (const line of nvidia.trim().split('\n')) { const m = /^\s*(\d+)\s*,\s*(.*?)\s*,\s*(\d+)\s*,\s*(\d+)\s*$/.exec(line); if (m) result.gpus.push({ index: +m[1], name: m[2], total: +m[3] * MB, free: +m[4] * MB }); }
    const cards = await safe(() => readdir('/sys/class/drm'), []);
    for (const card of cards.filter((s) => /^card\d+$/.test(s))) { const base = `/sys/class/drm/${card}/device/`, total = Number(await safe(() => readFile(base + 'mem_info_vram_total', 'utf8'))), used = Number(await safe(() => readFile(base + 'mem_info_vram_used', 'utf8'))); if (total > 0 && used >= 0) result.gpus.push({ index: Number(card.slice(4)), name: 'AMD GPU', total, free: Math.max(0, total - used) }); }
  } else if (platform === 'darwin') {
    const sys = async (key) => (await output('sysctl', ['-n', key])).trim();
    result.cpu.name = await sys('machdep.cpu.brand_string') || result.cpu.name; result.cpu.cores = Number(await sys('hw.physicalcpu')) || result.cpu.cores; result.cpu.threads = Number(await sys('hw.logicalcpu')) || result.cpu.threads; result.ram.total = Number(await sys('hw.memsize')) || result.ram.total;
    result.unified = (await sys('hw.optional.arm64')) === '1';
    const vm = await output('vm_stat', []), page = Number(/page size of (\d+)/.exec(vm)?.[1]);
    if (page) { const pages = ['free', 'inactive', 'speculative', 'purgeable'].map((s) => Number(new RegExp(`Pages ${s}:\\s*(\\d+)`).exec(vm)?.[1] || 0)); result.ram.free = Math.min(result.ram.total, pages.reduce((a, b) => a + b, 0) * page); }
  } } catch { /* Missing system information should not prevent a measurement. */ }
  return result;
}
