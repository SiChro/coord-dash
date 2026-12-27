// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Codex's conversation files, read with the same result as Claude Code's (src/transcripts.js).
import crypto from 'node:crypto';
import { TranscriptSummary } from './transcripts.js';

const textOf = (item) => (Array.isArray(item?.content) ? item.content : []).filter((x) => /^text$/i.test(x?.type) && typeof x.text === 'string').map((x) => x.text).join('\n').trim();
const uid = (role, text, time) => crypto.createHash('sha256').update(`${role}\0${text}\0${time || ''}`).digest('hex');

export class CodexSummary extends TranscriptSummary {
  constructor() { super(); this.rateLimits = null; this.recent = new Map(); }
  add(r) {
    if (r?.type !== 'event_msg' || !r.payload) return [];
    const p = r.payload;
    const time = Number(p.completed_at_ms) || Date.parse(r.timestamp) || null;
    const recentAt = Math.max(this.lastTime || 0, time || Date.now());
    for (const [key, value] of this.recent) if (recentAt - value.at >= 10000) this.recent.delete(key);
    if (time) this.lastTime = Math.max(this.lastTime || 0, time);
    if (p.type === 'token_count') {
      const n = p.info?.last_token_usage?.input_tokens;
      if (typeof n === 'number') this.context = n;
      if (p.rate_limits) this.rateLimits = p.rate_limits;
    }
    if (p.type === 'task_started') { this.turnEnded = false; this.interrupted = false; this.error = null; }
    if (p.type === 'task_complete' || p.type === 'turn_aborted') { this.turnEnded = true; this.interrupted = p.type === 'turn_aborted'; this.pending.clear(); }
    if (p.type === 'error') { this.error = { time, text: String(p.message || 'An error occurred.').slice(0, 300) }; this.turnEnded = true; this.events.push({ kind: 'error', uid: uid('error', this.error.text, time), time, text: this.error.text }); }
    const item = p.type === 'item_completed' ? p.item : null;
    const role = item?.type === 'UserMessage' || p.type === 'user_message' ? 'you' : item?.type === 'AgentMessage' || p.type === 'agent_message' ? 'agent' : null;
    if (role) {
      const text = item ? textOf(item) : typeof p.message === 'string' ? p.message.trim() : '';
      if (!text) return [];
      const key = `${role}\0${text}`;
      const previous = this.recent.get(key);
      if (previous && previous.modern !== !!item && Math.abs((time || 0) - (previous.time || 0)) < 10000) { this.recent.delete(key); return []; }
      this.recent.delete(key);
      this.recent.set(key, { modern: !!item, time, at: recentAt });
      if (this.recent.size > 1000) this.recent.delete(this.recent.keys().next().value);
      const id = item?.id || uid(role, text, time);
      if (role === 'you') { this.lastPrompt = { time, text }; this.turnEnded = false; this.error = null; }
      else this.lastReply = { time, text };
      this.events.push({ kind: role === 'you' ? 'prompt' : 'reply', uid: id, time, text });
      return [{ time, role, text, uuid: id }];
    }
    if (item?.type === 'CommandExecution' || item?.type === 'FileChange') {
      const id = item.id || uid('tool', JSON.stringify(item), time);
      if (item.type === 'FileChange') {
        const changes = item.changes || {};
        const files = (Array.isArray(changes) ? changes.map((x) => x?.path) : Object.keys(changes)).filter((x) => typeof x === 'string' && x);
        files.forEach((f, i) => this.events.push({ kind: 'tool', uid: `${id}:${i}`, id: `${id}:${i}`, name: 'Edit', input: { file_path: f }, time })); // each on its own: some may be protected
        return [];
      }
      const command = Array.isArray(item.command) ? item.command : [];
      this.events.push({ kind: 'tool', uid: id, id, name: 'Bash', input: { command: command.length === 3 && /^-l?c$/.test(command[1]) ? command[2] : command.join(' ') }, time });
      this.events.push({ kind: 'result', id, time, text: String(item.aggregated_output || '').slice(-2000), isError: item.exit_code != null && item.exit_code !== 0 });
    }
    return [];
  }
}
