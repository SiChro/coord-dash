// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Models on this computer, for the setup: finds an engine that is already there (llama.cpp's server,
// Ollama), or installs llama.cpp from its own releases on GitHub, checked against the checksums GitHub
// gives, into your home folder. No root, nothing outside ~/.local/share/coord-dash.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';

const REPO = 'https://api.github.com/repos/ggml-org/llama.cpp/releases';
const FROM = 'https://github.com/ggml-org/llama.cpp/releases/download/';
const GB = 1e9;

// Models to begin with, the most capable first: known makers of files, usual sizes. The first that
// fits this computer is proposed. (Later the setup assistant finds and measures any other.)
export const STARTERS = [
  { repo: 'unsloth/Qwen4-35B-A3B-GGUF', name: 'qwen4-35b', title: 'Qwen4 35B (A3B)', about: 'very capable, also for programming; a mixture of experts, so it may use normal memory too' },
  { repo: 'unsloth/Qwen3.5-9B-GGUF', name: 'qwen3.5-9b', title: 'Qwen3.5 9B', about: 'good for chats and simple tasks' },
  { repo: 'unsloth/Qwen3.5-4B-GGUF', name: 'qwen3.5-4b', title: 'Qwen3.5 4B', about: 'small and quick; for short chats' },
];

// --- what is already there ------------------------------------------------------------------

// llama.cpp's servers that answer here → [{ url, key: needs one, file, keyFile, models }]
export async function findLlama(sys, { ports = [9931, 8080, 8081] } = {}) {
  const seen = [];
  const ps = await sys.run('ps', ['-axo', 'args=']);
  for (const l of ps.out.split('\n')) {
    const m = /^(\S*llama-server)\s(.*)$/.exec(l.trim());
    if (!m) continue;
    const arg = (n) => new RegExp(`--${n}[= ](\\S+)`).exec(m[2])?.[1] || null;
    if (/--alias\s/.test(m[2]) && /--port 0\b/.test(m[2])) continue; // started by another one, for a single model
    seen.push({ port: Number(arg('port')) || 9931, file: m[1].startsWith('/') ? m[1] : null, keyFile: arg('api-key-file'), presets: arg('models-preset') });
  }
  const out = [];
  for (const port of new Set([...seen.map((x) => x.port), ...ports])) {
    const url = `http://127.0.0.1:${port}`;
    const r = await sys.get(`${url}/health`);
    if (!r || !/llama\.cpp/i.test(r.headers.get('server') || '')) continue;
    const m = await sys.get(`${url}/v1/models`);
    out.push({ ...(seen.find((x) => x.port === port) || { file: null, keyFile: null, presets: null }), url, key: m?.status === 401, models: m?.status === 200 ? count(m.text, 'data') : null });
  }
  return out;
}
const count = (text, k) => { try { return JSON.parse(text)[k].length; } catch { return null; } };

export async function findOllama(sys, url = 'http://127.0.0.1:11434') {
  const r = await sys.get(`${url}/api/tags`);
  const models = r?.status === 200 ? count(r.text, 'models') : null;
  return models === null ? null : { url, models };
}

// --- which build ----------------------------------------------------------------------------

// The graphics here, as far as it decides about the build → { nvidia: [major, minor] | null, vulkan }
export async function graphics(sys, gpus = []) {
  const smi = sys.find('nvidia-smi');
  const m = smi ? /CUDA[A-Z ]* Version:\s*(\d+)\.(\d+)/i.exec((await sys.run(smi)).out) : null;
  const lib = await sys.run(fs.existsSync('/sbin/ldconfig') ? '/sbin/ldconfig' : 'ldconfig', ['-p']);
  return { nvidia: m ? [Number(m[1]), Number(m[2])] : null, gpu: gpus.length > 0, vulkan: /libvulkan\.so\.1/.test(lib.out) };
}

// The builds to try, best first → [{ kind, names: [archive, …] }]
export function choices(names, { platform, arch, musl = false }, g = {}) {
  const a = { x64: 'x64', arm64: 'arm64' }[arch];
  const one = (re) => names.find((n) => re.test(n));
  if (platform === 'darwin') { const n = a === 'arm64' && one(/^llama-b\d+-bin-macos-arm64\.tar\.gz$/); return n ? [{ kind: 'Apple graphics (Metal)', names: [n] }] : []; }
  if (platform !== 'linux' || !a || musl) return []; // Alpine and the like: the ready-made programs don't run there
  const out = [];
  if (g.nvidia) {
    const all = names.map((n) => new RegExp(`^llama-b\\d+-bin-ubuntu-cuda-(\\d+)\\.(\\d+)-${a}\\.tar\\.gz$`).exec(n)).filter(Boolean).map((m) => ({ n: m[0], v: [Number(m[1]), Number(m[2])] }))
      .sort((x, y) => y.v[0] - x.v[0] || y.v[1] - x.v[1]);
    // The driver says up to which version it goes; within the same first number an older one works too
    const fits = [...all.filter((x) => x.v[0] < g.nvidia[0] || (x.v[0] === g.nvidia[0] && x.v[1] <= g.nvidia[1])), ...all.filter((x) => x.v[0] === g.nvidia[0] && x.v[1] > g.nvidia[1]).reverse()];
    const best = fits.find((x) => names.includes(`cudart-${x.n}`));
    if (best) out.push({ kind: `NVIDIA graphics (CUDA ${best.v.join('.')})`, names: [best.n, `cudart-${best.n}`] });
  }
  if (g.gpu && g.vulkan) { const n = one(new RegExp(`^llama-b\\d+-bin-ubuntu-vulkan-${a}\\.tar\\.gz$`)); if (n) out.push({ kind: 'graphics card (Vulkan)', names: [n] }); }
  const cpu = one(new RegExp(`^llama-b\\d+-bin-ubuntu-${a}\\.tar\\.gz$`));
  if (cpu) out.push({ kind: 'processor only', names: [cpu] });
  return out;
}

