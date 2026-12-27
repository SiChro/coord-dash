// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: its part of the web API, /api/orch/…. The server has already checked the login;
// changes also need the same-origin check. Requests name an approved project or a run, never a
// path or a command. In read-only mode only looking, pausing and stopping are possible.
import { splitDiff } from '../changes.js';
import { readJson, SECURITY_HEADERS, send } from '../http.js';
import { LIMITS, PROVIDERS } from './config.js';
import { ACTIVE, FINAL, NEEDS_USER, TITLES } from './states.js';
import { KINDS, PARALLEL } from './team.js';

const MAX_DIFF = 4 * 1024 * 1024; // more is only offered as a file
const ID_RE = /^[0-9a-f-]{36}$/;
const OWNER = { implementing: 'implementer', repairing: 'implementer', reviewing: 'reviewer', validating: 'checks', queued: 'coord-dash' };

// checked and reviewed: a development takes it over by itself
const joins = (r) => !!r.dev && r.state === 'awaiting_approval';
const label = (o, r) => (joins(r) ? 'Is taken over' : r.state === 'reviewing' ? `${o.devs.title(r.reviewer)} reviews` : ['implementing', 'repairing'].includes(r.state) ? `${o.devs.title(r.implementer)} ${r.state === 'repairing' ? 'repairs' : 'implements'}` : TITLES[r.state]);

export function summary(o, r) {
  const hold = [...ACTIVE, 'queued'].includes(r.state) && !o.jobs.has(r.id) ? o.hold(r) || (o.jobs.size >= o.conf.limits.runs ? 'another run goes first' : null) : null;
  return {
    id: r.id, project: r.project, goal: r.goal.split('\n')[0].slice(0, 160), state: r.state, label: label(o, r), needsYou: NEEDS_USER.includes(r.state) && !joins(r), final: FINAL.includes(r.state),
    implementer: r.implementer, reviewer: r.reviewer, paused: !!r.paused, waiting: hold, activity: r.activity, reason: r.reason,
    owner: joins(r) ? 'coord-dash' : NEEDS_USER.includes(r.state) ? 'you' : OWNER[r.state] || null, repairs: r.repairs, created: r.created, since: r.since, finished: r.finished, simulated: !!r.snapshot?.simulated,
  };
}

// For the "Needs you" box and the number in the header. They are on every page: if the
// orchestrator's database has a problem, they still have to work for everything else.
export function needsYou(o) {
  try { return [...o.devs.needsYou(), ...o.store.runs({ states: NEEDS_USER, limit: 50, single: true }).map((r) => summary(o, r))]; } catch { return []; }
}

function details(o, r) {
  const c = o.store.candidate(r.candidate);
  const candidates = o.store.all('candidates', r.id, { columns: 'id, run, n, sha256, created, files' });
  const n = new Map(candidates.map((x) => [x.id, x.n]));
  const ok = r.state === 'awaiting_approval' ? o.store.notAcceptable(r) : null;
  return {
    ...summary(o, r), goal: r.goal, criteria: r.criteria, commit: r.source_commit, snapshot: r.snapshot && { ...r.snapshot, left: undefined }, limits: r.limits, checksConfigured: r.profile.checks.map((x) => ({ id: x.id, command: x.argv.join(' '), required: x.required })),
    dev: r.dev, who: (r.dev && o.devs.taskOf(r)?.who) || null, merged: !!r.merged, canResume: !r.dev && !!r.resume_state && ['blocked', 'interrupted'].includes(r.state), canRequest: !r.dev && NEEDS_USER.includes(r.state) && r.repairs < r.limits.maxRepairs, notAcceptable: ok,
    candidate: c && { n: c.n, sha256: c.sha256, files: c.files, warnings: c.warnings, diff: splitDiff(Buffer.from(c.patch).toString('utf8'), Infinity) },
    candidates: candidates.map((x) => ({ n: x.n, sha256: x.sha256, created: x.created, files: x.files.length })),
    attempts: o.store.all('attempts', r.id).map((a) => ({ n: a.n, role: a.role, provider: a.provider, title: o.adapters[a.provider]?.title || a.provider, state: a.state, started: a.started, ended: a.ended, result: a.role === 'work' ? a.result : null, usage: a.usage, limits: a.limits, error: a.error })),
    checks: o.store.all('checks', r.id).map((x) => ({ id: x.check_id, patch: x.candidate === null ? null : n.get(x.candidate), command: x.command, required: !!x.required, status: x.status, exit: x.exit, ms: x.ms, tests: x.tests, output: x.output, created: x.created })),
    validations: o.store.all('validations', r.id).map((x) => ({ patch: n.get(x.candidate), ok: !!x.ok, problems: x.problems, warnings: x.warnings, created: x.created })),
    verdicts: o.store.all('verdicts', r.id).map((x) => ({ patch: n.get(x.candidate), current: x.candidate === r.candidate, provider: x.provider, title: o.adapters[x.provider]?.title || x.provider, verdict: x.verdict, summary: x.summary, findings: x.findings, missing: x.missing, created: x.created })),
    decisions: o.store.all('decisions', r.id).map((x) => ({ patch: n.get(x.candidate) ?? null, decision: x.decision, note: x.note, created: x.created })),
    events: o.store.all('events', r.id).slice(-300).map((e) => ({ time: e.time, kind: e.kind, who: e.who, text: e.text })),
  };
}

