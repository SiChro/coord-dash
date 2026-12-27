// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Language models on this machine, for src/ask.js: Ollama and llama.cpp's server (llama-server,
// also in router mode). Text in, text out: no tools, no files.
// - Only addresses in cfg.ask (this machine or the tailnet; one of a private network only while
//   it is this machine's own), without redirects, and never a model
//   that Ollama would run in its cloud.
// - Mixture-of-experts models belong to llama.cpp, which can keep the experts in normal memory and
//   the rest on the graphics card: with ask.llamaCpp set, those in Ollama are not used.
// A model's name in the settings: as Ollama lists it, or "llama.cpp:" and llama.cpp's id.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { isPrivateIPv4 } from './config.js';

const SILENCE_MS = 180e3;
const FIRST_MS = 290e3; // loading a big model and reading the entries take a while (fetch itself waits 300 s)
const LLAMA = 'llama.cpp:';
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
export const fail = (message, status = 502, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const within = (ms, signal) => AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
// Only an address of this machine can be listened on. (The list of addresses alone is not enough:
// it leaves out Docker's while no container uses it.)
const canListen = (host) => new Promise((ok) => {
  const s = net.createServer();
  s.on('error', () => ok(false));
  s.listen({ host, port: 0, exclusive: true }, () => s.close(() => ok(true)));
});
const ownAddress = async (host) => Object.values(os.networkInterfaces()).flat().some((a) => a.address === host)
  || (await canListen(host) && !await canListen('192.0.2.1')); // some systems allow any address: then it proves nothing
// Node sends requests through a proxy if told to: the history would leave this machine.
const viaProxy = () => (process.env.NODE_USE_ENV_PROXY === '1' || /--use-env-proxy/.test(`${process.execArgv} ${process.env.NODE_OPTIONS}`))
  && ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].some((k) => process.env[k]);
const inCloud = (m) => !!(m.remote_host || m.remote_model) || /[:-]cloud$/i.test(m.name || m.model || '');
const CLOUD = 'runs in Ollama’s cloud, not on this machine. Choose another model.';
const MOE = 'is a mixture-of-experts model: these run with llama.cpp here, not with Ollama. Choose it from llama.cpp.';
// "/models/Some-Model-Q4_K_M-00001-of-00002.gguf" → "Some-Model-Q4_K_M"
const short = (id) => (/\.gguf$/i.test(id) ? id.split('/').pop().replace(/(-\d{5}-of-\d{5})?\.gguf$/i, '') : id);

// A person waiting for an answer goes before work in the background (orchestrator/local.js): the
// model answers one after the other. begin(): one more waits, until the function it returns is called; clear(): when nobody waits.
export const person = {
  n: 0,
  begin() { this.n++; let over = false; return () => { if (!over) { over = true; this.n--; } }; },
  async clear(signal) { while (this.n) { signal?.throwIfAborted(); await new Promise((ok) => { setTimeout(ok, 500); }); } },
};

export class Llm {
  constructor(cfg, { silenceMs = SILENCE_MS, firstMs = FIRST_MS } = {}) {
    this.cfg = cfg;
    this.silenceMs = silenceMs; // between two pieces of an answer
    this.firstMs = firstMs; // up to the first one
    this.shown = new Map(); // digest of an Ollama model → { moe, cloud }
  }

  own(host) { return ownAddress(host); }

  // llama.cpp's key: the first line of its key file, read each time, so that a new one just works.
  key() {
    const file = this.cfg.ask.llamaCppKeyFile;
    if (!file) return null;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { throw fail(`The key file of llama.cpp can’t be read: ${file} (${e.code}).`, 503); }
    const key = text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    if (!key || !/^[\x21-\x7e]+$/.test(key)) throw fail(`No key was found in ${file}.`, 503);
    return key;
  }

