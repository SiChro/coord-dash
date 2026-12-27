// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// For test/docker-demo.sh: transcripts and screens of three fake Claude Code agents, so the
// overview shows a permission prompt (builder), a question (writer) and work in progress (tester).
// Usage: node test/docker-demo-agents.cjs <fake claude home>
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const home = process.argv[2];
const screens = path.join(__dirname, 'fixtures', 'screens');
const ago = (min) => new Date(Date.now() - min * 60e3).toISOString();
const user = (min, text) => ({ type: 'user', timestamp: ago(min), uuid: `u${min}${text.length}`, message: { role: 'user', content: text } });
const reply = (min, text, stop = 'end_turn') => ({ type: 'assistant', timestamp: ago(min), uuid: `a${min}${text.length}`, message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: stop, usage: { input_tokens: 12, cache_read_input_tokens: 84000, cache_creation_input_tokens: 3000, output_tokens: 900 } } });
const tool = (min, name, input) => ({ type: 'assistant', timestamp: ago(min), uuid: `t${min}${name}`, message: { role: 'assistant', content: [{ type: 'tool_use', id: `tool-${min}-${name}`, name, input }], stop_reason: 'tool_use' } });
const agents = {
  builder: { cwd: '/srv/work/shop', screen: 'permission', records: [
    user(40, 'Rebuild the shop frontend and check the bundle size.'),
    reply(39, 'I will clean the build folder and rebuild.', 'tool_use'),
    tool(1, 'Bash', { command: 'rm -rf build/ && npm run build' }),
  ] },
  writer: { cwd: '/srv/work/docs', screen: 'idle', records: [
    user(90, 'Write the user guide for the new export feature.'),
    reply(70, 'The guide is in docs/export.md (about 900 words, with screenshots marked as TODO).\n\n## Waiting on you\n- Should the guide mention the CSV limit of 10,000 rows?\n- Who should review it before it goes online?'),
  ] },
  tester: { cwd: '/srv/work/shop', screen: 'working', tasks: [['Run the tests', 'completed'], ['List what fails', 'completed'], ['Fix the date parser', 'in_progress', 'Fixing the date parser'], ['Run the tests again', 'pending'], ['Write a short report', 'pending']], records: [
    user(12, 'Run the full test suite and fix what fails.'),
    tool(0, 'Bash', { command: 'npm test' }),
  ] },
};
// sample project files for the Files page (and a secret that must not show up)
const put = (rel, text) => { fs.mkdirSync(path.dirname(rel), { recursive: true }); fs.writeFileSync(rel, text); };
put('/srv/work/shop/README.md', '# Shop frontend\n\nA small web shop. See the [status](STATUS.md) and the [latest report](docs/reports/2026-12-06.md).\n\n| Part | State |\n|:--|:--|\n| Cart | done |\n| Checkout | in progress |\n\n```sh\nnpm install\nnpm run build\n```\n');
put('/srv/work/shop/STATUS.md', '# Status\n\n- [x] Cart page\n- [ ] Checkout: waiting for the payment provider keys\n\n## Waiting on you\n- Which payment provider?\n');
put('/srv/work/shop/CLAUDE.md', '# Instructions for agents\n\nRun `npm test` before every commit.\n');
put('/srv/work/shop/docs/reports/2026-12-05.md', '# Report 5 Dec\nCart finished.\n');
put('/srv/work/shop/docs/reports/2026-12-06.md', '# Report 6 Dec\nCheckout started. **Blocked** on the payment keys.\n');
put('/srv/work/shop/src/cart.js', `// Cart: adds and removes items\n${Array.from({ length: 40 }, (_, i) => `export const item${i + 1} = { id: ${i + 1}, price: ${(i + 1) * 3} };`).join('\n')}\n`);
put('/srv/work/shop/.env', 'PAYMENT_KEY=this-must-never-show');
put('/srv/work/docs/export.md', '# Export guide\n\nExports are CSV files with at most 10,000 rows.\n');
// git history for the Changes page: a few commits a while ago, one recent, and uncommitted work
const { execFileSync } = require('node:child_process');
const genv = (minAgo) => ({ ...process.env, GIT_AUTHOR_NAME: 'tester', GIT_AUTHOR_EMAIL: 'tester@example.com', GIT_COMMITTER_NAME: 'tester', GIT_COMMITTER_EMAIL: 'tester@example.com',
  GIT_AUTHOR_DATE: new Date(Date.now() - minAgo * 60e3).toISOString(), GIT_COMMITTER_DATE: new Date(Date.now() - minAgo * 60e3).toISOString() });
const g = (dir, minAgo, ...a) => execFileSync('git', a, { cwd: dir, env: genv(minAgo), stdio: 'ignore' });
g('/srv/work/shop', 0, 'init', '-q', '-b', 'main');
fs.writeFileSync('/srv/work/shop/.gitignore', '.env\n');
g('/srv/work/shop', 3000, 'add', 'README.md', 'CLAUDE.md', '.gitignore');
g('/srv/work/shop', 3000, 'commit', '-q', '-m', 'Start the shop frontend');
g('/srv/work/shop', 1500, 'add', 'src', 'docs/reports/2026-12-05.md');
g('/srv/work/shop', 1500, 'commit', '-q', '-m', 'Cart page with 40 sample items');
g('/srv/work/shop', 90, 'add', 'STATUS.md', 'docs/reports/2026-12-06.md');
g('/srv/work/shop', 90, 'commit', '-q', '-m', 'Checkout started; blocked on payment keys');
fs.appendFileSync('/srv/work/shop/src/cart.js', 'export const checkout = () => { /* TODO: payment */ };\n');
fs.writeFileSync('/srv/work/shop/src/checkout.js', '// Checkout page (work in progress)\n');
for (const [name, a] of Object.entries(agents)) {
  const id = require('node:crypto').randomUUID();
  const proj = path.join(home, 'projects', a.cwd.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, `${id}.jsonl`), a.records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  if (a.tasks) {
    fs.mkdirSync(path.join(home, 'tasks', id), { recursive: true });
    a.tasks.forEach(([subject, status, activeForm], i) => fs.writeFileSync(path.join(home, 'tasks', id, `${i + 1}.json`), JSON.stringify({ id: String(i + 1), subject, status, activeForm })));
    // what scripts/claude-usage.mjs would have left: the plan's allowance
    const usage = path.join(process.env.HOME, '.local', 'state', 'coord-dash', 'usage');
    const sec = Math.floor(Date.now() / 1000);
    fs.mkdirSync(usage, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(usage, `${id}.json`), JSON.stringify({ v: 1, api: 1, at: Date.now() - 60e3, five_hour: { used: 34, resetsAt: sec + 2.2 * 3600 }, seven_day: { used: 29, resetsAt: sec + 3.9 * 86400 }, context: { used: 9, size: 1000000 } }), { mode: 0o600 });
  }
  fs.writeFileSync(path.join(home, `${name}.id`), id);
  fs.copyFileSync(path.join(screens, `${a.screen}.txt`), path.join(home, `${name}.screen`));
}
