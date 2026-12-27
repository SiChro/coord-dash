// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Photos and screenshots sent to an agent: saved in <stateDir>/photos/<session>/, never in a
// project, under a name made here. The page then puts the file's path into the message box, and
// the agent opens it like any other file. Kept for photos.keepDays days.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE } from './config.js';
import { zoned } from './time.js';

export const NEW_CHAT = 'new-chat';
export const MAX_FILE = 30 * 1024 * 1024;
export const MAX_PHOTO = 12 * 1024 * 1024; // bytes; the page makes photos smaller before sending
const MAX_ALL = 1024 * 1024 * 1024; // all photos together: above this the oldest go first
const OURS = /^\d{4}-\d{2}-\d{2}-\d{4}-[0-9a-f]{8}(?:\.(?:jpg|png|webp)|-[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,79})$/u;

// The type by the file's first bytes, whatever the browser says it is. null: not one we take.
export function photoType(b) {
  if (b.length > 100 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 60 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length > 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

export class Photos {
  constructor(cfg, { now = Date.now } = {}) {
    Object.assign(this, { cfg, now });
    this.dir = path.join(cfg.stateDir, 'photos');
  }

  // → { path } of the saved photo
  add(session, data) {
    if (!NAME_RE.test(session)) throw Object.assign(new Error('bad session name'), { status: 400 });
    const type = photoType(data);
    if (!type) throw Object.assign(new Error('This is not a photo coord-dash can take (JPEG, PNG or WebP).'), { status: 415 });
    const dir = path.join(this.dir, session);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(this.dir).isDirectory()) throw Object.assign(new Error('The photo was not saved: the photos folder on the server is a link, and coord-dash only writes to a real folder.'), { status: 409 });
    const { date, time } = zoned(new Date(this.now()), this.cfg.timeZone);
    const file = path.join(dir, `${date}-${time.replace(':', '')}-${crypto.randomBytes(4).toString('hex')}.${type}`);
    fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
    this.maintain(file);
    return { path: file };
  }

  addFile(session, filename, data) {
    if (!NAME_RE.test(session)) throw Object.assign(new Error('Please choose a valid session.'), { status: 400 });
    if (!data?.length) throw Object.assign(new Error('Please choose a file that is not empty.'), { status: 400 });
    if (data.length > MAX_FILE) throw Object.assign(new Error('This file is too large.'), { status: 413 });
    let name = path.basename(String(filename).replaceAll('\\', '/')).normalize('NFC').replace(/[^\p{L}\p{N}._-]/gu, '-').replace(/^\.+/, '');
    if (name.length > 80) {
      const ext = path.extname(name).slice(0, 79);
      name = name.slice(0, 80 - ext.length) + ext;
    }
    name ||= 'file';
    const dir = path.join(this.dir, session);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(this.dir).isDirectory()) throw Object.assign(new Error('The file was not saved because the folder is a link.'), { status: 409 });
    const { date, time } = zoned(new Date(this.now()), this.cfg.timeZone);
    const file = path.join(dir, `${date}-${time.replace(':', '')}-${crypto.randomBytes(4).toString('hex')}-${name}`);
    fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
    this.maintain(file);
    return { path: file, name };
  }

  // Delete photos older than photos.keepDays (0 = keep), and the oldest above MAX_ALL. Only files
  // with a name made by add(), never the one just saved.
  maintain(keep = null) {
    const files = [];
    let sessions = [];
    try { sessions = fs.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory() && NAME_RE.test(d.name)); } catch { return; }
    for (const s of sessions) {
      const dir = path.join(this.dir, s.name);
      let names = [];
      try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { console.warn(`photos: ${e.message}`); }
      for (const f of names) {
        if (!f.isFile() || !OURS.test(f.name)) continue;
        const file = path.join(dir, f.name);
        try { const st = fs.statSync(file); files.push({ file, at: st.mtimeMs, size: st.size }); } catch { /* gone */ }
      }
    }
    files.sort((a, b) => b.at - a.at); // newest first
    const { keepDays } = this.cfg.photos;
    let total = 0;
    for (const f of files) {
      total += f.size;
      if (f.file === keep) continue;
      if ((keepDays && this.now() - f.at > keepDays * 86400e3) || total > MAX_ALL) {
        try { fs.unlinkSync(f.file); } catch (e) { console.warn(`photos: ${e.message}`); }
      }
    }
  }

  start() {
    this.maintain();
    this.timer = setInterval(() => this.maintain(), 6 * 3600e3);
    this.timer.unref?.();
  }
}
