// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MB = 1024 * 1024;
const REPO = /^[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}$/;
const REV = /^[0-9a-f]{40}$/;
const SHA = /^[0-9a-f]{64}$/i;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATES = ['waiting', 'running', 'checking', 'paused', 'done', 'failed'];
const fail = (message, extra = {}) => Object.assign(new Error(message), { status: 400, ...extra });
const clean = (s, n = 300) => typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, n) : '';
const size = (n) => Number.isSafeInteger(n) && n >= 0;
const gated = (v) => v === true || (typeof v === 'string' && v !== '' && v !== 'false');
const account = () => fail('This model needs an account or acceptance of its license on the Hugging Face website.', { status: 403 });
const discard = (r) => { try { r?.body?.cancel()?.catch(() => {}); } catch {} };
function filePath(p) {
  if (typeof p !== 'string' || p.length > 4000 || !p || p.split('/').length > 64 || p.split('/').some((s) => !s || s.length > 200 || s.startsWith('.') || /[\\:\x00-\x1f\x7f-\x9f]/.test(s))) throw fail('This file has an unsafe name.');
  return p;
}
function repoName(repo) {
  if (typeof repo !== 'string' || !REPO.test(repo)) throw fail('Please choose a valid model repository.');
  repo.split('/').forEach(filePath); return repo;
}
function revisionName(revision) { if (typeof revision !== 'string' || !REV.test(revision)) throw fail('Please choose a model revision from the file list.'); return revision; }
function modelFile(f) {
  if (!f || !size(f.bytes) || typeof f.sha256 !== 'string' || !SHA.test(f.sha256)) throw fail('This file has no reliable size or checksum.');
  return { path: filePath(f.path), bytes: f.bytes, sha256: f.sha256.toLowerCase() };
}
const urlPath = (p) => p.split('/').map(encodeURIComponent).join('/');
const resolveURL = (repo, revision, p) => `https://huggingface.co/${repo}/resolve/${revision}/${urlPath(p)}`;
function address(input, redirects = false) {
  let u; try { u = new URL(input); } catch { throw fail('The model website sent an unsafe address.'); }
  const host = u.hostname;
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.hash || !(host === 'huggingface.co' || (redirects && (host.endsWith('.huggingface.co') || host.endsWith('.hf.co'))))) throw fail('The model website sent an unsafe address.');
  return u;
}
function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((ok, no) => {
    const stop = () => no(signal.reason || fail('The download stopped.'));
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(promise).then(ok, no).finally(() => signal.removeEventListener('abort', stop));
    if (signal.aborted) { signal.removeEventListener('abort', stop); stop(); }
  });
}
async function consume(r, signal, each) {
  if (!r.body?.[Symbol.asyncIterator]) throw fail('The model website sent an empty answer.', { retry: true });
  const reader = r.body.getReader?.(), it = reader ? null : r.body[Symbol.asyncIterator](); let complete = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      let step;
      try { step = await abortable(reader ? reader.read() : it.next(), signal); }
      catch { if (signal?.aborted) throw signal.reason; throw fail('The connection to the model website broke off.', { retry: true }); }
      const { value, done } = step;
      if (done) { complete = true; break; }
      const chunk = Buffer.from(value);
      if (chunk.length) await each(chunk);
    }
  } finally {
    if (!complete) { try { Promise.resolve(reader ? reader.cancel() : it.return?.()).catch(() => {}); } catch {} }
    try { reader?.releaseLock(); } catch {}
  }
}
function quant(p) {
  return /(?:^|[^A-Z0-9])((?:UD-)?(?:IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[1-8](?:_K(?:_(?:XXS|XS|S|M|L|XL))?|_[01](?:_[48]_[48])?)?|BF16|F16|F32|F64))(?=$|[^A-Z0-9])/i.exec(path.posix.basename(p))?.[1].toUpperCase() || 'unknown';
}
function kind(p) {
  if (/mmproj/i.test(p)) return 'vision';
  if (/(?:^|[^a-z0-9])(?:mtp|draft|eagle|dflash)(?:$|[^a-z0-9])/i.test(p)) return 'draft';
  return /(?:^|[^a-z0-9])engram(?:$|[^a-z0-9])/i.test(p) || /\.gguf_file$/i.test(p) ? 'other' : 'model';
}

