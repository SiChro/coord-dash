// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Server health: disk space, memory, load, GPU (nvidia-smi, if present), the last result of the
// backup jobs (systemd units), and whether the expected tmux sessions are running. Each item is
// ok / warn / bad by thresholds from the configuration; the strip at the top of every page shows
// them. Read-only: fs.statfs, /proc/meminfo, os.loadavg, `nvidia-smi --query-gpu`, and
// `systemctl show` (allowed without root); nothing is started, stopped or restarted.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

export const UNIT_RE = /^(user:)?[A-Za-z0-9@._-]{1,200}\.(service|timer)$/;

// The only commands health runs. Exported for the tests.
export function checkCommand(cmd, args) {
  if (cmd === 'nvidia-smi') {
    if (args.length === 2 && /^--query-gpu=[a-z_.,]+$/.test(args[0]) && args[1] === '--format=csv,noheader,nounits') return;
  } else if (cmd === 'systemctl') {
    const a = args[0] === '--user' ? args.slice(1) : args;
    if (a[0] === 'show' && a.length >= 3 && UNIT_RE.test(a[1]) && !a[1].startsWith('user:') && a.slice(2).every((x) => /^(-p|--property=[A-Za-z,]+|--timestamp=unix|[A-Za-z]+)$/.test(x))) return;
  }
  throw new Error(`health: command not allowed: ${cmd} ${args.join(' ')}`);
}

function run(cmd, args, timeout = 5000) {
  checkCommand(cmd, args);
  return new Promise((ok) => {
    execFile(cmd, args, { timeout, maxBuffer: 256 * 1024, env: { ...process.env, LC_ALL: 'C', SYSTEMD_PAGER: '' } }, (err, out) => ok(err ? null : out));
  });
}

// ---------------------------------------------------------------- readings (parsers are pure)

export function parseMeminfo(text) {
  const kb = (k) => Number(text.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1]) * 1024;
  const total = kb('MemTotal');
  const avail = kb('MemAvailable');
  return Number.isFinite(total) && Number.isFinite(avail) ? { total, available: avail } : null;
}

export function parseNvidia(text) {
  return (text || '').trim().split('\n').filter(Boolean).map((l) => {
    const [index, name, util, used, total, temp] = l.split(',').map((x) => x.trim());
    return { index: Number(index), name, util: Number(util), memUsedMB: Number(used), memTotalMB: Number(total), tempC: Number(temp) };
  }).filter((g) => Number.isFinite(g.index));
}

// `systemctl show -p A,B --timestamp=unix` → { A: …, B: … }
export function parseShow(text) {
  const out = {};
  for (const l of (text || '').split('\n')) {
    const i = l.indexOf('=');
    if (i > 0) out[l.slice(0, i)] = l.slice(i + 1);
  }
  return out;
}
const unixTs = (v) => { const m = String(v || '').match(/^@(\d+)/); return m ? Number(m[1]) * 1000 : null; };

const UNIT_PROPS = 'Result,ActiveState,SubState,ExecMainStatus,ExecMainExitTimestamp,ExecMainStartTimestamp,LoadState,LastTriggerUSec,NextElapseUSecRealtime';

// One backup job: the service (and its timer if there is one): when it last finished and how.
async function readUnit(spec, runner) {
  const user = spec.startsWith('user:');
  const name = user ? spec.slice(5) : spec;
  const pre = user ? ['--user'] : [];
  const service = name.endsWith('.timer') ? name.replace(/\.timer$/, '.service') : name;
  const timer = name.endsWith('.timer') ? name : name.replace(/\.service$/, '.timer');
  const s = parseShow(await runner('systemctl', [...pre, 'show', service, `--property=${UNIT_PROPS}`, '--timestamp=unix']));
  if (!s.LoadState) return { unit: spec, available: false };
  if (s.LoadState === 'not-found') return { unit: spec, available: true, found: false };
  const t = parseShow(await runner('systemctl', [...pre, 'show', timer, `--property=${UNIT_PROPS}`, '--timestamp=unix']));
  return {
    unit: spec, available: true, found: true,
    running: s.ActiveState === 'activating' || s.SubState === 'running',
    result: s.Result || null, exitCode: s.ExecMainStatus === undefined ? null : Number(s.ExecMainStatus),
    lastEnd: unixTs(s.ExecMainExitTimestamp), lastStart: unixTs(s.ExecMainStartTimestamp),
    timer: t.LoadState === 'loaded' ? { last: unixTs(t.LastTriggerUSec), next: unixTs(t.NextElapseUSecRealtime) } : null,
  };
}

