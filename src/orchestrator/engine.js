// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: moves each run through its fixed steps. No AI decides what happens next:
//
//   implement (provider A) → checks → review (provider B) → you decide
//                 ↑ repair (A), at most limits.repairs times ↲
//
// One step at a time, each written to the database before and after. The engine starts nothing
// while read-only mode or the emergency stop is on, or the run is paused. After a restart it
// never repeats a step by itself: a step that was under way becomes "interrupted" and asks.
import fs from 'node:fs';
import path from 'node:path';
import { parseMeminfo } from '../health.js';
import { rootProblem } from '../paths.js';
import { git, tryGit } from '../git.js';
import { parseStatus } from '../changes.js';
import { judge, runCheck } from './checks.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { PROVIDERS } from './config.js';
import { Developments, DEV_NEEDS } from './dev.js';
import { LocalAdapter } from './local.js';
import { groupAlive, groupMemory, processInfo, stillOurs, stopGroup } from './proc.js';
import { feedbackText, REVIEW_SCHEMA, reviewPrompt, WORK_SCHEMA, workPrompt } from './prompts.js';
import { Sandbox } from './sandbox.js';
import { clean, cleanDeep } from './secrets.js';
import { ACTIVE, FINAL, NEEDS_USER, TITLES } from './states.js';
import { ownReview, StateError, Store } from './store.js';
import { ALWAYS_PROTECTED, matcher, WorkspaceError, Workspaces } from './workspace.js';

// Where a run's copy is: runs of a development work in the development's.
const home = (run) => run.dev || run.id;
const place = (run, name) => (run.dev ? `${run.id.slice(0, 8)}-${name}` : name);

export class RequestError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

