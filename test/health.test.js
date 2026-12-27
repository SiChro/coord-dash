// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — server health (src/health.js): what it may run, parsing, and the judging.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/config.js';
import { checkCommand, Health, judge, parseMeminfo, parseNvidia, parseShow, readings } from '../src/health.js';
import { FIELDS, validate } from '../src/settings.js';

const NOW = Date.parse('2026-12-09T08:00:00Z');
const h = normalizeConfig({ sessions: ['a', 'b'] }).health;

test('only `systemctl show` of unit names and one nvidia-smi query may run', () => {
  const q = ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'];
  assert.doesNotThrow(() => checkCommand('nvidia-smi', q));
  assert.doesNotThrow(() => checkCommand('systemctl', ['show', 'backup.service', '--property=Result,ActiveState', '--timestamp=unix']));
  assert.doesNotThrow(() => checkCommand('systemctl', ['--user', 'show', 'nightly@x.timer', '--property=Result', '--timestamp=unix']));
  for (const [c, a] of [['systemctl', ['restart', 'backup.service']], ['systemctl', ['stop', 'agents.service']], ['systemctl', ['show', 'x.service; reboot', '--property=Result']],
    ['systemctl', ['show', '../x.service', '--property=Result']], ['systemctl', ['show', 'x.service', '--property=Result', '-H', 'host']], ['systemctl', ['show', 'x.socket', '--property=Result']],
    ['nvidia-smi', ['-r']], ['nvidia-smi', ['--query-gpu=index', '--format=csv', '-f', '/tmp/x']], ['sh', ['-c', 'x']], ['systemctl', ['show', 'user:x.service', '--property=Result']]])
    assert.throws(() => checkCommand(c, a), undefined, `${c} ${a.join(' ')}`);
});

test('parsing /proc/meminfo, nvidia-smi and systemctl show', () => {
  assert.deepEqual(parseMeminfo('MemTotal:       16000000 kB\nMemFree:  100 kB\nMemAvailable:    8000000 kB\n'), { total: 16000000 * 1024, available: 8000000 * 1024 });
  assert.equal(parseMeminfo('nothing'), null);
  assert.deepEqual(parseNvidia('0, Example GPU, 35, 2000, 8192, 61\n1, Example GPU, 0, 5, 8192, 40\n').map((g) => [g.index, g.util, g.tempC]), [[0, 35, 61], [1, 0, 40]]);
  assert.deepEqual(parseNvidia(''), []);
  assert.deepEqual(parseShow('Result=success\nExecMainExitTimestamp=@1796716800\nEmpty=\n'), { Result: 'success', ExecMainExitTimestamp: '@1796716800', Empty: '' });
});

// readings with a fake systemctl / nvidia-smi
function runner(units, gpu = null) {
  return async (cmd, args) => {
    checkCommand(cmd, args);
    if (cmd === 'nvidia-smi') return gpu;
    const a = args[0] === '--user' ? args.slice(1) : args;
    const u = units[a[1]];
    if (u === undefined) return 'LoadState=not-found\n';
    if (u === null) return null; // no systemd
    return Object.entries(u).map(([k, v]) => `${k}=${v}`).join('\n');
  };
}
const ts = (hoursAgo) => `@${Math.floor((NOW - hoursAgo * 3600e3) / 1000)}`;

test('backup jobs: finished recently, failed, too old, never ran, running, missing, no systemd', async () => {
  const cfg = normalizeConfig({ health: { units: ['ok.service', 'fail.service', 'old.service', 'new.service', 'busy.service', 'gone.service', 'user:mine.timer'] } });
  const units = {
    'ok.service': { LoadState: 'loaded', Result: 'success', ExecMainStatus: 0, ExecMainExitTimestamp: ts(4), ActiveState: 'inactive', SubState: 'dead' },
    'ok.timer': { LoadState: 'loaded', NextElapseUSecRealtime: ts(-20) },
    'fail.service': { LoadState: 'loaded', Result: 'exit-code', ExecMainStatus: 3, ExecMainExitTimestamp: ts(5), ActiveState: 'failed' },
    'old.service': { LoadState: 'loaded', Result: 'success', ExecMainStatus: 0, ExecMainExitTimestamp: ts(30) },
    'new.service': { LoadState: 'loaded', Result: 'success', ExecMainExitTimestamp: '' },
    'busy.service': { LoadState: 'loaded', ActiveState: 'activating', SubState: 'start', ExecMainStartTimestamp: ts(0.5) },
    'mine.service': { LoadState: 'loaded', Result: 'success', ExecMainStatus: 0, ExecMainExitTimestamp: ts(1) },
    'mine.timer': { LoadState: 'loaded' },
  };
  const r = await readings(cfg, { runner: runner(units), now: NOW });
  assert.equal(r.gpus, null, 'no nvidia-smi: no GPU item');
  const j = judge(r, cfg.health, NOW);
  const by = Object.fromEntries(j.items.filter((i) => i.id.startsWith('unit:')).map((i) => [i.label, [i.value, i.level, i.note]]));
  assert.deepEqual(by.ok.slice(0, 2), ['✓ 4 h ago', 'ok']);
  assert.match(by.ok[2], /next run in 20 h/);
  assert.deepEqual(by.fail.slice(0, 2), ['✗ failed', 'bad']);
  assert.match(by.fail[2], /ended with exit-code/);
  assert.deepEqual(by.old.slice(0, 2), ['✓ 30 h ago', 'bad']);
  assert.match(by.old[2], /more than 26 h/);
  assert.deepEqual(by.new.slice(0, 2), ['never ran', 'warn']);
  assert.deepEqual(by.busy.slice(0, 2), ['running', 'ok']);
  assert.deepEqual(by.gone.slice(0, 2), ['missing', 'bad']);
  assert.deepEqual(by.mine.slice(0, 2), ['✓ 1 h ago', 'ok'], 'user units with user: in front');
  assert.equal(j.level, 'bad');
  const none = judge(await readings(normalizeConfig({ health: { units: ['x.service'] } }), { runner: runner({ 'x.service': null }), now: NOW }), h, NOW);
  assert.deepEqual(none.items.find((i) => i.id === 'unit:x.service').level, 'off', 'no systemd here: grey, not red');
});

