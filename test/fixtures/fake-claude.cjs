// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Test fixture for test/monitor-tmux.test.js: pretends to be Claude Code in a tmux pane.
// Usage: node fake-claude.cjs <claude home> <session id> <screen file>
// Writes <home>/sessions/<pid>.json like Claude Code does, then shows the screen file's
// content whenever it changes. The test writes the transcript itself.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [home, sessionId, screenFile] = process.argv.slice(2);
fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
fs.writeFileSync(path.join(home, 'sessions', `${process.pid}.json`), JSON.stringify({
  pid: process.pid, sessionId, cwd: process.cwd(), version: '9.9.9', status: 'idle', name: `fake ${sessionId.slice(0, 4)}`,
}));
let shown = null;
setInterval(() => {
  let s = '';
  try { s = fs.readFileSync(screenFile, 'utf8'); } catch { /* not yet */ }
  if (s !== shown) {
    shown = s;
    process.stdout.write(`\x1b[H\x1b[2J${s.replace(/\n/g, '\r\n')}`);
  }
}, 50);
