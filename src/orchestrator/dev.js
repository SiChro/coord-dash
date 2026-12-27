// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: developments. A lead (Claude Code, Codex or the local model, reading only) works towards your goal:
// it splits it into tasks, and each task is an ordinary run of the engine (implement → checks →
// review by another provider → repair). What passes both is taken into the development's own copy
// of the project, and the next task starts from there:
//
//   goal → lead plans → task → run → collected → next task … → lead: goal reached → you decide
//
// - Who does what: team.js. The lead decides, or picks from your list, or your rules do.
// - Tasks that don't need each other may run at the same time (options.parallel), each from the state
//   at its start. What is finished later is put together with what was finished before (join()): if
//   both fit together, the project's checks run on the whole; if not, the task is done again.
// - With the local model as the lead nothing is sent to Claude Code or Codex, unless you name them
//   as its helpers for heavy tasks. team() says who may take part; the engine starts nobody else.
// - Your project is only read, once, at the beginning. Nothing is applied, merged or published;
//   you accept the result as one patch.
// - A development goes on by itself, day and night: also after a usage limit has reset, after a
//   restart, and after a problem that passes. Unlike a single run it may therefore repeat a step
//   that was cut off; that is safe because every step works in a fresh copy. It is counted.
// - Brakes: pause, emergency stop, read-only mode, quiet hours, load, steps per day, a part of the
//   allowance that is left for others. If nothing succeeds any more, it stops and asks you.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { instantOf, zoned } from '../time.js';
import { applyPatch } from './apply.js';
import { judge } from './checks.js';
import { PROVIDERS } from './config.js';
import { feedbackText, leadPrompt, planSchema } from './prompts.js';
import { clean, cleanDeep, hasSecret, visible } from './secrets.js';
import { FINAL } from './states.js';
import { StateError } from './store.js';
import { byRule, listed, members, PARALLEL, parseTeam, plain, remap, reviewersOf, TASK_KINDS, teamLines, teamOf, teamText } from './team.js';

export const DEV_TITLES = { working: 'Working', asks: 'Has a question', blocked: 'Needs your help', ready: 'Goal reached', ended: 'Ended' };
export const DEV_NEEDS = ['asks', 'blocked', 'ready'];
const MIN = 60e3;
const PAUSES = [2, 10, 30, 60, 120]; // minutes before a step is tried again after a problem that may pass
const MAX_LOST = 6; // times a run may be cut off by a restart
const IN_A_ROW = 4; // failed tasks, or plans without any result: then a person has to look
const TALK = 24; // messages the lead gets to read, besides all new ones of yours
const BIG = 3; // times one step may use up an allowance: then it is too big
const SOLO = 2; // times a task may not fit together with others: then it runs alone
const SPARE = 50; // steps beyond the day's number for answers to you
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._[\]:-]{0,99}$/;
const other = (p) => PROVIDERS.find((x) => x !== p);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const another = (why) => `${String(why).replace(/\s*Choose another model\.\s*$/, '').trim()} Choose another model for this development, then it goes on.`;
const minutes = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

export class Developments {
  constructor(orch, { plan = () => [], load = () => os.loadavg()[0] / os.cpus().length } = {}) {
    this.o = orch;
    this.plan = plan; // provider → [{ name, usedPercent, resetsAt }] known from elsewhere
    this.load = load;
    this.leads = new Map(); // development → the lead's job, like Orchestrator.jobs
    this.starting = new Map(); // key → a creation under way
    this.joining = new Set(); // developments in which a result is being put together with the others
    this.tidying = new Map(); // developments whose folder is being cleared up
    this.placing = new Set(); // … whose result is being put into the project folder
    this.untidy = new Set(); // … and those where that is due
  }

  get store() { return this.o.store; }
  now() { return this.o.now(); }
  title(p) { return this.o.adapters[p]?.title || p; }

  // Which AIs this development may start.
  team(dev) {
    if (dev.lead === 'local') return ['local', ...this.helpers(dev)];
    if (!listed(dev)) return [...PROVIDERS, ...(this.o.adapters.local ? ['local'] : [])];
    return [...PROVIDERS, 'local'].filter((p) => p === dev.lead || members(dev).some((w) => w.provider === p));
  }
  helpers(dev) { return dev.lead === 'local' ? PROVIDERS.filter((p) => (listed(dev) ? members(dev).some((w) => w.provider === p) : dev.options.helpers?.includes(p))) : []; }
  // … and which of them must be in order before a step. The local model only if it leads: its tasks go to others if it is off.
  needs(dev) { return dev.lead === 'local' ? this.team(dev) : PROVIDERS.filter((p) => this.team(dev).includes(p)); }
  // The lead, or the other one while the lead is at its limit.
  leader(dev) {
    const second = other(dev.lead);
    return this.limitOf(dev.lead, dev.options.reserve) && this.team(dev).includes(second) && !this.limitOf(second, dev.options.reserve) ? second : dev.lead;
  }
  // With which model a step is done: the worker's (who, see team.js), else the development's choice, else
  // the config file's. (dev null: a single run)
  model(dev, p, who = null) {
    const own = who?.model || dev?.options.models?.[p]?.value;
    const context = who?.context || dev?.options.models?.local?.context;
    return p === 'local' ? { ...this.o.conf.local, ...(own ? { model: own } : {}), ...(context ? { contextTokens: context } : {}) } : (own !== 'default' && own) || this.o.conf.models[p] || null;
  }
  effort(dev, p, who = null) { return who?.effort || (who?.model ? null : dev?.options.models?.[p]?.effort) || null; }
  // The same in words, for the page.
  shown(dev, w) {
    const m = dev.options.models?.[w.provider];
    const label = w.label || w.model || m?.label || (w.provider === 'local' ? this.o.conf.local?.model : this.o.conf.models[w.provider]) || null;
    return { name: w.name || null, provider: w.provider, model: label, effort: this.effort(dev, w.provider, w), context: w.provider === 'local' ? w.context || m?.context || this.o.conf.local?.contextTokens || null : null };
  }

  // How many tasks may be under way at the same time. The local model answers one after another.
  onlyLocal(dev) { return (listed(dev) ? members(dev).map((w) => w.provider) : this.team(dev)).every((p) => p === 'local'); }
  lanes(dev) { return this.onlyLocal(dev) ? 1 : Math.min(dev.options.parallel ?? 1, PARALLEL.max, this.o.conf.limits.runs); }

  say(dev, who, kind, text, data = null) { return this.store.insert('talk', { dev, time: this.now(), who, kind, text: String(text).slice(0, 20000), data }); }
  set(id, row) { this.store.update('devs', id, row); }
  to(dev, state, row = {}) {
    this.set(dev.id, { state, since: this.now(), activity: null, until: null, ...row });
    if (DEV_NEEDS.includes(state)) this.tell(this.store.dev(dev.id));
  }
  // one notification each time it needs you, also across restarts
  tell(dev) {
    if (this.store.firstTime(`${dev.id}|${dev.state}|${dev.since}`)) this.o.notify({ id: dev.id, dev: dev.id, project: dev.project, goal: dev.title, state: dev.state, label: DEV_TITLES[dev.state], reason: dev.reason }, 'needsYou');
  }
  help(dev, reason) { this.store.tx(() => { this.say(dev.id, 'system', 'problem', reason); this.to(dev, 'blocked', { reason }); }); }

