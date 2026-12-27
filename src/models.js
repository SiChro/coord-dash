// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv, run } from './orchestrator/proc.js';

const keys = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
const valid = /^[A-Za-z0-9][A-Za-z0-9._\[\]:-]{0,99}$/;
const text = (s, n) => typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, n) : '';

const EFFORT = /^[a-z]{1,20}$/;
// How hard a model may think, as its program offers it: { efforts: ['low', …], effort: its own choice, if known }
function efforts(m) {
  const list = Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.map((x) => x?.effort ?? x) : [];
  return { efforts: [...new Set(list.filter((x) => typeof x === 'string' && EFFORT.test(x)))], effort: typeof m.default_reasoning_level === 'string' && EFFORT.test(m.default_reasoning_level) ? m.default_reasoning_level : null };
}

// The arguments with which a program thinks harder or less hard.
export const effortArgs = (provider, effort) => (!effort ? [] : provider === 'claude' ? ['--effort', effort] : ['-c', `model_reasoning_effort="${effort}"`]);

export class Models {
  constructor({ env = process.env, home = os.homedir(), now = Date.now, timeoutMs = 15000, claude = 'claude', codex = 'codex' } = {}) {
    Object.assign(this, { now, timeoutMs, claude, codex });
    this.env = cleanEnv(Object.fromEntries(keys.map((k) => [k, env[k]])));
    this.env.HOME = env.HOME || home;
  }

  async ask(provider) {
    const title = provider === 'claude' ? 'Claude Code' : 'Codex';
    let dir;
    try {
      if (provider === 'claude') dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coord-models-'));
      const args = provider === 'claude' ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config', '--tools', '', '--no-session-persistence', '--settings', '{"disableAllHooks":true}'] : ['debug', 'models'];
      const input = provider === 'claude' ? JSON.stringify({ type: 'control_request', request_id: 'a1', request: { subtype: 'initialize' } }) + '\n' : '';
      const quiet = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', TMPDIR: dir, CLAUDE_CODE_TMPDIR: dir };
      const r = await run({ file: this[provider], args, cwd: dir, env: provider === 'claude' ? { ...this.env, ...quiet } : this.env, stdin: input, timeoutMs: this.timeoutMs, maxBytes: 4 * 1024 * 1024 }).done;
      if (r.error === 'ENOENT') return { models: [], error: `${title} is not installed here.` };
      if (r.stopped === 'timeout') return { models: [], error: `${title} did not answer in time.` };
      if (r.code !== 0 || r.stopped || r.error) {
        const auth = /not logged in|not signed in|please (?:run|log|sign)|authentication|unauthori[sz]ed|\b401\b/i.test(r.out + '\n' + r.err);
        return { models: [], error: auth ? `${title} is not signed in.` : `${title} could not provide its models.` };
      }
      let items;
      if (provider === 'claude') {
        for (const line of r.out.split('\n')) try {
          const j = JSON.parse(line);
          if (j.type === 'control_response' && j.response?.subtype === 'success' && j.response?.request_id === 'a1' && Array.isArray(j.response?.response?.models)) { items = j.response.response.models; break; }
        } catch { /* Other lines are not the answer. */ }
      } else items = JSON.parse(r.out).models;
      if (!Array.isArray(items)) throw new Error('Bad answer');
      if (provider === 'codex') items = items.filter((m) => m && m.visibility === 'list').sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));
      const models = items.filter((m) => m && typeof (provider === 'claude' ? m.value : m.slug) === 'string' && valid.test(provider === 'claude' ? m.value : m.slug)).map((m, i) => {
        const value = provider === 'claude' ? m.value : m.slug;
        return { value, label: text(provider === 'claude' ? m.displayName : m.display_name, 80), description: text(m.description, 300), older: provider === 'claude' && m.overflow === true, credits: /usage credits/i.test(typeof m.description === 'string' ? m.description : ''), isDefault: provider === 'claude' ? value === 'default' : i === 0, ...efforts(m) };
      });
      return { models, error: null };
    } catch { return { models: [], error: `${title} could not provide its models.` }; }
    finally { if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  }

  async list({ fresh = false } = {}) {
    if (this.pending) return this.pending;
    if (!fresh && this.cached && this.now() - this.cached.at < 5000 && this.now() >= this.cached.at) return this.cached;
    this.pending = Promise.all([this.ask('claude'), this.ask('codex')]).then(([claude, codex]) => (this.cached = { at: this.now(), claude, codex })).finally(() => { this.pending = null; });
    return this.pending;
  }

  async find(provider, value) {
    if (value == null || value === '') return null;
    const fail = (status, message) => { const e = new Error(message); e.status = status; throw e; };
    if (provider !== 'claude' && provider !== 'codex') return fail(400, 'This program is not available.');
    const result = (await this.list())[provider];
    if (result.error) return fail(503, result.error);
    const model = result.models.find((m) => m.value === value);
    if (!model) return fail(400, 'This model is not available right now.');
    return { value: model.value, label: model.label, credits: model.credits, efforts: model.efforts };
  }
}