// The files of the newest released version → { tag, files: Map(name → { url, bytes, sha256 }) }
export async function release(sys) {
  const json = async (url) => {
    let r;
    try { r = await sys.fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'coord-dash-setup' }, signal: AbortSignal.timeout(20000) }); } catch { throw new Error('GitHub can’t be reached. Is this computer online?'); }
    if (r.status === 403 || r.status === 429) throw new Error('GitHub answers only a few questions per hour without an account. Try again in an hour.');
    if (!r.ok) throw new Error(`GitHub answered with an error (${r.status}).`);
    return r;
  };
  let rel = await (await json(`${REPO}/latest`)).json();
  // A released version only names the build it was made from; the programs are with that build
  const pointer = rel.assets?.find((a) => a.name === 'nightly-tag.txt');
  if (pointer && !rel.assets.some((a) => /^llama-b\d+-bin-/.test(a.name))) {
    const tag = (await (await json(`${FROM}${encodeURIComponent(rel.tag_name)}/nightly-tag.txt`)).text()).trim();
    if (!/^b\d{3,8}$/.test(tag)) throw new Error('llama.cpp’s release looks different from what this setup knows.');
    rel = await (await json(`${REPO}/tags/${tag}`)).json();
  }
  const files = new Map();
  for (const a of rel.assets || []) {
    const sha256 = /^sha256:([0-9a-f]{64})$/.exec(a.digest || '')?.[1];
    if (sha256 && /^[\w.-]+$/.test(a.name) && String(a.browser_download_url).startsWith(FROM)) files.set(a.name, { url: a.browser_download_url, bytes: a.size, sha256 });
  }
  if (!/^[\w.-]+$/.test(rel.tag_name || '') || !files.size) throw new Error('llama.cpp’s release looks different from what this setup knows.');
  return { tag: rel.tag_name, files };
}

// --- install --------------------------------------------------------------------------------

const walk = (dir, deep = 0) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (deep < 4 ? walk(path.join(dir, e.name), deep + 1) : []) : [path.join(dir, e.name)]));

async function download(sys, file, target, progress) {
  const r = await sys.fetch(file.url, { headers: { 'User-Agent': 'coord-dash-setup' }, signal: AbortSignal.timeout(2 * 3600e3) });
  if (!r.ok || !r.body) throw new Error(`The download failed (${r.status}).`);
  const hash = crypto.createHash('sha256');
  let done = 0;
  await pipeline(Readable.fromWeb(r.body), new Transform({ transform(b, _, next) { hash.update(b); done += b.length; progress(done); next(done > file.bytes ? new Error('The download is larger than announced.') : null, b); } }), fs.createWriteStream(target, { mode: 0o600 }));
  if (done !== file.bytes || hash.digest('hex') !== file.sha256) throw new Error('The download is damaged: its checksum is not the one GitHub gives. Nothing was installed. Try again.');
}

// Does this program run here? → { ok, version, devices, why }
export async function tryServer(sys, file) {
  const v = await sys.run(file, ['--version'], { timeout: 30000 });
  const version = /version:?\s*([^\n]+)/i.exec(`${v.out}\n${v.err}`)?.[1]?.trim() || null;
  if (v.code !== 0) return { ok: false, version: null, devices: '', why: (v.err || v.out).trim().split('\n').at(-1)?.slice(0, 300) || 'it does not start' };
  const d = await sys.run(file, ['--list-devices'], { timeout: 60000 });
  return { ok: true, version, devices: `${d.out}\n${d.err}`, why: '' };
}