  // ---- what keeps it from going on
  // How much of a provider's allowance is used, as far as anything here says so.
  windows(p) {
    let seen = [];
    try { seen = JSON.parse(this.store.meta(`seen:${p}`) || '[]'); } catch { /* none */ }
    return [...seen, ...this.plan(p)].filter((x) => x.usedPercent !== null && x.resetsAt > this.now());
  }
  known(p) { return this.windows(p).length > 0; }
  // A provider that can't be used now: { why, until }, or null.
  limitOf(p, reserve = 0) {
    if (!PROVIDERS.includes(p)) return null;
    const now = this.now();
    const until = Number(this.store.meta(`limit:${p}`)) || 0;
    if (until > now) return { why: `${this.title(p)} has reached its usage limit`, until };
    const w = this.windows(p).filter((x) => x.usedPercent >= 100 - reserve).sort((a, b) => b.resetsAt - a.resetsAt)[0];
    return w ? { why: `${Math.round(w.usedPercent)}% of ${this.title(p)}’s allowance (${String(w.name).replaceAll('_', ' ')}) is used; the rest is kept for your other agents`, until: w.resetsAt } : null;
  }
  // The engine reports what a provider said about its limits, and when one was reached.
  limited(p, r) {
    if (r.limits) this.store.setMeta(`seen:${p}`, JSON.stringify(r.limits));
    if (!['rate_limited', 'billing'].includes(r.status)) return null;
    // Several windows may be reported: a limit resets with those that refuse. Paid extra usage is
    // reported as "allowed", so there every window counts, and without a time it waits for long:
    // trying again could cost money.
    const w = (r.limits || []).filter((l) => l.resetsAt > this.now());
    const full = w.filter((l) => l.status === 'rejected' || l.over || l.usedPercent >= 100);
    const reset = Math.max(0, ...(full.length || r.status === 'rate_limited' ? full : w).map((l) => l.resetsAt));
    const until = (reset || this.now() + (r.status === 'billing' ? 300 : 30) * MIN) + MIN;
    this.store.setMeta(`limit:${p}`, String(until));
    return until;
  }

  // Reasons that hold for every new step of a development; `person`: you are waiting for an answer.
  brake(dev, { person = false } = {}) {
    const hold = this.o.hold();
    if (hold) return { why: hold };
    if (dev.paused) return { why: 'paused' };
    if (dev.until > this.now()) return { why: dev.reason || 'waits before it tries again', until: dev.until };
    const max = dev.options.perDay;
    const today = instantOf(zoned(new Date(this.now()), this.o.cfg.timeZone).date, '00:00', this.o.cfg.timeZone);
    const soon = max ? [...this.o.jobs.values()].filter((j) => j.dev === dev.id && j.ai && !j.begun).length : 0; // about to start in another task
    const used = (n) => max && this.store.stepsSince(dev.id, today) + soon >= n ? { why: `today’s ${n} steps are used up`, until: today + 1440 * MIN } : null;
    if (person) return used(max + SPARE);
    const { quiet, limits } = this.o.conf;
    const tz = this.o.cfg.timeZone;
    const z = zoned(new Date(this.now()), tz);
    const at = minutes(z.time);
    for (const q of quiet) {
      const [a, b] = [minutes(q.from), minutes(q.to)];
      if (a < b ? at >= a && at < b : at >= a || at < b) return { why: `quiet hours until ${q.to}`, until: this.now() + ((b - at + 1440) % 1440) * MIN };
    }
    const load = this.load();
    if (load > limits.loadPerCpu) return { why: `the computer is busy (${load.toFixed(1)} programs per processor core)` };
    return used(max);
  }

  // May this run of a development take its next step? null = yes. (Asked by the engine.)
  gate(run) {
    const dev = this.store.dev(run.dev);
    if (!dev || dev.state !== 'working') return { why: 'the development is not going on' };
    const b = this.brake(dev);
    if (b) return b;
    if (['validating', 'awaiting_approval'].includes(run.state)) return null; // the project's checks: no AI is needed
    return this.fit(dev, run);
  }
  // Is the provider for the next step available? If not, may another one review instead?
  fit(dev, run) {
    const reviewing = (run.resume_state || run.state) === 'reviewing';
    const p = reviewing ? run.reviewer : run.implementer;
    const l = this.limitOf(p, dev.options.reserve);
    if (!l) return null;
    const next = reviewing && this.reviewers(dev, run.who?.work || plain(run.implementer)).find((x) => x.provider !== p && !this.limitOf(x.provider, dev.options.reserve));
    if (next) {
      this.review(dev, run, next, l.why);
      return null;
    }
    return l;
  }

  // Somebody else reviews this run than was planned.
  review(dev, run, who, why) {
    this.store.set(run.id, { reviewer: who.provider, same: !!who.same, who: { work: plain(run.implementer), ...run.who, review: who } });
    const task = this.taskOf(run);
    if (task?.who) this.store.update('tasks', task.id, { who: { ...task.who, reviewer: this.shown(dev, who) } });
    this.store.event(run.id, 'review', 'dev', `${this.called(who)} reviews instead: ${why}`);
  }
  called(w) { return w.name ? `${w.name} (${this.title(w.provider)})` : this.title(w.provider); }

  // ---- one look at everything (from the engine's tick)
  next() { for (const dev of this.store.devs(['working'])) this.o.safely(() => this.go(dev)); }

  currents(id) { return this.store.currents(id); } // the runs under way, the oldest first

  // What happens next: { do: 'lead' | 'task' | 'run' | 'wait', … }. Changes nothing: the page shows it too.
  look(dev) {
    const runs = this.currents(dev.id);
    const tasks = this.store.openTasks(dev.id);
    const unread = this.store.unread(dev.id).length > 0;
    const leadLimit = () => this.limitOf(this.leader(dev), dev.options.reserve);
    const going = runs.length ? { do: 'run', run: runs[0], runs } : null;
    if (unread && !this.leads.has(dev.id)) {
      const w = this.brake(dev, { person: true }) || leadLimit();
      if (!w) return { do: 'lead', why: 'message' };
      if (!going) return { do: 'wait', ...w };
    }
    if (this.leads.has(dev.id) || this.tidying.has(dev.id)) return going || { do: 'wait', why: null }; // its answer may change what is to do
    const b = this.brake(dev);
    if (b) return going || { do: 'wait', ...b };
    const todo = tasks.filter((t) => t.state === 'todo');
    const lead = tasks.some((t) => ['failed', 'dropped'].includes(t.state)) ? 'failed' : todo.length || going ? null : this.store.count('tasks', dev.id) ? 'next' : 'start';
    if (lead) { const l = leadLimit(); return !l ? { do: 'lead', why: lead } : going || { do: 'wait', ...l }; }
    return this.nextTask(dev, runs, tasks.filter((t) => ['todo', 'doing'].includes(t.state))) || going;
  }

  // The next task that can begin now, beside those that are under way (runs). open: to do or under way.
  nextTask(dev, runs, open) {
    const solo = (t) => t.clashes >= SOLO;
    const doing = open.filter((t) => t.state === 'doing');
    if (runs.length && (runs.length >= this.lanes(dev) || doing.some(solo) || !this.o.room())) return null;
    // what it builds on must be finished: the tasks it names, else all before it, unless it needs none
    const ready = open.filter((t) => t.state === 'todo' && !open.some((x) => x.id !== t.id && (t.needs ? t.needs.includes(x.n) : !t.alone && x.n < t.n)));
    let first = null;
    for (const t of ready.sort((a, b) => solo(b) - solo(a))) {
      const who = this.roles(dev, t);
      if (who.limit) { first ||= who.limit; continue; }
      if (solo(t) && runs.length) return null; // it waits until it is alone, and nothing else starts
      if (who.implementer === 'local' && runs.some((r) => r.implementer === 'local')) continue;
      return { do: 'task', task: t, ...who };
    }
    return runs.length ? null : { do: 'wait', ...first };
  }

  // Who may review what the worker `w` wrote, the best first. Normally another provider, and never the
  // local model. If that leads, it reviews its own work (in a new session) and, if there is no other
  // helper, that of a helper. With a team of your own: team.js.
  reviewers(dev, w) {
    if (listed(dev)) return reviewersOf(dev, w);
    if (dev.lead === 'local') return (w.provider === 'local' ? ['local'] : [...this.helpers(dev).filter((p) => p !== w.provider), 'local']).map(plain);
    return (w.provider === 'local' ? [dev.lead, other(dev.lead)] : [other(w.provider)]).map(plain);
  }
  // The first of them that can be used now, else the first.
  free(dev, list) { return list.find((w) => !this.limitOf(w.provider, dev.options.reserve)) ?? list[0]; }
  localOff(dev) { return dev.lead !== 'local' && (!this.o.adapters.local || this.o.caps.local?.value?.ok === false); }

