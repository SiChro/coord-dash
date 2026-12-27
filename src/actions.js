// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Action log: one JSON line per thing done through the dashboard (login, send, key, fit, …),
// in <stateDir>/actions.log. Never the text of a message, only its length.
import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 10 * 1024 * 1024; // then actions.log becomes actions.log.1 (one old file kept)

export class ActionLog {
  constructor(stateDir) {
    this.file = path.join(stateDir, 'actions.log');
    this.dir = stateDir;
  }
  // entry: { action, session?, ... } plus the request for the Tailscale identity.
  write(req, entry) {
    const line = JSON.stringify({
      time: new Date().toISOString(),
      who: (req && req.headers['tailscale-user-login']) || null,
      ...(req?.account ? { account: req.account } : {}), // nothing: the main one
      ...entry,
    });
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        if (fs.statSync(this.file).size > MAX_BYTES) fs.renameSync(this.file, `${this.file}.1`);
      } catch { /* no file yet */ }
      fs.appendFileSync(this.file, `${line}\n`, { mode: 0o600 });
    } catch (e) {
      console.warn(`action log: ${e.message}`);
    }
  }

  // The newest `n` entries, newest first.
  recent(n = 100) {
    const out = [];
    for (const f of [this.file, `${this.file}.1`]) {
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
      const lines = text.trim().split('\n').filter(Boolean);
      for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
        try { out.push(JSON.parse(lines[i])); } catch { /* a broken line */ }
      }
      if (out.length >= n) break;
    }
    return out;
  }
}