export class Hub {
  constructor({ dir, stateDir, fetch = globalThis.fetch, now = Date.now, freeBytes = async (d) => { const s = await fs.promises.statfs(d); return s.bavail * s.bsize; }, onChange = () => {}, waits = [2000, 5000, 15000, 30000, 60000], stallMs = 60000 }) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || typeof stateDir !== 'string') throw fail('Please choose folders for models and download records.');
    if (!Array.isArray(waits) || !waits.length || !waits.every((n) => Number.isFinite(n) && n >= 0) || !Number.isFinite(stallMs) || stallMs <= 0) throw fail('Please choose valid download waiting times.');
    Object.assign(this, { dir: path.resolve(dir), stateDir: path.resolve(stateDir), fetch, now, freeBytes, onChange, waits: [...waits], stallMs });
    this._items = []; this._retiring = new Set(); this._answers = new Map(); this._closed = false; this._worker = null; this._lock = Promise.resolve();
    this._lastSave = -Infinity; this._saveTimer = null; this._dirty = false;
    this._safe(this.dir, true, true); this._safe(this.stateDir, true, true, 0o700);
    this._stateFile = path.join(this.stateDir, 'downloads.json'); this._load();
  }

  // Check ancestors too: checking only the final name would follow a linked folder.
  _safe(file, mkdir = false, directory = false, mode = 0o755) {
    const root = path.parse(file).root, parts = file.slice(root.length).split(path.sep).filter(Boolean); let at = root;
    for (let i = 0; i < parts.length; i++) {
      at = path.join(at, parts[i]); const folder = i < parts.length - 1 || directory; let st;
      try { st = fs.lstatSync(at); } catch (e) {
        if (e.code !== 'ENOENT') throw fail('The download folder cannot be read.');
        if (folder && mkdir) { try { fs.mkdirSync(at, { mode }); } catch (e) { if (e.code !== 'EEXIST') throw fail('The download folder cannot be made.'); } st = fs.lstatSync(at); }
        else continue;
      }
      if (st.isSymbolicLink() || (folder ? !st.isDirectory() : !st.isFile())) throw fail('A link or another file is in the way. Choose another folder.');
    }
    try { return fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
  }
  _target(repo, p) { return path.join(this.dir, repo.replace('/', '--'), p); }
  _get(id) { const j = this._items.find((j) => j.id === id); if (!j) throw fail('There is no such download.', { status: 404 }); return j; }
  _load() {
    const st = this._safe(this._stateFile); if (!st) return;
    if (st.size > 20 * MB) throw fail('The download record is too large to read.');
    try {
      const data = JSON.parse(fs.readFileSync(this._stateFile, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.downloads)) throw Error();
      const ids = new Set(), targets = new Set();
      this._items = data.downloads.map((j) => {
        if (!j || !ID.test(j.id) || ids.has(j.id) || !STATES.includes(j.state) || !size(j.keep) || !size(j.started) || !(j.finished === null || size(j.finished)) || !Array.isArray(j.files) || !j.files.length) throw Error();
        ids.add(j.id); repoName(j.repo); revisionName(j.revision);
        const names = new Set(), files = j.files.map((f) => {
          const v = modelFile(f), target = this._target(j.repo, v.path);
          if (names.has(v.path) || (j.state !== 'done' && targets.has(target)) || !size(f.done) || f.done > v.bytes) throw Error();
          names.add(v.path);
          if (j.state !== 'done') targets.add(target);
          return { ...v, done: f.done };
        });
        return { id: j.id, repo: j.repo, revision: j.revision, files, keep: j.keep, state: j.state, error: clean(j.error), started: j.started, finished: j.finished };
      });
    } catch { throw fail('The download record cannot be read. Keep it safe before starting again.'); }
  }
  _save(force = false) {
    this._dirty = true;
    if (!force && this.now() - this._lastSave < 5000) {
      if (!this._saveTimer) {
        this._saveTimer = setTimeout(() => {
          this._saveTimer = null;
          try { this._write(); } catch {
            this._closed = true;
            for (const j of this._items) if (['running', 'waiting', 'checking'].includes(j.state)) { j.state = 'paused'; j.error = 'Download progress could not be saved. Check the download record folder.'; j._controller?.abort(); }
            try { this.onChange(); } catch {}
          }
        }, 5000);
        this._saveTimer.unref?.();
      }
      return;
    }
    clearTimeout(this._saveTimer); this._saveTimer = null; this._write();
  }
  _write() {
    if (!this._dirty) return;
    this._safe(this.stateDir, false, true); this._safe(this._stateFile);
    const temp = path.join(this.stateDir, `.downloads-${crypto.randomUUID()}`);
    const downloads = this._items.map(({ id, repo, revision, files, keep, state, error, started, finished }) => ({ id, repo, revision, files, keep, state, error, started, finished }));
    let fd;
    try {
      fd = fs.openSync(temp, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify({ version: 1, downloads })); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      this._safe(this._stateFile); fs.renameSync(temp, this._stateFile); this._dirty = false; this._lastSave = this.now();
    } finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  }
  _change() { this._save(); try { this.onChange(); } catch {} }

  async _request(input, { signal, headers = {} } = {}) {
    let u = address(input);
    for (let n = 0; ; n++) {
      signal?.throwIfAborted(); let r;
      try { r = await abortable(this.fetch(u.href, { redirect: 'manual', credentials: 'omit', headers: { 'User-Agent': 'coord-dash', ...headers }, signal }), signal); }
      catch (e) { if (signal?.aborted) throw signal.reason; throw fail('The connection to the model website broke off.', { retry: true }); }
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        discard(r); if (n >= 5) throw fail('The model website sent too many redirects.');
        const location = r.headers.get('location'); if (!location) throw fail('The model website sent an incomplete redirect.');
        let next; try { next = new URL(location, u); } catch { throw fail('The model website sent an unsafe address.'); }
        u = address(next.href, true); continue;
      }
      if (r.status >= 200 && r.status < 300) return r;
      discard(r);
      if ([401, 403].includes(r.status)) throw account();
      if (r.status === 404) throw fail('This model or file does not exist.', { status: 404 });
      if (r.status === 429) throw fail('The model website is busy. Please wait before trying again.', { status: 429 });
      throw fail('The model website could not send this file. Please try again later.', { status: 502, retry: r.status >= 500 });
    }
  }
  async _body(r, signal, max = 20 * MB) {
    const chunks = []; let n = 0;
    if (Number(r.headers.get('content-length')) > max) { discard(r); throw fail('The model website sent too much information.'); }
    await consume(r, signal, (b) => { n += b.length; if (n > max) throw fail('The model website sent too much information.'); chunks.push(b); });
    return Buffer.concat(chunks, n);
  }
  async _json(url, signal) {
    const r = await this._request(url, { signal }); const text = await this._body(r, signal);
    let data; try { data = JSON.parse(text.toString('utf8')); } catch { throw fail('The model website sent an unreadable answer.'); }
    return { data, response: r };
  }

  async search({ query, sort = 'downloads', limit = 12, signal }) {
    const sorts = { downloads: 'downloads', likes: 'likes', trending: 'trendingScore', newest: 'lastModified' };
    if (!Object.hasOwn(sorts, sort) || !Number.isInteger(limit) || limit < 1 || limit > 100 || typeof query !== 'string') throw fail('Please choose a search, a sort order and up to 100 results.');
    query = clean(query, 300).trim(); const words = query.split(/\s+/).filter(Boolean); let out = [], searched = query;
    for (let attempt = 0; attempt < 3; attempt++) {
      searched = words.join(' ');
      const params = new URLSearchParams({ search: searched, filter: 'gguf', sort: sorts[sort], direction: '-1', limit: String(limit), full: 'true' });
      const { data } = await this._json(`https://huggingface.co/api/models?${params}`, signal);
      if (!Array.isArray(data)) throw fail('The model website sent an unreadable model list.');
      out = data.slice(0, limit).flatMap((m) => {
        try { repoName(m?.id); } catch { return []; }
        const tags = Array.isArray(m.tags) ? m.tags.filter((t) => typeof t === 'string').map((t) => clean(t, 200)) : [];
        return [{ repo: m.id, downloads: size(m.downloads) ? m.downloads : 0, likes: size(m.likes) ? m.likes : 0, updated: clean(m.lastModified, 80), gated: gated(m.gated), license: tags.find((t) => t.startsWith('license:'))?.slice(8) || '', base: (tags.find((t) => t.startsWith('base_model:quantized:')) || tags.find((t) => t.startsWith('base_model:')) || '').replace(/^base_model:(?:quantized:)?/, ''), tags: tags.filter((t) => !/^(?:license:|base_model:)/.test(t)).slice(0, 12) }];
      });
      if (out.length || words.length <= 1) break;
      words.pop();
    }
    if (searched !== query) out.searched = searched;
    return out;
  }

  async files(repo, { signal } = {}) {
    repoName(repo);
    const { data: meta } = await this._json(`https://huggingface.co/api/models/${repo}`, signal);
    const revision = revisionName(meta?.sha); const found = new Map();
    let next = `https://huggingface.co/api/models/${repo}/tree/${revision}?recursive=true`;
    for (let page = 0; next; page++) {
      if (page >= 10) throw fail('This model has too many pages of files.');
      const { data, response } = await this._json(address(next).href, signal);
      if (!Array.isArray(data)) throw fail('The model website sent an unreadable file list.');
      for (const f of data) {
        if (!f || f.type !== 'file' || typeof f.path !== 'string' || !/\.gguf(?:_file)?$/i.test(f.path)) continue;
        try { filePath(f.path); } catch { continue; }
        if (typeof f.lfs?.oid !== 'string' || !SHA.test(f.lfs.oid) || !size(f.lfs.size)) continue;
        const v = modelFile({ path: f.path, bytes: f.lfs.size, sha256: f.lfs.oid });
        if (found.has(v.path) && JSON.stringify(found.get(v.path)) !== JSON.stringify(v)) throw fail('The model website sent conflicting file details.');
        found.set(v.path, v);
      }
      next = null;
      for (const m of (response.headers.get('link') || '').matchAll(/<([^>]+)>\s*;([^<>]*?)(?=,\s*<|$)/g)) {
        const rel = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^\s;]+))/i.exec(m[2]);
        if ((rel?.[1] || rel?.[2] || '').split(/\s+/).includes('next')) {
          try { next = address(new URL(m[1], response.url || `https://huggingface.co/api/models/${repo}/tree/${revision}`).href).href; } catch { throw fail('The file list points to an unsafe address.'); }
          break;
        }
      }
    }
    const sets = new Map();
    for (const f of found.values()) {
      const m = /^(.*)-(\d{5})-of-(\d{5})(\.gguf(?:_file)?)$/i.exec(f.path);
      const key = m ? `${m[1]}-of-${m[3]}${m[4]}` : f.path;
      if (!sets.has(key)) sets.set(key, { parts: [], total: m ? Number(m[3]) : 1 });
      sets.get(key).parts.push({ f, number: m ? Number(m[2]) : 1 });
    }
    const groups = [];
    for (const s of sets.values()) {
      s.parts.sort((a, b) => a.number - b.number);
      if (s.parts.length !== s.total || !s.parts.every((v, i) => v.number === i + 1)) continue;
      const files = s.parts.map((v) => v.f), id = files[0].path, bytes = files.reduce((n, f) => n + f.bytes, 0);
      if (size(bytes)) groups.push({ id, quant: quant(id), kind: kind(id), bytes, files });
    }
    groups.sort((a, b) => a.kind.localeCompare(b.kind) || a.bytes - b.bytes || a.id.localeCompare(b.id));
    let about = '';
    try {
      const r = await this._request(resolveURL(repo, revision, 'README.md'), { signal });
      about = (await this._body(r, signal)).toString('utf8').replace(/^\uFEFF/, '').replace(/^---\s*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[^\S\r\n]*(?:\r?\n|$)/, '').replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/<[^>]*>/g, '');
      about = about.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').slice(0, 5000);
    } catch (e) { if (e.status !== 404) throw e; }
    const license = Array.isArray(meta.cardData?.license) ? meta.cardData.license.map((v) => clean(v, 100)).join(', ').slice(0, 300) : clean(meta.cardData?.license);
    const answer = { repo, revision, license, gated: gated(meta.gated), about, groups };
    this._answers.delete(`${repo}@${revision}`); this._answers.set(`${repo}@${revision}`, structuredClone(answer));
    if (this._answers.size > 32) this._answers.delete(this._answers.keys().next().value);
    return answer;
  }

  _rangeHeader(r, start, length, total = null) {
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get('content-range') || '');
    const nums = m?.slice(1).map(Number);
    if (r.status !== 206 || !nums?.every(size) || nums[0] !== start || nums[2] <= start || nums[1] !== Math.min(start + length, nums[2]) - 1 || (total !== null && nums[2] !== total)) { discard(r); throw fail('The model website sent the wrong part of the file.'); }
    return nums[1] - nums[0] + 1;
  }
  async range(repo, revision, p, start, length, { signal } = {}) {
    repoName(repo); revisionName(revision); filePath(p);
    if (!size(start) || !Number.isSafeInteger(length) || length < 1 || length > 32 * MB || !size(start + length)) throw fail('Please request a file part of up to 32 MB.');
    const r = await this._request(resolveURL(repo, revision, p), { signal, headers: { Range: `bytes=${start}-${start + length - 1}` } });
    const expected = this._rangeHeader(r, start, length), data = await this._body(r, signal, expected);
    if (data.length !== expected) throw fail('The model website sent an incomplete part of the file.');
    return data;
  }

  async _hash(file, signal) {
    this._safe(file); const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW, signal });
    for await (const b of stream) hash.update(b);
    return hash.digest('hex');
  }
  async _existing(j, f, signal) {
    const target = this._target(j.repo, f.path), st = this._safe(target);
    if (!st) return false;
    if (st.size !== f.bytes || await this._hash(target, signal) !== f.sha256) throw fail('A different file is already in the way. It has been left alone.');
    f.done = f.bytes; return true;
  }
  async _space(j) {
    const others = this._items.filter((v) => v !== j && !['done', 'failed'].includes(v.state));
    const pending = others.reduce((n, v) => n + v.files.reduce((a, f) => a + f.bytes - f.done, 0), 0);
    const remaining = j.files.reduce((n, f) => n + f.bytes - f.done, 0);
    const free = await this.freeBytes(this.dir);
    const keep = others.reduce((n, v) => Math.max(n, v.keep), j.keep);
    if (!Number.isFinite(free) || free < pending + remaining + keep) throw fail('There is not enough free space for this download and the space to keep free.');
  }
  async start({ repo, revision, files, keep = 20e9 }) {
    const previous = this._lock; let unlock; this._lock = new Promise((ok) => { unlock = ok; });
    await previous;
    try {
      if (this._closed) throw fail('Downloads are closed.');
      repoName(repo); revisionName(revision);
      if (!Array.isArray(files) || !files.length || files.length > 10000 || !size(keep)) throw fail('Please choose files and a valid amount of space to keep free.');
      const selected = files.map(modelFile).sort((a, b) => a.path.localeCompare(b.path));
      if (new Set(selected.map((f) => f.path)).size !== selected.length || !size(selected.reduce((n, f) => n + f.bytes, 0))) throw fail('Please choose each file only once.');
      const key = JSON.stringify(selected), old = this._items.find((j) => j.repo === repo && j.revision === revision && JSON.stringify(j.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))) === key);
      if (old) { this.resume(old.id); return old.id; }
      let answer = this._answers.get(`${repo}@${revision}`);
      if (!answer) answer = await this.files(repo);
      if (answer.revision !== revision) throw fail('The model changed. Please choose its files again.');
      if (answer.gated) throw account();
      const offered = new Map(answer.groups.flatMap((g) => g.files).map((f) => [f.path, f]));
      if (selected.some((f) => JSON.stringify(f) !== JSON.stringify(offered.get(f.path)))) throw fail('The files do not match the model file list. Please choose them again.');
      for (const g of answer.groups) if (g.files.some((f) => selected.some((s) => s.path === f.path)) && g.files.some((f) => !selected.some((s) => s.path === f.path))) throw fail('Please choose all parts of this model.');
      const j = { id: crypto.randomUUID(), repo, revision, files: selected.map((f) => ({ ...f, done: 0 })), keep, state: 'waiting', error: '', started: this.now(), finished: null };
      for (const f of j.files) {
        const target = this._target(repo, f.path);
        if ([...this._items.filter((v) => v.state !== 'done'), ...this._retiring].some((v) => v.files.some((x) => this._target(v.repo, x.path) === target))) throw fail('These files already belong to another download.');
        if (this._safe(`${target}.part`)) throw fail('An unfinished file is already in the way. It has been left alone.');
        await this._existing(j, f);
      }
      await this._space(j);
      if (this._closed) throw fail('Downloads are closed.');
      this._items.push(j); this._change(); this._pump(); return j.id;
    } finally { unlock(); }
  }

  list() {
    return this._items.map((j) => ({ id: j.id, repo: j.repo, revision: j.revision, files: j.files.map(({ path, bytes, done }) => ({ path, bytes, done })), bytes: j.files.reduce((n, f) => n + f.bytes, 0), done: j.files.reduce((n, f) => n + f.done, 0), state: j.state, error: j.error, bytesPerSecond: ['running', 'checking'].includes(j.state) && j._speedStart !== undefined ? Math.round((j._speedBytes || 0) * 1000 / Math.max(1, this.now() - j._speedStart)) : 0, folder: this._target(j.repo, ''), started: j.started, finished: j.finished }));
  }
  pause(id) {
    const j = this._get(id); if (['done', 'failed', 'paused'].includes(j.state)) return;
    j.state = 'paused'; j._controller?.abort(); this._change();
  }
  resume(id) {
    if (this._closed) throw fail('Downloads are closed.');
    const j = this._get(id); if (!['paused', 'failed'].includes(j.state)) return;
    j.state = 'waiting'; j.error = ''; j.finished = null; this._change(); this._pump();
  }
  async cancel(id) {
    const j = this._get(id), finished = j.state === 'done'; j.state = 'paused'; j._controller?.abort();
    if (j._active) await j._active;
    if (!finished) for (const f of j.files) { const part = `${this._target(j.repo, f.path)}.part`; if (this._safe(part)) fs.unlinkSync(part); }
    this._items = this._items.filter((v) => v !== j); this._change();
  }
  forget(id) {
    const j = this._get(id); j.state = 'paused'; j._controller?.abort();
    if (j._active) this._retiring.add(j);
    this._items = this._items.filter((v) => v !== j); this._change();
  }
  async resumeAll() {
    if (this._closed) throw fail('Downloads are closed.');
    for (const j of this._items) if (['running', 'waiting', 'checking'].includes(j.state) && !j._active) j.state = 'waiting';
    this._change(); this._pump();
  }
  close() {
    this._closed = true;
    for (const j of this._items) j._controller?.abort();
    this._save(true);
  }

  _pump() {
    if (this._worker || this._closed) return;
    this._worker = Promise.resolve().then(async () => {
      while (!this._closed) {
        const j = this._items.find((v) => v.state === 'waiting'); if (!j) break;
        j._controller = new AbortController(); j._active = this._run(j, j._controller.signal);
        try { await j._active; } finally { this._retiring.delete(j); delete j._active; delete j._controller; }
      }
    }).finally(() => { this._worker = null; if (!this._closed && this._items.some((j) => j.state === 'waiting')) this._pump(); });
    this._worker.catch(() => {});
  }
  async _run(j, signal) {
    try {
      j.state = 'running'; j._speedStart = this.now(); j._speedBytes = 0; this._change();
      for (const f of j.files) {
        signal.throwIfAborted();
        if (await this._existing(j, f, signal)) { this._change(); continue; }
        const part = `${this._target(j.repo, f.path)}.part`, st = this._safe(part);
        f.done = st?.size || 0;
        if (f.done > f.bytes) { fs.unlinkSync(part); f.done = 0; }
        await this._space(j); signal.throwIfAborted();
        await this._download(j, f, signal);
      }
      signal.throwIfAborted(); j.state = 'done'; j.error = ''; j.finished = this.now(); this._change();
    } catch (e) {
      if (signal.aborted) return;
      j.state = 'failed'; j.error = e.status ? clean(e.message) : 'The download could not be saved. Check the folder and free space.'; j.finished = this.now(); this._change();
    }
  }
  async _delay(ms, signal) {
    await new Promise((ok, no) => {
      const stop = () => { clearTimeout(t); no(signal.reason); };
      const t = setTimeout(() => { signal.removeEventListener('abort', stop); ok(); }, ms);
      signal.addEventListener('abort', stop, { once: true }); if (signal.aborted) { signal.removeEventListener('abort', stop); stop(); }
    });
  }
  async _download(j, f, signal) {
    const target = this._target(j.repo, f.path), part = `${target}.part`; let bad = 0, failures = 0, high = f.done;
    for (;;) {
      signal.throwIfAborted(); const before = high;
      try {
        await this._attempt(j, f, signal); return;
      } catch (e) {
        if (signal.aborted) throw e;
        if (e.integrity) {
          if (this._safe(part)) fs.unlinkSync(part); f.done = 0; this._change();
          if (++bad >= 2) throw e;
        } else if (e.retry) {
          const st = this._safe(part); f.done = st?.size || 0; high = Math.max(high, f.done);
          failures = high > before ? 0 : failures + 1;
          if (failures >= 8) throw fail('The connection keeps breaking off. Please try this download again later.');
          j.state = 'waiting'; this._change();
          await this._delay(this.waits[Math.min(Math.max(0, failures - 1), this.waits.length - 1)], signal);
        } else throw e;
      }
    }
  }
  async _attempt(j, f, signal) {
    const target = this._target(j.repo, f.path), part = `${target}.part`;
    this._safe(path.dirname(target), true, true); this._safe(target); const st = this._safe(part);
    let offset = st?.size || 0, exists = !!st, handle, timer;
    const quiet = new AbortController(), both = AbortSignal.any([signal, quiet.signal]);
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => quiet.abort(fail('The connection to the model website stopped sending bytes.', { retry: true })), this.stallMs); };
    try {
      j.state = 'running'; f.done = offset; this._change();
      if (offset < f.bytes || !st) {
        alive();
        const r = await this._request(resolveURL(j.repo, j.revision, f.path), { signal: both, headers: offset ? { Range: `bytes=${offset}-` } : {} });
        if (offset && r.status === 200) {
          this._safe(part); fs.unlinkSync(part); offset = 0; f.done = 0; exists = false;
        } else if (offset || r.status === 206) this._rangeHeader(r, offset, f.bytes - offset, f.bytes);
        else if (r.status !== 200) { discard(r); throw fail('The model website did not send the file.'); }
        const announced = r.headers.get('content-length');
        if (announced !== null && Number(announced) !== f.bytes - offset) { discard(r); throw fail('The file size does not match the model file list.', { integrity: true }); }
        this._safe(part); this._safe(target); both.throwIfAborted();
        const flags = fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | (exists ? fs.constants.O_APPEND : fs.constants.O_CREAT | fs.constants.O_EXCL);
        handle = await fs.promises.open(part, flags, 0o644);
        await consume(r, both, async (chunk) => {
          both.throwIfAborted(); alive();
          if (f.done + chunk.length > f.bytes) throw fail('The model website sent more bytes than announced.', { integrity: true });
          let n = 0;
          while (n < chunk.length) { both.throwIfAborted(); const { bytesWritten } = await handle.write(chunk, n, chunk.length - n); if (!bytesWritten) throw fail('The file could not be saved.'); n += bytesWritten; f.done += bytesWritten; j._speedBytes += bytesWritten; }
          this._change();
        });
        clearTimeout(timer); both.throwIfAborted();
        await handle.close(); handle = null;
      }
      clearTimeout(timer); signal.throwIfAborted();
      if (f.done !== f.bytes || this._safe(part)?.size !== f.bytes) throw fail('The file size does not match the model file list.', { integrity: true });
      j.state = 'checking'; this._change();
      if (await this._hash(part, signal) !== f.sha256) throw fail('The file checksum does not match. The unfinished file was removed.', { integrity: true });
      signal.throwIfAborted(); this._safe(part); this._safe(target);
      handle = await fs.promises.open(part, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW); await handle.sync(); await handle.close(); handle = null;
      signal.throwIfAborted(); this._safe(part); this._safe(target);
      // Linking publishes a complete file without replacing a file that appeared meanwhile.
      try { fs.linkSync(part, target); } catch (e) { if (e.code !== 'EEXIST' || !await this._existing(j, f, signal)) throw e; }
      this._safe(part); fs.unlinkSync(part); f.done = f.bytes; this._change();
    } catch (e) {
      if (both.aborted) throw both.reason;
      if (e.status || e.code) throw e;
      throw fail('The connection to the model website broke off.', { retry: true });
    } finally { clearTimeout(timer); quiet.abort(); if (handle) await handle.close(); }
  }
}