// Installs one build → { dir, server, version, devices }. An unfinished one leaves nothing behind.
// library(name) is asked when the system lacks a library: true = it is there now, try again.
export async function installBuild(sys, rel, choice, { progress = () => {}, library = async () => false } = {}) {
  const base = path.join(sys.data, 'llama.cpp');
  const files = choice.names.map((n) => ({ name: n, ...rel.files.get(n) }));
  const total = files.reduce((n, f) => n + f.bytes, 0);
  const final = path.join(base, files[0].name.replace(/\.tar\.gz$/, ''));
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  let dir = final;
  if (!fs.existsSync(final)) {
    const st = fs.statfsSync(base);
    if (st.bavail * st.bsize < total * 4 + GB) throw new Error(`Not enough free space in ${base}: about ${((total * 4 + GB) / GB).toFixed(0)} GB are needed.`);
    dir = fs.mkdtempSync(path.join(base, 'new-'));
  }
  try {
    if (dir !== final) {
      let before = 0;
      for (const f of files) {
        const archive = path.join(dir, 'download.tar.gz');
        await download(sys, f, archive, (n) => progress(before + n, total));
        before += f.bytes;
        // the libraries of the graphics card go next to the program
        const own = path.dirname(walk(dir).find((x) => path.basename(x) === 'llama-server') || path.join(dir, 'x'));
        const t = path.join(dir, 'part');
        fs.mkdirSync(t);
        const r = await sys.run('tar', ['-xzf', archive, '-C', t], { timeout: 600e3 });
        fs.rmSync(archive);
        if (r.code !== 0) throw new Error(`Unpacking failed: ${(r.err || 'is “tar” installed?').trim().slice(0, 200)}`);
        if (own === dir) { for (const e of fs.readdirSync(t)) fs.renameSync(path.join(t, e), path.join(dir, e)); } else {
          for (const x of walk(t)) if (!fs.existsSync(path.join(own, path.basename(x)))) fs.renameSync(x, path.join(own, path.basename(x)));
        }
        fs.rmSync(t, { recursive: true, force: true });
      }
    }
    const server = walk(dir).find((x) => path.basename(x) === 'llama-server');
    if (!server) throw new Error('The download contains no llama-server.');
    let works = await tryServer(sys, server);
    for (const asked = new Set(); !works.ok;) {
      const lib = /(\blib[\w.+-]+\.so[\w.]*): cannot open shared object/.exec(works.why)?.[1];
      if (!lib || asked.has(lib) || !await library(lib)) break;
      asked.add(lib);
      works = await tryServer(sys, server);
    }
    if (!works.ok) throw Object.assign(new Error(`This build does not run here: ${works.why}`), { build: true });
    if (/CUDA|Vulkan/.test(choice.kind) && !/CUDA\d|Vulkan\d/i.test(works.devices)) throw Object.assign(new Error('This build does not find the graphics card.'), { build: true });
    if (dir !== final) fs.renameSync(dir, final);
    // a path that stays the same after an update
    const link = path.join(base, 'current');
    const place = path.join(final, path.relative(dir, path.dirname(server)));
    fs.rmSync(`${link}.new`, { force: true });
    fs.symlinkSync(place, `${link}.new`);
    fs.renameSync(`${link}.new`, link);
    return { dir: final, server: path.join(link, 'llama-server'), version: works.version, devices: works.devices };
  } catch (e) {
    if (dir !== final) fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

// The files its server needs, made once: the list of models and the key → { presets, keyFile }
export function serverFiles(sys) {
  const dir = path.join(path.dirname(sys.config), 'llama.cpp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const presets = path.join(dir, 'models.ini');
  const keyFile = path.join(dir, 'key');
  if (!fs.existsSync(presets)) fs.writeFileSync(presets, '; The models that llama.cpp offers. The setup assistant of coord-dash adds to this list.\n; Format: https://github.com/ggml-org/llama.cpp/tree/master/tools/server\nversion = 1\n', { mode: 0o600 });
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, `${crypto.randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  return { presets, keyFile };
}

// The command line of the server: only for this computer, with a key, one model at a time, which
// leaves the memory again after half an hour without a question
export async function serverArgs(sys, server, { port, presets, keyFile }) {
  const help = await sys.run(server, ['--help'], { timeout: 30000 });
  const has = (o) => `${help.out}${help.err}`.includes(o);
  if (!has('--models-preset')) throw new Error('This llama.cpp is too old: it can’t offer a list of models. Update it, or let this setup install its own.');
  return [server, '--host', '127.0.0.1', '--port', String(port), '--models-preset', presets, '--models-max', '1', '--api-key-file', keyFile,
    ...(has('--no-webui') ? ['--no-webui'] : []), ...(has('--sleep-idle-seconds') ? ['--sleep-idle-seconds', '1800'] : [])];
}

// --- the first model ------------------------------------------------------------------------

// What of STARTERS fits here → [{ ...starter, file: group of the repository, how: 'gpu' | 'gpu+ram' | 'ram' }]
export async function starters(local, { context = 32768, list = STARTERS } = {}) {
  const out = [];
  let problem = '';
  for (const s of list) {
    try {
      const r = await local.repo(s.repo, context);
      const good = r.files.filter((f) => f.kind === 'model' && /Q4_K_(M|XL|S)$/i.test(f.quant || f.id.replace(/\.gguf$/i, '')) && f.fits && f.fits !== 'no' && (f.fits !== 'gpu+ram' || r.model?.experts))
        .sort((a, b) => /Q4_K_M/i.test(b.id) - /Q4_K_M/i.test(a.id) || a.bytes - b.bytes);
      if (good.length) out.push({ ...s, file: good[0], how: good[0].fits });
    } catch (e) { problem = e.message; }
  }
  return { found: out, problem };
}
