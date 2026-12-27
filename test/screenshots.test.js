// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

test('screenshots clean up when browser launch or session creation fails', async () => {
  const source = fs.readFileSync(new URL('../scripts/screenshots.mjs', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace(/^const ROOT = .*;\n/m, '')
    .replace(/^const \{ chromium \} = await import\(.*;\n/m, '');
  const run = new (Object.getPrototypeOf(async function () {}).constructor)('ROOT', 'spawn', 'execFileSync', 'crypto', 'fs', 'os', 'path', 'chromium', source);
  for (const fail of ['browser', 'session']) {
    const cleaned = [];
    const fakeFs = { existsSync: () => false, mkdirSync() {}, mkdtempSync: () => '/screenshots-test', writeFileSync() {}, rmSync: (dir) => cleaned.push(dir) };
    const spawn = () => ({ stdout: { on: (event, fn) => fn('listening') }, kill: () => cleaned.push('server') });
    const exec = (cmd, args) => {
      if (args.includes('kill-server')) cleaned.push('tmux');
      else if (fail === 'session') throw new Error('session failed');
    };
    const chromium = { launch: async () => { throw new Error('browser failed'); } };
    await assert.rejects(run('/repo', spawn, exec, crypto, fakeFs, os, path, chromium), new RegExp(`${fail} failed`));
    assert.deepEqual(cleaned, [...(fail === 'browser' ? ['server'] : []), 'tmux', '/screenshots-test']);
  }
});
