// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: the team of a development: which workers there are, and who does which kind of task.
//
//   auto   the lead decides, among the AIs that take part (and which model, if you chose none)
//   pick   the lead chooses one of the workers you listed, for every task
//   rules  the lead only says of which kind a task is; your list for that kind decides
//
// A worker is a program with a model, an effort and (local model) a context. Several workers may use
// the same subscription. Everything here only reads; dev.js decides with it.
import { PROVIDERS } from './config.js';
import { clean } from './secrets.js';

export const KINDS = [
  { id: 'feature', title: 'New functions', about: 'The program learns something it could not do before.' },
  { id: 'fix', title: 'Repairs', about: 'Something works wrongly and has to be found and corrected.' },
  { id: 'tests', title: 'Tests', about: 'Only automated tests: missing cases, better ones.' },
  { id: 'refactor', title: 'Tidying up', about: 'The code is put in better order; what it does stays the same.' },
  { id: 'ui', title: 'Look and operation', about: 'What people see and click: pages, layout, wording of buttons.' },
  { id: 'docs', title: 'Guides and texts', about: 'README, guides, comments, translations.' },
  { id: 'data', title: 'Data, scripts, settings', about: 'Data files, small helper scripts, configuration.' },
  { id: 'review', title: 'Review', about: 'Who looks at a finished change before it is taken over.' },
];
export const TASK_KINDS = KINDS.filter((k) => k.id !== 'review');
export const PARALLEL = { max: 4, default: 2 };
export const MODES = ['auto', 'pick', 'rules'];
const MAX_WORKERS = 12;
const AUTO = { mode: 'auto', workers: [], rules: {} };

export const kindTitle = (id) => KINDS.find((k) => k.id === id)?.title || null;
// A development from before teams has none: then the lead decides, as it always did.
export const teamOf = (dev) => dev?.options.team || AUTO;
export const listed = (dev) => teamOf(dev).mode !== 'auto';

// Somebody who can do a step: { id, name, provider, model, label, effort, context }. model null = the
// development's choice for that program, or the program's own.
export const plain = (provider) => ({ id: null, name: null, provider, model: null, label: null, effort: null, context: null });
const member = (w) => ({ ...plain(w.provider), id: w.id, name: w.name, model: w.model, label: w.label, effort: w.effort, context: w.context });
export const members = (dev) => (listed(dev) ? teamOf(dev).workers.map(member) : []);
export const byRule = (dev, kind) => (listed(dev) ? (teamOf(dev).rules[kind] || []).map((id) => members(dev).find((w) => w.id === id)).filter(Boolean) : []);

