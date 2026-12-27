// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// A conversation as a file, and back: our own form, and the exports of other chat programs.
const bad = () => { throw Object.assign(new Error('This file is not a supported chat export.'), { status: 400 }); };
const obj = (x) => x && typeof x === 'object' && !Array.isArray(x);
function date(value, timeZone) {
  if (value === undefined || value === null || value === '') return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  try { return new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(d); } catch { return d.toISOString(); }
}
function closeFence(text) {
  let fence = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    if (!fence) { if (m[1][0] !== '`' || !m[2].includes('`')) fence = m[1]; }
    else if (m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = null;
  }
  return fence ? `${text}${text.endsWith('\n') ? '' : '\n'}${fence}` : text;
}
export function toMarkdown({ title, kind, started, place, model, messages = [], timeZone }) {
  const facts = [['Kind', kind], ['Started', date(started, timeZone)], ['Place', place], ['Model', model]].filter(([, v]) => v !== undefined && v !== null && v !== '');
  const table = facts.length ? `\n| | |\n| --- | --- |\n${facts.map(([k, v]) => `| ${k} | ${String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} |`).join('\n')}\n` : '';
  return `# ${title || 'Chat'}\n${table}${messages.map((m) => `\n## ${m.who || 'Message'}${m.time != null && m.time !== '' ? `, ${date(m.time, timeZone)}` : ''}\n\n${closeFence(m.text)}\n`).join('')}`;
}
export function toJson(chat) { return JSON.stringify({ ...chat, version: 1 }, null, 2) + '\n'; }
function content(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((p) => (typeof p === 'string' ? p : obj(p) && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n'); // pictures are left out
  if (obj(value) && Array.isArray(value.parts)) return content(value.parts);
  return '';
}
function convert(chat) {
  if (!obj(chat)) bad();
  let messages = chat.messages;
  if (Array.isArray(chat.chat_messages)) { // Claude's export
    messages = chat.chat_messages.map((m) => ({ role: m?.sender === 'human' ? 'user' : 'assistant', content: typeof m?.text === 'string' && m.text ? m.text : m?.content, time: Date.parse(m?.created_at) || null }));
    chat = { ...chat, title: chat.name || '' };
  } else if (obj(chat.mapping)) { // ChatGPT's: a tree, of which the current branch is read
    messages = [];
    const seen = new Set();
    for (let id = chat.current_node; typeof id === 'string' && Object.hasOwn(chat.mapping, id) && !seen.has(id); id = chat.mapping[id]?.parent) {
      seen.add(id);
      const m = chat.mapping[id]?.message;
      if (obj(m) && ['user', 'assistant'].includes(m.author?.role)) messages.push({ role: m.author.role, content: m.content, time: m.create_time ? m.create_time * 1000 : null });
    }
    messages.reverse();
  }
  if (obj(chat.history)) {
    const history = chat.history, entries = history.messages;
    if (!obj(entries) || typeof history.currentId !== 'string') bad();
    const seen = new Set(); messages = []; let id = history.currentId;
    while (id != null) {
      if (typeof id !== 'string' || seen.has(id) || !Object.hasOwn(entries, id) || messages.length >= 5000) bad();
      seen.add(id); const item = entries[id]; if (!obj(item)) bad();
      messages.push(item); id = item.parentId;
    }
    messages.reverse();
  }
  if (!Array.isArray(messages) || messages.length > 5000 || (chat.title !== undefined && typeof chat.title !== 'string')) bad();
  return { title: chat.title || '', messages: messages.flatMap((m) => {
    if (!obj(m)) bad();
    const role = m.role ?? m.who;
    if (role !== 'user' && role !== 'assistant') { if (typeof role !== 'string') bad(); return []; } // instructions, tools
    const text = content(m.content ?? m.text);
    let time = m.time ?? m.timestamp ?? null;
    if (typeof time === 'string') time = Date.parse(time) || null;
    if (typeof time !== 'number' || !Number.isFinite(time) || time <= 0) time = null;
    else if (time < 1e11) time *= 1000; // in seconds
    return text.trim() ? [{ role, text, time }] : [];
  }) };
}
export function fromJson(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 50 * 1024 * 1024) bad();
  let value; try { value = JSON.parse(text); } catch { return bad(); }
  if (obj(value) && Object.hasOwn(value, 'chat')) return convert(value.chat);
  if (Array.isArray(value)) {
    if (!value.length || value.every((x) => obj(x) && (Object.hasOwn(x, 'role') || Object.hasOwn(x, 'who')))) return convert({ messages: value });
    if (value.length > 2000) bad();
    return value.map((x) => convert(obj(x) && Object.hasOwn(x, 'chat') ? x.chat : x));
  }
  return convert(value);
}
export function fileName(title, ext) {
  const name = (typeof title === 'string' ? title : '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 80).trim() || 'chat';
  const suffix = typeof ext === 'string' ? ext.replace(/^\./, '').replace(/[^a-zA-Z0-9]/g, '') : '';
  return suffix ? `${name}.${suffix}` : name;
}