  // The workers for a task, the preferred first.
  workersFor(dev, task) {
    const wish = task.wish || {};
    if (!listed(dev)) {
      const wanted = (p) => ({ ...plain(p), ...(p === task.worker && (wish.model || wish.effort) ? { model: wish.model || null, label: wish.label || null, effort: wish.effort || null } : {}) });
      if (dev.lead === 'local') {
        const helpers = this.helpers(dev);
        return (helpers.includes(task.worker) ? [task.worker, ...helpers.filter((p) => p !== task.worker)] : ['local']).map(wanted);
      }
      return [wanted(task.worker === 'local' && this.localOff(dev) ? other(dev.lead) : task.worker)];
    }
    const all = members(dev);
    const rule = teamOf(dev).mode === 'rules' ? byRule(dev, task.kind) : [];
    const fit = (w) => !wish.not?.includes(w.id) && !(w.provider === 'local' && this.localOff(dev));
    const list = (rule.length ? rule : [all.find((w) => w.id === task.worker) || all[0]]).filter(fit);
    if (list.length) return list;
    const rest = all.filter(fit); // nobody of those can do it: somebody else of the team, rather a strong one
    return rest.length ? rest.sort((a, b) => (a.provider === 'local') - (b.provider === 'local')) : all.slice(0, 1);
  }

  // Who does a task and who reviews it.
  roles(dev, task) {
    const work = this.free(dev, this.workersFor(dev, task));
    const review = this.free(dev, this.reviewers(dev, work)) || plain(other(work.provider));
    const lim = (w) => this.limitOf(w.provider, dev.options.reserve);
    return { implementer: work.provider, reviewer: review.provider, work, review, limit: lim(work) || lim(review) };
  }
  // … as the page shows it: what was chosen, or for a task still to do what would be chosen now.
  whoDoes(dev, task) {
    let w = task.who;
    if (task.state === 'todo' && dev.state !== 'ended') { const r = this.roles(dev, task); w = { ...this.shown(dev, r.work), reviewer: this.shown(dev, r.review) }; }
    return w || { ...this.shown(dev, plain(members(dev).find((x) => x.id === task.worker)?.provider || task.worker)), model: null, effort: null, context: null, reviewer: null };
  }

  go(dev) {
    this.settle(dev);
    for (const run of this.currents(dev.id)) { // also while the lead thinks
      const now = this.store.dev(dev.id); // the one before may have changed it
      if (now.state === 'working') this.supervise(now, run);
    }
    dev = this.store.dev(dev.id); // what is finished now is there for the next task
    if (dev.state !== 'working') return;
    if (this.untidy.has(dev.id) && !this.leads.has(dev.id) && !this.currents(dev.id).length) this.clear(dev.id);
    if (this.tidying.has(dev.id)) return;
    for (let i = 0; i < PARALLEL.max; i++) {
      const l = this.look(dev);
      if (l.do === 'lead') this.lead(dev, l.why);
      if (l.do !== 'task') break;
      this.begin(dev, l);
    }
  }

  // After each task: what its attempts left in the development's folder.
  clear(id) {
    const dev = this.store.dev(id);
    this.untidy.delete(id);
    // Accepted trees are needed when placing later results.
    const done = this.o.space.forget(id, [dev.snapshot.base, dev.tree, ...this.store.ofDev('results', id, { columns: 'id, tree' }).map((r) => r.tree)]).catch((e) => console.warn(`orchestrator: ${e.message}`)).finally(() => { // tried again after the next task
      this.tidying.delete(id);
      if (this.store.db && !this.o.closing) setImmediate(() => this.o.tick());
    });
    this.tidying.set(id, done);
  }

  // A run that was ended by hand (Cancel on its page): the lead has to know.
  settle(dev) {
    for (const t of this.store.openTasks(dev.id).filter((x) => x.state === 'doing')) {
      const run = this.store.run(t.run);
      if (run && !FINAL.includes(run.state)) continue;
      this.store.tx(() => {
        this.store.update('tasks', t.id, { state: 'dropped', finished: this.now(), result: { reason: 'The owner cancelled it.' } });
        this.say(dev.id, 'system', 'dropped', `“${t.title}” was cancelled.`, { task: t.n, run: t.run });
      });
    }
  }

  // ---- a task
  begin(dev, { task, implementer, reviewer, work, review }) {
    const { store, o } = this;
    const again = task.note ? `\n\n${task.note}` : ''; // about an earlier attempt
    const same = !!review.same && implementer === reviewer;
    const who = { ...this.shown(dev, work), reviewer: this.shown(dev, review) };
    store.tx(() => {
      const { run } = store.create({
        key: `task-${task.id}-${task.tries}-${crypto.randomUUID()}`, dev: dev.id, task: task.id, project: dev.project, source_path: dev.source_path, source_commit: dev.source_commit,
        goal: `${task.title}\n\n${task.goal}${again}`, criteria: task.criteria, implementer, reviewer, same, who: { work, review }, profile: dev.lead === 'local' && implementer !== 'local' ? { ...dev.profile, wish: dev.goal } : dev.profile, // a strong helper can see where a small model described the task wrongly
        limits: { ...o.conf.limits, repairs: Math.max(2, o.conf.limits.repairs), maxRepairs: Math.max(2, o.conf.limits.maxRepairs), ...(implementer === 'local' ? { local: o.conf.local } : {}) },
        snapshot: { ...dev.snapshot, left: undefined, tree: dev.tree }, // `left` can be long: the engine takes it from the development
      });
      // the checks on the starting point have just been run: they were the last task's result
      for (const { id, ...x } of this.checked(dev)) store.insert('checks', { ...x, run: run.id, candidate: null, round: 1 });
      if (same) store.event(run.id, 'review', 'dev', `${this.called(review)} also reviews this, in a new session: you named it for that, and nobody else in the team can.`);
      store.update('tasks', task.id, { state: 'doing', run: run.id, who });
      this.set(dev.id, { activity: null, reason: null, until: null });
      this.say(dev.id, 'system', 'started', task.title, { task: task.n, run: run.id, by: implementer, kind: task.kind, who, ...(same ? { same: true } : {}) });
    });
  }

  // The results of the project's checks on exactly the development's present tree, if they have run.
  checked(dev) {
    const last = this.store.collected(dev.id, dev.tree);
    const rows = last ? this.store.all('checks', last.id).filter((x) => x.candidate === last.candidate) : [];
    const round = Math.max(0, ...rows.map((x) => x.round));
    return rows.filter((x) => x.round === round);
  }

  supervise(dev, run) {
    const { o, store } = this;
    if (o.jobs.has(run.id) || o.hold() || dev.paused) return;
    const goOn = (row = {}) => { store.set(run.id, row); o.resume(run.id, 'dev'); };
    if (run.state === 'awaiting_approval') { if (!(run.until > this.now())) this.collect(dev, run); return; }
    if (run.state === 'interrupted') {
      if (run.block === 'help') { this.help(dev, run.reason); return; } // its old program may still run
      if (!run.resume_state || run.retries >= MAX_LOST) this.fail(dev, run, 'It was cut off again and again.');
      else goOn({ retries: run.retries + 1 });
      return;
    }
    if (run.state !== 'blocked') return;
    const local = run.resume_state === 'reviewing' ? run.reviewer === 'local' : run.implementer === 'local';
    if (run.block === 'model') { // the chosen model is not offered: repeating would not help
      const role = run.resume_state === 'reviewing' ? 'review' : 'work';
      if (!listed(dev) && run.who?.[role]?.model) { // the lead's own choice: then the usual model
        store.event(run.id, 'model', 'dev', `Goes on with the usual model of ${this.title(run.who[role].provider)}: ${run.reason}`);
        goOn({ who: { ...run.who, [role]: plain(run.who[role].provider) } });
        const task = this.taskOf(run);
        if (task.who) store.update('tasks', task.id, { who: { ...this.shown(dev, plain(run.implementer)), reviewer: task.who.reviewer } });
      } else if (local && dev.lead !== 'local') this.fail(dev, run, run.reason);
      else this.help(dev, another(run.reason));
      return;
    }
    if (run.block === 'limit') {
      // Refused at once is only waiting; but each repeat starts from the beginning.
      if (store.all('attempts', run.id).filter((a) => ['rate_limited', 'billing'].includes(a.state) && a.ended - a.started > 2 * MIN).length >= BIG) { this.fail(dev, run, `This step has used up the allowance ${BIG} times without coming to an end: it is too big. Split it into smaller tasks.`); return; }
      if (!this.fit(dev, run) && (run.until || 0) <= this.now() || !this.limitOf(run.resume_state === 'reviewing' ? store.run(run.id).reviewer : run.implementer, dev.options.reserve)) goOn();
      return;
    }
    if (run.block === 'passing' && run.resume_state) {
      if (!run.until) {
        if (run.implementer === 'local' && dev.lead !== 'local' && run.resume_state !== 'reviewing' && run.retries >= 1) { this.fail(dev, run, run.reason); return; } // rather somebody else than waiting
        if (run.retries >= PAUSES.length) { this.help(dev, `“${run.goal.split('\n')[0]}” can’t go on: ${run.reason}`); return; }
        store.set(run.id, { until: this.now() + PAUSES[run.retries] * MIN, retries: run.retries + 1 });
      } else if (run.until <= this.now()) goOn();
      return;
    }
    if (['auth', 'help'].includes(run.block)) { this.help(dev, run.reason || 'A step can’t go on.'); return; }
    // no usable verdict: one more reviewer session, the work itself may be good
    if (run.block === 'result' && local && run.resume_state === 'reviewing' && run.retries < 1) { goOn({ retries: run.retries + 1 }); return; }
    this.fail(dev, run, run.reason || 'It did not work.');
  }

