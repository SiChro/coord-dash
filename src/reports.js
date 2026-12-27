// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// "Wrong status?" reports: when a card on the overview shows the wrong state, this keeps what
// coord-dash saw at that moment (the screen, the pane, what the transcript said) together with
// what the user says it should have been, so the detection can be corrected with real cases.
// One JSON file per report in <stateDir>/reports (mode 600). They stay on this machine; the
// Settings page shows them, copies one as text, or deletes it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEEP = 50;
const ID_RE = /^\d{13}-[0-9a-f]{8}$/;
export const ANSWERS = ['working', 'permission', 'question', 'idle', 'error', 'sessions', 'no-claude', 'other'];

export class Reports {
  constructor(stateDir) {
    this.dir = path.join(stateDir, 'reports');
  }

  file(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw Object.assign(new Error('no such report'), { status: 404 });
    return path.join(this.dir, `${id}.json`);
  }

  save(r) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = this.file(r.id);
    fs.writeFileSync(`${f}.tmp`, JSON.stringify(r, null, 1), { mode: 0o600 });
    fs.renameSync(`${f}.tmp`, f);
  }

  // seen: what the status monitor saw (StatusMonitor.evidence()).
  add(seen, now = Date.now()) {
    const r = { id: `${now}-${crypto.randomBytes(4).toString('hex')}`, time: now, should: null, note: '', ...seen };
    this.save(r);
    for (const old of this.ids().slice(KEEP)) fs.rmSync(this.file(old), { force: true });
    return r;
  }

  answer(id, should, note) {
    const r = this.get(id);
    r.should = should;
    r.note = note;
    this.save(r);
    return r;
  }

  get(id) {
    try {
      return JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
    } catch (e) {
      throw e.status ? e : Object.assign(new Error('no such report'), { status: 404 });
    }
  }

  remove(id) {
    fs.rmSync(this.file(id), { force: true });
  }

  // Newest first.
  ids() {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { /* none yet */ }
    return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter((n) => ID_RE.test(n)).sort().reverse();
  }

  list() {
    const out = [];
    for (const id of this.ids()) { try { out.push(this.get(id)); } catch { /* unreadable: skip */ } }
    return out;
  }
}
