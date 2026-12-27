// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The demo's script, the same for both directions: the implementer fixes the bug with one test,
// the reviewer misses the case of negative amounts, the implementer adds it, the reviewer approves.
const BODY = `  const sign = cents < 0 ? '-' : '';
  const whole = Math.floor(Math.abs(cents) / 100);
  const rest = String(Math.abs(cents) % 100).padStart(2, '0');
  return \`\${sign}\${whole}.\${rest} €\`;`;
const SOURCE = `// Amount in cents → label, e.g. 1234 → "12.34 €"
export function formatAmount(cents: number): string {
${BODY}
}
`;
const TESTS = (more) => `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatAmount } from '../src/format.ts';

test('two digits of cents', () => {
  assert.equal(formatAmount(1234), '12.34 €');
});

test('cents below ten get a zero', () => {
  assert.equal(formatAmount(5), '0.05 €');
  assert.equal(formatAmount(1200), '12.00 €');
});
${more ? `
test('negative amounts', () => {
  assert.equal(formatAmount(-5), '-0.05 €');
});
` : ''}`;
const work = (summary, testing) => ({ status: 'done', summary, changedFiles: ['src/format.ts', 'test/format.test.ts'], testing, openQuestions: [], limitations: ['I could not run the tests here.'] });

// A development: the lead plans three small helpers, then says the goal is reached.
const HELPERS = {
  round: ['Round to five cents', 'claude', 'export const roundToFive = (cents: number): number => Math.round(cents / 5) * 5;', "import { roundToFive } from '../src/round.ts';", 'assert.equal(roundToFive(1233), 1235);'],
  currency: ['Other currencies', 'local', "export const currency = (cents: number, sign: string): string => `${(cents / 100).toFixed(2)} ${sign}`;", "import { currency } from '../src/currency.ts';", "assert.equal(currency(1234, 'CHF'), '12.34 CHF');"],
  label: ['Label with product name', 'codex', 'export const label = (name: string, price: string): string => `${name.trim()}: ${price}`;', "import { label } from '../src/label.ts';", "assert.equal(label(' Tea ', '3.50 €'), 'Tea: 3.50 €');"],
};
const helper = (k) => { const [title, , code, imp, check] = HELPERS[k]; return { source: `// ${title}\n${code}\n`, test: `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n${imp}\n\ntest('${title.toLowerCase()}', () => {\n  ${check}\n});\n` }; };
const planned = (prompt) => {
  if (!/make the first plan/.test(prompt)) {
    if (/the owner has written/.test(prompt)) return { status: 'done', message: 'Noted. Everything you asked for so far is already in the result; tell me if you want something else.', tasks: [], notes: 'Owner wrote.' };
    return { status: 'done', message: 'The three helpers are there, each with its own test:\n\n- **round.ts** rounds to five cents\n- **currency.ts** shows other currencies\n- **label.ts** puts name and price together\n\nI checked in the code that they fit together. Have a look at the result.', tasks: [], notes: 'All done.' };
  }
  return { status: 'continue', message: 'I have read the project. It is small and has one function, `formatAmount`. I suggest three steps, each with its own test:\n\n1. rounding\n2. other currencies (simple, so the local model can do it)\n3. the finished label', notes: 'One function so far.',
    tasks: Object.entries(HELPERS).map(([k, [title, worker]]) => ({ title, worker, independent: false, goal: `Create src/${k}.ts: ${title.toLowerCase()}. Keep the style of src/format.ts.`, criteria: `- src/${k}.ts exists and is tested in test/${k}.test.ts` })) };
};

const run = async ({ role, n, prompt, write, sleep }) => {
  const pause = module.exports.pause || 0; // the demo sets it, so that you can watch
  await sleep(pause);
  if (role === 'lead') return { answer: planned(prompt) };
  const k = /Create src\/(\w+)\.ts/.exec(prompt || '')?.[1];
  if (k && role === 'work') {
    write(`src/${k}.ts`, helper(k).source);
    await sleep(pause);
    write(`test/${k}.test.ts`, helper(k).test);
    return { answer: { ...work(`Added src/${k}.ts with a test.`, 'One new test.'), changedFiles: [`src/${k}.ts`, `test/${k}.test.ts`] } };
  }
  if (k) return { answer: { verdict: 'approve', summary: 'Does what was asked and is tested.', findings: [], missingTests: [] } };
  if (role === 'work') {
    write('src/format.ts', SOURCE);
    await sleep(pause);
    write('test/format.test.ts', TESTS(n > 1));
    return { answer: n > 1 ? work('Added the test for negative amounts that the reviewer asked for.', 'One more test.') : work('Cents are padded to two digits, and negative amounts keep their sign.', 'Two new assertions for amounts with few cents.') };
  }
  if (n === 1) return { limits: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.12, resetsAt: Math.floor(Date.now() / 1000) + 7200 }, answer: { verdict: 'request_changes', summary: 'The fix is right, but one case it handles has no test.', findings: [{ severity: 'major', file: 'test/format.test.ts', line: 9, title: 'Negative amounts are not tested', detail: 'The code now treats the sign separately. Add a test such as formatAmount(-5) → "-0.05 €".' }], missingTests: ['formatAmount(-5) gives "-0.05 €"'] } };
  return { answer: { verdict: 'approve', summary: 'Every criterion is met and covered by tests.', findings: [{ severity: 'minor', file: 'src/format.ts', line: 3, title: 'Name', detail: '"sign" could be explained in the comment. Optional.' }], missingTests: [] } };
};
module.exports = Object.assign(run, { helper });