// The worker of a plan that was made for another team: the same one, else one of the same program.
export function remap(worker, from, to) {
  const old = from.workers.find((w) => w.id === worker);
  const provider = old?.provider || worker;
  if (to.mode === 'auto') return [...PROVIDERS, 'local'].includes(provider) ? provider : PROVIDERS[0];
  const same = to.workers.find((w) => w.id === worker && (!old || w.provider === old.provider));
  return (same || to.workers.find((w) => w.provider === provider) || to.workers[0]).id;
}

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// What the page sends → what is stored. chosen(provider, { value, effort, context }) checks a model and
// → { value, label, effort, context }; who: which programs there are here.
export async function parseTeam(v, { chosen, who, title, lead }) {
  if (v === undefined || v === null) return AUTO;
  if (!isObj(v) || !MODES.includes(v.mode)) throw bad('Team: choose whether the lead decides, picks from your list, or follows your rules.');
  const list = v.workers ?? [];
  if (!Array.isArray(list) || list.some((w) => !isObj(w))) throw bad('Team: the workers must be a list.');
  if (list.length > MAX_WORKERS) throw bad(`Team: at most ${MAX_WORKERS} workers.`);
  if (v.mode !== 'auto' && !list.length) throw bad('Team: add at least one worker, or let the lead decide.');
  const ids = new Set();
  for (const w of list) if (w.id !== undefined) {
    if (typeof w.id !== 'string' || !/^w[1-9]\d{0,2}$/.test(w.id) || ids.has(w.id)) throw bad('Team: every worker needs its own number (w1, w2 …).');
    ids.add(w.id);
  }
  const workers = [];
  for (const w of list) {
    const name = typeof w.name === 'string' ? clean(w.name, 200).replace(/\s+/g, ' ').trim() : '';
    if (!name || name.length > 40) throw bad('Team: every worker needs a name of 1 to 40 characters.');
    if (workers.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw bad(`Team: there are two workers called “${name}”.`);
    if (!who.includes(w.provider)) throw bad(w.provider === 'local' ? `“${name}”: the local model is not set up.` : `“${name}”: choose Claude Code, Codex or the local model.`);
    const about = w.about ?? '';
    if (typeof about !== 'string' || about.trim().length > 200) throw bad(`“${name}”: what it is good for may have at most 200 characters.`);
    let m;
    try { m = await chosen(w.provider, { value: w.model ?? null, effort: w.effort ?? null, context: w.context ?? null }); } catch (e) { throw Object.assign(new Error(`“${name}”: ${e.message}`), { status: e.status || 400 }); }
    let { id } = w;
    for (let n = 1; !id; n++) if (!ids.has(`w${n}`)) ids.add(id = `w${n}`);
    workers.push({ id, name, provider: w.provider, model: m.value ?? null, label: m.label ?? null, effort: m.effort ?? null, context: m.context ?? null, about: clean(about, 200).replace(/\s+/g, ' ').trim() });
  }
  const rules = {};
  if (v.rules !== undefined && v.rules !== null && !isObj(v.rules)) throw bad('Team: the rules must say for each kind of task who does it.');
  for (const [kind, r] of Object.entries(v.rules || {})) {
    if (!kindTitle(kind)) throw bad(`Team: there is no kind of task called “${clean(kind, 40)}”.`);
    if (!Array.isArray(r) || r.some((id) => !workers.some((w) => w.id === id)) || new Set(r).size !== r.length) throw bad(`Team: the rule for “${kindTitle(kind)}” names a worker that is not in the list, or one twice.`);
    if (r.length) rules[kind] = r;
  }
  const team = { mode: v.mode, workers, rules };
  if (team.mode === 'auto') return team;
  const one = workers.find((w) => rules.review?.includes(w.id) && w.provider === 'local');
  if (one && lead !== 'local') throw bad(`“${one.name}”: the local model reviews only in a development that it leads.`);
  const alone = workers.find((w) => !reviewersOf({ lead, options: { team } }, member(w)).length);
  if (alone) throw bad(`Nobody could review what “${alone.name}” does, because everybody in this team is ${title(alone.provider)}. Add a worker of another program, or name one under “Review”: then a new session of ${title(alone.provider)} reviews.`);
  return team;
}

// Who may review what `w` wrote, in a development with a list of workers, the best first. Another
// program than the one that wrote it; the local model only if it leads. Those named under "Review" go
// first. A new session of the same program only if nobody else is there and you have named it: `same`.
export function reviewersOf(dev, w) {
  const may = (r) => (r.provider === 'local' ? dev.lead === 'local' : r.provider !== w.provider);
  const named = byRule(dev, 'review');
  const first = named.filter(may);
  if (first.length) return first;
  const rest = members(dev).filter((r) => r.provider !== 'local' && may(r));
  const others = [...rest, ...(dev.lead !== 'local' && may(plain(dev.lead)) && !rest.some((r) => r.provider === dev.lead) ? [plain(dev.lead)] : [])];
  if (dev.lead === 'local') return w.provider === 'local' ? [plain('local')] : [...others, plain('local')];
  return others.length ? others : named.filter((r) => r.provider === w.provider && r.provider !== 'local').map((r) => ({ ...r, same: true }));
}

// The workers, as the lead reads them. most: characters for what each is good for.
export function teamLines(dev, title, most = 200) {
  const { workers, mode, rules } = teamOf(dev);
  const name = (id) => id && `“${workers.find((w) => w.id === id).name}”`;
  const ruled = mode === 'rules' ? TASK_KINDS.filter((k) => rules[k.id]) : [];
  return [
    ...workers.map((w) => `${w.id}: “${w.name}”, ${[title(w.provider), w.label, w.effort && `effort ${w.effort}`].filter(Boolean).join(', ')}${w.provider === 'local' && dev.lead !== 'local' ? ' (a small model on this computer that costs nothing; only for small, exactly described changes in one to three files that you name)' : ''}${w.about ? `. Good for: ${w.about.slice(0, most)}` : ''}`),
    ...(ruled.length ? [`The owner has decided who does which kind: ${ruled.map((k) => `${k.id}: ${name(rules[k.id][0])}`).join('; ')}. For these kinds coord-dash chooses the worker, whatever you write under "worker"; so take care that "kind" is right.`] : []),
  ];
}

// A team in one sentence, for the conversation.
export function teamText(team, title) {
  const name = (id) => team.workers.find((w) => w.id === id).name;
  if (team.mode === 'auto') return 'the lead decides who does what';
  const who = team.workers.map((w) => `${w.name} (${[title(w.provider), w.label, w.effort && `effort ${w.effort}`, w.context && `${w.context} tokens`].filter(Boolean).join(', ')})`).join(', ');
  const rules = KINDS.filter((k) => team.rules[k.id] && (team.mode === 'rules' || k.id === 'review')).map((k) => `${k.title}: ${team.rules[k.id].map(name).join(', then ')}`);
  return `${team.mode === 'pick' ? 'the lead picks from' : 'your rules decide;'} ${who}${rules.length ? `. ${rules.join('. ')}` : ''}`;
}