  // One request; what the server says about an error is passed on.
  async call(engine, path, { body, signal } = {}) {
    const url = this.cfg.ask[engine === 'Ollama' ? 'ollama' : 'llamaCpp'];
    if (!url) throw fail(`${engine} is not set up (config.json, "ask").`, 503);
    const { hostname } = new URL(url);
    if (isPrivateIPv4(hostname) && !await this.own(hostname)) throw fail(`${engine} is not asked: ${hostname} is not an address of this machine at the moment${/^172\./.test(hostname) ? ' (is Docker running?)' : ''}.`, 503);
    if (viaProxy()) throw fail('Not asked: coord-dash was started with a proxy for all requests (NODE_USE_ENV_PROXY), which would get your history to read.', 503);
    const key = engine === 'llama.cpp' ? this.key() : null;
    let r;
    try {
      r = await fetch(url + path, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      if (signal?.aborted && signal.reason?.name !== 'TimeoutError') throw signal.reason;
      throw fail(`${engine} doesn’t answer at ${url}${e.cause?.code ? ` (${e.cause.code})` : ''}. Is it running?`, 503);
    }
    if (r.ok) return r;
    const said = (await r.json().catch(() => null)) || {};
    if (r.status === 401 && engine === 'llama.cpp') throw fail(key ? `${engine} doesn’t accept the key in ${this.cfg.ask.llamaCppKeyFile}.` : `${engine} asks for a key: put the path of its key file into config.json ("ask", "llamaCppKeyFile").`, 503);
    const text = clip(String(said.error?.message || said.error || `error ${r.status}`), 300);
    if (/model limit reached/i.test(text)) throw fail('llama.cpp is busy with another model. Try again when that one is done.', 503);
    throw fail(`${engine}: ${text}`, 502, { loading: r.status === 503 && /loading/i.test(text), tooLong: /context/i.test(`${said.error?.type} ${text}`) });
  }

  // Is this model offered? (Without loading it.)
  async find(id) {
    const { models, problems } = await this.models();
    const m = models.find((x) => x.id === id || x.id === `${id}:latest`);
    if (!m) throw fail(problems.join(' ') || `The local model ${short(id.replace(LLAMA, ''))} is not offered.`, 409);
    return m;
  }

  // While llama.cpp loads its model it refuses every request: ask again until it is ready.
  async ready(ask, signal) {
    for (;;) {
      try { return await ask(); } catch (e) { if (!e.loading) throw e; }
      await new Promise((ok) => { const t = setTimeout(ok, 1000); signal.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true }); });
      signal.throwIfAborted();
    }
  }

  async json(...args) { return (await this.call(...args)).json().then((j) => j || {}, () => ({})); }

  async ollamaModels(signal = null) {
    const { models } = await this.json('Ollama', '/api/tags', { signal: within(5000, signal) });
    const list = (Array.isArray(models) ? models : []).filter((m) => m && typeof m.name === 'string' && !inCloud(m)
      && !(Array.isArray(m.capabilities) && !m.capabilities.includes('completion')) && !/bert|embed/i.test(`${m.details?.family} ${m.name}`));
    return (await Promise.all(list.map(async (m) => {
      const key = m.digest || m.name;
      if (!this.shown.has(key)) {
        try {
          const about = await this.json('Ollama', '/api/show', { body: { model: m.name }, signal: within(5000, signal) });
          const facts = Object.entries(about.model_info || {});
          const cloud = inCloud(about);
          if (facts.length || cloud) this.shown.set(key, { cloud, moe: facts.some(([k, v]) => k.endsWith('.expert_count') && v > 0) });
        } catch { /* asked again next time */ }
      }
      const { moe = null, cloud = false } = this.shown.get(key) || {};
      return cloud ? null : { id: m.name, label: m.name, engine: 'Ollama', size: m.size || 0, moe };
    }))).filter(Boolean);
  }

  async llamaModels(signal = null) {
    const { data } = await this.json('llama.cpp', '/v1/models', { signal: within(5000, signal) });
    return (Array.isArray(data) ? data : []).filter((m) => m && typeof m.id === 'string' && !m.architecture?.output_modalities?.some((x) => x === 'decisions') && !['incomplete', 'downloading'].includes(m.status?.value) && !/bert|embed|(^|[/_-])bge-/i.test(m.id))
      .map((m) => ({ id: LLAMA + m.id, label: short(m.id), engine: 'llama.cpp', size: m.meta?.size || 0, moe: null, context: m.context_length || null,
        // a server with several models says which it has loaded ("sleeping" ones have freed the memory
        // but keep their place)
        loaded: m.status ? ['loaded', 'loading', 'sleeping'].includes(m.status.value) : null }));
  }

  // Every model that can be used, llama.cpp's first, and what keeps an engine from being asked:
  // { models: [{ id, label, engine, size, loaded }], problems: [text], experts: [names left to llama.cpp] }
  async models() {
    const { ollama, llamaCpp } = this.cfg.ask;
    const problems = [];
    const from = async (on, list) => { if (!on) return []; try { return await list(); } catch (e) { problems.push(e.loading ? 'llama.cpp is still loading its model. Try again in a moment.' : e.message); return []; } };
    const [a, b] = await Promise.all([from(llamaCpp, () => this.llamaModels()), from(ollama, () => this.ollamaModels())]);
    const left = llamaCpp ? b.filter((m) => m.moe !== false) : [];
    const unknown = left.filter((m) => m.moe === null);
    if (unknown.length) problems.push(`Ollama doesn’t tell what kind of model this is, so it is not offered: ${unknown.map((m) => m.label).join(', ')}.`);
    const by = (x, y) => x.label.localeCompare(y.label);
    return { models: [...a.sort(by), ...b.filter((m) => !left.includes(m)).sort(by)], problems, experts: left.filter((m) => m.moe).map((m) => m.label) };
  }

  // The chosen model, once it is certain that it is there and runs here: { id, name, engine,
  // context } (context: how many tokens it can read and write for one question).
  async model(signal = null, { want = this.cfg.ask.model, contextTokens = this.cfg.ask.contextTokens } = {}) {
    const { llamaCpp } = this.cfg.ask;
    if (!want) throw fail('Choose a model first.', 409);
    if (want.startsWith(LLAMA)) {
      const wait = within(this.firstMs, signal);
      const m = (await this.ready(() => this.llamaModels(signal), wait).catch((e) => { throw e.name === 'TimeoutError' ? fail('llama.cpp is still loading its model. Try again in a moment.', 503) : e; })).find((x) => x.id === want);
      if (!m) throw fail(`llama.cpp doesn’t offer ${short(want.slice(LLAMA.length))}. Choose another model.`, 409);
      const name = want.slice(LLAMA.length);
      // its context is set when it is started, not per question
      const there = m.context || (await this.json('llama.cpp', `/props?model=${encodeURIComponent(name)}`, { signal: wait })).default_generation_settings?.n_ctx || contextTokens;
      if (there < 4096) throw fail(`llama.cpp was started with room for only ${there} tokens (--ctx-size). It takes at least 4096.`, 409);
      return { ...m, name, context: Math.min(contextTokens, there) };
    }
    if (/[:-]cloud$/i.test(want)) throw fail(`${want} ${CLOUD}`, 409);
    const m = (await this.ollamaModels(signal)).find((x) => x.id === want || x.id === `${want}:latest`);
    if (!m) throw fail(`${want} is not among the local models in Ollama. Choose another model.`, 409);
    if (llamaCpp && m.moe === null) throw fail(`Ollama doesn’t tell what kind of model ${want} is. Try again.`);
    if (llamaCpp && m.moe) throw fail(`${want} ${MOE}`, 409);
    return { ...m, name: m.id, context: contextTokens };
  }

  // The request for a chat turn, for each engine.
  request(model, { messages, schema, tokens, temperature, params = {} }) {
    const pick = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
    if (model.engine === 'llama.cpp') {
      return ['/v1/chat/completions', {
        model: model.name, messages, stream: true, max_tokens: tokens, temperature, chat_template_kwargs: { enable_thinking: !!params.think },
        ...pick({ top_p: params.topP, top_k: params.topK, min_p: params.minP, repeat_penalty: params.repeat, presence_penalty: params.presence, seed: params.seed }),
        ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema } } } : {}),
      }];
    }
    return ['/api/chat', {
      model: model.name, messages, stream: true, think: !!params.think, ...(schema ? { format: schema } : {}),
      truncate: false, shift: false, // too long is an error, not a silently shortened question
      options: { num_ctx: model.context, num_predict: tokens, temperature, ...pick({ top_p: params.topP, top_k: params.topK, min_p: params.minP, repeat_penalty: params.repeat, presence_penalty: params.presence, seed: params.seed }) },
    }];
  }

  // One line of the answer: { text, end } (end: why it stopped, on the last one), or null.
  line(engine, l) {
    let s = l.trim();
    if (engine === 'llama.cpp') {
      const m = /^(?:data|error):\s*(.*)$/.exec(s);
      if (!m || m[1] === '[DONE]') return null;
      s = m[1];
    }
    if (!s) return null;
    let j;
    try { j = JSON.parse(s); } catch { throw fail(`${engine} sent something unreadable.`); }
    if (!j || typeof j !== 'object') throw fail(`${engine} sent something unreadable.`);
    if (j.error || l.startsWith('error:')) {
      const text = clip(String(j.error?.message || j.error || j.message || 'error'), 300);
      throw fail(`${engine}: ${text}`, 502, { tooLong: /context/i.test(text) });
    }
    if (j.remote_host) throw fail(`This model ${CLOUD}`, 409);
    if (engine === 'llama.cpp') return { text: j.choices?.[0]?.delta?.content || '', end: j.choices?.[0]?.finish_reason || null };
    return { text: j.message?.content || '', end: j.done ? j.done_reason || 'stop' : null };
  }

  // A chat turn; yields the pieces of the answer and returns { cut }. Reasoning ("thinking") is
  // left out. Ends with an error when nothing arrives for firstMs, later for silenceMs.
  async* chat(model, { signal, ...opts }) {
    const { engine } = model;
    const quiet = new AbortController();
    const both = AbortSignal.any([quiet.signal, ...(signal ? [signal] : [])]);
    let timer;
    const alive = (ms = this.silenceMs) => {
      clearTimeout(timer);
      timer = setTimeout(() => quiet.abort(fail(`The model gave no answer for ${Math.round(ms / 1000)} seconds. ${model.loaded === false ? 'llama.cpp may be busy with another model, or this one is' : 'It may be'} too big for this machine.`, 504)), ms);
    };
    alive(this.firstMs);
    try {
      const [path, body] = this.request(model, opts);
      const r = await this.ready(() => this.call(engine, path, { body, signal: both }), both);
      const decoder = new TextDecoder();
      let rest = '';
      let end = null;
      let start = ''; // some models write their reasoning into the answer, as <think>…</think>
      let began = false;
      const read = (l) => {
        const x = this.line(engine, l);
        if (!x) return '';
        end = x.end || end;
        if (began) return x.text;
        start += x.text;
        let s = start.trimStart();
        if (s.startsWith('<think>')) {
          const close = s.indexOf('</think>');
          if (close < 0) return '';
          s = s.slice(close + 8).trimStart();
        } else if ('<think>'.startsWith(s) && !x.end) return '';
        if (s) began = true;
        return s;
      };
      try {
        for await (const chunk of r.body) {
          alive();
          const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
          rest = lines.pop();
          for (const l of lines) { const t = read(l); if (t) yield t; }
        }
      } catch (e) {
        if (both.aborted) throw both.reason;
        throw e.status ? e : fail(`The connection to ${engine} broke off.`);
      }
      const t = read(rest);
      if (t) yield t;
      if (!end) throw fail(`The connection to ${engine} broke off.`);
      return { cut: end === 'length' };
    } finally {
      clearTimeout(timer);
      quiet.abort(); // whoever stops listening ends the request too
    }
  }
}
