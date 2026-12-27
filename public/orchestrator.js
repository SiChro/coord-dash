// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator page: start a run, watch it, decide. All text from projects, AIs and tests is
// inserted as text (textContent), never as HTML.
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const { data, ...rest } = props;
  const e = Object.assign(document.createElement(tag), rest);
  for (const [k, v] of Object.entries(data || {})) e.dataset[k] = v;
  e.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  return e;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const span = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
let tz;
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: tz });
const when = (ms) => new Date(ms).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz });
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));

async function call(path, body) {
  const r = await fetch(`/api/orch${path}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' }, body: JSON.stringify(body) } : undefined);
  if (r.status === 401) { CoordDash.login(); throw new Error('login required'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

// ---- dialog: a question with an optional text. ask(…) → the text, or null for "Back"
let answer = null;
function ask({ title, text, label = null, ok, danger = false, needText = false }) {
  $('or-dlg-h').textContent = title;
  $('or-dlg-text').textContent = text;
  $('or-dlg-l').hidden = !label;
  $('or-dlg-l').firstElementChild.textContent = label || '';
  $('or-note').value = '';
  $('or-dlg-err').textContent = '';
  $('or-dlg-ok').textContent = ok;
  $('or-dlg-ok').className = danger ? 'warn' : 'primary';
  $('or-dlg').showModal();
  return new Promise((done) => {
    answer = { done, needText };
  });
}
$('or-dlg-ok').addEventListener('click', (e) => {
  e.preventDefault();
  const v = $('or-note').value.trim();
  if (answer?.needText && !v) { $('or-dlg-err').textContent = 'Please write something first.'; return; }
  const a = answer;
  answer = null;
  $('or-dlg').close();
  a?.done(v);
});
$('or-dlg-no').addEventListener('click', () => $('or-dlg').close());
$('or-dlg').addEventListener('close', () => { answer?.done(null); answer = null; });

// ---- the form
let info = null; // GET /api/orch
let pre = null; // the last check of the chosen project
let key = uuid(); // one per filled-in form: a double click starts one run
const EXCLUDED = { protected: 'with a protected name', leftOut: 'by this project\'s own list (leaveOut)', secrets: 'that contain a password or key', links: 'that are links leading out of the project', submodules: 'submodules' };

function preText(p) {
  const out = [];
  if (p.commit) {
    out.push(el('p', {}, 'The AIs get a copy of commit ', el('code', { textContent: p.commit.slice(0, 10) }), ` (${p.branch === '(detached)' ? 'no branch' : p.branch}): “${p.subject}”`, p.files === null ? '.' : `, ${plural(p.files, 'file')}.`));
    if (p.uncommitted) out.push(el('p', { className: 'notice' }, `${plural(p.uncommitted, 'uncommitted change')} in this project will not be included. If the task needs them, commit them first and check the project again.`));
    const left = Object.entries(p.excluded || {}).filter(([, n]) => n);
    if (left.length) out.push(el('p', { className: 'muted' }, `Left out: ${left.map(([k, n]) => `${n} ${EXCLUDED[k]}`).join(', ')}.`));
  }
  out.push(el('ul', { className: 'prelist' },
    ...Object.values(p.providers || {}).map((x) => el('li', { className: x.ok ? 'ok' : 'bad' }, `${x.title}${x.version ? ` ${x.version}` : ''}: ${x.ok ? `ready, uses your subscription${x.simulated ? ' (simulated, no AI)' : ''}` : 'not ready'}`)),
    p.sandbox ? el('li', { className: p.sandbox.ok ? 'ok' : 'bad' }, `Isolation: ${p.sandbox.ok ? `tested just now (${p.sandbox.kind})` : 'not working'}`) : null,
    ...p.checks.map((c) => el('li', { className: 'ok' }, `Check “${c.id}”${c.required ? '' : ' (optional)'}: `, el('code', { textContent: c.command })))));
  if (p.problems.length) out.push(el('div', { className: 'notice bad' }, el('strong', { textContent: 'Can’t start yet:' }), el('ul', {}, ...p.problems.map((t) => el('li', { textContent: t })))));
  return out;
}
function canStart() {
  const why = info?.stopped ? 'The emergency stop is on.' : info?.readOnly ? 'Read-only mode is on.' : '';
  $('or-start').disabled = !pre || pre.problems.length > 0 || !!why || $('or-form').dataset.busy === '1';
  $('or-start').title = why;
}
let preN = 0;
async function check(fresh = false) {
  const n = ++preN;
  const project = $('or-project').value;
  pre = null;
  canStart();
  if (!project) { $('or-pre').textContent = 'No project is approved yet. Make a new one on the Chat page: “Development”, then “New environment…”. Existing projects are added in the config file (see the README, “Orchestrator”).'; return; }
  $('or-pre').textContent = 'Checking the project, both programs and the isolation…';
  try {
    const p = await call(`/preflight?project=${encodeURIComponent(project)}${fresh ? '&fresh=1' : ''}`);
    if (n !== preN) return;
    pre = p;
    $('or-pre').replaceChildren(...preText(p));
  } catch (e) { if (n === preN) $('or-pre').textContent = e.message; }
  canStart();
}
$('or-project').addEventListener('change', () => check());
$('or-again').addEventListener('click', () => check(true));
$('or-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pre || $('or-form').dataset.busy === '1') return;
  $('or-err').textContent = '';
  $('or-form').dataset.busy = '1';
  canStart();
  const implementer = document.querySelector('#or-roles input:checked').value;
  try {
    const r = await call('/start', { key, project: pre.project, commit: pre.commit, goal: $('or-goal').value, criteria: $('or-criteria').value, implementer, reviewer: implementer === 'claude' ? 'codex' : 'claude', repairs: Number($('or-repairs').value) });
    key = uuid();
    $('or-goal').value = '';
    $('or-criteria').value = '';
    show(r.run.id);
  } catch (err) { $('or-err').textContent = err.message; }
  $('or-form').dataset.busy = '';
  canStart();
});

// ---- the list
const cls = (r) => (r.state === 'awaiting_approval' ? 's-question' : r.needsYou ? 's-permission' : r.state === 'failed' ? 's-error' : r.final ? 's-over' : 's-working');
const chips = (r) => [
  el('span', { className: 'chip', textContent: r.label }),
  r.paused ? el('span', { className: 'chip', textContent: 'paused' }) : r.waiting ? el('span', { className: 'chip', textContent: `waits: ${r.waiting}` }) : null,
  r.simulated ? el('span', { className: 'chip plain', textContent: 'simulated' }) : null,
];
function listed(r, now) {
  const a = el('a', { className: `card run ${cls(r)}`, href: `/orchestrator?run=${r.id}`, data: { key: r.id, run: r.id } },
    el('div', { className: 'row' }, el('span', { className: 'dot' }), el('strong', { textContent: r.project }), ...chips(r)),
    el('p', { className: 'rgoal', textContent: r.goal }),
    el('p', { className: 'muted small', textContent: `${when(r.created)} · ${r.final ? `took ${span(r.finished - r.created)}` : `for ${span(now - r.created)}`}${r.repairs ? ` · ${plural(r.repairs, 'repair')}` : ''}` }));
  return a;
}
$('or-runs').addEventListener('click', (e) => {
  const a = e.target.closest('a.run');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  show(a.dataset.run);
});

// ---- one run
const opened = new Map(); // which foldable parts are open: kept when the page refreshes
const fold = (k, open, summary, ...kids) => {
  const d = el('details', { className: 'dfile', open: opened.get(k) ?? open, data: { k } }, el('summary', {}, ...[].concat(summary)), ...kids);
  d.addEventListener('toggle', () => opened.set(k, d.open));
  return d;
};
const block = (title, ...kids) => el('section', { className: 'group' }, el('h2', { textContent: title }), ...kids);
const bullets = (items, c = '') => el('ul', { className: `flist ${c}` }, ...items.map((t) => el('li', { textContent: t })));

const { plain, diffLines } = CoordDash;

function diffView(c) {
  return c.diff.map((f, i) => {
    const lines = diffLines(f);
    const meta = c.files.find((x) => x.path === f.path);
    return fold(`d-${c.sha256}-${f.path}`, i < 10 && lines.childElementCount < 500, [el('strong', { textContent: plain(f.path) || '(unreadable name)' }), meta?.test ? el('span', { className: 'chip', textContent: 'test' }) : null, meta && meta.change !== 'modified' ? el('span', { className: 'chip', textContent: meta.change }) : null,
      el('span', { className: 'stat' }, el('span', { className: 'plus', textContent: `+${f.additions}` }), ' ', el('span', { className: 'minus', textContent: `−${f.deletions}` }))], lines);
  });
}
const STATUS = { passed: 'passed', failed: 'failed', unavailable: 'could not run' };
const checkView = (c, k) => fold(`c-${k}`, false, [el('strong', { textContent: c.id }), el('span', { className: `chip r-${c.status}`, textContent: STATUS[c.status] }), c.required ? null : el('span', { className: 'chip', textContent: 'optional' }),
  el('span', { className: 'muted', textContent: `${c.tests ? `${c.tests.passed} of ${plural(c.tests.total, 'test')} · ` : ''}${span(c.ms)}${c.exit === null ? '' : ` · exit ${c.exit}`}` })],
el('p', { className: 'muted small' }, el('code', { textContent: c.command })), el('pre', { className: 'detail', textContent: c.output || '(no output)' }));

function verdictView(v) {
  return el('div', { className: `verdict v-${v.verdict}` },
    el('p', {}, el('span', { className: `chip r-${v.verdict === 'approve' ? 'passed' : 'failed'}`, textContent: v.verdict === 'approve' ? 'approves' : 'asks for changes' }), ` ${v.title}, patch ${v.patch}, ${clock(v.created)}`),
    el('p', { textContent: v.summary }),
    v.findings.length ? el('ul', { className: 'flist' }, ...v.findings.map((f) => el('li', {}, el('span', { className: `chip sev-${f.severity}`, textContent: f.severity }), ' ', f.file ? el('code', { textContent: plain(`${f.file}${f.line ? `:${f.line}` : ''}`) }) : null, ' ', el('strong', { textContent: f.title }), ` ${f.detail}`))) : null,
    v.missing.length ? el('div', {}, el('p', { textContent: 'Missing tests:' }), bullets(v.missing)) : null);
}

function limitText(attempts) {
  const latest = new Map();
  for (const a of attempts) if (a.limits) latest.set(a.title, a.limits); // the newest report per provider
  return ['Claude Code', 'Codex'].map((t) => {
    const l = latest.get(t);
    return `${t}: ${l ? l.map((x) => `${x.name.replaceAll('_', ' ')} ${x.usedPercent === null ? x.status.replaceAll('_', ' ') : `${x.usedPercent}% used`}${x.resetsAt ? `, resets ${when(x.resetsAt)}` : ''}`).join('; ') : 'unknown (not reported)'}`;
  });
}

function runView(r) {
  const c = r.candidate;
  const verdict = r.verdicts.filter((v) => v.current).at(-1);
  const checks = c ? r.checks.filter((x) => x.patch === c.n) : [];
  const val = c && r.validations.filter((x) => x.patch === c.n).at(-1);
  const btn = (id, text, k = '') => el('button', { type: 'button', className: k, textContent: text, data: { do: id } });
  const buttons = [];
  if (r.dev) { if (!r.final) buttons.push(btn('cancel', 'Cancel this task', 'warn')); } else if (r.state === 'awaiting_approval') buttons.push(btn('accept', 'Accept', 'primary'));
  if (r.canResume) buttons.push(btn('resume', 'Repeat this step', c ? '' : 'primary'));
  if (r.canRequest) buttons.push(btn('changes', c ? 'Request changes' : 'Answer and continue'));
  if (r.needsYou && !r.dev) buttons.push(btn('reject', 'Reject'));
  if (!r.needsYou && !r.final && !r.dev) buttons.push(r.paused ? btn('continue', 'Continue') : btn('pause', 'Pause'), btn('cancel', 'Cancel run', 'warn'));
  if (r.state === 'accepted') buttons.push(el('a', { className: 'btn primary', href: `/api/orch/patch?id=${r.id}`, textContent: 'Download patch' }));
  const who = { claude: 'Claude Code', codex: 'Codex', local: 'The local model' };
  const out = [
    el('p', {}, r.dev ? el('a', { href: `/chat?dev=${r.dev}`, className: 'btn', textContent: '← Development' }) : el('a', { href: '/orchestrator', className: 'btn', data: { do: 'list' }, textContent: '← All runs' })),
    el('section', { className: `group runhead ${cls(r)}` },
      el('div', { className: 'row' }, el('span', { className: 'dot' }), el('strong', { className: 'cname', textContent: r.project }), ...chips(r)),
      el('p', { className: 'rgoal', textContent: r.goal }),
      el('p', { id: 'or-now', className: 'muted' }),
      r.reason ? el('p', { className: 'notice', textContent: r.reason }) : null,
      r.notAcceptable ? el('p', { className: 'notice bad', textContent: `Can’t be accepted: ${r.notAcceptable}.` }) : null,
      el('dl', { className: 'facts' },
        el('dt', { textContent: 'Tests' }), el('dd', { textContent: val ? (val.ok ? 'all required checks passed' : 'not passed') : c ? 'not finished for this patch' : 'no patch yet' }),
        el('dt', { textContent: 'Review' }), el('dd', { textContent: verdict ? `${verdict.title} ${verdict.verdict === 'approve' ? 'approves exactly this patch' : 'asks for changes'}` : c ? 'not finished for this patch' : 'no patch yet' }),
        el('dt', { textContent: 'Repairs' }), el('dd', { textContent: `${r.repairs} (automatic: up to ${r.limits.repairs})` })),
      el('div', { className: 'row actions' }, ...buttons),
      r.state === 'accepted' ? el('p', { className: 'help' }, 'Accepted. Nothing was changed in your project: download the patch and apply it yourself, in the project folder, with ', el('code', { textContent: `git apply coord-dash-${r.id.slice(0, 8)}.patch` }), '.') : null),
  ];
  if (c) {
    out.push(block(`Changes (patch ${c.n}, ${c.sha256.slice(0, 12)})`,
      el('p', { className: 'help', textContent: 'The difference between the copy the run started from and the result. Your own project folder does not contain these changes.' }),
      ...c.diff.length ? diffView(c) : [el('p', { className: 'muted', textContent: 'No changes to show.' })]));
  }
  if (verdict || r.verdicts.length) {
    const older = r.verdicts.filter((v) => v !== verdict);
    out.push(block('Review', verdict ? verdictView(verdict) : el('p', { className: 'muted', textContent: 'The current patch has not been reviewed yet.' }),
      older.length ? fold('older-reviews', false, `${plural(older.length, 'earlier review')} (of older patches, no longer valid)`, ...older.map(verdictView)) : null));
  }
  const base = r.checks.filter((x) => x.patch === null);
  if (r.checks.length) {
    out.push(block('Tests and checks, run by coord-dash',
      val?.problems.length ? el('div', { className: 'notice bad' }, bullets(val.problems)) : null,
      val?.warnings.length ? el('div', { className: 'notice' }, el('p', { textContent: 'Worth a look:' }), bullets(val.warnings)) : null,
      ...checks.map((x, i) => checkView(x, `now-${c.n}-${i}`)),
      base.length ? el('h3', { textContent: 'Before the change' }) : null, ...base.map((x, i) => checkView(x, `base-${i}`))));
  }
  const works = r.attempts.filter((a) => a.role === 'work' && a.result);
  if (works.length) {
    const w = works.at(-1);
    out.push(block(`What ${w.title} says about its work`, el('p', { textContent: w.result.summary }), el('p', { className: 'muted', textContent: `About testing (its own claim, not checked): ${w.result.testing}` }),
      w.result.openQuestions.length ? el('div', {}, el('p', { textContent: 'Open questions:' }), bullets(w.result.openQuestions)) : null,
      w.result.limitations.length ? el('div', {}, el('p', { textContent: 'Limits:' }), bullets(w.result.limitations)) : null));
  }
  out.push(block('Timeline', el('ol', { className: 'orlog' }, ...r.events.map((e) => el('li', { className: `ev-${e.kind}` }, el('span', { className: 'muted', textContent: clock(e.time) }), ' ', el('span', { textContent: `${e.who === 'user' ? 'You: ' : ''}${e.text}` }))))));
  out.push(block('Details', el('h3', { textContent: 'Acceptance criteria' }), el('pre', { className: 'detail', textContent: r.criteria }),
    el('dl', { className: 'facts' },
      ...[['Roles', `${who[r.implementer]} makes the change, ${who[r.reviewer]} reviews`], ['Started from', `commit ${r.commit.slice(0, 10)} (${r.snapshot.branch}): “${r.snapshot.subject}”${r.snapshot.uncommitted ? `; ${plural(r.snapshot.uncommitted, 'uncommitted change')} left out` : ''}`],
        ['Copy', `${plural(r.snapshot.files, 'file')}${Object.values(r.snapshot.excluded).some(Boolean) ? `; left out: ${Object.entries(r.snapshot.excluded).filter(([, n]) => n).map(([k, n]) => `${n} ${EXCLUDED[k]}`).join(', ')}` : ''}`],
        ['Limits', `${r.limits.stepMinutes} min and ${r.limits.turns} actions per step`],
        ...r.attempts.map((a) => [`${a.n}. ${a.title}`, `${a.role === 'review' ? 'review' : 'change'}, ${a.state.replaceAll('_', ' ')}${a.ended ? `, ${span(a.ended - a.started)}` : ''}; tokens: ${a.usage && a.usage.inputTokens !== null ? `${a.usage.inputTokens.toLocaleString('en')} in, ${(a.usage.outputTokens ?? 0).toLocaleString('en')} out` : 'unknown'}${a.error ? `; ${a.error}` : ''}`]),
        ...limitText(r.attempts).map((t, i) => [i ? '' : 'Plan limits', t])].flatMap(([k, v]) => [el('dt', { textContent: k }), el('dd', { textContent: v })])),
    r.links?.changes ? el('p', {}, el('a', { href: `/changes?root=${encodeURIComponent(r.links.changes)}`, textContent: 'The original project on the Changes page' }), ' · ', el('a', { href: `/history?s=${encodeURIComponent(r.links.session)}`, textContent: 'its agent’s history' }), ' · ', el('a', { href: `/?focus=${encodeURIComponent(r.links.session)}`, textContent: 'live' })) : null));
  return out;
}

let current = new URLSearchParams(location.search).get('run');
let shown = ''; // what the run view was drawn from
let data = null;
$('or-run').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-do]');
  if (!b) return;
  const what = b.dataset.do;
  if (what === 'list') { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); show(null); return; }
  const r = data;
  const sha256 = r.candidate?.sha256 || null; // the patch that is on the screen now
  let path = `/${what}`;
  let body = { id: r.id };
  if (what === 'accept') {
    const warn = r.candidate.warnings.length ? ` Noticed: ${r.candidate.warnings.join('. ')}.` : '';
    if (await ask({ title: 'Accept this patch?', text: `Patch ${sha256.slice(0, 12)}, ${plural(r.candidate.files.length, 'file')}. It is recorded as accepted and you can download it. Nothing is applied to your project, merged or published.${warn}`, ok: 'Accept' }) === null) return;
  } else if (what === 'reject') {
    const note = await ask({ title: 'Reject this run?', text: 'The run ends here. Its patch stays visible, but can’t be downloaded.', label: 'Why? (optional)', ok: 'Reject', danger: true });
    if (note === null) return;
    body.note = note;
  } else if (what === 'changes') {
    const note = await ask({ title: r.candidate ? 'Request changes' : 'Answer and continue', text: `${r.implementer === 'claude' ? 'Claude Code' : 'Codex'} gets your text and works on it again. The tests and the review are then repeated from the start.`, label: 'What should be different?', ok: 'Send', needText: true });
    if (note === null) return;
    body.note = note;
  } else if (what === 'cancel') {
    if (await ask({ title: 'Cancel this run?', text: 'The AI working on it is stopped now, and the disposable copy is deleted. What it used of your subscription stays used. This can’t be undone.', ok: 'Cancel run', danger: true }) === null) return;
  }
  if (['accept', 'reject', 'changes'].includes(what)) { body = { ...body, decision: what, sha256 }; path = '/decide'; }
  try { await call(path, body); } catch (err) { alert(err.message); }
  refresh();
});

$('or-stop').addEventListener('click', async () => {
  try {
    if (info.stopped) await call('/allow-again', {});
    else {
      if (await ask({ title: 'Emergency stop?', text: 'Stops every AI and test of the orchestrator now, and nothing new starts until you allow it again. Your tmux agents are not affected.', ok: 'Stop everything', danger: true }) === null) return;
      await call('/stop-all', {});
    }
  } catch (e) { alert(e.message); }
  refresh();
});

function show(id) {
  current = id;
  shown = '';
  history.pushState(null, '', id ? `/orchestrator?run=${id}` : '/orchestrator');
  window.scrollTo(0, 0);
  refresh();
}
window.addEventListener('popstate', () => { current = new URLSearchParams(location.search).get('run'); shown = ''; refresh(); });

function first(j) {
  $('or-project').replaceChildren(...j.projects.map((p) => el('option', { value: p, textContent: p })));
  $('or-repairs').replaceChildren(...Array.from({ length: j.maxRepairs + 1 }, (_, i) => el('option', { value: i, textContent: i === 0 ? 'none' : `up to ${i}`, selected: i === j.limits.repairs })));
  $('or-limits').textContent = `Limits per step: ${j.limits.stepMinutes} minutes, ${j.limits.turns} actions. A patch may change up to ${j.limits.files} files. (Set in the config file.)`;
  check();
}

let busy = false;
async function refresh() {
  if (busy) { refresh.again = true; return; }
  busy = true;
  try {
    const id = current;
    const j = await call('');
    if (!j.enabled) {
      $('or-off').hidden = false;
      $('or-off').textContent = j.wanted ? `The orchestrator is switched on in the config file, but could not start: ${j.problems.join('; ')}.` : 'The orchestrator is switched off. It is switched on in the config file (see the README, “Orchestrator”).';
      return;
    }
    const start = !info;
    info = j;
    tz = j.timeZone;
    if (start) first(j);
    const running = j.runs.filter((r) => !r.final && !r.needsYou).length;
    $('or-stopbar').hidden = false;
    $('or-stopbar').className = j.stopped ? 'stopped' : '';
    $('or-state').textContent = j.stopped ? 'Emergency stop is on: nothing runs or starts.' : j.trouble ? `Nothing can start: the orchestrator’s database can’t be used (${j.trouble}).` : j.readOnly ? 'Read-only mode: nothing new starts.' : running ? `${plural(running, 'run')} going on` : 'Nothing is running';
    $('or-stop').textContent = j.stopped ? 'Allow runs again' : 'Emergency stop';
    $('or-stop').className = j.stopped ? '' : 'warn';
    canStart();
    $('or-list').hidden = !!id;
    if (!id) {
      $('or-run').hidden = true;
      CoordDash.morphChildren($('or-runs'), j.runs.length ? j.runs.map((r) => listed(r, j.now)) : [el('p', { className: 'muted', textContent: 'No runs yet.' })]);
      return;
    }
    const d = await call(`/run?id=${encodeURIComponent(id)}`);
    if (id !== current) return;
    data = d.run;
    const { activity, ...rest } = d.run;
    const sig = JSON.stringify(rest);
    if (sig !== shown) { shown = sig; $('or-run').replaceChildren(...runView(d.run)); }
    $('or-run').hidden = false;
    const r = d.run;
    const owner = { you: 'you', implementer: r.implementer === 'claude' ? 'Claude Code' : 'Codex', reviewer: r.reviewer === 'claude' ? 'Claude Code' : 'Codex', checks: 'coord-dash (tests)', 'coord-dash': 'coord-dash' }[r.owner];
    $('or-now').textContent = r.final ? `Took ${span(r.finished - r.created)}` : `Next: ${owner} · this step for ${span(d.now - r.since)}, in total ${span(d.now - r.created)}${activity ? ` · ${activity}` : ''}`;
  } catch (e) {
    if (current && !data) { $('or-run').hidden = false; $('or-run').replaceChildren(el('p', { className: 'notice', textContent: e.message }), el('a', { className: 'btn', href: '/orchestrator', textContent: '← All runs' })); }
    if (!info) CoordDash.startFailed();
  } finally {
    busy = false;
    if (refresh.again) { refresh.again = false; refresh(); }
  }
}
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 2000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
