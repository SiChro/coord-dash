// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Model files on this machine and llama.cpp's server, for the setup assistant (src/helper.js):
// what is there, what fits, download, measure, offer. Puts together src/hub.js (Hugging Face),
// src/gguf.js (reads a model file's header), src/hardware.js and src/tuner.js.
//
// Where things are comes from "models" in config.json ({ dir, server, presets }), else from the
// llama-server that is running here as your own user, else ~/models. A model never names a program or
// a folder to use: it can only choose among files found below `dir`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fail } from './llm.js';
import { fileReader, readGguf } from './gguf.js';
import { hardware } from './hardware.js';
import { DenyList } from './paths.js';
import { Hub } from './hub.js';
import { estimate, Tuner } from './tuner.js';

const GB = 1e9;
const FILLER = /^(a|an|the|for|and|with|my|me|most|popular|best|good|great|newest|latest|fast|local|model|models|version|llm|ai|gguf|download)$/i;
const ADDON = /(?:^|[^a-z0-9])(?:lora|adapter|imatrix|control-vector)(?:$|[^a-z0-9])/i; // not a model by itself
const UNIT = 'coord-dash-measure';
const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const isDir = (f) => { try { return fs.statSync(f).isDirectory(); } catch { return false; } };
const out = (file, args) => new Promise((ok) => { execFile(file, args, { timeout: 5000, maxBuffer: 4e6 }, (e, o) => ok(e ? '' : String(o))); });

// The llama-server that runs as this user → { server, presets, dir } (what it was started with), or {}
export async function runningServer({ proc = '/proc', uid = process.getuid?.() } = {}) {
  const read = (pid, cwd, args) => {
    const at = (f) => (f && (path.isAbsolute(f) || cwd) ? path.resolve(cwd || '/', f) : null);
    const after = (...names) => { for (const n of names) { const i = args.indexOf(n); if (i > 0) return args[i + 1]; const x = args.find((a) => a.startsWith(`${n}=`)); if (x) return x.slice(n.length + 1); } return null; };
    let server = at(args[0]);
    if (pid && !args[0].includes('/')) try { server = fs.readlinkSync(path.join(proc, pid, 'exe')); } catch { /* not readable */ } // found through PATH
    return server && isFile(server) ? { server, presets: at(after('--models-preset')), dir: at(after('--models-dir')) } : null;
  };
  if (process.platform === 'linux') {
    let pids = [];
    try { pids = fs.readdirSync(proc).filter((d) => /^\d+$/.test(d)); } catch { /* not readable */ }
    let best = null;
    for (const pid of pids) {
      try {
        if (fs.statSync(path.join(proc, pid)).uid !== uid) continue;
        const args = fs.readFileSync(path.join(proc, pid, 'cmdline'), 'utf8').split('\0').filter(Boolean);
        if (path.basename(args[0] || '') !== 'llama-server') continue;
        const x = read(pid, fs.readlinkSync(path.join(proc, pid, 'cwd')), args);
        if (x && (!best || (x.presets && !best.presets))) best = x; // a router starts more of them: the one with the list counts
      } catch { /* ended meanwhile */ }
    }
    return best || {};
  }
  for (const l of (await out('ps', ['-axo', 'uid=,args='])).split('\n')) {
    const m = /^\s*(\d+)\s+(.*\/llama-server)(?:\s+(.*))?$/.exec(l) || /^\s*(\d+)\s+(\S*llama-server)(?:\s+(.*))?$/.exec(l);
    if (m && Number(m[1]) === uid) { const x = read(null, null, [m[2], ...(m[3] || '').split(/\s+/)]); if (x) return x; }
  }
  return {};
}