  taskOf(run) { return this.store.ofDev('tasks', run.dev).find((t) => t.id === run.task); }

  // Checks and review have passed for exactly this patch: it becomes the new starting point. If another
  // task was taken over since this one began, both are put together first.
  collect(dev, run) {
    const { store, o } = this;
    if (this.joining.has(dev.id)) return; // one after the other
    const why = store.notAcceptable(run);
    if (why) { this.help(dev, `The result of “${run.goal.split('\n')[0]}” can’t be used: ${why}.`); return; }
    if (run.snapshot.tree === dev.tree) { this.take(dev, run); return; }
    if (this.brake(dev) || o.jobs.size + this.leads.size >= o.conf.limits.runs) return;
    const job = { procs: new Set(), cancelled: false };
    job.stop = (w) => { job.cancelled = true; for (const p of job.procs) p.stop(w); };
    this.joining.add(dev.id);
    o.jobs.set(run.id, job);
    job.done = this.join(dev, run, job).catch(async (e) => {
      job.stop('failed');
      await Promise.allSettled([...job.procs].map((p) => p.done));
      if (o.closing || !store.db) return;
      console.warn(`orchestrator: run ${run.id}: ${e.stack || e.message}`);
      o.safely(() => { // nothing is lost: it is tried again after a pause
        const reason = `“${run.goal.split('\n')[0]}” is finished, but can’t be put together with the rest: ${clean(e.message, 300)}`;
        if (store.run(run.id).state !== 'awaiting_approval') return;
        if (run.retries >= PAUSES.length) this.help(store.dev(dev.id), reason);
        else store.set(run.id, { reason, until: this.now() + PAUSES[run.retries] * MIN, retries: run.retries + 1 });
      });
    }).finally(() => {
      this.joining.delete(dev.id);
      o.jobs.delete(run.id);
      if (store.db && !o.closing) { o.safely(() => store.set(run.id, { activity: null })); setImmediate(() => o.tick()); }
    });
  }

  // Three-way: what this task and the others changed since it began. Then the project's checks must
  // pass on the whole, as if it were a new patch.
  async join(dev, run, job) {
    const { store, o } = this;
    const c = store.candidate(run.candidate);
    o.activity(run.id, 'Is put together with what other tasks have finished');
    const m = await o.space.merge(dev.id, run.snapshot.tree, dev.tree, c.tree);
    const stays = () => job.cancelled || o.closing || !store.db || store.run(run.id).state !== 'awaiting_approval';
    if (stays()) return;
    if (m.conflicts) {
      const names = m.conflicts.map(visible);
      this.again(dev, run, `Both changed the same places in: ${names.slice(0, 20).join(', ')}${names.length > 20 ? ` and ${names.length - 20} more` : ''}.`);
      return;
    }
    if (![c.tree, dev.tree].includes(m.tree)) { // else exactly this has passed already
      const pre = await o.preflight(dev.project, { dev });
      if (stays()) return;
      if (pre.problems.length) throw new Error(pre.problems.join(' '));
      const results = await o.runChecks(run, job, m.tree, c.id);
      if (!results || stays()) return;
      const off = results.filter((r) => r.required && r.status === 'unavailable');
      if (off.length) throw new Error(`Required checks can’t run here: ${off.map((r) => r.id).join(', ')}.`);
      const before = this.checked(dev).map((x) => ({ ...x, id: x.check_id }));
      const v = judge(before.length ? before : o.baseline(run.id), results, { problems: [], warnings: [] });
      if (!v.ok) { this.again(dev, run, `The project’s checks do not pass with both changes together.\n${feedbackText({ problems: v.problems, checks: results }).slice(0, 4000)}`); return; }
    }
    this.take(store.dev(dev.id), store.run(run.id), m.tree);
  }

  // The task is done again on the present state: its result does not fit together with the others.
  again(dev, run, reason) {
    const { store } = this;
    const task = this.taskOf(run);
    const why = clean(reason, 5000);
    const note = `This was already done once, but at the same time another task changed the project, and the two did not fit together. So it has to be done again, on the project as it is now.\n${why}`;
    const clashes = task.clashes + 1;
    this.untidy.add(dev.id);
    store.tx(() => {
      store.move(run.id, 'awaiting_approval', 'cancelled', 'dev', { event: 'Does not fit together with what another task has changed meanwhile', reason: why.slice(0, 1500) });
      store.update('tasks', task.id, { state: 'todo', tries: task.tries + 1, clashes, note });
      this.say(dev.id, 'system', 'again', `“${task.title}” does not fit together with what another task has changed meanwhile. It is done again${clashes >= SOLO ? ', this time alone' : ''}.`, { task: task.n, run: run.id, reason: why });
    });
  }

  // merged: the tree after putting it together with others, if that was needed.
  take(dev, run, merged = null) {
    const { store } = this;
    const c = store.candidate(run.candidate);
    const task = this.taskOf(run);
    const work = store.all('attempts', run.id).filter((a) => a.role === 'work' && a.result).at(-1)?.result;
    const checks = store.all('checks', run.id).filter((x) => x.candidate === c.id && x.tests).at(-1);
    const result = { summary: clean(work?.summary || '', 1500), files: c.files.length, by: run.implementer, reviewer: run.reviewer, repairs: run.repairs, tests: checks?.tests || null, ...(merged ? { merged: true } : {}) };
    store.tx(() => {
      store.move(run.id, 'awaiting_approval', 'collected', 'dev', { merged, reason: null, until: null, event: `Patch ${c.sha256.slice(0, 12)} taken into the development${merged ? ', together with what other tasks have finished meanwhile' : ''}` });
      this.set(dev.id, { tree: merged || c.tree, fails: 0 });
      store.update('tasks', task.id, { state: 'done', finished: this.now(), result });
      this.say(dev.id, 'system', 'done', result.summary || task.title, { task: task.n, title: task.title, run: run.id, ...result });
    });
    this.untidy.add(dev.id);
    this.o.cleanup(run.id);
  }

