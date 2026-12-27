// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv } from './orchestrator/proc.js';

const clean = (s, n) => typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, n) : '';
const keys = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];

function run(file, args, options, input, timeout, answers = 0) {
  return new Promise((resolve) => {
    let child, output = '', errors = '', size = 0, reason, done = false, lines = '', found = new Set();
    const finish = (code, missing = false) => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ code, missing, reason, output, errors });
    };
    const stop = (why) => { reason ||= why; child?.kill('SIGKILL'); };
    const timer = setTimeout(() => stop('timeout'), timeout);
    try { child = spawn(file, args, options); } catch (e) { finish(null, e.code === 'ENOENT'); return; }
    child.on('error', (e) => finish(null, e.code === 'ENOENT'));
    child.stdin.on('error', () => {});
    if (answers) child.stdin.write(input); else child.stdin.end(input); // Codex stops when its input ends, before it has answered
    for (const [stream, isOut] of [[child.stdout, true], [child.stderr, false]]) stream.on('data', (b) => {
      size += b.length;
      if (size > 4 * 1024 * 1024) { stop('output'); return; }
      if (!isOut) { errors += b; return; }
      output += b; lines += b;
      if (answers) {
        const parts = lines.split('\n'); lines = parts.pop();
        for (const line of parts) try { const j = JSON.parse(line); if ((j.id === 1 || j.id === 2) && ('result' in j || 'error' in j)) found.add(j.id); } catch {}
        if (found.size === answers) stop('complete');
      }
    });
    child.on('close', (code) => finish(code));
  });
}

