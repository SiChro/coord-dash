// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn as nodeSpawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile), MiB = 1024 ** 2;
const outOfMemory = /out of memory|\boom\b|cannot allocate|failed to allocate|cudaMalloc/i;
const env = () => Object.fromEntries(['PATH', 'HOME', 'LD_LIBRARY_PATH', 'CUDA_VISIBLE_DEVICES'].filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
const prompt = Array.from({ length: 64 }, (_, i) => `const item${i} = (${i * 17 + 3} + input[${i % 23}]) % ${i + 19};\nif (item${i} > ${i % 7}) output.push(item${i} * ${i % 11 + 1});`).join('\n');
const port = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const n = s.address().port; s.close((e) => e ? reject(e) : resolve(n)); }); });
function delay(ms, signal) { return new Promise((resolve, reject) => { const stop = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); reject(new Error('The measurement was stopped.')); }; const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms); signal?.addEventListener('abort', stop, { once: true }); if (signal?.aborted) stop(); }); }
function launch(spawn, server, args) {
  const child = spawn(server, args, { shell: false, detached: true, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = Buffer.alloc(0), ended = false, code = null, oom = false;
  const append = (data) => { const chunk = Buffer.from(data); oom ||= outOfMemory.test(Buffer.concat([log.subarray(-128), chunk]).toString('utf8')); log = Buffer.concat([log, chunk.subarray(-200 * 1024)]).subarray(-200 * 1024); };
  for (const stream of [child.stdout, child.stderr]) { stream?.on('data', append); stream?.on('error', (e) => append(e.message)); }
  const exit = new Promise((resolve) => { const done = (value) => { code = value; ended = true; resolve(); }; child.once('error', (e) => { append(e.message); done(-1); }); child.once('exit', done); });
  return { child, exit, get ended() { return ended; }, get code() { return code; }, get oom() { return oom; }, get log() { return log.toString('utf8'); } };
}
function why(log, oom) {
  if (oom || outOfMemory.test(log)) return 'There was not enough memory for this setting.';
  const lines = log.replace(/\x1b\[[0-9;]*m/g, '').split(/[\r\n]/).filter((l) => l.trim());
  const line = [...lines].reverse().find((l) => /error|fail|fatal|exception/i.test(l)) || lines.at(-1);
  return line ? `The model stopped: ${line.trim().slice(0, 300)}` : 'The model stopped before it was ready.';
}
export class TrialRunner {
  constructor({ server, stateDir, spawn = nodeSpawn, fetch = globalThis.fetch, now = Date.now, sleep = delay, detect, gpuUse } = {}) { Object.assign(this, { server, stateDir, spawn, fetch, now, sleep, detect }); this.gpuUse = gpuUse || (async () => { try { const { stdout } = await exec('nvidia-smi', ['--query-gpu=index,memory.used', '--format=csv,noheader,nounits'], { timeout: 5000, env: env() }); return stdout.trim().split('\n').map((l) => { const [index, used] = l.split(',').map(Number); return { index, used: used * MiB }; }).filter((g) => Number.isFinite(g.used)); } catch { return []; } }); }
  check(signal, deadline = Infinity) { if (signal?.aborted) throw new Error('The measurement was stopped.'); if (this.now() >= deadline) throw new Error('The time for this measurement has run out.'); }
  async pause(ms, signal) {
    this.check(signal);
    let stop;
    try { await Promise.race([this.sleep(ms, signal), new Promise((_, reject) => { stop = () => reject(new Error('The measurement was stopped.')); signal?.addEventListener('abort', stop, { once: true }); if (signal?.aborted) stop(); })]); }
    finally { signal?.removeEventListener('abort', stop); }
  }
  async #within(work, ms, signal) {
    this.check(signal); const controller = new AbortController(); let timer, stop;
    try {
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('The model took too long to answer.')); }, Math.max(1, Math.min(ms, 2 ** 31 - 1))); });
      const abort = new Promise((_, reject) => { stop = () => { controller.abort(); reject(new Error('The measurement was stopped.')); }; signal?.addEventListener('abort', stop, { once: true }); if (signal?.aborted) stop(); });
      return await Promise.race([Promise.resolve().then(() => work(controller.signal)), timeout, abort]);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); controller.abort(); }
  }
  async request(url, options = {}, ms = 10000, signal) {
    return this.#within(async (signal) => { const response = await this.fetch(url, { ...options, signal }); if (!response.ok) throw new Error('The model did not respond successfully.'); return response.json(); }, ms, signal);
  }
  async stop(proc) {
    const kill = (sig) => { try { if (proc.child.pid && process.platform !== 'win32') process.kill(-proc.child.pid, sig); else proc.child.kill(sig); } catch { try { proc.child.kill(sig); } catch {} } };
    if (proc.ended) { if (proc.child.pid && process.platform !== 'win32') { try { process.kill(-proc.child.pid, 'SIGKILL'); } catch {} } return; }
    kill('SIGTERM');
    const wait = new AbortController();
    try { await Promise.race([proc.exit, this.sleep(15000, wait.signal).then(() => { if (!proc.ended) kill('SIGKILL'); })]); }
    catch { if (!proc.ended) kill('SIGKILL'); }
    finally { wait.abort(); }
    await proc.exit;
    if (proc.child.pid && process.platform !== 'win32') { try { process.kill(-proc.child.pid, 'SIGKILL'); } catch {} }
  }
  async help(signal, deadline) {
    if (this.options) return this.options;
    this.check(signal, deadline); const proc = launch(this.spawn, this.server, ['--help']);
    try {
      const wait = new AbortController();
      const abort = () => wait.abort(); signal?.addEventListener('abort', abort, { once: true });
      try { await Promise.race([proc.exit, this.pause(Math.min(10000, deadline - this.now()), wait.signal).then(() => { throw new Error('The program did not provide its options.'); })]); }
      finally { wait.abort(); signal?.removeEventListener('abort', abort); }
      this.check(signal, deadline); if (proc.code !== 0) throw new Error('The program could not provide its options.');
      const options = new Set();
      for (const line of proc.log.split('\n')) { const definition = /^\s*(-{1,2}[a-zA-Z0-9][a-zA-Z0-9-]*(?:,\s*-{1,2}[a-zA-Z0-9][a-zA-Z0-9-]*)*)/.exec(line)?.[1]; for (const name of definition?.match(/--[a-z][a-z0-9-]*/g) || []) options.add(name.slice(2)); }
      for (const k of ['model', 'host', 'port', 'api-key-file', 'offline', 'parallel', 'ctx-size']) if (!options.has(k)) throw new Error('This program is missing an option needed for a private measurement.');
      this.options = options; return options;
    } finally { await this.stop(proc); }
  }
  async run({ args, file, vision, draft, signal, deadline, hardware, guard }) {
    const started = this.now(), result = { args, ok: false, read: 0, write: 0, gpu: [], ram: null, seconds: 0, why: '' }; let proc, dir;
    try {
      this.check(signal, deadline);
      const parent = this.stateDir || os.tmpdir(); await fs.mkdir(parent, { recursive: true, mode: 0o700 });
      dir = await fs.mkdtemp(path.join(parent, 'coord-tune-')); await fs.chmod(dir, 0o700);
      const key = crypto.randomBytes(32).toString('hex'), keyFile = path.join(dir, 'key'); await fs.writeFile(keyFile, key + '\n', { mode: 0o600, flag: 'wx' });
      const n = await port(), url = `http://127.0.0.1:${n}`, flags = { model: file, host: '127.0.0.1', port: n, 'api-key-file': keyFile, offline: true, 'no-ui': true, ...args };
      if (vision) flags.mmproj = vision;
      if (draft && args['spec-type'] && args['spec-type'] !== 'none') flags['spec-draft-model'] = draft;
      const command = [];
      for (const [k, v] of Object.entries(flags)) if (this.options.has(k)) { if (v !== false) command.push(`--${k}`, ...(v === true ? [] : [String(v)])); else if (this.options.has(`no-${k}`)) command.push(`--no-${k}`); }
      this.check(signal, deadline); proc = launch(this.spawn, this.server, command);
      const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, readyBy = Math.min(deadline, this.now() + 300000);
      while (true) {
        this.check(signal, readyBy); if (proc.ended) throw new Error(why(proc.log, proc.oom));
        try { const health = await this.request(url + '/health', { headers }, Math.min(2000, readyBy - this.now()), signal); if (health.status === 'ok') break; } catch (e) { this.check(signal, readyBy); }
        await this.pause(Math.min(250, readyBy - this.now()), signal);
      }
      const sample = async (warm) => {
        this.check(signal, deadline); if (proc.ended) throw new Error(why(proc.log, proc.oom));
        const cancel = new AbortController(), both = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
        try { const request = this.request(url + '/completion', { method: 'POST', headers, body: JSON.stringify({ prompt: warm ? 'const value = 17; return value + 3;' : prompt.slice(0, Math.max(100, (args['ctx-size'] - 200) * 2)), n_predict: warm ? 8 : 160, cache_prompt: false, temperature: 0, ignore_eos: true, stream: false }) }, deadline - this.now(), both); return await Promise.race([request, proc.exit.then(() => { throw new Error(why(proc.log, proc.oom)); })]); }
        finally { cancel.abort(); }
      };
      await sample(true);
      const memory = async () => {
        if (guard) await guard();
        const [usage, current] = await this.#within(() => Promise.all([this.gpuUse(), this.detect()]), deadline - this.now(), signal);
        result.ram = current.ram?.free === undefined ? result.ram : Math.min(result.ram ?? Infinity, current.ram.free);
        const indexed = usage.map((g, i) => typeof g === 'number' ? { index: hardware.gpus[i]?.index ?? i, used: g } : g);
        result.gpu = hardware.gpus.map((g, i) => Math.max(result.gpu[i] || 0, indexed.find((u) => u.index === g.index)?.used ?? Math.max(0, g.total - (current.gpus?.find((x) => x.index === g.index)?.free ?? g.free))));
        if (result.ram !== null && result.ram < 1.5 * 1024 ** 3) throw new Error('This setting leaves too little main memory free.');
        if (hardware.gpus.some((g, i) => g.total - result.gpu[i] < 400 * MiB)) throw new Error('This setting leaves too little graphics memory free.');
      };
      await memory(); const response = await sample(false); await memory();
      const t = response.timings; if (!(Number.isFinite(t?.prompt_per_second) && t.prompt_per_second > 0 && Number.isFinite(t?.predicted_per_second) && t.predicted_per_second > 0)) throw new Error('The model did not report usable speeds.');
      this.check(signal, deadline); if (proc.ended) throw new Error(why(proc.log, proc.oom));
      Object.assign(result, { ok: true, read: t.prompt_per_second, write: t.predicted_per_second });
    } catch (e) { result.why = signal?.aborted ? 'The measurement was stopped.' : proc?.oom ? why(proc.log, true) : e.message || 'This setting could not be measured.'; }
    finally { try { if (proc) await this.stop(proc); } finally { if (dir) await fs.rm(dir, { recursive: true, force: true }); result.seconds = Math.max(0, (this.now() - started) / 1000); } }
    return result;
  }
}