  fail(dev, run, reason) {
    const { store } = this;
    const task = this.taskOf(run);
    const why = clean(reason, 1500);
    const row = store.dev(dev.id);
    // What the local model does not manage goes to somebody stronger (so that the lead's provider
    // reviews it, or to a free helper). Without one it is up to the lead.
    const not = [...task.wish?.not || [], ...(run.who?.work?.id ? [run.who.work.id] : [])];
    const strong = listed(dev) ? [...byRule(dev, task.kind), ...members(dev)].filter((w) => w.provider !== 'local' && !not.includes(w.id)) : (dev.lead === 'local' ? this.helpers(dev) : [other(dev.lead)]).map(plain);
    const next = run.implementer !== 'local' ? null : this.free(dev, strong) || null;
    this.untidy.add(dev.id);
    store.tx(() => {
      store.move(run.id, run.state, 'cancelled', 'dev', { event: 'Given up' });
      store.set(run.id, { reason: why });
      if (next) {
        store.update('tasks', task.id, { state: 'todo', worker: next.id || next.provider, wish: next.id ? { not } : null, tries: task.tries + 1, note: `Another worker has tried this before without success. What went wrong:\n${why}` });
        this.say(dev.id, 'system', 'handed', `The local model did not manage “${task.title}”. ${this.called(next)} takes it over.`, { task: task.n, run: run.id, reason: why });
      } else {
        store.update('tasks', task.id, { state: 'failed', finished: this.now(), result: { reason: why } });
        this.set(dev.id, { fails: row.fails + 1 });
        this.say(dev.id, 'system', 'failed', `“${task.title}” did not work.`, { task: task.n, run: run.id, reason: why });
      }
    });
    if (row.fails + 1 >= IN_A_ROW && !next) this.help(dev, `${row.fails + 1} attempts in a row did not work. Please have a look and write how to go on. The last problem: ${why}`);
  }

  // ---- the lead
  lead(dev, why) {
    // Planning takes one of the places for runs (tried again when one is free). Somebody who wrote is answered at once.
    if (this.leads.has(dev.id) || (why !== 'message' && this.o.jobs.size + this.leads.size >= this.o.conf.limits.runs)) return;
    const job = { procs: new Set(), cancelled: false };
    job.stop = (w) => { job.cancelled = true; for (const p of job.procs) p.stop(w); };
    this.leads.set(dev.id, job);
    job.done = this.think(dev, job, why).catch((e) => {
      job.stop('failed');
      if (this.o.closing || !this.store.db) return;
      console.warn(`orchestrator: development ${dev.id}: ${e.stack || e.message}`);
      this.o.safely(() => this.trouble(dev.id, `Problem in coord-dash itself: ${clean(e.message, 300)}`));
    }).finally(() => {
      this.leads.delete(dev.id);
      if (this.store.db && !this.o.closing) setImmediate(() => this.o.tick());
    });
  }

  // The lead could not be asked: again after a pause, and after several times a person has to look.
  trouble(id, reason) {
    const dev = this.store.dev(id);
    if (dev?.state !== 'working') return;
    const fails = dev.fails + 1;
    if (fails > PAUSES.length) this.help(dev, reason);
    else this.set(id, { fails, reason, activity: null, until: this.now() + PAUSES[fails - 1] * MIN });
  }

  async think(dev, job, why) {
    const { o, store } = this;
    const pre = await o.preflight(dev.project, { dev });
    if (job.cancelled || o.hold()) return;
    if (pre.refused) { this.help(store.dev(dev.id), another(pre.problems.join(' '))); return; }
    if (pre.problems.length) { this.trouble(dev.id, pre.problems.join(' ')); return; }
    const p = this.leader(dev);
    const offers = await this.offers(dev);
    if (job.cancelled || o.hold()) return;
    const news = store.unread(dev.id);
    const recent = store.ofDev('talk', dev.id, { last: TALK });
    const talk = [...news.filter((m) => m.id < (recent[0]?.id ?? Infinity)), ...recent];
    const tasks = store.ofDev('tasks', dev.id);
    const seen = { unread: news.map((m) => m.id), told: tasks.filter((t) => ['failed', 'dropped'].includes(t.state)).map((t) => t.id), todo: tasks.filter((t) => t.state === 'todo').map((t) => t.id), busy: this.currents(dev.id).length > 0, offers };
    const step = store.insert('steps', { dev: dev.id, provider: p, why, state: 'running', started: this.now() });
    this.set(dev.id, { activity: 'Reads the project' });
    const cur = store.dev(dev.id);
    seen.team = teamOf(cur);
    const ws = await o.space.checkout(dev.id, cur.tree, `lead-${step}`);
    let r;
    try {
      if (job.cancelled) return;
      if (!this.team(cur).includes(p)) throw new Error(`${this.title(p)} does not take part in this development`);
      const limits = p === 'local' ? { ...o.conf.limits, ...o.conf.local } : { ...o.conf.limits, turns: Math.min(60, o.conf.limits.turns), stepMinutes: Math.min(20, o.conf.limits.stepMinutes) };
      const ask = (room = null) => leadPrompt(cur, { why, talk, tasks, current: tasks.filter((t) => t.state === 'doing'), workers: this.workers(cur, room), limits, room, lanes: this.lanes(cur), offers: this.offered(offers, room), now: Object.values(zoned(new Date(this.now()), o.cfg.timeZone)).join(' ') });
      const h = o.adapters[p].start({
        role: 'lead', cwd: ws, scratch: o.space.dir(dev.id), schema: planSchema({ ...(listed(cur) ? { workers: teamOf(cur).workers.map((w) => w.id) } : {}), models: Object.keys(offers).length > 0 }), limits, model: this.model(cur, p), effort: this.effort(cur, p), prompt: p === 'local' ? ask : ask(),
        onEvent: (e) => { if (e.kind === 'activity' && store.db) o.safely(() => this.set(dev.id, { activity: clean(e.text, 200) })); },
      });
      o.track({ id: dev.id }, job, h, `the lead (${this.title(p)})`);
      r = await h.done;
    } finally { if (store.db && !o.closing) store.update('steps', step, { ended: this.now(), state: r?.status || 'cancelled', usage: r?.usage ?? null, limits: r?.limits ?? null, error: r?.error ?? null }); await o.drop(dev.id, ws); }
    if (!store.db || o.closing) return;
    const until = this.limited(p, r);
    if (job.cancelled) { this.set(dev.id, { activity: null }); return; }
    if (until) { // look() waits, or asks the other one
      this.set(dev.id, { activity: null });
      const last = store.ofDev('steps', dev.id, { last: BIG });
      if (last.length === BIG && last.every((x) => ['rate_limited', 'billing'].includes(x.state) && x.ended - x.started > 2 * MIN)) this.help(dev, `The lead has used up the allowance ${BIG} times without coming to an end. Write a smaller goal for now, or how to go on.`);
      return;
    }
    if (r.status === 'auth') { this.help(dev, `${this.title(p)} is not signed in any more. ${r.error || ''}`.trim()); return; }
    if (r.status === 'model') { this.help(dev, another(`${this.title(p)} can’t lead with the chosen model. ${r.error || ''}`)); return; }
    if (r.status !== 'done') { this.trouble(dev.id, `${this.title(p)} as the lead: ${r.error || r.status}`); return; }
    this.apply(dev.id, p, cleanDeep(r.output, 20000), seen);
  }

  // Which other models the lead may name for a task, if it decides itself: the current ones that cost
  // nothing extra. Not for a program whose model you have chosen: that counts. → { claude: [model], … }
  async offers(dev) {
    const team = listed(dev) || !this.o.catalog?.list ? [] : (dev.lead === 'local' ? this.helpers(dev) : PROVIDERS).filter((p) => !dev.options.models?.[p]);
    if (!team.length) return {};
    let all;
    try { all = await this.o.catalog.list(); } catch { return {}; }
    return Object.fromEntries(team.map((p) => [p, (all[p]?.models || []).filter((m) => !m.older && !m.credits && MODEL_RE.test(m.value)).slice(0, 8)]).filter(([, l]) => l.length));
  }
  offered(offers, room) {
    return Object.entries(offers).map(([p, l]) => `${p}: ${l.map((m) => `${m.value === 'default' || m.isDefault ? `${m.value} (the usual one)` : m.value}${m.description ? `: ${m.description.slice(0, room ? 60 : 160)}` : ''}${m.efforts?.length ? ` [effort: ${m.efforts.join(', ')}]` : ''}`).join('; ')}`);
  }
  // What the lead wrote for a task → { wish, wrong }. An unknown name never stops anything.
  wished(offers, provider, { model = null, effort = null }) {
    const list = offers[provider];
    if (!list || (!model && !effort)) return { wish: null };
    const m = list.find((x) => (model ? x.value === model : x.isDefault || x.value === 'default'));
    if (model && !m) return { wish: null, wrong: `${this.title(provider)} has no model “${clean(model, 60)}”` };
    const ok = !effort || m?.efforts?.includes(effort);
    const wish = { ...(model && model !== 'default' ? { model: m.value, label: clean(String(m.label || m.value), 120) } : {}), ...(effort && ok ? { effort } : {}) };
    return { wish: Object.keys(wish).length ? wish : null, ...(ok ? {} : { wrong: `${m?.label || this.title(provider)} has no effort “${clean(effort, 30)}”` }) };
  }

