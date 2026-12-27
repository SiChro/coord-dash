// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: runs a project's approved checks (from the config file only) and judges them.
// Each check gets its own fresh copy of the files and runs in the sandbox without network. What a
// worker says about tests is never used: only these results count.
import { clean } from './secrets.js';
import { run } from './proc.js';

// How many tests ran, from the runner's own summary (node --test, jest, vitest, pytest, mocha),
// which is at the end of its output. null = no summary recognised.
export function countTests(text) {
  const lines = text.slice(-65536).split('\n').filter((l) => l.length <= 500);
  const last = (re) => { for (let i = lines.length; i--;) { const m = lines[i].match(re); if (m) return { at: i, n: Number(m[1]) }; } return null; };
  const num = (re) => last(re)?.n ?? 0;
  const total = last(/^(?:#|ℹ) tests (\d{1,9})$/);
  if (total) return { total: total.n, passed: num(/^(?:#|ℹ) pass (\d{1,9})$/), failed: num(/^(?:#|ℹ) fail (\d{1,9})$/), skipped: num(/^(?:#|ℹ) skipped (\d{1,9})$/) + num(/^(?:#|ℹ) todo (\d{1,9})$/) };
  const sum = (passed, failed, skipped) => ({ total: passed + failed + skipped, passed, failed, skipped });
  const python = last(/^Ran (\d{1,9}) tests? in [\d.]+s\r?$/);
  if (python) {
    const status = lines.slice(python.at + 1).find((l) => /^(?:OK|FAILED)(?: \([^)]*\))?\r?$/.test(l));
    if (status) {
      const of = (name) => Number(status.match(new RegExp(`\\b${name}=(\\d{1,9})\\b`))?.[1] || 0);
      const failed = of('failures') + of('errors');
      const skipped = of('skipped');
      return { total: python.n, passed: Math.max(0, python.n - failed - skipped), failed, skipped };
    }
  }
  const counted = lines.filter((l) => /(?<!\d)\d{1,9} (?:passed|failed)\b/.test(l) && !/^\s*(?:Test (?:Files|Suites)|Snapshots)\b/.test(l));
  const line = counted.filter((l) => /^\s*Tests:?\s/.test(l)).at(-1) || counted.at(-1); // jest and vitest: the line "Tests"
  const mocha = last(/^\s*(\d{1,9}) passing\b/);
  if (mocha && !line) { // one line each, "passing" first
    const after = lines.slice(mocha.at);
    const of = (w) => Number(after.map((l) => l.match(new RegExp(`^\\s*(\\d{1,9}) ${w}\\b`))).find(Boolean)?.[1] || 0);
    return sum(mocha.n, of('failing'), of('pending'));
  }
  if (!line) return null;
  const of = (w) => Number(line.match(new RegExp(`(?<!\\d)(\\d{1,9}) (?:${w})\\b`))?.[1] || 0);
  return sum(of('passed'), of('failed'), of('skipped') + of('todo') + of('pending'));
}

// One check → { id, command, required, status: passed|failed|unavailable, exit, ms, tests, output }
export async function runCheck(check, ws, sandbox, { onStart = null, maxOutput = 20000 } = {}) {
  const p = run({ ...sandbox.check({ ws, argv: check.argv, read: check.read, env: check.env }), timeoutMs: check.timeoutSec * 1000, maxBytes: 8 * 1024 * 1024 });
  onStart?.(p);
  const r = await p.done;
  const text = `${r.out}${r.err ? `\n${r.err}` : ''}`;
  const tests = check.tests ? countTests(r.out) || countTests(r.err) : null;
  let status = r.code === 0 && !r.stopped ? 'passed' : 'failed';
  let note = '';
  if (r.error || r.code === 126 || r.code === 127 || (/^(?:sandbox-exec|bwrap):/m.test(r.err) && r.code !== 0 && !r.out)) { status = 'unavailable'; note = `The check could not be started${r.error ? ` (${r.error})` : ''}.`; }
  else if (r.stopped === 'timeout') note = `Stopped: it took longer than ${check.timeoutSec} s.`;
  else if (r.stopped === 'output') note = 'Stopped: it printed too much.';
  else if (status === 'passed' && check.tests && !tests) { status = 'unavailable'; note = 'It ended without an error, but no test summary was found, so nothing proves that tests ran.'; }
  else if (status === 'passed' && check.tests && tests.passed === 0) { status = 'failed'; note = 'No test ran.'; }
  return {
    id: check.id, command: check.argv.join(' '), required: check.required, status, exit: r.code, ms: r.ms, tests, stopped: r.stopped,
    output: clean(`${text.trim()}${note ? `\n[coord-dash: ${note}]` : ''}`.trim(), maxOutput),
  };
}

// Candidate results against the baseline (the same checks before the change).
// → { ok, problems, warnings }; ok only if every required check really passed.
export function judge(baseline, results, candidate) {
  const problems = [...candidate.problems];
  const warnings = [...candidate.warnings];
  if (!results.some((r) => r.required)) problems.push('No required check was run.');
  for (const r of results) {
    const before = baseline.find((b) => b.id === r.id);
    const regress = before?.status === 'passed' ? ' It passed before this change.' : before?.status === 'failed' ? ' It already failed before this change.' : '';
    if (r.status !== 'passed') (r.required ? problems : warnings).push(`Check "${r.id}" ${r.status === 'failed' ? 'failed' : 'could not be run'}.${regress}`);
    if (r.tests && before?.tests) {
      if (r.tests.total < before.tests.total) (r.required ? problems : warnings).push(`Check "${r.id}" runs fewer tests than before (${r.tests.total} instead of ${before.tests.total}).`);
      if (r.tests.skipped > before.tests.skipped) (r.required ? problems : warnings).push(`Check "${r.id}" skips more tests than before (${r.tests.skipped} instead of ${before.tests.skipped}).`);
    }
  }
  return { ok: !problems.length, problems, warnings };
}