// A development with its conversation, tasks and what it has used.
function devDetails(o, d) {
  const runs = o.store.runsOf(d.id);
  const under = o.devs.currents(d.id).map((r) => {
    const t = o.devs.taskOf(r);
    const w = t && o.devs.whoDoes(d, t);
    return { ...summary(o, r), task: t?.n ?? null, title: t?.title ?? null, kind: t?.kind ?? null, workerName: w?.name ?? null, model: w?.model ?? null, effort: w?.effort ?? null, reviewerName: w?.reviewer?.name ?? null };
  });
  const last = o.store.ofDev('talk', d.id, { last: 400 });
  return {
    ...o.devs.summary(d), goal: d.goal, commit: d.source_commit, snapshot: { ...d.snapshot, left: undefined }, usageKnown: o.devs.known('claude'), notes: d.notes,
    talk: last.map(({ dev, ...m }) => m), more: last.length === 400,
    tasks: o.store.ofDev('tasks', d.id).map((t) => ({ n: t.n, title: t.title, goal: t.goal, criteria: t.criteria, ...worker(o, d, t), needs: t.needs, independent: !!t.alone, clashes: t.clashes, state: t.state, run: t.run, result: t.result, created: t.created, finished: t.finished })),
    current: under[0] || null, running: under, lanes: o.devs.lanes(d),
    results: o.store.ofDev('results', d.id, { columns: 'id, n, sha256, tasks, files, created' }).map(({ id, ...r }) => r), changed: d.tree !== d.snapshot.base, placeable: o.devs.placeable(d), placed: o.devs.placed(d.id)?.placed || 0,
    used: used(o, d.id, runs),
  };
}
// worker: the program; workerName: what you called it (null: the lead chose the program itself)
function worker(o, d, t) {
  const { provider, name, model, effort, context, reviewer } = o.devs.whoDoes(d, t);
  return { kind: t.kind, worker: provider, workerName: name, model, effort, context, reviewer };
}
// Steps and tokens per provider, as far as they were reported.
function used(o, id, runs) {
  const out = {};
  const add = (p, u) => { const x = out[p] ||= { title: o.adapters[p]?.title || p, steps: 0, tokens: 0 }; x.steps++; x.tokens += (u?.inputTokens || 0) + (u?.outputTokens || 0); };
  for (const s of o.store.ofDev('steps', id)) add(s.provider, s.usage);
  for (const r of runs) for (const a of o.store.all('attempts', r.id, { columns: 'id, provider, usage' })) add(a.provider, a.usage);
  return out;
}

// The tmux session that works in the same folder as the run's project, if there is exactly one.
async function links(files, run) {
  const same = (await files.roots()).filter((r) => r.kind === 'project' && !r.problem && r.path === run.source_path);
  return same.length === 1 ? { changes: same[0].id, session: same[0].session } : null;
}