  workers(dev, room = null) {
    if (listed(dev)) return teamLines(dev, (p) => this.title(p), room ? 80 : 200);
    if (dev.lead === 'local') {
      const h = this.helpers(dev);
      return [
        `local: a language model on this computer, as you are, but it knows only its own task. ${h.length ? 'Give it everything it can manage' : 'It does all the work. There is nobody else'}: small, exactly described changes. It is weak at finding things out by itself, so write down what you found out.`,
        ...h.map((p) => `${p}: ${this.title(p)}, a strong developer with a limited allowance. Only for heavy tasks that a small model can’t do even when they are split: difficult logic, changes that hang together across many files, faults nobody understands.`),
        ...(h.length ? [] : ['Always write "worker": "local".']),
      ];
    }
    const l = this.o.adapters.local && this.o.caps.local?.value?.ok !== false;
    return [
      ...(l ? ['local: a small language model on this computer. It costs nothing, so give it every task that is simple enough: exactly described, mechanical work in one to three short files (documentation, comments, simple tests, renaming, small functions whose behaviour you describe completely). Name the files. It is weak at finding things out by itself.'] : []),
      'claude: Claude Code, a strong developer. For everything difficult.', 'codex: Codex, just as strong. Take turns between the two, so that neither allowance runs out first.',
    ];
  }

  // The lead's answer. The plan is only text: what it can cause is a run with the usual rules.
  // unread, told, todo, busy: what the lead knew when it was asked. Anything newer is kept for its next step.
  apply(id, provider, plan, { unread = [], told = [], todo = [], busy: was = false, offers = {}, team = null } = {}) {
    const { store } = this;
    const dev = store.dev(id);
    if (!dev || dev.state === 'ended') return;
    const wrong = [];
    const usable = plan.tasks.slice(0, 12).map((t, i) => {
      let { worker } = t;
      if (listed(dev) || team && team.mode !== 'auto') worker = remap(worker, team || teamOf(dev), teamOf(dev)); // you may have changed the team meanwhile
      else if (dev.lead === 'local' && !this.team(dev).includes(worker)) worker = 'local';
      const { wish = null, wrong: no } = listed(dev) ? {} : this.wished(offers, worker, t);
      if (no) wrong.push(no);
      return { at: i + 1, after: t.after || [], title: clean(t.title, 200).replace(/\s+/g, ' ').trim(), goal: clean(t.goal, 5000).trim(), criteria: clean(t.criteria, 5000).trim(), worker, kind: TASK_KINDS.some((k) => k.id === t.kind) ? t.kind : null, alone: t.independent && !t.after?.length, wish };
    }).filter((t) => t.title && t.goal && t.criteria);
    if (plan.status === 'continue' && !usable.length && !was && !this.currents(id).length) { this.trouble(id, 'The lead wants to go on, but named no task.'); return; }
    store.tx(() => {
      for (const m of unread) store.update('talk', m, { seen: true });
      for (const t of told) store.update('tasks', t, { told: true });
      for (const t of todo) store.db.prepare("DELETE FROM tasks WHERE id = ? AND state = 'todo'").run(t);
      let n = Math.max(0, ...store.ofDev('tasks', id, { columns: 'id, n' }).map((t) => t.n));
      const tasks = plan.status === 'done' ? [] : usable;
      const places = new Map(); // place in the lead's list → number of the task
      for (const { at, after, ...t } of tasks) {
        // it names what it needs; if one of the names makes no sense, it needs all before it
        const needs = after.length && after.every((x) => places.has(x)) ? [...new Set(after)].map((x) => places.get(x)) : null;
        places.set(at, ++n);
        store.insert('tasks', { dev: id, n, ...t, needs, state: 'todo', created: this.now() });
      }
      this.set(id, { notes: clean(plan.notes, 6000), activity: null, reason: null, until: null });
      const text = plan.message.trim();
      if (text) this.say(id, 'lead', plan.status === 'ask' ? 'question' : 'text', text, { provider, plan: tasks.map((t) => { const w = members(dev).find((x) => x.id === t.worker); return { title: t.title, worker: w?.provider || t.worker, ...(w ? { name: w.name } : {}), kind: t.kind }; }) });
      if (wrong.length && tasks.length) this.say(id, 'system', 'note', `The lead asked for something that is not offered, so the usual one is used: ${[...new Set(wrong)].join('; ')}.`);
      const now = store.dev(id);
      const busy = this.currents(id).length > 0 || store.openTasks(id).some((t) => t.state === 'todo');
      if (store.unread(id).length) return; // you have written meanwhile: the lead reads that first
      if (plan.status === 'ask') this.to(now, 'asks', { reason: text.slice(0, 1000) });
      else if (plan.status === 'done' && !busy) this.to(now, 'ready', { reason: text.slice(0, 1000) });
    });
  }

  // ---- what a person can do
  async create({ key, project, commit, goal, lead, options = {}, rules = null }) { // rules: { text, names }, resolved by the server
    const { o, store } = this;
    if (typeof key !== 'string' || !/^[A-Za-z0-9-]{16,64}$/.test(key)) throw bad('bad key');
    if (this.starting.has(key)) return this.starting.get(key);
    const known = store.db.prepare('SELECT id FROM devs WHERE key = ?').get(key);
    if (known) return store.dev(known.id);
    const work = (async () => {
      const p = o.project(String(project));
      const text = o.text(goal, 'goal', 10000);
      if (!PROVIDERS.includes(lead) && !(lead === 'local' && o.adapters.local)) throw bad('Choose who leads.');
      const helpers = lead === 'local' ? options.helpers ?? [] : [];
      if (!Array.isArray(helpers) || helpers.some((x) => !PROVIDERS.includes(x))) throw bad('Choose which AIs may help the local model.');
      const num = (v, lo, hi, def, name) => { const n = v === undefined || v === null ? def : v; if (!Number.isInteger(n) || n < lo || n > hi) throw bad(`${name}: a number from ${lo} to ${hi}.`); return n; };
      const opts = { reserve: num(options.reserve, 0, 90, o.conf.limits.reservePct, 'Kept for others'), perDay: num(options.perDay, 0, 2000, o.conf.limits.stepsPerDay, 'Steps per day'), endless: options.endless === true, helpers: PROVIDERS.filter((x) => helpers.includes(x)) };
      const hold = o.hold();
      if (hold) throw bad(`Nothing can be started: ${hold}.`, 423);
      if (rules?.text) opts.instructions = rules.names;
      opts.team = await this.parse(options.team, lead);
      const as = { lead, options: opts };
      if (listed(as)) opts.helpers = this.helpers(as);
      opts.parallel = num(options.parallel, 1, PARALLEL.max, this.onlyLocal(as) ? 1 : PARALLEL.default, 'Tasks at the same time');
      opts.models = (await this.choose(this.team(as), options.models ?? {})).models;
      const pre = await o.preflight(p.name, { team: this.needs(as), ...(lead === 'local' ? { local: opts.models.local?.value } : {}) });
      if (pre.problems.length) throw bad(pre.problems.join(' '), 409);
      if (pre.commit !== commit) throw bad('The project has a new commit since you looked. Check the project again, then start.', 409);
      const id = crypto.randomUUID();
      const real = fs.realpathSync(p.path);
      let made;
      try { made = await o.space.create(id, real, commit, p.leaveOut); } catch (e) { await o.space.remove(id).catch(() => {}); throw bad(`The project can’t be copied: ${clean(e.message, 300)}.`, 409); }
      const t = this.now();
      store.tx(() => {
        store.insert('devs', {
          id, key, title: text.split('\n')[0].slice(0, 120), project: p.name, source_path: real, source_commit: commit, goal: text, lead, options: opts, profile: { ...o.profile(p), ...(rules?.text ? { rules: rules.text.slice(0, 20000) } : {}) }, tree: made.tree, state: 'working', created: t, since: t,
          snapshot: { branch: pre.branch, subject: pre.subject, uncommitted: pre.uncommitted, base: made.tree, files: made.files, excluded: made.excluded, left: made.left, simulated: Object.values(pre.providers).some((x) => x.simulated) },
        });
        this.say(id, 'user', 'goal', text);
        store.db.prepare('UPDATE talk SET seen = 1 WHERE dev = ?').run(id);
      });
      o.tick();
      return store.dev(id);
    })().finally(() => this.starting.delete(key));
    this.starting.set(key, work);
    return work;
  }