const PROBLEM = { // provider result → what to tell the person
  rate_limited: 'has reached a usage limit', auth: 'is not signed in any more', model: 'does not offer the chosen model', billing: 'would cost extra',
  permission: 'asked for a permission that workers do not get', malformed: 'gave an unusable answer', timeout: 'was stopped by a limit', output: 'was stopped by a limit', failed: 'failed',
};
const CAPS_MS = 60e3;
const MIN_FREE = 500 * 1024 * 1024; // disk space a run needs at least
const MIN_MEMORY = 1024 * 1024 * 1024; // free memory before every step, so that other services keep theirs
// null = unknown: macOS has no comparable number (it uses "free" memory for its caches)
const freeMemory = () => { try { return parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'))?.available ?? null; } catch { return null; } };

// What a stopped step means for a development: does it pass by itself, or is another way needed?
const BLOCK = { rate_limited: 'limit', billing: 'limit', auth: 'auth', model: 'model', failed: 'passing' };
const QUICK_CHECKS = 5 * 60e3; // the local model may try the checks itself if they take less than this

export class Orchestrator {
  // cfg.orchestrator: see config.js; deny: DenyList; notify(run, kind); log(entry): action log;
  // catalog: { find(provider, value) → { value, label } }: which models Claude Code and Codex offer
  constructor(cfg, { deny, sandbox = new Sandbox(), adapters = null, notify = () => {}, log = () => {}, now = Date.now, memory = freeMemory, group = groupMemory, plan, load, catalog = null } = {}) {
    Object.assign(this, { cfg, deny, sandbox, notify, log, now, memory, group, catalog });
    this.conf = cfg.orchestrator;
    this.adapters = adapters || { claude: new ClaudeAdapter({ sandbox }), codex: new CodexAdapter({}), ...(this.conf.local ? { local: new LocalAdapter({ cfg }) } : {}) };
    this.space = new Workspaces(cfg.stateDir, deny);
    this.store = new Store(path.join(cfg.stateDir, 'orchestrator.db'), { now });
    this.jobs = new Map(); // run id → { stop, done, cancelled }
    this.caps = {}; // 'sandbox', 'claude', 'codex', 'local' … → { at, value, pending }
    this.devs = new Developments(this, { plan, load });
    this.cleaning = new Set(); // copies that are being deleted
    this.halted = false; // the emergency stop, also when it could not be written down
    this.stopping = 0; // emergency stops that still wait for programs to end
    this.trouble = null; // the database can't be written: nothing may start
  }

  // The orchestrator's own trouble (a full disk, say) must never end coord-dash: run fn, and if it
  // fails, log it and start nothing more until the database can be written again.
  safely(fn) {
    try { return fn(); } catch (e) { this.troubled(e); return undefined; }
  }
  troubled(e) {
    if (this.closing || !this.store.db) return;
    if (!this.trouble) console.warn(`orchestrator: ${e.stack || e.message}`);
    this.trouble = clean(e.message, 200);
  }

  // ---- start and stop
  async open() {
    await this.store.open();
    try { await this.claim(); } catch (e) { this.store.close(); throw e; }
    fs.mkdirSync(this.space.base, { recursive: true, mode: 0o700 });
    await this.reconcile();
    return this;
  }

  // Only one coord-dash at a time may use this data: a second one (started by accident) would take
  // the running workers for leftovers of a crash.
  async claim() {
    const me = await processInfo(process.pid);
    const old = JSON.parse(this.store.meta('owner') || 'null');
    if (old && old.pid !== process.pid) {
      const p = await processInfo(old.pid);
      if (p && Math.abs(p.start - old.start) <= 2000) throw new Error(`another coord-dash (process ${old.pid}) is using it`);
    }
    this.store.setMeta('owner', JSON.stringify({ pid: process.pid, start: me.start }));
  }

  // After a restart: which steps were under way? Their results can't be received any more. Workers
  // and checks that are still alive (same pid, start time and group) are ours, and are stopped.
  async reconcile() {
    const left = new Map(); // run → what may still be running
    for (const p of this.store.procs()) {
      let over;
      try {
        // Its first process is gone, others of the group are not: they can't be told apart from
        // somebody else's for certain, so they are named instead of stopped.
        if (!(await processInfo(p.pid)) && await groupAlive(p.pid)) left.set(p.run, `a program started by ${p.what} (process group ${p.pid})`);
        over = !(await stillOurs(p)) || await stopGroup(p.pid);
      } catch { over = false; }
      if (over) this.store.procOver(p.id); // else: looked for again at the next start
      else left.set(p.run, `${p.what} (process ${p.pid})`);
    }
    for (const run of this.store.runs({ states: [...ACTIVE], limit: 1000 })) {
      if (!run.job) continue; // between two steps: nothing was under way
      for (const a of this.store.all('attempts', run.id).filter((x) => x.state === 'running')) {
        this.store.update('attempts', a.id, { state: 'interrupted', ended: this.now(), error: 'coord-dash was stopped during this step' });
      }
      this.store.move(run.id, run.state, 'interrupted', 'system', { resume_state: run.state, block: left.has(run.id) ? 'help' : null, reason: `coord-dash was stopped during this step. Its result is lost. Nothing is repeated without you.${left.has(run.id) ? ` Attention: ${left.get(run.id)} may still be running; it could not be stopped.` : ''}`, event: `Interrupted while ${TITLES[run.state].toLowerCase()}` });
    }
    // being put together with other tasks: that is simply repeated, unless a check may still be running
    for (const run of this.store.runs({ states: ['awaiting_approval'], limit: 1000 })) if (run.dev && left.has(run.id)) this.devs.help(this.store.dev(run.dev), `coord-dash was stopped. Attention: ${left.get(run.id)} may still be running; it could not be stopped. Please have a look, then continue.`);
    // A lead that was cut off is asked again after a pause, and counted: if it is what brings
    // coord-dash down, this must come to an end.
    const cut = this.store.db.prepare("SELECT DISTINCT dev FROM steps WHERE state = 'running'").all().map((x) => x.dev);
    this.store.db.prepare("UPDATE steps SET state = 'interrupted', ended = ? WHERE state = 'running'").run(this.now());
    this.store.db.prepare('UPDATE devs SET activity = NULL').run();
    for (const id of cut) this.devs.trouble(id, 'coord-dash was stopped while the lead was working');
    for (const d of this.store.devs(['working'])) if (left.has(d.id)) this.devs.help(d, `coord-dash was stopped. Attention: ${left.get(d.id)} may still be running; it could not be stopped. Please have a look, then continue.`);
    // folders of steps that were cut off, and of runs that are over
    for (const id of this.space.present()) {
      const run = this.store.run(id);
      const dev = run ? null : this.store.dev(id);
      if (dev ? dev.state === 'ended' : !run || FINAL.includes(run.state)) await this.cleanup(id);
      else try { await this.space.tidy(id); } catch (e) { console.warn(`orchestrator: ${e.message}`); }
    }
    for (const run of this.store.runs({ states: NEEDS_USER, limit: 1000, single: true })) this.tell(run);
    for (const dev of this.store.devs(DEV_NEEDS)) this.devs.tell(dev);
  }

  start(everyMs = 1000) {
    this.timer ||= setInterval(() => this.tick(), everyMs);
    this.timer.unref?.();
    this.tick();
  }

  // coord-dash is stopping: stop the workers too; reconcile() marks the runs next time.
  async shutdown() {
    clearInterval(this.timer);
    this.closing = true;
    const jobs = [...this.jobs.values(), ...this.devs.leads.values()];
    for (const j of jobs) j.stop('cancelled');
    await Promise.race([Promise.allSettled([...jobs.map((j) => j.done), ...this.cleaning]), new Promise((r) => setTimeout(r, 10000))]);
    if (this.store.db) try { this.store.setMeta('owner', ''); } catch (e) { console.warn(`orchestrator: ${e.message}`); }
  }

  get stopped() { return this.halted || this.store.meta('stopped') === '1'; }
  // Why no step may start now, or null.
  hold(run = null) {
    if (this.closing) return 'coord-dash is stopping';
    if (this.stopped) return 'the emergency stop is on';
    if (this.trouble) return `its database can't be used (${this.trouble})`;
    if (this.cfg.controls.readOnly) return 'read-only mode is on';
    if (run?.paused || (run?.dev && this.store.dev(run.dev)?.paused)) return 'paused';
    return null;
  }

  // Start the next step of every run that can go on.
  tick() {
    if (this.closing || !this.store.db) return;
    if (this.trouble) {
      try { this.store.setMeta('checked', String(this.now())); this.trouble = null; } catch { return; }
      console.warn('orchestrator: its database can be used again');
    }
    this.safely(() => this.next());
  }

  next() {
    if (this.hold()) return;
    // A step that ended without its result being written down is never repeated by itself.
    for (const r of this.store.runs({ states: ACTIVE, limit: 1000 })) if (r.job && !this.jobs.has(r.id)) { this.markStopped(r.id, 'interrupted'); this.end(r.id, r.state, 'interrupted', { resume_state: r.state, reason: 'This step was cut off by a problem of coord-dash itself (for example a full disk). Nothing is repeated without you.' }); }
    this.devs.next();
    const active = this.store.runs({ states: ACTIVE, limit: 1000 }).reverse();
    const waiting = this.store.runs({ states: ['queued'], limit: 1000 }).reverse();
    let busy = active.filter((r) => this.jobs.has(r.id) || (!this.hold(r) && !(r.dev && this.devs.gate(r)))).length;
    for (const run of active) if (this.jobs.size + this.devs.leads.size < this.conf.limits.runs) this.step(run);
    for (const run of waiting) {
      if (Math.max(busy, this.jobs.size) + this.devs.leads.size >= this.conf.limits.runs) break;
      if (run.paused || (run.dev && this.devs.gate(run))) continue;
      busy++;
      this.step(run);
    }
  }

  // Is there room for one more run now, besides those that go on or are about to?
  room() {
    const going = this.store.runs({ states: [...ACTIVE, 'queued'], limit: 1000 }).filter((r) => !this.jobs.has(r.id) && !this.hold(r) && !(r.dev && this.devs.gate(r))).length;
    return going + this.jobs.size + this.devs.leads.size < this.conf.limits.runs;
  }

  step(run) {
    if (this.jobs.has(run.id) || this.hold(run) || (run.dev && this.devs.gate(run))) return;
    const next = run.state === 'reviewing' ? run.reviewer : run.state === 'validating' ? null : run.implementer;
    const job = { procs: new Set(), cancelled: false, stop: null, done: null, dev: run.dev, ai: PROVIDERS.includes(next), begun: false }; // ai, begun: for the steps per day
    job.stop = (why) => { job.cancelled = true; for (const p of job.procs) p.stop(why); };
    this.jobs.set(run.id, job);
    job.done = this.work(run.id, job).catch(async (e) => {
      const cancelled = job.cancelled;
      for (const p of job.procs) p.stop('failed'); // whatever went wrong: nothing goes on without being watched
      await Promise.allSettled([...job.procs].map((p) => p.done));
      if (this.closing || !this.store.db) return;
      this.safely(() => {
        const cur = this.store.run(run.id);
        if (cancelled || !cur || ![...ACTIVE, 'queued'].includes(cur.state)) return; // cancelled meanwhile
        console.warn(`orchestrator: run ${run.id}: ${e.stack || e.message}`);
        this.markStopped(run.id, 'failed');
        // most problems pass (a full disk, a busy computer): the work so far is kept, a person can repeat the step
        const set = { reason: `Problem in coord-dash itself: ${clean(e.message, 500)}` };
        if (e.fatal) this.end(run.id, cur.state, 'failed', set);
        else this.end(run.id, cur.state, 'blocked', { ...set, block: 'passing', resume_state: cur.state === 'queued' ? 'implementing' : cur.state });
      });
    }).finally(async () => {
      this.jobs.delete(run.id);
      if (!this.store.db) return;
      const cur = this.safely(() => this.store.run(run.id));
      if (cur && FINAL.includes(cur.state) && !cur.dev) await this.cleanup(cur.id);
      else if (cur && !this.safely(() => this.hold(cur))) setImmediate(() => this.tick());
    });
  }

  // A step's folder is not needed any more. Trouble with that never changes the step's result.
  async drop(id, ws) {
    if (this.closing) return;
    try { await this.space.discard(id, ws); } catch (e) { console.warn(`orchestrator: ${e.message}`); }
  }

  // Never fails. Whoever does not wait for it: shutdown() does.
  cleanup(id) {
    const p = this.space.remove(id).catch((e) => console.warn(`orchestrator: ${e.message}`)).finally(() => this.cleaning.delete(p));
    this.cleaning.add(p);
    return p;
  }

  end(id, from, to, set) {
    const run = this.store.move(id, from, to, 'system', { event: `${TITLES[to]}${set.reason ? `: ${set.reason}` : ''}`, ...set });
    this.tell(run);
    return run;
  }

  // One notification per run, state and patch, also across restarts.
  tell(run) {
    if (run.dev) return; // its development speaks for it
    const kind = run.state === 'failed' ? 'error' : NEEDS_USER.includes(run.state) ? 'needsYou' : null;
    if (kind && this.store.firstTime(`${run.id}|${run.state}|${run.since}`)) this.notify(run, kind);
  }

  // ---- the steps
  async work(id, job) {
    let run = this.store.run(id);
    // before every step, not only the first: is it still allowed, and does the isolation still hold?
    let problems;
    let refused = false;
    try { ({ problems, refused = false } = await this.preflight(run.project, { fresh: run.state === 'queued', dev: run.dev ? this.store.dev(run.dev) : null })); } catch (e) { problems = [e.status ? e.message : `The project can't be checked right now: ${clean(e.message, 300)}.`]; }
    try { if (!problems.length && fs.realpathSync(this.project(run.project).path) !== run.source_path) problems = ['The folder of this project was changed in the config file after the run was created. Start a new run.']; } catch (e) { problems = [e.message]; }
    if (!problems.length && !run.dev && run.snapshot?.tree) {
      const p = this.project(run.project);
      if (JSON.stringify(p.leaveOut) !== JSON.stringify(run.profile.leaveOut)) problems.push('Files left out of this project were changed in the config file. Start a new run.');
      const trees = new Set([run.snapshot.tree, this.store.candidate(run.candidate)?.tree].filter(Boolean));
      for (const tree of trees) if ((await this.space.forbidden(run.id, run.source_path, tree)).length) {
        problems.push('Files in this run’s copy may not be shown to the AIs any more (hidden files, in Settings or the config file). Start a new run.');
        break;
      }
    }
    if (job.cancelled || this.hold(this.store.run(id))) return;
    if (problems.length) { this.end(id, run.state, 'blocked', { block: refused ? 'model' : 'passing', resume_state: run.state === 'queued' ? 'implementing' : run.state, reason: problems.join(' ') }); return; }
    if (run.state === 'queued') run = this.store.move(id, 'queued', 'implementing', 'system', { event: 'Started' });
    this.store.set(id, { job: { state: run.state, at: this.now() } });
    if (run.dev && run.snapshot) run.snapshot.left = this.store.dev(run.dev).snapshot.left;
    if (run.state === 'implementing' || run.state === 'repairing') await this.implement(run, job);
    else if (run.state === 'validating') await this.validate(run, job);
    else if (run.state === 'reviewing') await this.review(run, job);
  }

  // Remember a program for as long as it runs: to stop it on request, or after a crash. Recorded
  // right after the start, in the same turn, so that a crash can't come in between.
  track(run, job, p, what) {
    job.procs.add(p);
    let row = null;
    const over = () => { job.procs.delete(p); if (row && this.store.db) this.safely(() => this.store.procOver(row)); };
    p.done.then(over, over);
    if (p.pid) row = this.store.insert('procs', { run: run.id, pid: p.pid, ...p.spawned, what }); // if this fails, step() stops it
    if (job.cancelled) p.stop('cancelled');
  }

  activity(id, text) { this.store.set(id, { activity: clean(text, 200) }); }

  // Start a worker and wait for it. → { attempt, result }; result.status 'done' or the run is
  // already blocked (null).
  async worker(run, job, role, providerId, cwd, prompt, schema) {
    if (job.cancelled) return null;
    // the checks before may have taken minutes: read-only mode or a pause since then counts too
    if (this.hold(this.store.run(run.id))) { this.store.set(run.id, { job: null, activity: null }); return null; }
    const provider = this.adapters[providerId];
    // the one place where a run starts an AI: never one that the development was not given
    const dev = run.dev ? this.store.dev(run.dev) : null;
    if (!provider || (dev && !this.devs.team(dev).includes(providerId))) {
      this.end(run.id, run.state, 'blocked', { resume_state: run.state, block: 'help', reason: `Not started: ${provider?.title || providerId} does not take part in this development.` });
      return null;
    }
    const n = this.store.all('attempts', run.id, { columns: 'id' }).length + 1;
    const attempt = this.store.insert('attempts', { run: run.id, n, role, provider: providerId, state: 'running', workspace: path.basename(cwd), started: this.now() });
    job.begun = true;
    const who = run.who?.[role] || null;
    this.store.event(run.id, 'worker', 'system', `${provider.title}${who?.name ? ` (“${who.name}”)` : ''} started (${role === 'review' ? 'review' : run.state === 'repairing' ? 'repair' : 'implementation'})`);
    let last = '';
    const heard = (e) => {
      if (e.kind === 'activity' && e.text !== last) { last = e.text; this.activity(run.id, e.text); }
      if (e.kind === 'limits') this.store.update('attempts', attempt, { limits: e.limits });
      if (e.kind === 'permission') this.store.event(run.id, 'permission', 'system', `${provider.title} asked for permission and was refused: ${e.text}`);
    };
    const p = provider.start({
      role, cwd, scratch: this.space.dir(home(run)), prompt, schema, limits: run.limits, model: this.devs.model(dev, providerId, who), effort: this.devs.effort(dev, providerId, who),
      ...(providerId === 'local' ? { limits: { ...run.limits, ...this.conf.local }, tools: role === 'work' ? this.tools(run, job, cwd) : {} } : {}),
      onEvent: (e) => { if (this.store.db) this.safely(() => heard(e)); },
    });
    this.track(run, job, p, provider.title);
    const r = await p.done;
    if (!this.store.db || this.closing) return null; // reconcile() takes care of it
    const answer = r.output && cleanDeep(r.output);
    const until = this.devs.limited(providerId, r);
    this.store.update('attempts', attempt, { state: r.status, ended: this.now(), result: answer, usage: r.usage, limits: r.limits, error: r.error });
    if (job.cancelled) return null;
    if (r.status !== 'done') {
      const reset = r.limits?.filter((l) => l.resetsAt && l.status === 'rejected').map((l) => l.resetsAt).sort().at(-1);
      this.end(run.id, run.state, 'blocked', {
        resume_state: run.state, block: BLOCK[r.status] || 'result', until,
        reason: `${provider.title} ${PROBLEM[r.status] || PROBLEM.failed}. ${r.error || ''}${r.denials?.length ? ` Refused: ${r.denials.join(', ')}.` : ''}${r.status === 'rate_limited' && reset ? ` The limit resets at ${new Date(reset).toISOString().slice(0, 16).replace('T', ' ')} UTC.` : ''}`.trim(),
      });
      return null;
    }
    return { attempt, result: answer };
  }

  async implement(run, job) {
    const { store, space } = this;
    if (!run.snapshot?.tree) {
      this.activity(run.id, 'Makes a disposable copy of the project');
      if (run.dev) throw Object.assign(new Error('the development has no copy'), { fatal: true });
      await space.remove(run.id); // left over from an attempt that was interrupted here
      const made = await space.create(run.id, run.source_path, run.source_commit, run.profile.leaveOut);
      run.snapshot = { ...run.snapshot, tree: made.tree, files: made.files, excluded: made.excluded, left: made.left };
      store.set(run.id, { snapshot: run.snapshot });
      store.event(run.id, 'snapshot', 'system', `Copy of ${run.source_commit.slice(0, 10)}: ${made.files} files`);
    }
    let baseline = this.baseline(run.id);
    if (!baseline.length || baseline.some((c) => c.required && c.status === 'unavailable')) {
      baseline = await this.runChecks(run, job, run.snapshot.tree, null);
      if (!baseline) return;
      const bad = baseline.filter((c) => c.required && c.status === 'unavailable');
      if (bad.length) { this.end(run.id, run.state, 'blocked', { block: 'help', resume_state: run.state, reason: `Required checks can't run here, so nothing could be accepted: ${bad.map((c) => `${c.id}: ${c.output.split('\n').at(-1)}`).join(' ')}` }); return; }
    }
    const repair = run.state === 'repairing';
    let from = repair ? store.candidate(run.candidate) : null;
    const name = place(run, `work-${store.all('attempts', run.id, { columns: 'id' }).length + 1}`);
    let ws;
    try { ws = await space.checkout(home(run), from?.tree || run.snapshot.tree, name); } catch (e) {
      if (!from || !(e instanceof WorkspaceError)) throw e;
      // the last patch has names that can't be written: start again from the original files
      from = null;
      ws = await space.checkout(home(run), run.snapshot.tree, `${name}-again`);
    }
    try {
      const w = await this.worker(run, job, 'work', run.implementer, ws, workPrompt(run, { baseline, project: run.profile, feedback: repair ? run.feedback : null, earlier: !!from }), WORK_SCHEMA);
      if (!w) return;
      if (w.result.status === 'blocked') { this.end(run.id, run.state, 'blocked', { reason: `${this.adapters[run.implementer].title} could not do the task: ${[...w.result.openQuestions, w.result.summary].filter(Boolean).join(' ')}`.slice(0, 1500), resume_state: run.state }); return; }
      this.activity(run.id, 'Works out the exact changes');
      let c;
      try {
        c = await space.capture(home(run), run.snapshot.tree, ws, { project: run.source_path, left: run.snapshot.left, ...run.profile, maxPatch: run.limits.patchKB * 1024, maxFiles: run.limits.files });
      } catch (e) {
        this.end(run.id, run.state, 'blocked', { reason: `The result could not be turned into a patch: ${clean(e.message, 500)}`, resume_state: run.state });
        return;
      }
      if (job.cancelled) return;
      if (from && c.tree === from.tree) { this.end(run.id, run.state, 'blocked', { reason: 'The repair changed nothing. Trying again the same way would not help.' }); return; }
      const claimed = new Set(w.result.changedFiles.map((f) => f.replace(/^\.\//, '')));
      const silent = c.files.filter((f) => !claimed.has(f.path)).map((f) => f.path);
      if (silent.length) c.warnings.push(`Changed, but not mentioned by the implementer: ${silent.slice(0, 8).join(', ')}`);
      store.tx(() => {
        const id = store.insert('candidates', { run: run.id, attempt: w.attempt, n: store.all('candidates', run.id, { columns: 'id' }).length + 1, tree: c.tree, sha256: c.sha256, patch: c.patch, files: c.files, problems: c.problems, warnings: c.warnings, created: this.now() });
        // a new patch: every earlier check and approval belongs to the old one
        store.move(run.id, run.state, 'validating', 'system', { candidate: id, feedback: null, event: `Patch ${c.sha256.slice(0, 12)} with ${c.files.length} file${c.files.length === 1 ? '' : 's'}` });
      });
    } finally {
      await this.drop(home(run), ws);
    }
  }

  // For the local model, which has no program of its own: which files it may not touch, and a way
  // to try the project's checks on a copy of what it has so far (in the sandbox, like all checks).
  tools(run, job, cwd) {
    const { protect, scope, leaveOut } = run.profile;
    const [no, out, inside] = [matcher([...ALWAYS_PROTECTED, ...protect]), matcher(leaveOut), scope.length ? matcher(scope) : () => true];
    const quick = this.baseline(run.id).reduce((ms, c) => ms + c.ms, 0) < QUICK_CHECKS;
    let n = 0;
    return {
      refuse: (p) => (no(p) || out(p) || this.deny.check(path.join(run.source_path, p), p.split('/')) ? 'this file is protected' : !inside(p) ? 'this file is outside the part of the project that may be changed' : null),
      check: !quick ? null : async () => {
        const said = [];
        for (const check of run.profile.checks) {
          if (job.cancelled) return 'cancelled';
          const ws = await this.space.duplicate(home(run), cwd, `${path.basename(cwd)}-try-${++n}`);
          try {
            const r = await runCheck(check, ws, this.sandbox, { onStart: (p) => this.track(run, job, p, `the check "${check.id}"`), maxOutput: 6000 });
            said.push(`${check.id}: ${r.status}${r.status === 'passed' ? '' : `\n${r.output}`}`);
          } finally { await this.drop(home(run), ws); }
        }
        return said.join('\n\n');
      },
    };
  }

  baseline(id) { const all = this.store.all('checks', id).filter((c) => c.candidate === null); return all.filter((c) => c.round === all.at(-1).round).map((c) => ({ ...c, id: c.check_id, required: !!c.required })); }

  // Every check in its own fresh copy of `tree`. → results, or null when cancelled.
  async runChecks(run, job, tree, candidate) {
    const round = Math.max(0, ...this.store.all('checks', run.id).map((c) => c.round)) + 1;
    const results = [];
    for (const check of run.profile.checks) {
      if (job.cancelled || this.closing) return null;
      this.activity(run.id, `Runs the check "${check.id}"${candidate ? '' : ' on the unchanged project'}`);
      const ws = await this.space.checkout(home(run), tree, place(run, `check-${round}-${results.length + 1}`));
      try {
        results.push(await runCheck(check, ws, this.sandbox, { onStart: (p) => this.track(run, job, p, `the check "${check.id}"`) }));
      } finally {
        await this.drop(home(run), ws);
      }
    }
    if (job.cancelled || this.closing || !this.store.db) return null;
    this.store.tx(() => { for (const r of results) this.store.insert('checks', { run: run.id, candidate, round, check_id: r.id, command: r.command, required: r.required, status: r.status, exit: r.exit, ms: r.ms, tests: r.tests, output: r.output, created: this.now() }); });
    return results;
  }

  async validate(run, job) {
    const { store } = this;
    const c = store.candidate(run.candidate);
    // a patch that breaks the rules goes back at once: no need to run it
    const results = c.problems.length ? [] : await this.runChecks(run, job, c.tree, c.id);
    if (!results) return;
    const v = c.problems.length ? { ok: false, problems: c.problems, warnings: c.warnings } : judge(this.baseline(run.id), results, c);
    // Existing tests were edited: would the original ones have caught something?
    const edited = c.files.filter((f) => f.test && f.change === 'modified').map((f) => f.path);
    if (v.ok && c.warnings.some((w) => w.startsWith('Existing tests')) && edited.length) {
      for (const check of run.profile.checks.filter((x) => x.tests)) {
        this.activity(run.id, `Runs "${check.id}" with the original tests`);
        const ws = await this.space.withOriginalTests(home(run), run.snapshot.tree, c.tree, edited, place(run, 'check-original'));
        try {
          const r = await runCheck(check, ws, this.sandbox, { onStart: (p) => this.track(run, job, p, `the check "${check.id}"`) });
          if (r.status !== 'passed') v.warnings.push(`With the original tests, "${check.id}" does not pass: ${r.output.slice(-600)}`);
        } finally { await this.drop(home(run), ws); }
        if (job.cancelled) return;
      }
    }
    if (this.closing || !store.db) return;
    store.tx(() => {
      store.insert('validations', { run: run.id, candidate: c.id, sha256: c.sha256, ok: v.ok, problems: v.problems, warnings: v.warnings, created: this.now() });
      if (v.ok) store.move(run.id, 'validating', 'reviewing', 'system', { event: 'All required checks passed' });
      else store.event(run.id, 'checks', 'system', `Checks: ${v.problems.join(' ')}`);
    });
    if (!v.ok) this.repair(run, 'validating', feedbackText({ problems: v.problems, checks: results }), v.problems.join(' '));
  }

  async review(run, job) {
    const { store, space } = this;
    if (run.reviewer === run.implementer && !(ownReview(run) && (run.same || this.store.dev(run.dev).lead === 'local'))) throw Object.assign(new Error('the implementer can’t review its own work'), { fatal: true });
    const c = store.candidate(run.candidate);
    const checks = store.all('checks', run.id).filter((x) => x.candidate === c.id);
    const last = Math.max(...checks.map((x) => x.round));
    const validation = store.all('validations', run.id).filter((x) => x.candidate === c.id).at(-1);
    const ws = await space.checkout(home(run), c.tree, place(run, `review-${store.all('attempts', run.id, { columns: 'id' }).length + 1}`));
    let w;
    try {
      w = await this.worker(run, job, 'review', run.reviewer, ws, reviewPrompt(run, { candidate: c, patch: Buffer.from(c.patch).toString('utf8'), checks: checks.filter((x) => x.round === last).map((x) => ({ ...x, id: x.check_id })), validation }), REVIEW_SCHEMA);
    } finally { await this.drop(home(run), ws); }
    if (!w) return;
    const r = w.result;
    const serious = r.findings.filter((f) => f.severity !== 'minor');
    const approve = r.verdict === 'approve' && !serious.length && !r.missingTests.length; // "approve, but …" is not an approval
    const verdict = { summary: r.summary, findings: r.findings, missing: r.missingTests };
    store.tx(() => {
      store.insert('verdicts', { run: run.id, candidate: c.id, attempt: w.attempt, sha256: c.sha256, provider: run.reviewer, verdict: approve ? 'approve' : 'request_changes', ...verdict, created: this.now() });
      if (approve) store.move(run.id, 'reviewing', 'awaiting_approval', 'system', { event: `${this.adapters[run.reviewer].title} approves patch ${c.sha256.slice(0, 12)}` });
      else store.event(run.id, 'review', 'system', `${this.adapters[run.reviewer].title} asks for changes: ${r.summary}`);
    });
    if (approve) this.tell(store.run(run.id));
    else this.repair(run, 'reviewing', feedbackText({ verdict }), `${this.adapters[run.reviewer].title} asks for changes: ${r.summary}`);
  }

  // Back to the implementer if a round is left, else to the person.
  repair(run, from, feedback, why) {
    const cur = this.store.run(run.id);
    if (cur.repairs < Math.min(run.limits.repairs, run.limits.maxRepairs)) {
      this.store.move(run.id, from, 'repairing', 'system', { feedback, repairs: cur.repairs + 1, event: `Repair ${cur.repairs + 1} of ${run.limits.repairs}` });
    } else this.end(run.id, from, 'blocked', { feedback, reason: `${cur.repairs ? `Still not good after ${cur.repairs} repair${cur.repairs === 1 ? '' : 's'}` : 'No automatic repair is allowed'}. ${why}`.slice(0, 1500) });
  }

  // ---- before a run
  // Each part is asked separately: what a completely local development doesn't use is not even started.
  async capabilities(fresh = false, team = PROVIDERS) {
    const part = (id, ask) => {
      const c = this.caps[id] ||= {};
      if (!fresh && c.value && this.now() - c.at < CAPS_MS) return c.value;
      return c.pending ||= (async () => {
        try { const value = await ask(); Object.assign(c, { at: this.now(), value }); return value; } finally { c.pending = null; }
      })();
    };
    const scratch = path.join(this.cfg.stateDir, 'orchestrator', 'tmp');
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
    const [sandbox, local, ...provs] = await Promise.all([
      part('sandbox', async () => ({ kind: this.sandbox.kind, ...await this.sandbox.selfTest(scratch) })),
      this.adapters.local && part('local', () => this.localCaps()),
      ...PROVIDERS.filter((id) => team.includes(id)).map((id) => part(id, async () => {
        const a = this.adapters[id];
        const c = await a.capabilities();
        const t = c.ok ? await a.selfTest(scratch) : { problems: [] };
        return { id, title: a.title, ...c, ok: c.ok && !t.problems.length, problems: [...c.problems, ...t.problems] };
      })),
    ]);
    return { sandbox, providers: Object.fromEntries(provs.map((p) => [p.id, p])), ...(local ? { local } : {}) };
  }
  async localCaps(model) { return { id: 'local', title: this.adapters.local.title, ...await this.adapters.local.capabilities(model) }; }

  project(name) {
    const p = Object.hasOwn(this.conf.projects, name) ? this.conf.projects[name] : null;
    if (!p) throw new RequestError('This project is not approved for the orchestrator.', 404);
    return p;
  }

  // Everything that must be in order, and what would be sent. problems: [] = a run can start.
  // dev: a development going on; its copy of the project is already made.
  // team: the AIs that will take part ('local' = the local model); the others don't matter.
  // local: the local model's name, if it isn't the one in the config file.
  // refused: the chosen local model is not offered, so waiting would not help.
  async preflight(name, { fresh = false, dev = null, team = dev ? this.devs.needs(dev) : PROVIDERS, local = dev?.options.models?.local?.value } = {}) {
    const p = this.project(name);
    const problems = [];
    const out = { project: name, team, commit: null, branch: null, subject: null, uncommitted: 0, files: null, excluded: null, checks: p.checks.map((c) => ({ id: c.id, command: c.argv.join(' '), required: c.required, tests: c.tests })), problems };
    const caps = await this.capabilities(fresh, team);
    if (team.includes('local')) {
      if (!this.adapters.local) problems.push('The local model is not set up ("local" in the orchestrator part of the config file).');
      else {
        if (local && local !== this.conf.local.model) caps.local = await this.localCaps(local);
        else if (!caps.local.ok) caps.local = (this.caps.local = { at: this.now(), value: await this.localCaps() }).value; // it may have been started since
        problems.push(...caps.local.problems);
        if (caps.local.refused) out.refused = true;
      }
    }
    Object.assign(out, caps);
    for (const x of Object.values(caps.providers)) for (const t of x.problems) problems.push(t);
    for (const t of caps.sandbox.problems) problems.push(`Isolation: ${t}.`);
    for (const id of PROVIDERS) if (team.includes(id) && !p.providers.includes(id)) problems.push(`Sending this project's files to ${this.adapters[id].title} is not allowed yet ("providers" in the config file).`);
    if (!p.checks.some((c) => c.required)) problems.push('This project has no required check, so nothing could prove that a change works ("checks" in the config file).');
    try {
      const s = fs.statfsSync(this.cfg.stateDir);
      if (s.bavail * s.bsize < MIN_FREE) problems.push('Less than 500 MB of disk space is free.');
    } catch { /* unknown */ }
    const mem = this.memory();
    if (mem !== null && mem < MIN_MEMORY) problems.push(`Only ${Math.round(mem / 1024 / 1024)} MB of memory is free; a run needs at least 1024 MB, so that other programs on this computer are not disturbed.`);
    const own = this.group();
    if (own && own.free < MIN_MEMORY) problems.push(`coord-dash and what it starts may use only ${Math.round(own.limit / 1024 / 1024)} MB of memory together (MemoryMax of its service), and ${Math.round(own.free / 1024 / 1024)} MB of it is free; a run needs at least 1024 MB. How to raise it: docs/orchestrator.md, "As a systemd service".`);
    const why = rootProblem(p.path, this.deny);
    if (why) { problems.push(`The project folder can't be used: ${why}.`); return out; }
    const real = fs.realpathSync(p.path);
    if (dev) {
      if (real !== dev.source_path) problems.push('The folder of this project was changed in the config file. Start a new development.');
      const now = this.profile(p); // what may be seen or changed must be what the config file says today
      for (const k of ['leaveOut', 'protect', 'scope']) if (JSON.stringify(now[k]) !== JSON.stringify(dev.profile[k])) problems.push(`"${k}" of this project was changed in the config file. Start a new development, so that it counts.`);
      const hidden = await this.space.forbidden(dev.id, real, this.store.dev(dev.id).tree);
      if (hidden.length) problems.push(`${hidden.length} file${hidden.length === 1 ? '' : 's'} in this development’s copy may not be shown to the AIs any more (hidden files, in Settings or the config file). Nothing more is sent. Accept what you need, then start a new development.`);
      return out;
    }
    const top = (await tryGit(real, ['rev-parse', '--show-toplevel']))?.trim();
    if (!top || fs.realpathSync(top) !== real) { problems.push('The project folder is not the main folder of a Git repository.'); return out; }
    out.commit = (await tryGit(real, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']))?.trim() || null;
    if (!out.commit) { problems.push('The project has no commit yet.'); return out; }
    const st = parseStatus(await git(real, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal']));
    out.branch = st.branch.head;
    out.uncommitted = st.files.length;
    out.subject = clean((await tryGit(real, ['log', '-1', '--format=%s', out.commit])) || '', 200).trim();
    try {
      const i = await this.space.inspect(real, out.commit, p.leaveOut);
      Object.assign(out, { files: i.files.length, excluded: i.excluded });
      for (const g of i.unused) problems.push(`"leaveOut" in the config file: “${clean(g, 100)}” matches no file of this commit, so it protects nothing. Correct it or remove it.`);
      if (!i.files.length) problems.push('No file of this project may be copied.');
    } catch (e) { problems.push(`The project can't be copied: ${clean(e.message, 300)}.`); }
    return out;
  }

  // ---- what a person can do. Read-only mode is checked by the caller and again before a step.
  profile(p) { return { checks: p.checks, leaveOut: p.leaveOut, protect: p.protect, scope: p.scope, testFiles: p.testFiles, requireTests: p.requireTests }; }

  text(v, name, max) {
    const s = typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim() : '';
    if (!s) throw new RequestError(`Please fill in: ${name}.`);
    if (s.length > max) throw new RequestError(`Too long: ${name} (at most ${max} characters).`);
    return s;
  }

  async create({ key, project, commit, goal, criteria, implementer, reviewer, repairs }) {
    const p = this.project(String(project));
    if (typeof key !== 'string' || !/^[A-Za-z0-9-]{16,64}$/.test(key)) throw new RequestError('bad key');
    const row = { goal: this.text(goal, 'goal', 5000), criteria: this.text(criteria, 'acceptance criteria', 5000) };
    if (!PROVIDERS.includes(implementer) || !PROVIDERS.includes(reviewer)) throw new RequestError('Choose who implements and who reviews.');
    if (implementer === reviewer) throw new RequestError('The reviewer must be a different provider than the implementer.');
    const n = repairs === undefined ? this.conf.limits.repairs : repairs;
    if (!Number.isInteger(n) || n < 0 || n > Math.min(5, this.conf.limits.maxRepairs)) throw new RequestError(`Repairs: a number from 0 to ${Math.min(5, this.conf.limits.maxRepairs)}.`);
    const hold = this.hold();
    if (hold) throw new RequestError(`Nothing can be started: ${hold}.`, 423);
    const known = this.store.db.prepare('SELECT id FROM runs WHERE key = ?').get(key);
    if (known) return { run: this.store.run(known.id), duplicate: true };
    const pre = await this.preflight(p.name);
    if (pre.problems.length) throw new RequestError(pre.problems.join(' '), 409);
    if (pre.commit !== commit) throw new RequestError('The project has a new commit since you looked. Check the project again, then start.', 409);
    const r = this.store.create({
      key, project: p.name, source_path: fs.realpathSync(p.path), source_commit: commit, ...row, implementer, reviewer,
      profile: this.profile(p), limits: { ...this.conf.limits, repairs: n },
      snapshot: { branch: pre.branch, subject: pre.subject, uncommitted: pre.uncommitted, files: pre.files, excluded: pre.excluded, simulated: Object.values(pre.providers).some((x) => x.simulated) },
    });
    this.tick();
    return r;
  }

  get(id) {
    const run = this.store.run(id);
    if (!run) throw new RequestError('no such run', 404);
    return run;
  }

  // The current step finishes; nothing new starts until "continue".
  pause(id, on) {
    const run = this.get(id);
    if (![...ACTIVE, 'queued'].includes(run.state)) throw new StateError('This run is not going on, so it can’t be paused.');
    if (!!run.paused !== on) this.store.tx(() => { this.store.set(id, { paused: on }); this.store.event(id, 'pause', 'user', on ? 'Paused: the current step still finishes' : 'Continued'); });
    if (!on) this.tick();
    return this.store.run(id);
  }

  async cancel(id) {
    const run = this.get(id);
    const job = this.jobs.get(id);
    if (job) job.cancelled = true; // before the state changes, so that its results are ignored
    try {
      this.store.move(id, run.state, 'cancelled', 'user', { event: 'Cancelled', reason: null });
    } catch (e) { if (job) job.cancelled = false; throw e; }
    if (job) { job.stop('cancelled'); await job.done; } else if (!run.dev) await this.cleanup(id);
    this.markStopped(id, 'cancelled');
    return this.store.run(id);
  }

  markStopped(id, state) { for (const a of this.store.all('attempts', id).filter((x) => x.state === 'running')) this.store.update('attempts', a.id, { state, ended: this.now() }); }

  // Repeat the step that was stopped. Only a person can ask for this.
  resume(id, who = 'user') {
    const run = this.get(id);
    if (run.dev && who === 'user') throw new StateError('This run belongs to a development, which goes on by itself.');
    if (!run.resume_state) throw new StateError('There is no step to repeat. Request changes, reject or cancel.');
    const r = this.store.move(id, ['blocked', 'interrupted'], run.resume_state, who, { event: `Step repeated: ${TITLES[run.resume_state]}` });
    if (who === 'user') this.tick();
    return r;
  }

  // decision: accept | reject | changes. sha256: the patch the person was looking at.
  decide(id, { decision, sha256 = null, note = '', who = null }) {
    const text = typeof note === 'string' ? note.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, 5000) : '';
    const { store } = this;
    const run = store.tx(() => {
      const cur = this.get(id);
      if (cur.dev) throw new StateError('This run belongs to a development: you decide about its result as a whole.');
      const c = store.candidate(cur.candidate);
      if (decision === 'reject') store.move(id, ['awaiting_approval', 'blocked', 'interrupted'], 'rejected', 'user', { event: `Rejected${text ? `: ${text}` : ''}` });
      else if (decision !== 'accept' && decision !== 'changes') throw new RequestError('accept, reject or changes');
      else {
        if (!c && decision === 'accept') throw new StateError('There is no patch yet.');
        if ((sha256 || null) !== (c?.sha256 ?? null)) throw new StateError('The patch has changed since you looked at it. Please look at the current one.');
        if (decision === 'accept') {
          if (cur.state !== 'awaiting_approval') throw new StateError(`This run is not waiting for your decision (it is: ${TITLES[cur.state]}).`);
          const why = store.notAcceptable(cur);
          if (why) throw new StateError(`This patch can't be accepted: ${why}.`);
          store.move(id, 'awaiting_approval', 'accepted', 'user', { event: `Accepted patch ${c.sha256.slice(0, 12)}` });
        } else {
          if (!text) throw new RequestError('Please write what should be changed.');
          if (cur.repairs >= cur.limits.maxRepairs) throw new StateError(`This run already had ${cur.repairs} repairs, the most allowed.`);
          const v = c && store.all('verdicts', id).filter((x) => x.candidate === c.id).at(-1);
          const open = cur.state === 'blocked' ? cur.feedback : v?.findings.length ? feedbackText({ verdict: v }) : '';
          store.move(id, ['awaiting_approval', 'blocked', 'interrupted'], 'repairing', 'user', { feedback: [feedbackText({ note: text }), open].filter(Boolean).join('\n\n'), repairs: cur.repairs + 1, event: `Changes requested: ${text}` });
        }
      }
      store.insert('decisions', { run: id, candidate: c?.id ?? null, sha256: c?.sha256 ?? null, who, decision, note: text || null, created: this.now() });
      return store.run(id);
    });
    if (FINAL.includes(run.state)) this.cleanup(id);
    else this.tick();
    return run;
  }

  // Emergency stop: nothing new starts, and every worker of the orchestrator is stopped. Nothing
  // else on this machine is touched.
  async stopAll() {
    this.halted = true; // first of all, and whatever else goes wrong
    const jobs = [...this.jobs.entries()];
    const leads = [...this.devs.leads.values()];
    for (const j of [...jobs.map(([, x]) => x), ...leads]) j.stop('cancelled');
    this.stopping++;
    let problem = null;
    try {
      this.store.setMeta('stopped', '1');
      for (const d of this.store.devs(['working'])) this.devs.pause(d.id, 'Paused by the emergency stop');
    } catch (e) { problem = e; }
    try {
      // each run as soon as its own programs are over, not only after the slowest one
      await Promise.all(jobs.map(async ([id, j]) => {
        await j.done;
        try {
          const cur = this.store.run(id);
          this.markStopped(id, 'cancelled');
          if (ACTIVE.includes(cur.state)) this.end(id, cur.state, 'interrupted', { resume_state: cur.state, reason: 'Stopped by the emergency stop.' });
        } catch (e) { problem ||= e; }
      }));
      await Promise.all(leads.map((j) => j.done));
    } finally { this.stopping--; }
    if (problem) { this.troubled(problem); throw new RequestError(`Everything was stopped, but this could not be saved: ${clean(problem.message, 200)}`, 500); }
    return jobs.length + leads.length;
  }

  allowAgain() {
    if (this.stopping) throw new StateError('The programs are still being stopped. Please try again in a few seconds.');
    this.store.setMeta('stopped', '0');
    this.halted = false;
    this.tick();
  }

  // The accepted patch, for download.
  patch(id) {
    const run = this.get(id);
    if (run.state !== 'accepted') throw new StateError('Only an accepted patch can be downloaded.');
    const why = this.store.notAcceptable(run);
    if (why) throw new StateError(`This patch can't be given out: ${why}.`);
    const c = this.store.candidate(run.candidate);
    return { name: `coord-dash-${run.id.slice(0, 8)}.patch`, body: Buffer.from(c.patch), sha256: c.sha256 };
  }
}
