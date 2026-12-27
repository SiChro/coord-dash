#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Claude Code's "status line" command (switched on with setup-claude.js): after each answer,
// Claude Code hands it some numbers on stdin. This keeps the share of the plan's allowance used
// and the size of the conversation, for coord-dash (src/usage.js), and prints nothing.
// Usage: node claude-usage.mjs <folder>
//
// It must never get in Claude Code's way: any trouble ends it quietly.
import fs from 'node:fs';
import path from 'node:path';

const done = () => process.exit(0);
setTimeout(done, 3000).unref();
process.on('uncaughtException', done);

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const win = (w) => (num(w?.used_percentage) === null ? null : { used: w.used_percentage, resetsAt: num(w.resets_at) });

let text = '';
process.stdin.setEncoding('utf8');
for await (const part of process.stdin) if ((text += part).length > 1e6) done();
const d = JSON.parse(text);
const dir = process.argv[2];
if (!path.isAbsolute(dir) || !/^[0-9a-f-]{8,64}$/i.test(d.session_id)) done();
const file = path.join(dir, `${d.session_id}.json`);
let before = null;
try { before = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* the first time */ }
// Claude Code also calls this without news (another mode, a timer): the numbers are as old as
// the last answer, and that came when the time spent waiting for answers last went up.
const api = num(d.cost?.total_api_duration_ms) ?? 0;
const same = before && before.api === api;
const at = same ? before.at : Date.now();
// first called in the middle of a conversation (just switched on): the last answer may be days old
const unsure = same ? before.unsure === true : !before && api > 0;
const out = {
  v: 1, api, at, ...(unsure ? { unsure } : {}),
  five_hour: win(d.rate_limits?.five_hour), seven_day: win(d.rate_limits?.seven_day),
  context: { used: num(d.context_window?.used_percentage), size: num(d.context_window?.context_window_size) },
};
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const tmp = `${file}.${process.pid}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
fs.renameSync(tmp, file);
done();