  // { claude: 'name', … } → { models: { claude: { value, label } }, reset: [those back to the default] }.
  // Only names that the provider offers, as far as that can be asked without using the model.
  async choose(team, wanted) {
    if (!wanted || typeof wanted !== 'object' || Array.isArray(wanted)) throw bad('bad models');
    const models = {};
    const reset = [];
    for (const [p, w] of Object.entries(wanted)) {
      if (![...PROVIDERS, 'local'].includes(p)) throw bad('bad models');
      const { value: v, effort = null, context = null } = w && typeof w === 'object' ? w : { value: w };
      const empty = v === null || v === undefined || v === '';
      if (empty && !effort && !context) { reset.push(p); continue; }
      if (!team.includes(p)) throw bad(`${this.title(p)} does not take part in this development.`);
      models[p] = await this.chosen(p, { value: empty ? null : v, effort, context });
    }
    return { models, reset };
  }
  // One choice of a model, checked → { value, label, effort, context } (only what was chosen).
  // Without a model (value null: the usual one) an effort or a context can be chosen all the same.
  async chosen(p, { value: v = null, effort = null, context = null }) {
    let m = { value: null, label: null };
    if (v !== null) {
      if (typeof v !== 'string' || !v || v.length > 420) throw bad('bad models');
      m = { value: v, label: v };
      try {
        if (p === 'local') m = await this.o.adapters.local.llm.find(v).then((x) => ({ value: x.id, label: x.label }));
        else if (this.o.catalog) m = await this.o.catalog.find(p, v);
      } catch (e) { throw bad(clean(e.message, 400), e.status || 502); }
      if (p !== 'local' && !MODEL_RE.test(m?.value)) throw bad(`${this.title(p)}: this is not the name of a model.`); // it becomes an argument of the program
    } else if (effort !== null && p !== 'local' && this.o.catalog?.list) {
      const usual = await this.o.catalog.list().then((x) => x[p]?.models.find((y) => y.isDefault), () => null);
      if (usual?.efforts?.length) m.efforts = usual.efforts;
    }
    if (effort !== null && (p === 'local' || typeof effort !== 'string' || !/^[a-z]{1,20}$/.test(effort) || (m.efforts && !m.efforts.includes(effort)))) throw bad(`${this.title(p)}: this model does not offer that effort.`);
    if (context !== null && (p !== 'local' || !Number.isInteger(context) || context < 8192 || context > 262144)) throw bad('Context of the local model: a number from 8192 to 262144.');
    return { ...(m.value ? { value: m.value, label: clean(String(m.label || m.value), 120) } : {}), ...(effort ? { effort } : {}), ...(context ? { context } : {}) };
  }
  parse(team, lead) { return parseTeam(team?.mode === 'auto' ? { mode: 'auto', workers: [], rules: {} } : team, { chosen: (p, x) => this.chosen(p, x), who: [...PROVIDERS, ...(this.o.adapters.local ? ['local'] : [])], title: (p) => this.title(p), lead }); }

  // Another team, or another number of tasks at the same time, from the next task on.
  async change(id, wanted, parallel) {
    const { o, store } = this;
    const lead = this.get(id).lead;
    if (parallel !== undefined && parallel !== null && (!Number.isInteger(parallel) || parallel < 1 || parallel > PARALLEL.max)) throw bad(`Tasks at the same time: a number from 1 to ${PARALLEL.max}.`);
    const team = wanted === undefined || wanted === null ? null : await this.parse(wanted, lead);
    const with_ = (dev) => ({ ...dev, options: { ...dev.options, ...(team ? { team } : {}), ...(parallel ? { parallel } : {}) } });
    if (team) { // somebody new must be signed in, and allowed to see the project
      const [old, now] = [this.get(id), with_(this.get(id))];
      const fresh = this.needs(now).filter((p) => !this.needs(old).includes(p));
      const pre = fresh.length ? await o.preflight(old.project, { dev: now }) : { problems: [] };
      if (pre.problems.length) throw bad(pre.problems.join(' '), 409);
    }
    const dev = this.get(id); // as it is now: asking may have taken a while
    if (dev.state === 'ended') throw new StateError('This development has ended. Start a new one.');
    const next = with_(dev);
    const said = [team && `Team from the next task on: ${teamText(team, (p) => this.title(p))}`, parallel && parallel !== (dev.options.parallel ?? 1) && `Tasks at the same time: ${parallel}`].filter(Boolean);
    let back = [];
    if (said.length) store.tx(() => {
      this.set(id, { options: next.options });
      this.say(id, 'system', 'note', said.join('. '));
      if (team) {
        for (const t of store.openTasks(id).filter((x) => x.state === 'todo')) store.update('tasks', t.id, { worker: remap(t.worker, teamOf(dev), team), wish: null });
        back = this.refit(next);
      }
      if (dev.state === 'blocked' || dev.until) this.wake(dev);
    });
    await Promise.all(back.map((run) => o.cancel(run)));
    o.tick();
    return store.dev(id);
  }
  // After a change of the team: what is under way goes on, except where somebody is needed who is not in
  // the team any more, or a model that is refused. → runs to end; their tasks are done anew.
  refit(dev) {
    const { store } = this;
    const back = [];
    for (const run of this.currents(dev.id)) {
      const stuck = run.state === 'blocked' && run.block === 'model' ? run.resume_state === 'reviewing' ? 'review' : 'work' : null;
      const task = this.taskOf(run);
      const now = members(dev).find((w) => w.id === run.who?.work?.id && w.provider === run.implementer);
      if (run.state === 'awaiting_approval') continue; // it only has to be put together
      if (!this.team(dev).includes(run.implementer) || (stuck === 'work' && listed(dev) && !now) ||
          (run.state === 'reviewing' && this.o.jobs.has(run.id) && !this.team(dev).includes(run.reviewer))) {
        store.update('tasks', task.id, { state: 'todo', worker: remap(run.who?.work?.id || run.implementer, teamOf(dev), teamOf(dev)), wish: null });
        store.event(run.id, 'state', 'dev', 'The team was changed: the task is done anew by somebody else');
        back.push(run.id);
        continue;
      }
      if (stuck === 'work') {
        const work = now || plain(run.implementer);
        store.set(run.id, { who: { ...run.who, work } });
        store.update('tasks', task.id, { who: { ...task.who, ...this.shown(dev, work) } });
      }
      if (stuck === 'review' || !this.team(dev).includes(run.reviewer)) this.review(dev, store.run(run.id), this.free(dev, this.reviewers(dev, store.run(run.id).who?.work || plain(run.implementer))), 'the team was changed');
    }
    return back;
  }

  // Other models from the next step on. A development that waits for your help goes on with them.
  async models(id, wanted) {
    this.get(id);
    const { models, reset } = await this.choose(this.team(this.get(id)), wanted);
    const dev = this.get(id); // as it is now: asking may have taken a while
    if (dev.state === 'ended') throw new StateError('This development has ended. Start a new one.');
    const now = { ...dev.options.models, ...models };
    for (const p of reset) delete now[p];
    const said = [...Object.entries(models).map(([p, m]) => `${this.title(p)}: ${m.label || 'its usual model'}${m.effort ? `, effort ${m.effort}` : ''}${m.context ? `, ${m.context} tokens` : ''}`), ...reset.filter((p) => dev.options.models?.[p]).map((p) => `${this.title(p)}: its default`)];
    if (said.length) this.store.tx(() => {
      this.set(id, { options: { ...dev.options, models: now } });
      this.say(id, 'system', 'note', `Models from the next step on: ${said.join(', ')}`);
      if (dev.state === 'blocked' || dev.until) this.wake(dev);
    });
    this.o.tick();
    return this.store.dev(id);
  }

