// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Web API of what a person sets up: the library (instructions, knowledge, prompts, assistants), how
// conversations are organised, exports and imports, activity timers, storage and connections. The
// server has already checked the login; changes also need the same-origin check.
import path from 'node:path';
import { EXAMPLES } from './brief.js';
import { agentFiles } from './templates.js';
import { NAME_RE } from './config.js';
import { fileName, fromJson, toJson, toMarkdown } from './export.js';
import { readBody, readJson, send } from './http.js';

const TITLES = { claude: 'Claude Code', codex: 'Codex', local: 'Local model' };
const MAX_IMPORT = 50 * 1024 * 1024;
const MAX_UPLOAD = 30 * 1024 * 1024;
const SEEN = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }; // shown in the page; everything else is downloaded
const LIB = { instruction: ['saveInstruction', 'removeInstruction'], knowledge: ['saveKnowledge', 'removeKnowledge'], prompt: ['savePrompt', (l, id) => l.remove('prompts', id)], assistant: ['saveAssistant', (l, id) => l.remove('assistants', id)] };
const fail = (message, status) => Object.assign(new Error(message), { status });

// Everything here is of the person who asks (people.of): each account has its own library, chats and folders.
export function areaRoutes(cfg, { people, nudges, insight, sessions, history, orchestrator, actions, sameOrigin, locked, blocked }) {
  // One conversation in full, for a file
  async function whole(key, me, { chats, shelf }) {
    const [, kind, id] = /^(agent|chat|dev):(.+)$/.exec(key || '') || [];
    if (kind === 'chat' && me.may('chat')) {
      const c = chats.get(id);
      return { title: c.title, kind: 'Private chat', started: c.created, model: c.messages.findLast((m) => m.model)?.model, messages: c.messages.map((m) => ({ who: m.role === 'user' ? 'You' : m.model || 'Local model', role: m.role, time: m.time, text: m.text })) };
    }
    if (kind === 'agent' && NAME_RE.test(id) && me.sees(id)) {
      const c = sessions?.items.find((x) => x.session === id);
      const messages = [];
      for (let before = null; history?.db && messages.length < 20000;) {
        const page = history.tail(id, { kinds: ['prompt', 'reply'], before, limit: 500 });
        messages.unshift(...page.map((x) => ({ who: x.kind === 'prompt' ? 'You' : TITLES[c?.provider] || id, role: x.kind === 'prompt' ? 'user' : 'assistant', time: x.time, text: x.detail || x.title })));
        if (page.length < 500) break;
        before = { time: page[0].time, id: page[0].id };
      }
      if (!messages.length) throw fail('Nothing was recorded from this chat yet.', 404);
      return { title: shelf?.all().marks[key]?.title || c?.title || id, kind: 'Agent', started: messages[0].time, place: c?.place, model: c?.modelLabel, messages };
    }
    if (kind === 'dev' && orchestrator && me.may('develop')) {
      const d = orchestrator.devs.get(id);
      const s = orchestrator.devs.summary(d);
      const talk = orchestrator.store.ofDev('talk', id);
      return { title: s.title, kind: 'Development', started: s.created, place: s.project, messages: talk.map((m) => ({ who: m.who === 'user' ? 'You' : m.who === 'lead' ? `${TITLES[m.data?.provider] || 'AI'} (lead)` : 'coord-dash', role: m.who === 'user' ? 'user' : 'assistant', time: m.time, text: m.text })) };
    }
    throw fail('There is no such conversation.', 404);
  }

  // → true if the request was for here
  return async (req, res, url, me) => {
    const p = url.pathname;
    const get = req.method === 'GET';
    const q = (k) => url.searchParams.get(k);
    if (!/^\/api\/(library|shelf|nudge|insight|export|import)(\/|$)/.test(p)) return false;
    const mine = people.of(me);
    const { library, shelf, chats } = mine;
    try {
      if (get) {
        if (p === '/api/library') return send(res, 200, { ...library.list(), examples: { ...EXAMPLES, instructions: [...EXAMPLES.instructions.map((x) => ({ ...x, group: 'How it works with you' })), ...agentFiles()] } }), true;
        if (p === '/api/library/instruction') return send(res, 200, library.instruction(q('id'))), true;
        if (p === '/api/library/file') return send(res, 200, library.readFile(q('base'), q('id'))), true;
        if (p === '/api/library/find') return send(res, 200, { found: library.search([q('base')], q('q') || '', { chars: 12000, ids: true }) }), true;
        if (p === '/api/library/picture') { const { type, data } = library.picture(q('id')); return send(res, 200, data, { 'Content-Type': type, 'Cache-Control': q('v') ? 'private, max-age=31536000, immutable' : 'no-cache' }), true; }
        if (p === '/api/library/original') {
          const { name, data } = library.original(q('base'), q('id'));
          const type = q('show') === '1' ? SEEN[path.extname(name).toLowerCase()] : null;
          return send(res, 200, data, { 'Content-Type': type || 'application/octet-stream', 'Content-Security-Policy': "default-src 'none'; sandbox", ...(type ? {} : { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` }) }), true;
        }
        if (p === '/api/library/all') { // as a file: everything except the documents
          const l = library.list();
          const name = (kind) => (id) => l[kind].find((x) => x.id === id)?.name;
          const all = { kind: 'coord-dash library', version: 1, instructions: l.instructions.map((i) => ({ name: i.name, about: i.about, text: library.instruction(i.id).text })), prompts: l.prompts.map(({ name: n, about, text }) => ({ name: n, about, text })),
            assistants: l.assistants.map(({ id, updated, knowledge, full, picture, ...a }) => ({ ...a, instructions: a.instructions.map(name('instructions')).filter(Boolean) })) };
          return send(res, 200, `${JSON.stringify(all, null, 2)}\n`, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="coord-dash-library.json"' }), true;
        }
        if (p === '/api/shelf') return send(res, 200, shelf.all()), true;
        if (p === '/api/nudge') { if (!NAME_RE.test(q('s') || '')) throw fail('bad session name', 400); return send(res, 200, nudges.get(q('s'))), true; }
        if (p.startsWith('/api/insight/') && !insight) throw fail('Not available here.', 404);
        if (p === '/api/insight/storage') return send(res, 200, { ...await insight.storage(), timeZone: cfg.timeZone }), true;
        if (p === '/api/insight/connections') return send(res, 200, { connections: await insight.connections({ fresh: q('fresh') === '1' }) }), true;
        if (p === '/api/insight/version') return send(res, 200, insight.version()), true;
        if (p === '/api/export' && q('key') === 'all') {
          if (!me.may('chat')) throw fail('Your account may not do this.', 403); // every private chat, in one file
          const all = chats.list().map((c) => chats.get(c.id)).map((c) => ({ title: c.title, created: c.created, messages: c.messages.map(({ role, time, text }) => ({ role, time, content: text })) }));
          actions.write(req, { action: 'export', what: 'all private chats' });
          return send(res, 200, `${JSON.stringify(all, null, 1)}\n`, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="coord-dash-private-chats.json"' }), true;
        }
        if (p === '/api/export') {
          const c = await whole(q('key'), me, mine);
          const json = q('as') === 'json';
          actions.write(req, { action: 'export', what: q('key').split(':')[0] });
          const name = fileName(c.title, json ? 'json' : 'md');
          return send(res, 200, json ? toJson({ ...c, messages: c.messages.map(({ role, time, text }) => ({ role, time, content: text })) }) : toMarkdown({ ...c, timeZone: cfg.timeZone }),
            { 'Content-Type': json ? 'application/json' : 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` }), true;
        }
        return send(res, 404, { error: 'not found' }), true;
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }), true;
      if (/^\/api\/(library|import|shelf)/.test(p) && !/-delete$/.test(p)) {
        const size = Number(req.headers['content-length']);
        if (!me.owner && !Number.isInteger(size)) throw fail('The size of the file is missing.', 411); // it counts before it is read
        res.on('close', people.room(me, size));
      }
      const raw = ['/api/library/upload', '/api/library/picture', '/api/import'].includes(p);
      if (!sameOrigin(req, { json: !raw })) return send(res, 403, { error: 'bad origin' }), true;
      if (p === '/api/library/upload') {
        const r = library.addFile(q('base'), q('name') || '', await readBody(req, MAX_UPLOAD), { dir: q('dir') || '', replace: q('replace') === '1' });
        if (!r.same) { Object.assign(r, await library.readDocument(q('base'), r.id)); actions.write(req, { action: 'knowledge-file' }); }
        return send(res, 200, r), true;
      }
      if (p === '/api/library/picture') { library.savePicture(q('id'), await readBody(req, 1024 * 1024)); actions.write(req, { action: 'assistant-save' }); return send(res, 200, { ok: true }), true; }
      if (p === '/api/import') {
        const v = fromJson((await readBody(req, MAX_IMPORT)).toString('utf8'));
        const n = chats.take([].concat(v));
        actions.write(req, { action: 'chat-import', what: String(n) });
        return send(res, 200, { chats: n }), true;
      }
      const body = await readJson(req, 2 * 1024 * 1024);
      const lib = /^\/api\/library\/(instruction|knowledge|prompt|assistant)(-delete)?$/.exec(p);
      if (lib) {
        const [save, remove] = LIB[lib[1]];
        if (lib[2]) { if (typeof remove === 'string') library[remove](body.id); else remove(library, body.id); } else body.id = library[save](lib[1] === 'assistant' ? { ...body, values: chats.controls(body.values || {}) } : body);
        actions.write(req, { action: `${lib[1]}-${lib[2] ? 'delete' : 'save'}` });
        return send(res, 200, { ok: true, id: body.id }), true;
      }
      if (p === '/api/library/file-delete') { library.removeFile(body.base, body.id); actions.write(req, { action: 'knowledge-file-delete' }); return send(res, 200, { ok: true }), true; }
      const change = { '/api/library/file-text': () => library.writeText(body.base, body), '/api/library/file-move': () => library.moveFile(body.base, body.id, body), '/api/library/folder': () => library.folder(body.base, body.dir, body) || {}, '/api/library/knowledge-reset': () => library.resetKnowledge(body.id) || {} }[p];
      if (change) { const r = change(); actions.write(req, { action: p.endsWith('reset') ? 'knowledge-reset' : 'knowledge-change' }); return send(res, 200, { ok: true, ...r }), true; }
      if (p === '/api/library/import') { // what has a name that is already there is left out
        if (body.kind !== 'coord-dash library' || body.version !== 1) throw fail('This is not a library file of coord-dash.', 400);
        let n = 0;
        const left = [];
        const each = (list, save) => { for (const x of Array.isArray(list) ? list.slice(0, 500) : []) { try { save({ ...x, id: null }); n++; } catch (e) { left.push(`${String(x?.name).slice(0, 80)}: ${e.message}`); } } };
        each(body.instructions, (x) => library.saveInstruction(x));
        each(body.prompts, (x) => library.savePrompt(x));
        const known = new Map(library.list().instructions.map((i) => [i.name, i.id]));
        each(body.assistants, (x) => library.saveAssistant({ ...x, values: chats.controls(x.values || {}), full: [], knowledge: [], instructions: (x.instructions || []).map((i) => known.get(i)).filter(Boolean) }));
        actions.write(req, { action: 'library-import', what: String(n) });
        return send(res, 200, { added: n, left }), true;
      }
      if (p === '/api/shelf/mark') return send(res, 200, { mark: shelf.mark(body.key, body.changes) }), true;
      if (p === '/api/shelf/folder') return send(res, 200, { id: shelf.saveFolder({ id: body.id ?? null, name: body.name, open: body.open }) }), true;
      if (p === '/api/shelf/folder-delete') { shelf.removeFolder(body.id); return send(res, 200, { ok: true }), true; }
      if (p === '/api/shelf/folder-move') { shelf.moveFolder(body.id, body.before ?? null); return send(res, 200, { ok: true }), true; }
      if (p === '/api/nudge') {
        const name = typeof body.s === 'string' && NAME_RE.test(body.s) ? body.s : null;
        if (!name) throw fail('bad session name', 400);
        if (!me.writes(name)) throw fail('Your account may not do this with that agent.', 403);
        if (body.writing === true) { nudges.writing(name); return send(res, 200, { ok: true }), true; }
        if (body.changes?.on && locked(name)) { blocked(req, res, name, 'timer'); return true; }
        const r = nudges.set(name, body.changes || {}, me.owner ? null : me.id);
        actions.write(req, { action: r.on ? 'timer-on' : 'timer-off', session: name });
        return send(res, 200, r), true;
      }
      return send(res, 404, { error: 'not found' }), true;
    } catch (e) {
      if (!e.status) throw e;
      return send(res, e.status, { error: e.message }), true;
    }
  };
}
