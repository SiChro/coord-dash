// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Demo of the Orchestrator page on this computer, with a tiny made-up project in a temporary folder:
//   node test/orchestrator-demo.mjs          simulated agents: no AI, no account, nothing is sent
//   node test/orchestrator-demo.mjs --real   the real Claude Code and Codex, with your subscriptions
//                                            (only when you press Start; small limits)
// It has its own port, database and folder, and never touches your coord-dash or your sessions.
// The project's tests run in this system's real sandbox in both cases. Ctrl+C ends it and deletes its folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.js';
import { ClaudeAdapter } from '../src/orchestrator/claude.js';
import { CodexAdapter } from '../src/orchestrator/codex.js';
import { Sandbox } from '../src/orchestrator/sandbox.js';
import { RealChecks, setup } from './fixtures/orchestrator/harness.mjs';

const REAL = process.argv.includes('--real');
const PORT = Number(process.env.PORT || 7697);
const PASSWORD = 'test-password-123';

// not in the system's temporary folder: real workers can't read anything there
const base = path.join(os.homedir(), '.cache');
fs.mkdirSync(base, { recursive: true });
const tmp = fs.mkdtempSync(path.join(base, 'coord-dash-orchestrator-demo-'));
const s = setup({ tmp, sandbox: new RealChecks(), limits: { stepMinutes: 8, turns: 30, budgetUsd: 1 }, raw: { host: '127.0.0.1', port: PORT, secureCookie: false } });
fs.appendFileSync(s.scenarioFile, `\nmodule.exports.pause = ${Number(process.env.DEMO_PAUSE_MS ?? 2500)};\n`); // so that you can watch
fs.writeFileSync(path.join(s.dir, 'idea.txt'), 'Not committed, so the agents do not get it.\n');
const salt = crypto.randomBytes(16);
Object.assign(s.cfg, {
  passwordHash: `scrypt$${salt.toString('base64')}$${crypto.scryptSync(PASSWORD, salt, 32).toString('base64')}`, cookieSecret: crypto.randomBytes(32).toString('base64url'),
  tmuxSocket: path.join(tmp, 'no-tmux.sock'), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});
if (REAL) Object.assign(s.adapters, { claude: new ClaudeAdapter({ sandbox: new Sandbox() }), codex: new CodexAdapter({}) });
const orch = await s.make().open();
if (!REAL) { // every run tells the same story from its beginning
  const create = orch.create.bind(orch);
  orch.create = (r) => { for (const f of fs.readdirSync(tmp)) if (/^scenario\.cjs\..*\.count$/.test(f)) fs.rmSync(path.join(tmp, f)); return create(r); };
}
const server = createServer(s.cfg, { orchestrator: orch });
const end = async (code) => {
  await orch.shutdown();
  orch.store.close();
  fs.rmSync(tmp, { recursive: true, force: true }); // made above, by this program
  process.exit(code);
};
server.on('error', (e) => { console.error(`Can't start: ${e.message}. Another port: PORT=7698 node test/orchestrator-demo.mjs`); end(1); });
process.on('SIGINT', () => end(0));
process.on('SIGTERM', () => end(0));
server.listen(PORT, '127.0.0.1', () => {
  orch.start();
  console.log(`Orchestrator demo, ${REAL ? 'with the REAL Claude Code and Codex (a run uses a little of both subscriptions)' : 'with simulated agents (no AI)'}

  Open      http://127.0.0.1:${PORT}/orchestrator      password: ${PASSWORD}
  Project   ${s.dir}

  Text for "What should be done?":   Amounts below ten cents are shown wrongly: 5 cents must be "0.05 €".
  Text for "Done means":             5 gives "0.05 €"; 1234 still gives "12.34 €"; negative amounts keep their sign
${REAL ? '' : '\n  The simulated agents always do this task, whatever you write.\n'}
Ctrl+C ends the demo and deletes its folder.`);
});