  get(id) {
    const dev = this.store.dev(id);
    if (!dev) throw bad('no such development', 404);
    return dev;
  }

  // A message to the lead. It also gets a development going again that waits for you.
  message(id, text) {
    const dev = this.get(id);
    if (dev.state === 'ended') throw new StateError('This development has ended. Start a new one.');
    const t = this.o.text(text, 'message', 10000);
    this.store.tx(() => { this.say(id, 'user', 'text', t); this.wake(dev); });
    this.o.tick();
    return this.store.dev(id);
  }
  goOn(id) {
    const dev = this.get(id);
    if (dev.state === 'ended') throw new StateError('This development has ended. Start a new one.');
    if (dev.state !== 'blocked' && !dev.paused && !dev.until) throw new StateError('It is not waiting for this. Write to the lead what should happen.');
    this.store.tx(() => { if (dev.paused) this.say(id, 'system', 'note', 'Continued'); this.set(id, { paused: false }); if (dev.state === 'blocked' || dev.until) this.wake(dev); });
    this.o.tick();
    return this.store.dev(id);
  }
  wake(dev) {
    this.set(dev.id, { fails: 0, until: null, reason: null, ...(dev.state === 'working' ? {} : { state: 'working', since: this.now() }) });
    for (const run of this.currents(dev.id)) {
      if (run.state === 'interrupted') this.store.set(run.id, { block: null, retries: 0 });
      if (run.state === 'awaiting_approval') this.store.set(run.id, { until: null, retries: 0 });
      if (run.state === 'blocked' && ['auth', 'help', 'model', 'passing'].includes(run.block)) this.store.set(run.id, { block: 'passing', retries: 0, until: run.resume_state ? 1 : null });
    }
  }
  // What is under way finishes its step; then nothing new starts.
  pause(id, why = 'Paused: the current step still finishes') {
    const dev = this.get(id);
    if (dev.state === 'ended') throw new StateError('This development has ended.');
    if (!dev.paused) this.store.tx(() => { this.set(id, { paused: true }); this.say(id, 'system', 'note', why); });
    return this.store.dev(id);
  }

  async diff(id) {
    const dev = this.get(id);
    if (dev.state === 'ended') throw new StateError('This development has ended; its copy is deleted. What you accepted can still be downloaded.');
    const d = await this.o.space.diff(id, dev.snapshot.base, dev.tree);
    return { ...d, tree: dev.tree, done: this.store.ofDev('tasks', id).filter((t) => t.state === 'done').length };
  }

  // Everything collected so far, as one patch. Only a person does this, for the state they saw.
  async accept(id, { tree, who = null }) {
    const d = await this.diff(id);
    if (tree !== d.tree) throw new StateError('A task was finished since you looked. Please look at the current result.');
    if (!d.files.length) throw new StateError('There is no result yet.');
    if (!this.store.collected(id, d.tree) || hasSecret(d.patch.toString('latin1'))) throw new StateError('This result can’t be given out: it is not exactly what was checked, or it contains something that looks like a key.');
    return this.store.tx(() => {
      const n = this.store.ofDev('results', id, { columns: 'id' }).length + 1;
      this.store.insert('results', { dev: id, n, sha256: d.sha256, tree, patch: d.patch, tasks: d.done, files: d.files.length, who, created: this.now() });
      this.say(id, 'user', 'accepted', `Accepted the result so far: ${d.done} task${d.done === 1 ? '' : 's'}, ${d.files.length} file${d.files.length === 1 ? '' : 's'}.`, { result: n });
      this.store.db.prepare('UPDATE talk SET seen = 1 WHERE dev = ? AND kind = ?').run(id, 'accepted');
      return { n, sha256: d.sha256 };
    });
  }
  patch(id, n) {
    const r = this.store.ofDev('results', this.get(id).id).find((x) => x.n === n);
    if (!r) throw bad('no such result', 404);
    if (crypto.createHash('sha256').update(r.patch).digest('hex') !== r.sha256) throw new StateError('The stored patch does not match its hash.');
    return { name: `coord-dash-${id.slice(0, 8)}-${n}.patch`, body: Buffer.from(r.patch), sha256: r.sha256 };
  }

  // Put an accepted result into the project folder, as a commit: only for folders made on the Chat
  // page, only on a click, and only if nothing else was changed there since.
  async place(id, n) {
    const dev = this.get(id);
    if (!this.placeable(dev)) throw new StateError('This project is not a folder made here. Please use the patch.');
    if (this.placing.has(id)) throw new StateError('It is being put into the folder right now.');
    const r = this.store.ofDev('results', id).find((x) => x.n === n);
    if (!r) throw bad('no such result', 404);
    const last = this.placed(id);
    if (last && last.placed >= n) throw new StateError('This result, or a newer one, is in the folder already.');
    this.placing.add(id);
    try {
      let { body: patch } = this.patch(id, n);
      if (last) { // only what is new since then
        if (dev.state === 'ended') throw new StateError('This development has ended. Please use the patch.');
        ({ patch } = await this.o.space.diff(id, last.tree, r.tree));
      }
      const { commit } = await applyPatch({ folder: dev.source_path, base: last?.commit || dev.source_commit, patch, message: `${dev.title}\n\nMade by a development in coord-dash (result ${n}).` });
      this.say(id, 'system', 'note', `Result ${n} is in the project folder now, as commit ${commit.slice(0, 8)}.`, { placed: n, commit, tree: r.tree });
      return { commit };
    } finally { this.placing.delete(id); }
  }
  placeable(dev) { const p = this.o.cfg.orchestrator.projects; return !!(Object.hasOwn(p, dev.project) && p[dev.project].made); }
  placed(id) { return this.store.ofDev('talk', id).findLast((m) => m.data?.placed)?.data || null; }

  async end(id) {
    const dev = this.get(id);
    if (dev.state === 'ended') return dev;
    this.store.tx(() => { this.to(dev, 'ended', { finished: this.now(), paused: false, reason: null }); this.say(id, 'system', 'note', 'Ended'); });
    const job = this.leads.get(id);
    if (job) { job.stop('cancelled'); await job.done; }
    await Promise.all(this.currents(id).map((run) => this.o.cancel(run.id)));
    await this.tidying.get(id);
    await this.o.cleanup(id);
    return this.store.dev(id);
  }

  // ---- for the page
  summary(dev) {
    const need = DEV_NEEDS.includes(dev.state);
    const l = dev.state === 'working' ? this.look(dev) : null;
    // it waits only if every task under way does
    const held = l?.do === 'run' ? l.runs.map((r) => (this.o.jobs.has(r.id) ? null : r.until > this.now() ? { why: r.reason, until: r.until } : this.gate(r))) : [];
    const g = held.every(Boolean) ? held[0] : null;
    const wait = l?.do === 'wait' ? l : g;
    return {
      id: dev.id, dev: true, project: dev.project, title: dev.title, goal: dev.title, lead: dev.lead, options: this.options(dev), state: dev.state, label: dev.paused && !need ? 'Paused' : DEV_TITLES[dev.state], needsYou: need, final: dev.state === 'ended', paused: !!dev.paused,
      thinking: this.leads.has(dev.id), activity: dev.activity, reason: dev.reason, waiting: wait?.why ? { why: visible(wait.why).slice(0, 400), until: wait.until || null } : null, created: dev.created, since: dev.since, finished: dev.finished, simulated: !!dev.snapshot.simulated,
    };
  }
  options(dev) { return { ...dev.options, helpers: this.helpers(dev), models: dev.options.models || {}, team: teamOf(dev), parallel: dev.options.parallel ?? 1 }; }
  needsYou() { return this.store.devs(DEV_NEEDS).map((d) => this.summary(d)); }
}