// Btrfs and APFS: the parts of one disk (subvolumes, volumes) have device numbers of their own
// but share its space, so there the same total and free space means the same disk.
const POOLED = new Set([0x9123683e, 0x1a]);

export async function readings(cfg, { runner = run, sessions = null, now = Date.now(), statfs = fs.statfsSync, stat = fs.statSync } = {}) {
  const h = cfg.health;
  const disks = [];
  for (const p of [...new Set(['/', cfg.stateDir, ...h.disks])]) {
    try {
      const s = statfs(p);
      const total = s.blocks * s.bsize;
      const free = s.bavail * s.bsize;
      if (total > 0) disks.push({ path: p, total, free, dev: POOLED.has(s.type) ? `${s.type}:${s.blocks}:${s.bfree}` : stat(p).dev });
    } catch { /* not mounted */ }
  }
  // the same file system reached through several paths: show it once (the first path given)
  const seen = new Set();
  const uniqueDisks = disks.filter((d) => (seen.has(d.dev) ? false : seen.add(d.dev))).map(({ dev, ...d }) => d);
  let mem = null;
  try { mem = parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8')); } catch { /* not Linux */ }
  if (!mem) mem = { total: os.totalmem(), available: os.freemem() };
  const gpuOut = await runner('nvidia-smi', ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits']);
  const units = [];
  for (const u of h.units) units.push(await readUnit(u, runner));
  return {
    time: now, host: os.hostname(), uptime: os.uptime(),
    disks: uniqueDisks, mem, load: os.loadavg(), cpus: os.cpus().length,
    gpus: gpuOut === null ? null : parseNvidia(gpuOut),
    units, sessions,
    self: { rss: process.memoryUsage().rss, uptime: process.uptime() },
  };
}

// ---------------------------------------------------------------- judging

const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);
const gb = (b) => `${(b / 1024 ** 3).toFixed(b < 10 * 1024 ** 3 ? 1 : 0)} GB`;
const hours = (ms) => (ms < 3600e3 ? `${Math.max(1, Math.round(ms / 60e3))} min` : ms < 48 * 3600e3 ? `${Math.round(ms / 3600e3)} h` : `${Math.round(ms / 86400e3)} days`);

// Readings → [{ id, label, value, level: ok|warn|bad|off, note }] and the overall level.
export function judge(r, h, now = r.time) {
  const items = [];
  const add = (id, label, value, level, note = null) => items.push({ id, label, value, level, note });
  for (const d of r.disks) {
    const used = pct(d.total - d.free, d.total);
    add(`disk:${d.path}`, d.path === '/' ? 'Disk' : `Disk ${d.path}`, `${used}%`,
      used >= h.diskBadPct ? 'bad' : used >= h.diskWarnPct ? 'warn' : 'ok', `${gb(d.free)} free of ${gb(d.total)}`);
  }
  const memUsed = pct(r.mem.total - r.mem.available, r.mem.total);
  add('mem', 'Memory', `${memUsed}%`, memUsed >= h.memBadPct ? 'bad' : memUsed >= h.memBadPct - 10 ? 'warn' : 'ok', `${gb(r.mem.available)} available of ${gb(r.mem.total)}`);
  const perCpu = r.load[1] / Math.max(1, r.cpus);
  add('load', 'Load', r.load[1].toFixed(1), perCpu >= h.loadBadPerCpu ? 'bad' : perCpu >= h.loadBadPerCpu * 0.75 ? 'warn' : 'ok', `average of the last 5 minutes, ${r.cpus} CPU threads`);
  for (const g of r.gpus || []) {
    const memP = pct(g.memUsedMB, g.memTotalMB);
    add(`gpu:${g.index}`, (r.gpus.length > 1 ? `GPU ${g.index}` : 'GPU'), `${g.tempC}°C`,
      g.tempC >= h.gpuTempBad || memP >= 98 ? 'bad' : g.tempC >= h.gpuTempBad - 10 ? 'warn' : 'ok',
      `${g.name}: ${g.util}% busy, memory ${(g.memUsedMB / 1024).toFixed(1)} of ${(g.memTotalMB / 1024).toFixed(0)} GB`);
  }
  for (const u of r.units) {
    const name = u.unit.replace(/^user:/, '').replace(/\.(service|timer)$/, '');
    if (!u.available) { add(`unit:${u.unit}`, name, '?', 'off', 'systemd is not available here'); continue; }
    if (!u.found) { add(`unit:${u.unit}`, name, 'missing', 'bad', 'no such systemd unit (check the name in Settings)'); continue; }
    if (u.running) {
      const long = u.lastStart && now - u.lastStart > h.backupMaxHours * 3600e3; // stuck?
      add(`unit:${u.unit}`, name, long ? `running for ${hours(now - u.lastStart)}` : 'running', long ? 'bad' : 'ok',
        `started ${hours(now - (u.lastStart || now))} ago${long ? ` (more than ${h.backupMaxHours} h): it may be stuck` : ''}`);
      continue;
    }
    const failed = u.result && u.result !== 'success' ? u.result : u.exitCode ? `exit code ${u.exitCode}` : null;
    const age = u.lastEnd ? now - u.lastEnd : null;
    const next = u.timer?.next ? `; next run in ${hours(u.timer.next - now)}` : '';
    if (failed) add(`unit:${u.unit}`, name, '✗ failed', 'bad', `last run ${age === null ? '' : `${hours(age)} ago `}ended with ${failed}${next}`);
    else if (age === null) add(`unit:${u.unit}`, name, 'never ran', 'warn', `no finished run yet${next}`);
    else add(`unit:${u.unit}`, name, `✓ ${hours(age)} ago`, age > h.backupMaxHours * 3600e3 ? 'bad' : 'ok',
      `last run finished ${hours(age)} ago${age > h.backupMaxHours * 3600e3 ? ` (more than ${h.backupMaxHours} h)` : ''}${next}`);
  }
  if (r.sessions) {
    const missing = r.sessions.expected.filter((s) => !r.sessions.running.includes(s));
    add('sessions', 'Sessions', `${r.sessions.expected.length - missing.length}/${r.sessions.expected.length}`,
      missing.length ? 'bad' : 'ok', missing.length ? `missing: ${missing.join(', ')}` : `running: ${r.sessions.expected.join(', ') || '(none expected)'}`);
  }
  const level = items.some((i) => i.level === 'bad') ? 'bad' : items.some((i) => i.level === 'warn') ? 'warn' : 'ok';
  return { level, items };
}

// Keeps a fresh reading (every health.intervalSec) for the API.
export class Health {
  constructor(cfg, { runner = run, sessions = async () => null } = {}) {
    Object.assign(this, { cfg, runner, sessions });
    this.last = null;
    this.timer = null;
    this.busy = false;
  }

  async refresh(now = Date.now()) {
    if (this.busy) return this.last;
    this.busy = true;
    try {
      const r = await readings(this.cfg, { runner: this.runner, sessions: await this.sessions(), now });
      this.last = { ...r, ...judge(r, this.cfg.health, now) };
    } catch (e) {
      console.warn(`health: ${e.message}`);
    } finally {
      this.busy = false;
    }
    return this.last;
  }

  start() {
    if (this.timer) return;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), this.cfg.health.intervalSec * 1000);
    this.timer.unref?.();
  }

  async get() {
    if (!this.last || Date.now() - this.last.time > this.cfg.health.intervalSec * 2000) await this.refresh();
    return this.last;
  }
}