// On Linux with systemd a measurement gets a scope of its own: the limits of coord-dash's service
// (little memory, a part of the processor) are not for a big model, and it ends by itself if
// coord-dash is gone.
export function outside({ run = spawn, seconds = 3600, platform = process.platform, env = process.env } = {}) {
  let n = 0;
  if (platform !== 'linux' || !isFile('/usr/bin/systemd-run') || !env.XDG_RUNTIME_DIR) return run;
  const bus = Object.fromEntries(['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].filter((k) => env[k]).map((k) => [k, env[k]]));
  return (file, args, opts) => run('/usr/bin/systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=${UNIT}-${process.pid}-${++n}`, `--property=RuntimeMaxSec=${seconds}`, '--', file, ...args], { ...opts, env: { ...opts?.env, ...bus } });
}

export class LocalModels {
  constructor(cfg, { llm, fetch: f = globalThis.fetch, find = runningServer, detect = hardware, hub = null, tuner = null } = {}) {
    Object.assign(this, { cfg, llm, fetch: f, find, detect, headers: new Map() });
    this._hub = hub;
    this._tuner = tuner;
    this.deny = new DenyList(cfg);
  }

  // { dir, server, presets }: what is not known is null
  async place() {
    const set = this.cfg.models || {};
    const seen = set.server && set.presets && set.dir ? {} : await this.find();
    const home = path.join(os.homedir(), 'models');
    const presets = set.presets || seen.presets || null;
    return { dir: set.dir || (seen.dir && isDir(seen.dir) ? seen.dir : home), server: set.server || seen.server || null, presets: presets && isFile(presets) ? presets : null };
  }

  async hub() {
    if (!this._hub) {
      const { dir } = await this.place();
      this._hub = new Hub({ dir: isDir(dir) ? fs.realpathSync(dir) : dir, stateDir: path.join(this.cfg.stateDir, 'models'), fetch: this.fetch });
    }
    return this._hub;
  }

  // Unfinished downloads go on after a restart. (Without any there is nothing to set up.)
  async resume() { if (fs.existsSync(path.join(this.cfg.stateDir, 'models', 'downloads.json'))) await (await this.hub()).resumeAll(); }

  async tuner() {
    const { server, presets } = await this.place();
    if (this._tuner) return this._tuner;
    if (!server) throw fail('llama.cpp’s server (llama-server) was not found on this machine. Start it, or put its path into config.json: "models": { "server": "/path/to/llama-server" }.', 409);
    const url = this.cfg.ask.llamaCpp;
    return new Tuner({ server, presets, router: url && presets ? { url, key: () => this.llm.key() || '' } : null, stateDir: path.join(this.cfg.stateDir, 'models'), spawn: outside() });
  }

  async hardware() {
    const [h, place] = await Promise.all([this.detect(), this.place()]);
    let free = null;
    try { let d = place.dir; while (!fs.existsSync(d)) d = path.dirname(d); const s = fs.statfsSync(d); free = s.bavail * s.bsize; } catch { /* unknown */ }
    return { ...h, disk: { dir: place.dir, free }, llamaCpp: { found: !!place.server, list: !!place.presets, address: !!this.cfg.ask.llamaCpp } };
  }

  // Model files below the folder, without following links: [{ file, name, bytes, kind, parts }]
  async files() {
    const { dir } = await this.place();
    const list = [];
    const walk = (d, deep) => {
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const f = path.join(d, e.name);
        if (e.isDirectory() && deep < 5 && !e.name.startsWith('.')) walk(f, deep + 1);
        else if (e.isFile() && /\.gguf$/i.test(e.name) && list.length < 2000) list.push({ file: f, bytes: fs.statSync(f).size });
      }
    };
    walk(isDir(dir) ? fs.realpathSync(dir) : dir, 0);
    const sets = new Map();
    for (const x of list) {
      const m = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(x.file);
      const key = m ? `${m[1]}-${m[3]}` : x.file;
      const s = sets.get(key) || { bytes: 0, parts: 0, of: m ? Number(m[3]) : 1 };
      s.bytes += x.bytes;
      s.parts++;
      if (!m || Number(m[2]) === 1) s.file = x.file;
      sets.set(key, s);
    }
    const root = isDir(dir) ? fs.realpathSync(dir) : dir;
    const kind = (n) => (/mmproj/i.test(n) ? 'vision' : ADDON.test(n) ? 'addon' : /(?:^|[^a-z0-9])(?:mtp|draft|eagle|dflash)(?:$|[^a-z0-9])/i.test(n) ? 'draft' : 'model');
    return [...sets.values()].filter((s) => s.file && s.parts === s.of).map((s) => ({ file: s.file, name: path.relative(root, s.file), bytes: s.bytes, kind: kind(path.basename(s.file)) }))
      .filter((x) => !this.deny.named(x.name)).map((x) => (x.kind === 'model' && x.bytes < 2e9 && ADDON.test(path.dirname(x.name)) ? { ...x, kind: 'addon' } : x))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // One of these files by the name shown in the list: nothing else can be named
  async pick(name, kind = null) {
    const f = (await this.files()).find((x) => x.name === name && (!kind || x.kind === kind));
    if (!f) throw fail(`There is no ${kind === 'model' || !kind ? 'model' : kind} file “${String(name).slice(0, 200)}” in the folder of models. Use a name from local_models.`, 404);
    return f;
  }

  async header(key, read) {
    if (!this.headers.has(key)) {
      if (this.headers.size > 200) this.headers.clear();
      this.headers.set(key, await readGguf(read));
    }
    return this.headers.get(key);
  }

  about(h) { return { architecture: h.arch, parameters: h.parameters, layers: h.layers, longestContext: h.contextMax, experts: h.experts || 0 }; }

  // What there is: files with the entry of llama.cpp's list that uses them
  async overview() {
    const [files, place] = await Promise.all([this.files(), this.place()]);
    let sections = [];
    if (place.presets) { try { sections = new Tuner({ server: place.server, presets: place.presets, stateDir: this.cfg.stateDir }).sections(); } catch { /* shown as not offered */ } }
    const base = path.dirname(place.presets || '/');
    const real = (f) => { try { return fs.realpathSync(path.resolve(base, f)); } catch { return null; } };
    const used = sections.map((s) => ({ ...s, real: s.model ? real(s.model) : null }));
    return files.map((f) => ({ ...f, offeredAs: used.filter((s) => s.real === f.file).map((s) => ({ name: s.name, own: s.own })) }));
  }

  async search({ query, sort = 'downloads' }) {
    const hub = await this.hub();
    const words = String(query).split(/\s+/).filter((w) => !FILLER.test(w)).join(' ') || query;
    const found = await hub.search({ query: words, sort, limit: 12 });
    return { searched: found.searched || words, found: found.map(({ repo, downloads, likes, updated, gated, license }) => ({ repo, downloads, likes, updated: updated.slice(0, 10), license, ...(gated ? { needsAccount: true } : {}) })) };
  }

  // The files of a repository, each with whether it fits here with this context
  async repo(repo, context = 32768) {
    const hub = await this.hub();
    const [a, hw] = await Promise.all([hub.files(repo), this.hardware()]);
    const models = a.groups.filter((g) => g.kind === 'model' && !ADDON.test(g.id)).sort((x, y) => x.bytes - y.bytes);
    const mid = models[models.length >> 1];
    let head = null;
    let why = '';
    if (models.length && !a.gated) {
      // one header is enough: the variants differ in size, not in their build
      const f = mid.files[0];
      try { head = await this.header(`${a.revision}/${f.path}`, (start, length) => hub.range(repo, a.revision, f.path, start, Math.min(length, 32 * 1024 * 1024))); } catch (e) { why = e.message; }
    }
    const groups = a.groups.filter((g) => ['vision', 'draft'].includes(g.kind) || models.includes(g)).map((g) => {
      if (g.kind !== 'model' || !head) return { id: g.id, kind: g.kind, quant: g.quant, bytes: g.bytes };
      const scale = g.bytes / mid.bytes;
      const e = estimate({ header: { ...head, tensors: { ...head.tensors, perLayer: (head.tensors?.perLayer || []).map((l) => ({ ...l, experts: (l.experts || 0) * scale })) } }, bytes: g.bytes, hardware: hw, context });
      return { id: g.id, kind: g.kind, quant: g.quant, bytes: g.bytes, needs: e.cache === null ? null : g.bytes + e.cache, fits: e.fits, why: e.reason };
    });
    return { repo, revision: a.revision, license: a.license, needsAccount: a.gated, model: head ? this.about(head) : null, ...(why ? { problem: why } : {}), context, files: groups, about: a.about.slice(0, 1800) };
  }

  // → { id, repo, files, bytes, dir } for the confirmation; begin(): start it
  async plan({ repo, files }) {
    const hub = await this.hub();
    const a = await hub.files(repo);
    if (a.gated) throw fail('This model needs an account on Hugging Face and acceptance of its terms. coord-dash downloads without an account. Choose another repository.', 409);
    const groups = [].concat(files || []).map((id) => { const g = a.groups.find((x) => x.id === id); if (!g) throw fail(`“${String(id).slice(0, 200)}” is not a file of ${repo}. Use an id from model_files.`, 404); return g; });
    if (!groups.length) throw fail('Say which files: ids from model_files.', 400);
    const bytes = groups.reduce((n, g) => n + g.bytes, 0);
    const { disk } = await this.hardware();
    const keep = 20 * GB;
    if (disk.free !== null && disk.free < bytes + keep) throw fail(`Not enough space: ${(bytes / GB).toFixed(1)} GB are needed and ${(disk.free / GB).toFixed(1)} GB are free; 20 GB always stay free.`, 409);
    return { repo, revision: a.revision, license: a.license, groups, bytes, dir: disk.dir, free: disk.free, begin: () => hub.start({ repo, revision: a.revision, files: groups.flatMap((g) => g.files), keep }) };
  }
}