test('judging: disk, memory, load, GPU, sessions; the worst item sets the colour', () => {
  const base = { time: NOW, disks: [{ path: '/', total: 100e9, free: 50e9 }], mem: { total: 16e9, available: 8e9 }, load: [1, 2, 3], cpus: 8, gpus: [], units: [], sessions: { expected: ['a', 'b'], running: ['a', 'b', 'c'] } };
  let j = judge(base, h);
  assert.equal(j.level, 'ok');
  assert.deepEqual(j.items.map((i) => [i.label, i.value]), [['Disk', '50%'], ['Memory', '50%'], ['Load', '2.0'], ['Sessions', '2/2']]);
  j = judge({ ...base, disks: [{ path: '/', total: 100e9, free: 15e9 }] }, h);
  assert.deepEqual([j.items[0].level, j.level], ['warn', 'warn']);
  j = judge({ ...base, disks: [{ path: '/', total: 100e9, free: 5e9 }, { path: '/mnt/backup', total: 1e12, free: 9e11 }] }, h);
  assert.deepEqual(j.items.slice(0, 2).map((i) => [i.label, i.level]), [['Disk', 'bad'], ['Disk /mnt/backup', 'ok']]);
  assert.equal(judge({ ...base, mem: { total: 16e9, available: 1e9 } }, h).items[1].level, 'bad');
  assert.equal(judge({ ...base, load: [20, 13, 5] }, h).items[2].level, 'bad');
  j = judge({ ...base, gpus: [{ index: 0, name: 'GPU', util: 99, memUsedMB: 1000, memTotalMB: 12000, tempC: 88 }, { index: 1, name: 'GPU', util: 0, memUsedMB: 10, memTotalMB: 12000, tempC: 40 }] }, h);
  assert.deepEqual(j.items.filter((i) => i.id.startsWith('gpu')).map((i) => [i.label, i.value, i.level]), [['GPU 0', '88°C', 'bad'], ['GPU 1', '40°C', 'ok']]);
  j = judge({ ...base, sessions: { expected: ['a', 'b'], running: ['a'] } }, h);
  assert.deepEqual([j.items.at(-1).value, j.items.at(-1).level, j.items.at(-1).note], ['1/2', 'bad', 'missing: b']);
});

test('real readings on this machine: disk and memory at least; the same disk only once', async () => {
  const cfg = normalizeConfig({ stateDir: '/tmp', health: { disks: ['/', '/tmp'] } });
  const r = await readings(cfg, { runner: async () => null });
  assert.ok(r.disks.length >= 1 && r.disks[0].total > 0);
  assert.ok(r.mem.total > 0 && r.mem.available > 0);
  assert.equal(new Set(r.disks.map((d) => d.path)).size, r.disks.length);
  const health = new Health(cfg, { runner: async () => null });
  const first = await health.get();
  assert.ok(['ok', 'warn', 'bad'].includes(first.level));
  assert.equal(await health.get(), first, 'a fresh reading is reused');
});

test('two disks of the same size are two disks; volumes that share one disk are one', async () => {
  const cfg = normalizeConfig({ stateDir: '/state', health: { disks: ['/mnt/a', '/mnt/b'] } });
  const disk = (type, free) => ({ type, blocks: 1000, bfree: free, bavail: free, bsize: 4096 });
  const dev = { '/': 1, '/state': 1, '/mnt/a': 2, '/mnt/b': 3 };
  const look = async (types) => (await readings(cfg, { runner: async () => null, statfs: (p) => disk(types[p] ?? 0xef53, p.startsWith('/mnt') ? 10 : 900), stat: (p) => ({ dev: dev[p] }) })).disks.map((d) => d.path);
  assert.deepEqual(await look({}), ['/', '/mnt/a', '/mnt/b']);
  assert.deepEqual(await look({ '/mnt/a': 0x9123683e, '/mnt/b': 0x9123683e }), ['/', '/mnt/a']);
});

test('a backup that has been running for longer than a backup may be old is red', async () => {
  const cfg = normalizeConfig({ health: { units: ['stuck.service'] } });
  const r = await readings(cfg, { runner: runner({ 'stuck.service': { LoadState: 'loaded', ActiveState: 'activating', ExecMainStartTimestamp: ts(60) } }), now: NOW });
  const item = judge(r, cfg.health, NOW).items.find((i) => i.id === 'unit:stuck.service');
  assert.equal(item.level, 'bad');
  assert.match(item.value, /running for 3 days/);
});

test('settings: unit names and disk paths are checked', () => {
  const f = (k) => FIELDS.find((x) => x.key === k);
  assert.deepEqual(validate(f('health.units'), 'backup.service, user:nightly.timer'), ['backup.service', 'user:nightly.timer']);
  assert.throws(() => validate(f('health.units'), 'backup; reboot'), /systemd unit name/);
  assert.throws(() => validate(f('health.units'), 'x.socket'), /systemd unit name/);
  assert.deepEqual(validate(f('health.disks'), '/mnt/backup/, /srv'), ['/mnt/backup', '/srv']);
  assert.throws(() => validate(f('health.disks'), 'mnt'), /full path/);
});
