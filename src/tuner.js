// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { hardware as detectHardware } from './hardware.js';
import { readGguf, fileReader } from './gguf.js';
import { TrialRunner } from './trial.js';
const GiB = 1024 ** 3;
const defaults = {
  'ctx-size': 0, 'flash-attn': 'auto', 'cache-type-k': 'f16', 'cache-type-v': 'f16',
  'n-gpu-layers': 'auto', 'tensor-split': '0', 'ubatch-size': 512, 'batch-size': 2048,
  threads: -1, 'threads-batch': -1, 'cpu-moe': false, 'n-cpu-moe': 0, 'n-cpu-ffn': 0,
  'moe-cache-mib': 0, 'moe-cache-cpu-share': 0, 'spec-type': 'none', 'spec-draft-n-max': 3,
  'spec-default': false, parallel: 1, fit: 'off', 'load-mode': 'auto', 'split-mode': 'layer',
  'main-gpu': 0, 'kv-unified': false, 'cache-ram': 8192, 'swa-full': false,
  'kv-offload': true, 'op-offload': true, repack: true, 'no-host': false,
  'ctx-checkpoints': 32, 'checkpoint-min-step': 8192, 'cont-batching': true,
  'context-shift': false, warmup: true, 'lazy-mode': 'auto', 'mmproj-offload': true,
};
const allowed = new Set(Object.keys(defaults));
// What kind of draft a file is (llama.cpp, docs/speculative.md)
const DRAFTS = [[/dflash-?2/i, 'draft-dflash2'], [/dflash/i, 'draft-dflash'], [/eagle/i, 'draft-eagle3'], [/dspark/i, 'draft-dspark'], [/mtp/i, 'draft-mtp']];
const draftType = (words) => DRAFTS.find(([is]) => is.test(words))?.[1] || 'draft-simple';
const aliases = {
  c: 'ctx-size', ngl: 'n-gpu-layers', 'gpu-layers': 'n-gpu-layers', t: 'threads', tb: 'threads-batch',
  fa: 'flash-attn', ub: 'ubatch-size', b: 'batch-size', ctk: 'cache-type-k', ctv: 'cache-type-v',
  np: 'parallel', cmoe: 'cpu-moe', ncmoe: 'n-cpu-moe', ncffn: 'n-cpu-ffn', ts: 'tensor-split',
  sm: 'split-mode', mg: 'main-gpu', lm: 'load-mode', lzm: 'lazy-mode', cram: 'cache-ram',
  kvu: 'kv-unified', kvo: 'kv-offload', nkvo: 'kv-offload', nr: 'repack', cb: 'cont-batching', nocb: 'cont-batching',
  ctxcp: 'ctx-checkpoints', 'swa-checkpoints': 'ctx-checkpoints', cms: 'checkpoint-min-step',
  m: 'model', mm: 'mmproj', md: 'spec-draft-model', 'model-draft': 'spec-draft-model',
  'LLAMA_ARG_CTX_SIZE': 'ctx-size', 'LLAMA_ARG_N_GPU_LAYERS': 'n-gpu-layers',
  'LLAMA_ARG_BATCH': 'batch-size', 'LLAMA_ARG_UBATCH': 'ubatch-size', 'LLAMA_ARG_N_PARALLEL': 'parallel',
  'LLAMA_ARG_CHECKPOINT_MIN_SPACING_NT': 'checkpoint-min-step',
};
function canonical(key) { const raw = key.startsWith('LLAMA_ARG_') ? key.slice(10).toLowerCase().replaceAll('_', '-') : !allowed.has(key) ? key.replace(/^no-/, '') : key; return aliases[key] || aliases[raw] || raw; }
function regular(file) { try { if (typeof file === 'string' && path.isAbsolute(file) && !/[\r\n\0]/.test(file) && fs.statSync(file).isFile()) return; } catch {} throw new Error('Please choose a regular file with an absolute path.'); }
function valid(k, v) {
  if (!allowed.has(k) || !['string', 'number', 'boolean'].includes(typeof v) || !/^[a-zA-Z0-9_,. -]+$/.test(String(v))) return false;
  if (typeof defaults[k] === 'boolean') return typeof v === 'boolean';
  const choices = { 'flash-attn': ['on', 'off', 'auto'], fit: ['on', 'off'], 'cache-type-k': ['f16', 'q8_0'], 'cache-type-v': ['f16', 'q8_0'], 'spec-type': ['none', ...DRAFTS.map(([, t]) => t), 'draft-simple'], 'load-mode': ['auto', 'mmap'], 'lazy-mode': ['auto', 'on', 'off'], 'split-mode': ['layer', 'none'] };
  if (choices[k]) return choices[k].includes(v);
  if (k === 'tensor-split') return /^\d+(?:\.\d+)?(?:,\d+(?:\.\d+)?)*$/.test(String(v));
  if (k === 'n-gpu-layers' && ['all', 'auto'].includes(v)) return true;
  return Number.isFinite(Number(v)) && (k === 'moe-cache-cpu-share' ? +v >= 0 && +v <= 1 : Number.isSafeInteger(+v) && +v >= (k.startsWith('threads') ? -1 : 0));
}
function sectionsOf(text) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) || [], sections = []; let offset = 0;
  for (let i = 0; i < lines.length; i++) { const line = i ? lines[i] : lines[i].replace(/^\xEF\xBB\xBF/, ''); const m = /^\s*\[([^\]\r\n]+)\]\s*(?:[;#].*)?\r?\n?$/.exec(line); if (m) { let start = offset, own = i > 0 && /^; added by coord-dash\r?\n?$/.test(lines[i - 1]); if (own) start -= lines[i - 1].length; if (sections.length) sections.at(-1).end = start; sections.push({ name: m[1].trim(), start, body: offset + lines[i].length, end: text.length, own }); } offset += lines[i].length; }
  return sections.map((s) => { if (s.own) { const tail = text.slice(s.body, s.end).match(/[^\n]*\n|[^\n]+$/g) || []; while (tail.length && /^[ \t]*(?:[;#][^\r\n]*)?\r?\n?$/.test(tail.at(-1))) s.end -= tail.pop().length; } return { ...s, text: text.slice(s.body, s.end) }; });
}
function entries(text) { const result = Object.create(null); for (const line of text.split(/\r?\n/)) { const m = /^\s*([\w-]+)\s*=\s*(.*?)\s*$/.exec(line); if (m) result[m[1]] = m[2]; } return result; }
function serving(model) {
  if (model.status?.value === 'serving') return true;
  const values = [model.status?.serving, model.serving, model.status?.busy, model.busy, model.status?.requests, model.requests, model.status?.active_requests, model.active_requests, model.status?.n_processing, model.n_processing].filter((v) => typeof v === 'boolean' || typeof v === 'number');
  if (values.some((v) => v > 0)) return true;
  if (values.length || model.status?.value === 'sleeping') return false;
  return null; // A loaded state alone does not promise that unloading is safe.
}
export function estimate({ header, bytes, hardware, context, cacheK = 'q8_0', cacheV = 'q8_0' }) {
  const weights = Number.isFinite(bytes) && bytes >= 0 ? bytes : Infinity, experts = (header.tensors?.perLayer || []).reduce((n, l) => n + (l.experts || 0), 0);
  const h = header.heads, kv = header.headsKv ?? h, layers = header.layers, embedding = header.embedding;
  const bits = { f32: 4, f16: 2, bf16: 2, q8_0: 34 / 32, q4_0: 18 / 32, q4_1: 20 / 32, q5_0: 22 / 32, q5_1: 24 / 32 };
  let cache = null;
  if (Number.isSafeInteger(layers) && layers > 0 && layers <= 65536 && context > 0 && kv && bits[cacheK] && bits[cacheV]) {
    let sum = 0, valid = true, attention = 0;
    for (let i = 0; i < layers; i++) {
      const heads = Array.isArray(h) ? h[i] : h, headsKv = Array.isArray(kv) ? kv[i] : kv;
      if (headsKv === 0) continue;
      const k = header.keyLength || embedding / heads, v = header.valueLength || embedding / heads;
      if (!(headsKv > 0 && Number.isFinite(headsKv) && k > 0 && Number.isFinite(k) && v > 0 && Number.isFinite(v))) { valid = false; break; }
      attention++; sum += headsKv * (k * bits[cacheK] + v * bits[cacheV]);
    }
    if (valid && attention && Number.isFinite(sum * context)) cache = Math.ceil(sum * context);
  }
  const gpu = (hardware.gpus || []).reduce((n, g) => n + Math.max(0, g.free - GiB), 0), ram = Math.max(0, (hardware.ram?.free || 0) - 3 * GiB), need = weights + (cache || 0);
  let fits = 'no'; if (hardware.unified) fits = need <= ram ? 'gpu' : 'no'; else if (gpu && need <= gpu) fits = 'gpu'; else if (gpu && need <= gpu + ram) fits = 'gpu+ram'; else if (need <= ram) fits = 'ram';
  const reason = { gpu: 'The model should fit in graphics memory.', 'gpu+ram': 'The model should fit across graphics and main memory.', ram: 'The model should fit in main memory.', no: 'The model does not appear to fit in the available memory.' }[fits];
  return { weights, experts, cache, fits, reason };
}
const changing = new Map(); // presets file → the change under way
export class Tuner {
  constructor({ server, presets = null, router = null, stateDir, detect = detectHardware, spawn, fetch = globalThis.fetch, now = Date.now, gpuUse, sleep } = {}) { Object.assign(this, { server, presets, router, stateDir, detect, spawn, fetch, now, gpuUse, sleep }); this.runner = new TrialRunner({ server, stateDir, detect, spawn, fetch, now, gpuUse, sleep }); this.running = false; }
  sections() { if (!this.presets || !fs.existsSync(this.presets)) return []; const text = fs.readFileSync(this.presets).toString('latin1'); return sectionsOf(text).filter((s) => s.name !== '*').map((s) => ({ name: Buffer.from(s.name, 'latin1').toString('utf8'), model: entries(s.text).model ? Buffer.from(entries(s.text).model, 'latin1').toString('utf8') : null, own: s.own })); }
  async routerRequest(route, { method = 'GET', body, signal, ms = 10000 } = {}) { return this.runner.request(new URL(route, this.router.url), { method, headers: { Authorization: `Bearer ${await this.router.key()}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }, ms, signal); }
  // One change of the list at a time, from reading it to the router's answer
  alone(work) {
    const key = path.resolve(this.presets || '/');
    const run = (changing.get(key) || Promise.resolve()).then(work);
    changing.set(key, run.catch(() => {}));
    return run;
  }
  preset(o) { return this.alone(() => this.addPreset(o)); }
  remove(name) { return this.alone(() => this.removePreset(name)); }
  async addPreset({ name, file, vision = null, draft = null, args }) {
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,80}$/.test(name)) throw new Error('Please choose a valid preset name.');
    if (!this.presets || !path.isAbsolute(this.presets)) throw new Error('Please choose a presets file.');
    regular(this.presets); regular(file);
    for (const f of [vision, draft]) if (f !== null) regular(f);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Please provide the measured settings.');
    for (const [k, v] of Object.entries(args)) if (!valid(k, v)) throw new Error('A setting cannot be saved.');
    const st = await fsp.stat(this.presets); if (!st.isFile()) throw new Error('Please choose a presets file.');
    const text = (await fsp.readFile(this.presets)).toString('latin1'), sections = sectionsOf(text), matches = sections.filter((s) => s.name === name); if (matches.some((s) => !s.own) || matches.length > 1) throw new Error('That preset name is already in use.');
    const global = Object.assign(Object.create(null), ...sections.filter((s) => s.name === '*').map((s) => entries(s.text))), settings = {};
    if (!path.isAbsolute(this.server || '') || /[\r\n\0]/.test(this.server)) throw new Error('Please choose the server program with an absolute path.');
    const options = await this.runner.help(undefined, this.now() + 10000);
    if (vision && !options.has('mmproj') || draft && !options.has('spec-draft-model')) throw new Error('This program cannot load one of the selected files.');
    for (const [key, value] of Object.entries(global)) {
      const k = canonical(key), negated = key.startsWith('no-') && key !== 'no-host' || ['nkvo', 'nr', 'nocb'].includes(key);
      if (allowed.has(k)) {
        if (options.has(k) && !(k in args)) settings[k] = defaults[k];
        if (key !== k && options.has(k) && (!key.startsWith('no-') || options.has(key))) settings[key] = negated && typeof defaults[k] === 'boolean' ? !(args[k] ?? defaults[k]) : args[k] ?? defaults[k];
      }
      else if (['model', 'mmproj', 'spec-draft-model'].includes(k) && options.has(k)) settings[key] = { model: file, mmproj: vision || '', 'spec-draft-model': draft || '' }[k];
      else if (/^(hf|hf-repo|model-url|spec-draft-hf|mmproj-url)$/.test(k) && value) throw new Error('The shared presets select a download that would change this measurement.');
      else if (/^(device|override-tensor|rpc|numa|lora|control-vector|rope-|yarn-|cpu-|poll|prio|spec-draft-)/.test(k) && value) throw new Error('A shared preset setting would change the measurement and cannot be reset safely.');
    }
    for (const k of Object.keys(args)) if (!options.has(k)) throw new Error('This program no longer offers one of the measured settings.');
    Object.assign(settings, args);
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    delete settings.model;
    if (vision) delete settings.mmproj;
    if (draft) { delete settings['spec-draft-model']; if ('model-draft' in global) settings['model-draft'] = draft; }
    const body = Buffer.from(['; added by coord-dash', `[${name}]`, `model = ${file}`, ...(vision ? [`mmproj = ${vision}`] : []), ...(draft ? [`spec-draft-model = ${draft}`] : []), ...Object.entries(settings).map(([k, v]) => `${k} = ${v}`)].join(nl) + nl, 'utf8').toString('latin1');
    const old = matches[0]; const next = old ? text.slice(0, old.start) + body + text.slice(old.end) : text + (text && !text.endsWith('\n') ? nl : '') + body;
    const backup = `${this.presets}.before-coord-dash-${this.now()}-${crypto.randomBytes(4).toString('hex')}`, temp = `${this.presets}.coord-dash-${crypto.randomBytes(8).toString('hex')}`;
    await fsp.copyFile(this.presets, backup, fs.constants.COPYFILE_EXCL);
    try { await fsp.writeFile(temp, next, { encoding: 'latin1', mode: st.mode & 0o777, flag: 'wx' }); await fsp.chmod(temp, st.mode & 0o777); await fsp.rename(temp, this.presets); if (this.router) { const list = await this.routerRequest('/models?reload=1'); if (!list.data?.some((item) => item.id === name)) throw new Error('The router did not list the new preset.'); } }
    catch (e) { await fsp.copyFile(backup, temp); await fsp.chmod(temp, st.mode & 0o777); await fsp.rename(temp, this.presets); if (this.router) { try { await this.routerRequest('/models?reload=1'); } catch {} } throw new Error('The preset could not be loaded, so the previous file was restored.'); }
    finally {
      await fsp.rm(temp, { force: true });
      const prefix = path.basename(this.presets) + '.before-coord-dash-', dir = path.dirname(this.presets), names = (await fsp.readdir(dir)).filter((n) => n.startsWith(prefix)); const stats = await Promise.all(names.map(async (n) => ({ n, time: (await fsp.stat(path.join(dir, n))).mtimeMs }))); stats.sort((a, b) => b.time - a.time || Number(path.join(dir, b.n) === backup) - Number(path.join(dir, a.n) === backup)); for (const item of stats.slice(5)) await fsp.rm(path.join(dir, item.n), { force: true });
    }
    return { name, backup };
  }
  async removePreset(name) { if (!this.presets) throw new Error('Please choose a presets file.'); const text = (await fsp.readFile(this.presets)).toString('latin1'), matches = sectionsOf(text).filter((s) => s.name === name); if (matches.length !== 1 || !matches[0].own) throw new Error('Only presets added by coord-dash can be removed.'); const s = matches[0], temp = `${this.presets}.coord-dash-${crypto.randomBytes(8).toString('hex')}`, mode = (await fsp.stat(this.presets)).mode & 0o777; try { await fsp.writeFile(temp, text.slice(0, s.start) + text.slice(s.end), { encoding: 'latin1', mode, flag: 'wx' }); await fsp.chmod(temp, mode); await fsp.rename(temp, this.presets); } finally { await fsp.rm(temp, { force: true }); } if (this.router) { try { await this.routerRequest('/models?reload=1'); } catch { throw new Error('It is taken out of the list, but llama.cpp’s server could not be told. It is gone when the server is started again.'); } } }
  async tune({ file, vision = null, draft = null, context, use = 'chat', minutes = 25, signal, onEvent = () => {} } = {}) {
    if (this.running) throw new Error('A measurement is already running.');
    this.running = true;
    const trials = [], notes = [], finish = (best) => ({ ok: !!best, args: best?.args || {}, speed: { read: best?.read || 0, write: best?.write || 0 }, context: best?.args['ctx-size'] || 0, trials, notes });
    const emit = (event) => onEvent(event), note = (text) => { notes.push(text); emit({ kind: 'note', text }); };
    try {
      regular(file);
      for (const f of [vision, draft]) if (f !== null) regular(f);
      if (!path.isAbsolute(this.server || '') || /[\r\n\0]/.test(this.server)) throw new Error('Please choose the server program with an absolute path.');
      if (!Number.isSafeInteger(context) || context < 1 || !['coding', 'chat', 'long'].includes(use) || !Number.isFinite(minutes) || minutes <= 0) throw new Error('Please choose a context, a use and a positive measurement time.');
      const deadline = this.now() + minutes * 60000;
      this.runner.check(signal, deadline);
      // A loaded model may be answering somebody. The list doesn't tell; its slots do (asked without loading it).
      const busy = async (m) => {
        const known = serving(m);
        if (known !== null || m.status?.value !== 'loaded') return known;
        try {
          const slots = await this.routerRequest(`/slots?model=${encodeURIComponent(m.id)}&autoload=false`, { signal, ms: Math.max(1, Math.min(10000, deadline - this.now())) });
          return Array.isArray(slots) && slots.length && slots.every((x) => typeof x?.is_processing === 'boolean') ? slots.some((x) => x.is_processing) : null;
        } catch { this.runner.check(signal, deadline); return null; } // turned off there: wait until it sleeps
      };
      const clearRouter = async () => { if (this.router) {
        const waitBy = Math.min(deadline, this.now() + 420000);
        while (true) {
          this.runner.check(signal, deadline);
          const list = await this.routerRequest('/models', { signal, ms: Math.min(10000, deadline - this.now()) });
          if (!Array.isArray(list.data)) throw new Error('The router did not provide its model states.');
          const active = list.data.filter((m) => !['unloaded', 'incomplete', 'failed'].includes(m.status?.value));
          if (!active.length) break;
          const states = await Promise.all(active.map(busy));
          const idle = active.filter((m, i) => ['loaded', 'sleeping'].includes(m.status?.value) && states[i] === false);
          for (const model of idle) await this.routerRequest('/models/unload?wait=1', { method: 'POST', body: { model: model.id }, signal, ms: Math.max(1, Math.min(300000, deadline - this.now())) });
          if (idle.length < active.length) { if (this.now() >= waitBy) throw new Error(states.includes(true) ? 'Another model is still serving a request, so the measurement could not start.' : 'The router has not confirmed that its models are idle, so the measurement could not start.'); emit({ kind: 'wait', text: 'Waiting for the router to confirm that its models are idle.' }); await this.runner.pause(Math.min(1000, waitBy - this.now()), signal); continue; }
          if (this.now() >= waitBy) throw new Error('The router could not free its models in time.');
          await this.runner.pause(100, signal);
        }
      } };
      await clearRouter();
      let header = await readGguf(fileReader(file)), bytes = 0;
      const parts = [file], split = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/.exec(file);
      if (header.splitCount > 1) {
        if (!split || +split[3] !== header.splitCount) throw new Error('Please choose a complete set of model parts.');
        parts.splice(0, 1, ...Array.from({ length: header.splitCount }, (_, i) => `${split[1]}-${String(i + 1).padStart(5, '0')}-of-${split[3]}.gguf`));
        const layers = []; let other = 0, tensorBytes = 0;
        for (const part of parts) { regular(part); const h = part === file ? header : await readGguf(fileReader(part)); if ((h.arch !== null && h.arch !== header.arch) || h.splitCount !== header.splitCount) throw new Error('The model parts do not belong together.'); h.tensors.perLayer.forEach((l, i) => { layers[i] ||= { all: 0, experts: 0 }; layers[i].all += l.all; layers[i].experts += l.experts; }); other += h.tensors.other; tensorBytes += h.tensors.bytes; }
        header = { ...header, tensors: { ...header.tensors, perLayer: layers, other, bytes: tensorBytes } };
      }
      for (const part of [...parts, ...(vision ? [vision] : [])]) bytes += (await fsp.stat(part)).size;
      const machine = await this.detect(), max = header.contextMax > 0 ? header.contextMax : Infinity;
      const visible = process.env.CUDA_VISIBLE_DEVICES;
      if (machine.platform !== 'darwin' && visible !== undefined && /^\s*(?:-1|\d+(?:\s*,\s*\d+)*)?\s*$/.test(visible)) {
        const byIndex = new Map(machine.gpus.map((g) => [g.index, g]));
        machine.gpus = visible.split(',').filter((s) => s.trim()).map((s) => byIndex.get(Number(s))).filter(Boolean);
      }
      const ctx = Math.min(Math.ceil(context / 1024) * 1024, max);
      if (ctx < 1024) throw new Error('This model has too little context for a useful measurement.');
      if (ctx < context) note('The requested context exceeds the model limit, so its largest supported context will be measured.');
      const initial = estimate({ header, bytes, hardware: machine, context: ctx }); note(initial.reason);
      if (initial.fits === 'no') return finish();
      if (initial.cache === null) note('The model does not describe its attention memory fully, so memory use must be checked during each try.');
      const options = await this.runner.help(signal, deadline), filter = (a) => Object.fromEntries(Object.entries(a).filter(([k]) => allowed.has(k) && options.has(k)));
      for (const k of ['flash-attn', 'cache-type-k', 'cache-type-v', 'n-gpu-layers', 'ubatch-size']) if (!options.has(k)) note(`This program does not offer ${k}, so its default will be measured.`);
      if (vision && !options.has('mmproj')) throw new Error('This program cannot load the selected vision file.');
      const base = filter({ ...defaults, 'ctx-size': ctx, 'flash-attn': 'on', 'cache-type-k': 'q8_0', 'cache-type-v': 'q8_0', 'n-gpu-layers': initial.fits !== 'ram' && (machine.gpus.length || machine.unified) ? 'all' : 0, threads: machine.cpu.cores, 'threads-batch': machine.cpu.cores });
      if (machine.gpus.length > 1 && options.has('tensor-split')) base['tensor-split'] = machine.gpus.map((g) => Math.max(1, Math.floor(g.free / 1024 ** 2))).join(',');
      const cost = (r) => { const [read, write] = { coding: [6000, 900], chat: [800, 400], long: [30000, 700] }[use]; return read / r.read + write / r.write; };
      const room = (r) => (r.ram || 0) + machine.gpus.reduce((n, g, i) => n + g.total - (r.gpu[i] || 0), 0);
      const rank = (a, b) => Math.abs(cost(a) / cost(b) - 1) <= 0.03 ? room(b) - room(a) : cost(a) - cost(b);
      const winners = () => trials.filter((r) => r.ok && !r.repeat).sort(rank);
      const seen = new Set();
      const attempt = async (args, repeat = false) => {
        args = filter(args); const key = JSON.stringify(args);
        if ((!repeat && seen.has(key)) || trials.length >= 16 || this.now() >= deadline || signal?.aborted) return null;
        await clearRouter(); this.runner.check(signal, deadline);
        seen.add(key); const n = trials.length + 1;
        emit({ kind: 'trial', n, args, text: `Try ${n}: measuring this setting.` });
        const guard = this.router ? async () => { const list = await this.routerRequest('/models', { signal, ms: Math.max(1, Math.min(10000, deadline - this.now())) }); if (!Array.isArray(list.data) || list.data.some((m) => !['unloaded', 'incomplete', 'failed'].includes(m.status?.value))) throw new Error('Another model was loaded during this measurement.'); } : null;
        const result = await this.runner.run({ args, file: parts[0], vision, draft, signal, deadline, hardware: machine, guard });
        if (repeat) Object.defineProperty(result, 'repeat', { value: true });
        trials.push(result);
        const placement = args['cpu-moe'] ? 'all layers of experts in main memory' : args['n-cpu-moe'] ? `${args['n-cpu-moe']} of ${header.layers} layers of experts in main memory` : `${args['n-gpu-layers'] ?? 'the default number of'} layers in graphics memory`;
        emit({ kind: 'trial', n, args, result, text: result.ok ? `Try ${n}: ${placement}: reads ${result.read.toFixed(1)}, writes ${result.write.toFixed(1)} tokens per second.` : `Try ${n}: ${result.why}` });
        return result;
      };
      const layers = header.layers || header.tensors.perLayer.length || 1, gpuRoom = machine.gpus.reduce((n, g) => n + Math.max(0, g.free - GiB), 0), cache = initial.cache || 0;
      if (initial.fits === 'gpu' || initial.fits === 'ram') {
        for (const ub of [512, 1024, 2048]) await attempt({ ...base, 'ubatch-size': ub });
        const best = winners()[0], full = estimate({ header, bytes, hardware: machine, context: ctx, cacheK: 'f16', cacheV: 'f16' });
        if (best && full.fits === initial.fits) await attempt({ ...best.args, 'cache-type-k': 'f16', 'cache-type-v': 'f16' });
        if (!winners().length && machine.gpus.length) for (const fewer of [2, 4]) await attempt(initial.experts && options.has('n-cpu-moe') ? { ...base, 'n-cpu-moe': Math.min(layers, fewer) } : { ...base, 'n-gpu-layers': Math.max(0, layers - fewer) });
      } else if (initial.experts > 0 && (options.has('n-cpu-moe') || options.has('cpu-moe'))) {
        const scale = bytes / Math.max(1, header.tensors.bytes), sizes = header.tensors.perLayer.map((l) => l.experts * scale);
        let cpu = 0, need = bytes + cache;
        while (cpu < layers && need > gpuRoom) { need -= sizes[cpu] ?? 0; cpu++; }
        if (options.has('n-cpu-moe')) for (const n of [cpu, Math.max(0, cpu - 2), Math.min(layers, cpu + 2)]) await attempt({ ...base, 'n-cpu-moe': n });
        else await attempt({ ...base, 'cpu-moe': true });
        if (options.has('cpu-moe') && options.has('moe-cache-mib')) {
          const left = Math.max(0, gpuRoom - (bytes - initial.experts * scale) - cache);
          for (const fraction of [0.6, 0.9]) for (const share of [0, 0.5]) { const mib = Math.floor(left * fraction / 1024 ** 2); if (mib > 0) await attempt({ ...base, 'cpu-moe': true, 'moe-cache-mib': mib, 'moe-cache-cpu-share': share }); }
        }
        if (!winners().length) await attempt({ ...base, 'cpu-moe': true, 'n-cpu-moe': layers, 'n-gpu-layers': Math.max(0, Math.min(layers, Math.floor((gpuRoom - cache) * layers / Math.max(1, bytes - initial.experts * scale)))) });
      } else {
        const sizes = header.tensors.perLayer.map((l) => l.all * bytes / Math.max(1, header.tensors.bytes));
        let n = 0, used = header.tensors.other * bytes / Math.max(1, header.tensors.bytes) + cache;
        for (const size of [...sizes].reverse()) { if (used + size > gpuRoom) break; used += size; n++; }
        if (!sizes.length) n = Math.max(0, Math.min(layers, Math.floor((gpuRoom - cache) / (bytes / layers))));
        for (const count of [n, Math.max(0, n - 2), Math.min(layers, n + 2)]) await attempt({ ...base, 'n-gpu-layers': count });
        if (options.has('n-cpu-ffn')) await attempt({ ...base, 'n-cpu-ffn': Math.min(layers, Math.ceil((bytes + cache - gpuRoom) / Math.max(1, bytes / layers * 0.65))) });
      }
      let best = winners()[0];
      if (best && machine.cpu.threads > machine.cpu.cores && initial.fits !== 'gpu') await attempt({ ...best.args, threads: machine.cpu.threads, 'threads-batch': machine.cpu.threads });
      best = winners()[0];
      let draftBaseline = null;
      if (draft && best && options.has('spec-type') && options.has('spec-draft-model') && options.has('spec-draft-n-max')) {
        const dh = await readGguf(fileReader(draft)), type = draftType(`${dh.arch} ${dh.name} ${path.basename(draft)}`), baseline = best;
        draftBaseline = baseline;
        for (const n of [2, 4]) { const r = await attempt({ ...baseline.args, 'spec-type': type, 'spec-draft-n-max': n }); if (r?.ok && r.write < baseline.write * 1.05) { r.ok = false; r.why = 'Drafting did not make writing at least five percent faster.'; } }
      } else if (draft) note('Drafting could not be compared with the options offered by this program.');
      best = winners()[0]; let proposed = null;
      if (best) {
        const baseline = best;
        for (const factor of [2, 1.5]) {
          const bigger = Math.min(max, Math.ceil(ctx * factor / 1024) * 1024);
          if (bigger <= ctx || trials.length >= 12) continue;
          const e = estimate({ header, bytes, hardware: machine, context: bigger, cacheK: best.args['cache-type-k'], cacheV: best.args['cache-type-v'] });
          if (e.fits === 'no') continue;
          const r = await attempt({ ...baseline.args, 'ctx-size': bigger });
          if (r?.ok && r.write > baseline.write * 0.92) { proposed = r; break; }
          if (r?.ok) { r.ok = false; r.why = 'The larger context lost eight percent or more of writing speed.'; }
        }
      }
      const finalists = [...new Set([proposed, ...winners()].filter(Boolean))].slice(0, 2);
      const repeated = new Map();
      const median = (values) => { values.sort((a, b) => a - b); const middle = Math.floor(values.length / 2); return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2; };
      for (const first of finalists) {
        const samples = [first];
        for (let i = 0; i < 2; i++) { const again = await attempt(first.args, true); if (!again) break; if (!again.ok) { first.ok = false; first.why = 'This setting could not be repeated safely.'; break; } samples.push(again); }
        if (first.ok) repeated.set(first, { ...first, read: median(samples.map((r) => r.read)), write: median(samples.map((r) => r.write)), ram: Math.min(...samples.map((r) => r.ram)), gpu: first.gpu.map((_, i) => Math.max(...samples.map((r) => r.gpu[i]))) });
      }
      const measured = (r) => repeated.get(r) || r;
      if (draftBaseline) for (const r of winners()) if (r.args['spec-type'] !== 'none' && measured(r).write < measured(draftBaseline).write * 1.05) { r.ok = false; r.why = 'Drafting did not keep its five percent gain when repeated.'; }
      best = winners().filter((r) => r.args['ctx-size'] === ctx).map(measured).sort(rank)[0];
      if (proposed?.ok && best && measured(proposed).write > best.write * 0.92) { best = measured(proposed); note(`A context of ${best.args['ctx-size']} tokens kept writing speed within eight percent.`); }
      if (signal?.aborted) { note('The measurement was stopped.'); return finish(); }
      if (this.now() >= deadline) note('The measurement reached its time limit.');
      if (!best) note('No setting could be measured safely.');
      return finish(best);
    } catch (e) { note(signal?.aborted ? 'The measurement was stopped.' : e.message || 'The measurement could not be completed.'); return finish(); }
    finally { this.running = false; }
  }
}