async function project(folder) {
  const result = []; let count = 0;
  if (!folder || !path.isAbsolute(folder)) return result;
  async function walk(dir, parts, skills = false) {
    let entries; try { if (!(await fs.lstat(dir)).isDirectory()) return; entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (count >= 200) break;
      const file = path.join(dir, e.name);
      if (e.isDirectory() && (!skills || parts.length === 0)) await walk(file, [...parts, e.name], skills);
      else if (e.isFile() && (skills ? parts.length === 1 && e.name === 'SKILL.md' : e.name.endsWith('.md'))) {
        count++;
        try {
          const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW); let data;
          try { const b = Buffer.alloc(8192); const r = await h.read(b, 0, b.length, 0); data = b.toString('utf8', 0, r.bytesRead); } finally { await h.close(); }
          const front = data.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
          const desc = front?.[1].match(/^description:\s*(.*)$/m)?.[1]?.replace(/^['"]|['"]$/g, '') || data.split(/\r?\n/)[0];
          result.push({ name: '/' + (skills ? parts[0] : [...parts, e.name.slice(0, -3)].join(':')), description: desc, hint: '', group: 'This project' });
        } catch {}
      }
    }
  }
  // Check each parent to avoid following links into another tree.
  try { if (!(await fs.lstat(path.join(folder, '.claude'))).isDirectory()) return result; } catch { return result; }
  await walk(path.join(folder, '.claude', 'commands'), []);
  await walk(path.join(folder, '.claude', 'skills'), [], true);
  return result;
}

export class Extras {
  constructor({ env = process.env, home = os.homedir(), now = Date.now, timeoutMs = 15000, claude = 'claude', codex = 'codex' } = {}) {
    Object.assign(this, { now, timeoutMs, claude, codex });
    this.env = cleanEnv(Object.fromEntries(keys.map((k) => [k, env[k]])));
    this.env.HOME = env.HOME || home;
    this.cache = new Map(); this.pending = new Map();
  }

  async list(provider, folder, { fresh = false } = {}) {
    if (!['claude', 'codex'].includes(provider)) return { commands: [], plugins: [], error: 'This program is not available.' };
    const key = JSON.stringify([provider, folder ?? null]);
    if (this.pending.has(key)) return this.pending.get(key);
    const cached = this.cache.get(key), now = this.now();
    if (!fresh && cached && now >= cached.at && now - cached.at < 60000) return cached.value;
    const promise = this.ask(provider, folder).then((value) => { this.cache.set(key, { at: this.now(), value }); return value; }).finally(() => this.pending.delete(key));
    this.pending.set(key, promise); return promise;
  }

  async ask(provider, folder) {
    const title = provider === 'claude' ? 'Claude Code' : 'Codex';
    let dir, commands = [], plugins = [], error = null;
    try {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coord-extras-'));
      const options = { cwd: dir, env: this.env };
      const problem = (r) => r.missing ? `${title} is not installed here.` : r.reason === 'timeout' ? `${title} did not answer in time.` : `${title} could not provide its menu.`;
      if (provider === 'claude') {
        commands = await project(folder);
        options.env = { ...this.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', DISABLE_AUTOUPDATER: '1', TMPDIR: dir, CLAUDE_CODE_TMPDIR: dir };
        const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--tools', '', '--no-session-persistence', '--settings', '{"disableAllHooks":true}'];
        const input = JSON.stringify({ type: 'control_request', request_id: 'a1', request: { subtype: 'initialize' } }) + '\n';
        const [a, b] = await Promise.all([run(this.claude, args, options, input, this.timeoutMs), run(this.claude, ['plugin', 'list', '--json'], options, '', this.timeoutMs)]);
        let items;
        for (const line of a.output.split('\n')) try { const j = JSON.parse(line); if (j.type === 'control_response' && j.response?.subtype === 'success' && j.response?.request_id === 'a1') items = j.response.response?.commands; } catch {}
        if (a.code !== 0 || !Array.isArray(items)) error = problem(a);
        else for (const c of items) if (typeof c?.name === 'string' && !c.name.startsWith('__')) commands.push({ name: '/' + c.name, description: c.description, hint: c.argumentHint, group: c.builtin ? 'Built in' : c.name.includes(':') ? c.name.split(':')[0] : 'Skills' });
        try { const list = JSON.parse(b.output); if (b.code !== 0 || !Array.isArray(list)) throw 0; for (const p of list) if (typeof p?.id === 'string' && !p.id.endsWith('@builtin')) { const id = p.id.split('@')[0]; plugins.push({ name: p.displayName || id, description: p.summary, enabled: !!p.enabled, insert: commands.some((c) => c.name.startsWith('/' + id + ':')) ? '/' + id + ':' : '' }); } } catch { error ||= problem(b); }
      } else {
        const input = [{ id: 0, method: 'initialize', params: { clientInfo: { name: 'coord-dash', version: '1' }, capabilities: { experimentalApi: true } } }, { method: 'initialized' }, { id: 1, method: 'skills/list', params: { cwds: [folder || dir] } }, { id: 2, method: 'plugin/installed', params: {} }].map(JSON.stringify).join('\n') + '\n';
        const r = await run(this.codex, ['app-server'], options, input, this.timeoutMs, 2);
        const found = new Set();
        for (const line of r.output.split('\n')) try {
          const j = JSON.parse(line); if (!j.result || (j.id !== 1 && j.id !== 2)) continue; found.add(j.id);
          if (j.id === 1) for (const d of j.result.data || []) for (const s of d.skills || []) if (s?.enabled !== false && typeof s?.name === 'string') commands.push({ name: '$' + s.name, description: s.interface?.shortDescription || s.shortDescription || s.description, hint: '', group: 'Skills' });
          if (j.id === 2) for (const m of j.result.marketplaces || []) for (const p of m.plugins || []) if (p?.installed !== false && typeof p?.name === 'string') plugins.push({ name: p.interface?.displayName || p.name, description: p.interface?.shortDescription, enabled: !!p.enabled, insert: '@' + p.name + ' ' });
        } catch {}
        if (found.size < 2 || (r.reason && r.reason !== 'complete') || (r.code !== 0 && r.reason !== 'complete')) error = problem(r);
      }
    } catch { error ||= `${title} could not provide its menu.`; }
    finally { if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
    const unique = (items, limit, convert) => { const seen = new Set(); return items.map(convert).filter((x) => x.name && !seen.has(x.name) && seen.add(x.name)).slice(0, limit); };
    return { commands: unique(commands, 400, (c) => ({ name: clean(c.name, 100), description: clean(c.description, 300), hint: clean(c.hint, 100), group: clean(c.group, 100) })), plugins: unique(plugins, 200, (p) => ({ name: clean(p.name, 100), description: clean(p.description, 300), enabled: p.enabled, insert: clean(p.insert, 102) })), error };
  }
}
