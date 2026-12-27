// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Which Codex runs in which tmux session, and where its conversation is. Read-only. Codex writes
// ~/.codex/sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl through another process, so the file
// is recognised by folder and time, and only taken when it is clear: another conversation's text in a
// session's History would be worse than none.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isBelow } from './claude.js';
import { CodexSummary } from './codex-transcripts.js';
import { readRecords } from './transcripts.js';

export const codexHome = (cfg) => cfg.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const fileRe = new RegExp(`^rollout-.+-(${UUID})\\.jsonl$`, 'i');
const STEP = 128 * 1024;
const MAX_FIRST = 4 * 1024 * 1024;
const cache = new Map();
const ps = (pid, field) => new Promise((resolve) => execFile('ps', ['-p', String(pid), '-o', `${field}=`], { timeout: 3000 }, (err, out) => resolve(err ? '' : out.trim())));
export async function processDetails(pid, { args: needArgs = true } = {}) {
  const [start, args] = await Promise.all([ps(pid, 'lstart'), needArgs ? ps(pid, 'args') : '']);
  return { start: Date.parse(start) || null, args };
}
export function codexPid(panePid, parent) {
  return [...(parent?.command || [])].find(([id, cmd]) => cmd === 'codex' && isBelow(parent, id, panePid) && (!parent.stat?.has(id) || (parent.stat.get(id).includes('+') && !parent.stat.get(id).startsWith('T'))))?.[0] || null;
}
// What the first line of a rollout says: never changes, so it is read once. null: not a person's conversation.
function info(file) {
  if (cache.has(file)) return cache.get(file);
  let value = null;
  try {
    const fd = fs.openSync(file, 'r');
    let line = Buffer.alloc(0);
    try {
      for (let at = 0; !line.includes(10) && at < MAX_FIRST; at += STEP) {
        const b = Buffer.alloc(STEP);
        const n = fs.readSync(fd, b, 0, STEP, at);
        line = Buffer.concat([line, b.subarray(0, n)]);
        if (n < STEP) break;
      }
    } finally { fs.closeSync(fd); }
    const nl = line.indexOf(10);
    if (nl < 0) return null; // still being written
    const first = JSON.parse(line.subarray(0, nl).toString('utf8'));
    const m = first.type === 'session_meta' ? first.payload : null;
    if (m && !m.parent_thread_id && m.thread_source === 'user' && !(m.source && typeof m.source === 'object')) value = { file, id: m.id, cwd: m.cwd, start: Date.parse(m.timestamp || first.timestamp) || 0 };
  } catch { /* unreadable: not ours */ }
  cache.set(file, value);
  return value;
}
// The newest message of the person, from the end of the file.
function lastMessage(file) {
  let last = '';
  try {
    const s = new CodexSummary();
    for (const { r } of readRecords(file, Math.max(0, fs.statSync(file).size - STEP * 8), STEP * 8).records) s.add(r);
    last = s.lastPrompt?.text || '';
  } catch { /* gone */ }
  return last;
}
const shown = (pane, x) => {
  const last = lastMessage(x.file).split('\n')[0].trim().slice(0, 60);
  return last.length > 3 && pane.screen.some((l) => l.includes(last));
};
function days(home) {
  const list = (d) => { try { return fs.readdirSync(d).filter((n) => /^\d+$/.test(n)).sort(); } catch { return []; } };
  const root = path.join(home, 'sessions');
  return list(root).flatMap((y) => list(path.join(root, y)).flatMap((m) => list(path.join(root, y, m)).map((d) => path.join(root, y, m, d))));
}
const filesIn = (dir) => { try { return fs.readdirSync(dir).filter((n) => fileRe.test(n)).map((n) => path.join(dir, n)); } catch { return []; } };
// The conversation with this id, whenever it began.
function byId(home, id) {
  for (const d of days(home).reverse()) for (const f of filesIn(d)) if (f.toLowerCase().endsWith(`-${id.toLowerCase()}.jsonl`)) return info(f);
  return null;
}
// Conversations begun since `start`. (The day folders are named in local time.)
function rollouts(home, start, now) {
  if (!start || start > now + 5000) return [];
  const out = [];
  const d = new Date(start); d.setHours(0, 0, 0, 0);
  while (d.getTime() <= now) {
    const dir = path.join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    out.push(...filesIn(dir).map(info).filter(Boolean));
    d.setDate(d.getDate() + 1);
  }
  return out;
}
const kept = new Map(); // "pid start" → the conversation found for it before
export async function matchCodexSessions(home, panes, parent, { hint = () => null, details = processDetails, now = Date.now() } = {}) {
  const out = new Map();
  const taken = new Set();
  const candidates = [];
  for (const pane of panes) {
    const pid = codexPid(pane.panePid, parent);
    if (!pid) continue;
    const explicit = hint(pane.name);
    const detail = await details(pid, { args: explicit?.provider !== 'codex' });
    const resume = String(detail.args || '').match(new RegExp(`\\bresume\\s+(${UUID})\\b`, 'i'))?.[1];
    candidates.push({ pane, pid, detail, id: explicit?.provider === 'codex' ? explicit.id : resume });
  }
  for (const c of candidates) c.key = c.detail.start ? `${c.pid} ${c.detail.start}` : null;
  const before = (c) => { const x = c.key && kept.get(c.key); return x && fs.existsSync(x.file) ? x : null; };
  for (const c of candidates) { const x = before(c); if (x) taken.add(x.file); }
  for (const c of candidates.sort((a, b) => Number(!!b.id) - Number(!!a.id))) {
    let found = before(c) || (c.id ? byId(home, String(c.id)) : null);
    const fits = rollouts(home, Math.max(c.detail.start || 0, found?.start || 0), now).filter((x) => !taken.has(x.file) && x.cwd === c.pane.cwd && x.start >= c.detail.start - 5000 && (!found || x.start > found.start));
    // "/new" began another one, or it is not clear whose it is: only with its last message on the screen
    if (fits.length) {
      const visible = fits.filter((x) => shown(c.pane, x) && !candidates.some((o) => o !== c && o.pane.cwd === c.pane.cwd && shown(o.pane, x)));
      if (visible.length === 1) [found] = visible;
    }
    if (found && c.key) kept.set(c.key, found);
    if (found) taken.add(found.file);
    out.set(c.pane.name, { instance: { pid: c.pid, sessionId: found?.id || c.id || null, foreground: true }, transcript: found?.file || null, how: found ? 'process' : 'none' });
  }
  return out;
}
