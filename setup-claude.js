#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Two optional switches in Claude Code's own settings (~/.claude/settings.json), so coord-dash can
// show more. Without them everything else works as before.
//   node setup-claude.js                 only look: what is on, what is off
//   node setup-claude.js --usage         on: how much of the plan's allowance is used
//   node setup-claude.js --tasks         on: agents may keep a task list
//   node setup-claude.js --remove-usage, --remove-tasks    off again
// Nothing else in the file is changed; the version before is kept as settings.json.before-coord-dash.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeHome } from './src/claude.js';
import { CONFIG_PATH, normalizeConfig } from './src/config.js';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'scripts', 'claude-usage.mjs');
const TASKS = 'CLAUDE_CODE_ENABLE_TODO_TOOLS';
const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
const stop = (msg) => { console.error(msg); process.exit(1); };

const args = process.argv.slice(2);
const known = ['--usage', '--remove-usage', '--tasks', '--remove-tasks'];
const wrong = args.find((a) => !known.includes(a));
if (wrong) stop(`Unknown option ${wrong}. Possible: ${known.join(', ')}`);
for (const x of ['usage', 'tasks']) if (args.includes(`--${x}`) && args.includes(`--remove-${x}`)) stop(`--${x} and --remove-${x} together make no sense.`);

let raw = {};
try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') stop(`Cannot read ${CONFIG_PATH}: ${e.message}. Nothing was changed.`); } // not set up yet: the defaults
const cfg = normalizeConfig(raw);
let file = path.join(claudeHome(cfg), 'settings.json');
let text = null;
let settings = {};
try {
  file = fs.realpathSync(file); // a link stays a link
  text = fs.readFileSync(file, 'utf8');
} catch (e) {
  if (e.code !== 'ENOENT') stop(`Cannot read ${file}: ${e.message}`);
  if (fs.lstatSync(file, { throwIfNoEntry: false })) stop(`${file} is a link to a file that does not exist. Nothing was changed.`);
}
if (text?.trim()) {
  try { settings = JSON.parse(text); } catch (e) { stop(`${file} is not valid JSON (${e.message}). Nothing was changed.`); }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) stop(`${file} is not in the expected form. Nothing was changed.`);
}

// Exactly what this script enters, not a longer command of yours that also runs ours.
const WORD = "(?:[^']|'\\\\'')*";
const OURS = new RegExp(`^'${WORD}' '${WORD}claude-usage\\.mjs' '${WORD}'$`);
const command = () => String(settings.statusLine?.command ?? '');
const isOurs = () => OURS.test(command());

// The Node program that runs this, by a path that is still there after an update of Node.
function nodePath() {
  const real = fs.realpathSync(process.execPath);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(dir, 'node');
    try { if (path.isAbsolute(p) && !/\d+\.\d+|_multishells|^\/run\/|^(\/private)?(\/var)?\/tmp\//.test(p) && !p.startsWith(os.tmpdir()) && fs.realpathSync(p) === real) return p; } catch { /* not there */ }
  }
  return process.execPath;
}
const before = JSON.stringify(settings);
if (args.includes('--usage')) {
  if (settings.statusLine && !isOurs()) stop(`Claude Code already has a status line of yours, and there can be only one. Nothing was changed.\n  ${settings.statusLine.command || ''}`);
  // a relative state folder is meant from coord-dash's own folder, where the server runs
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), cfg.stateDir, 'usage');
  settings.statusLine = { ...settings.statusLine, type: 'command', command: [nodePath(), SCRIPT, dir].map(quote).join(' ') };
}
if (args.includes('--remove-usage') && isOurs()) delete settings.statusLine;
if (args.includes('--tasks')) {
  if (settings.env !== undefined && (!settings.env || typeof settings.env !== 'object' || Array.isArray(settings.env))) stop(`"env" in ${file} is not in the expected form. Nothing was changed.`);
  settings.env = { ...settings.env, [TASKS]: '1' };
}
if (args.includes('--remove-tasks') && settings.env && Object.hasOwn(settings.env, TASKS)) {
  delete settings.env[TASKS];
  if (!Object.keys(settings.env).length) delete settings.env;
}

const changed = JSON.stringify(settings) !== before;
if (changed) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const mode = text === null ? 0o600 : fs.statSync(file).mode & 0o777;
  if (text !== null) { // the first copy is never replaced; later ones get a date
    const copy = `${file}.before-coord-dash`;
    fs.writeFileSync(fs.existsSync(copy) ? `${copy}-${new Date().toISOString().replace(/\D/g, '').slice(0, 17)}` : copy, text, { mode, flag: 'wx' });
  }
  fs.writeFileSync(`${file}.coord-dash.tmp`, `${JSON.stringify(settings, null, 2)}\n`, { mode });
  fs.renameSync(`${file}.coord-dash.tmp`, file);
}

const tasksOn = ['1', 'true'].includes(String(settings.env?.[TASKS] ?? '').toLowerCase());
console.log(file);
console.log(`  usage display: ${isOurs() ? 'on' : command().includes('claude-usage.mjs') ? 'on, inside a status line of your own' : settings.statusLine ? 'off (you have a status line of your own)' : 'off'}`);
console.log(`  task lists:    ${tasksOn ? 'on' : 'off (newer Claude models then keep none)'}`);
console.log(changed ? 'Saved. Running agents take over the usage display by themselves; task lists come with an agent’s next start.' : args.length ? 'Already so, nothing was changed.' : 'Nothing was changed.');
