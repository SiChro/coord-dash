// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Try a project's checks exactly as the orchestrator runs them, before you let it work on the
// project: the same copy of the last commit (without what "leaveOut" and the protected names hold
// back), the same sandbox, no network. No AI is started and nothing is sent anywhere, so it also
// works while the project's "providers" are still empty.
//   node scripts/orchestrator-check.mjs PROJECT
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, tryGit } from '../src/git.js';
import { loadConfig } from '../src/config.js';
import { runCheck } from '../src/orchestrator/checks.js';
import { Sandbox } from '../src/orchestrator/sandbox.js';
import { visible } from '../src/orchestrator/secrets.js';
import { Workspaces } from '../src/orchestrator/workspace.js';
import { DenyList, rootProblem } from '../src/paths.js';

// The lines of a failed check that say what went wrong, and its end.
export function essence(output) {
  const lines = output.split('\n');
  const named = lines.filter((l) => /^(?:FAILED|ERROR)\b|^not ok\b|^\s*(?:✖|✕|×)\s/.test(l)).map((l) => l.slice(0, 220));
  return { named: [...new Set(named)].slice(0, 60), end: lines.slice(-12).map((l) => l.slice(0, 220)) };
}

// → true if every required check passed. print: one line of text at a time
export async function tryChecks(cfg, name, { sandbox = new Sandbox(), print = console.log, tmpBase = path.join(os.homedir(), '.cache'), onStart = null } = {}) {
  const conf = cfg.orchestrator;
  for (const p of conf.problems) print(`config: ${p}`);
  const p = Object.hasOwn(conf.projects, name || '') ? conf.projects[name] : null;
  if (!p) { print(`No project "${name || ''}" in "orchestrator" of the config file. There: ${Object.keys(conf.projects).join(', ') || 'none'}.`); return false; }
  if (conf.problems.length) return false;
  const deny = new DenyList(cfg);
  const why = rootProblem(p.path, deny);
  if (why) { print(`The project folder can't be used: ${why}.`); return false; }
  fs.mkdirSync(tmpBase, { recursive: true });
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, 'coord-dash-check-')));
  const end = () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); // made above
  process.once('exit', end);
  try {
    const self = await sandbox.selfTest(tmp);
    if (!self.ok) { for (const t of self.problems) print(`Isolation: ${t}.`); return false; }
    const project = fs.realpathSync(p.path);
    const commit = (await tryGit(project, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']))?.trim();
    if (!commit) { print('The project has no commit yet, or is not a Git repository.'); return false; }
    print(`${name}: ${(await git(project, ['log', '-1', '--format=%h %cs', commit])).trim()}. No AI is used, nothing is sent.`);
    const space = new Workspaces(tmp, deny);
    const { unused } = await space.inspect(project, commit, p.leaveOut);
    const id = crypto.randomUUID();
    const made = await space.create(id, project, commit, p.leaveOut);
    const x = made.excluded;
    print(`Copy: ${made.files} files. Left out: ${x.leftOut} by leaveOut, ${x.protected} with a protected name, ${x.secrets} with a key or password, ${x.links} links, ${x.submodules} submodules.`);
    for (const f of made.left.secrets.slice(0, 20)) print(`  has something like a key: ${visible(f)}`);
    for (const g of unused) print(`  leaveOut "${visible(g)}" matches no file: a run would not start.`);
    let ok = !unused.length;
    if (!p.checks.some((c) => c.required)) { print('No required check is set.'); ok = false; }
    for (const [i, check] of p.checks.entries()) {
      const ws = await space.checkout(id, made.tree, `check-${i + 1}`);
      const r = await runCheck(check, ws, sandbox, { onStart, maxOutput: 400000 });
      print(`${r.status === 'passed' ? 'OK    ' : 'FAILED'} ${r.id}${r.required ? '' : ' (optional)'}: ${r.tests ? `${r.tests.passed} of ${r.tests.total} tests passed, ${r.tests.skipped} skipped, ` : ''}${(r.ms / 1000).toFixed(1)} s, exit ${r.exit}`);
      if (r.status !== 'passed') {
        const e = essence(r.output);
        for (const l of [...e.named, '…', ...e.end]) print(`    ${l}`);
        if (r.required) ok = false;
      }
      await space.discard(id, ws);
    }
    print(ok ? 'All required checks passed: the orchestrator can work with this project.' : 'Not ready yet: see above.');
    return ok;
  } finally { end(); process.off('exit', end); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let running = null;
  for (const s of ['SIGINT', 'SIGTERM']) process.once(s, async () => { await running?.stop('cancelled'); process.exit(130); });
  process.exitCode = await tryChecks(loadConfig(), process.argv[2], { onStart: (p) => { running = p; } }) ? 0 : 1;
}