// ctx: { orch, cfg, actions, sameOrigin, files }
export async function orchestratorRoutes(req, res, url, { orch: o, cfg, actions, sameOrigin, files, library = null }) {
  const what = url.pathname.slice('/api/orch'.length).replace(/^\//, '');
  const conf = cfg.orchestrator;
  if (!o) {
    if (req.method === 'GET' && what === '') return send(res, 200, { enabled: false, wanted: !!conf?.wanted, problems: conf?.problems || [] });
    return send(res, 503, { error: 'The orchestrator is switched off.' });
  }
  const id = (v) => { if (typeof v !== 'string' || !ID_RE.test(v)) throw Object.assign(new Error('bad run id'), { status: 400 }); return v; };
  try {
    if (req.method === 'GET') {
      if (what === '') {
        return send(res, 200, {
          enabled: true, now: o.now(), timeZone: cfg.timeZone, stopped: o.stopped, trouble: o.trouble, readOnly: cfg.controls.readOnly, runs: o.store.runs({ limit: 60, single: true }).map((r) => summary(o, r)),
          projects: Object.keys(conf.projects), local: o.adapters.local ? { model: conf.local.model } : null, usageKnown: o.devs.known('claude'), quiet: conf.quiet, providers: Object.values(o.adapters).filter((a) => a.id !== 'local').map((a) => ({ id: a.id, title: a.title })), leads: [...PROVIDERS, 'local'].filter((p) => o.adapters[p]).map((p) => ({ id: p, title: o.adapters[p].title })), kinds: KINDS, parallel: PARALLEL, limits: conf.limits, maxRepairs: Math.min(LIMITS.repairs[1], conf.limits.maxRepairs),
        });
      }
      if (what === 'preflight') {
        const team = url.searchParams.get('team')?.split(',');
        if (team?.some((p) => ![...PROVIDERS, 'local'].includes(p))) return send(res, 400, { error: 'bad team' });
        return send(res, 200, await o.preflight(url.searchParams.get('project') || '', { fresh: url.searchParams.get('fresh') === '1', team }));
      }
      if (what === 'run') {
        const r = o.get(id(url.searchParams.get('id')));
        return send(res, 200, { now: o.now(), timeZone: cfg.timeZone, stopped: o.stopped, readOnly: cfg.controls.readOnly, run: { ...details(o, r), links: await links(files, r).catch(() => null) } });
      }
      if (what === 'devs') return send(res, 200, { now: o.now(), timeZone: cfg.timeZone, stopped: o.stopped, readOnly: cfg.controls.readOnly, devs: o.store.devs().map((d) => o.devs.summary(d)) });
      if (what === 'dev') return send(res, 200, { now: o.now(), timeZone: cfg.timeZone, stopped: o.stopped, readOnly: cfg.controls.readOnly, dev: devDetails(o, o.devs.get(id(url.searchParams.get('id')))) });
      if (what === 'dev-diff') {
        const d = await o.devs.diff(id(url.searchParams.get('id')));
        const big = d.patch.length > MAX_DIFF;
        return send(res, 200, { tree: d.tree, sha256: d.sha256, files: d.files, tasks: d.done, big, diff: big ? [] : splitDiff(d.patch.toString('utf8'), Infinity) });
      }
      if (what === 'patch' || what === 'dev-patch') {
        const p = what === 'patch' ? o.patch(id(url.searchParams.get('id'))) : o.devs.patch(id(url.searchParams.get('id')), Number(url.searchParams.get('n')));
        actions.write(req, { action: 'orch-download', run: url.searchParams.get('id'), patch: p.sha256.slice(0, 12) });
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Length': p.body.length, 'Content-Disposition': `attachment; filename="${p.name}"` });
        res.end(p.body);
        return undefined;
      }
      return send(res, 404, { error: 'not found' });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
    if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' });
    const body = await readJson(req);
    if (cfg.controls.readOnly && !['pause', 'cancel', 'stop-all', 'dev-pause', 'dev-end'].includes(what)) {
      actions.write(req, { action: 'blocked', what: `orch-${what}`.slice(0, 40) });
      return send(res, 423, { error: 'Read-only mode is on: runs can be watched, paused and stopped, nothing else.' });
    }
    const done = (r, more = {}) => {
      actions.write(req, { action: `orch-${what}`, run: r.id, project: r.project, ...more });
      return send(res, 200, { run: summary(o, r) });
    };
    // a task of a development is steered by its development; only cancelling it is for a person
    if (['pause', 'continue', 'resume', 'decide'].includes(what) && o.store.run(id(body.id))?.dev) return send(res, 409, { error: 'This task belongs to a development: decide there.' });
    if (what === 'start') {
      const r = await o.create(body);
      if (r.duplicate) return send(res, 200, { run: summary(o, r.run), duplicate: true });
      return done(r.run, { implementer: r.run.implementer, reviewer: r.run.reviewer, commit: r.run.source_commit.slice(0, 12) });
    }
    if (what === 'pause') return done(o.pause(id(body.id), true));
    if (what === 'continue') return done(o.pause(id(body.id), false));
    if (what === 'cancel') return done(await o.cancel(id(body.id)));
    if (what === 'resume') return done(o.resume(id(body.id)));
    if (what === 'decide') {
      const r = o.decide(id(body.id), { decision: body.decision, sha256: typeof body.sha256 === 'string' ? body.sha256 : null, note: body.note, who: req.headers['tailscale-user-login'] || null });
      return done(r, { decision: String(body.decision), patch: body.sha256 ? String(body.sha256).slice(0, 12) : null });
    }
    const devDone = (d, more = {}) => {
      actions.write(req, { action: `orch-${what}`, dev: d.id, project: d.project, ...more });
      return send(res, 200, { dev: o.devs.summary(o.store.dev(d.id)) });
    };
    if (what === 'dev-start') {
      const options = body.options && typeof body.options === 'object' ? body.options : {};
      const chosen = Array.isArray(options.instructions) && options.instructions.length && library ? library.compose({ instructions: options.instructions.slice(0, 20) }) : null;
      return devDone(await o.devs.create({ ...body, options, rules: chosen && { text: chosen.text, names: chosen.names.instructions } }));
    }
    if (what === 'dev-message') return devDone(o.devs.message(id(body.id), body.text), { chars: String(body.text).length }); // never the text itself
    if (what === 'dev-pause') return devDone(o.devs.pause(id(body.id)));
    if (what === 'dev-continue') return devDone(o.devs.goOn(id(body.id)));
    if (what === 'dev-models') {
      const d = await o.devs.models(id(body.id), body.models);
      return devDone(d, { models: Object.values(d.options.models || {}).map((m) => m.value).join(', ').slice(0, 300) });
    }
    if (what === 'dev-team') {
      const d = await o.devs.change(id(body.id), body.team, body.parallel);
      const { team, parallel } = o.devs.options(d);
      return devDone(d, { mode: team.mode, workers: team.workers.length, parallel });
    }
    if (what === 'dev-end') return devDone(await o.devs.end(id(body.id)));
    if (what === 'dev-accept') {
      const r = await o.devs.accept(id(body.id), { tree: typeof body.tree === 'string' ? body.tree : null, who: req.headers['tailscale-user-login'] || null });
      return devDone(o.devs.get(body.id), { patch: r.sha256.slice(0, 12), result: r.n });
    }
    if (what === 'dev-place') {
      const r = await o.devs.place(id(body.id), Number(body.n));
      return devDone(o.devs.get(body.id), { result: Number(body.n), commit: r.commit.slice(0, 12) });
    }
    if (what === 'stop-all') {
      const n = await o.stopAll();
      actions.write(req, { action: 'orch-stop-all', runs: n });
      return send(res, 200, { stopped: true, runs: n });
    }
    if (what === 'allow-again') {
      o.allowAgain();
      actions.write(req, { action: 'orch-allow-again' });
      return send(res, 200, { stopped: false });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    if (e.status) return send(res, e.status, { error: e.message });
    throw e;
  }
}
