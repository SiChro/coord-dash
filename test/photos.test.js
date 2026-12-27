// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Run: npm test — photos for agents (src/photos.js), and the routes for photos and answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { Photos, photoType, NEW_CHAT, MAX_FILE } from '../src/photos.js';
import { Logins } from '../src/logins.js';
import { sign } from '../src/http.js';
import { InputError } from '../src/input.js';
import { createServer } from '../server.js';

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-photo-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('files use safe names, private permissions and photo retention', (t) => {
  const cfg = normalizeConfig({ stateDir: tmp(t), photos: { keepDays: 1 } });
  const p = new Photos(cfg);
  const f = p.addFile(NEW_CHAT, '../.résumé report.txt', Buffer.from('hello'));
  assert.equal(f.name, 'résumé-report.txt');
  assert.equal(fs.statSync(f.path).mode & 0o777, 0o600);
  assert.match(f.path, /-[0-9a-f]{8}-résumé-report\.txt$/);
  assert.equal(p.addFile(NEW_CHAT, '... ', Buffer.from('x')).name, '-');
  assert.throws(() => p.addFile('../x', 'a', Buffer.from('x')), { status: 400 });
  assert.throws(() => p.addFile(NEW_CHAT, 'a', Buffer.alloc(0)), { status: 400 });
  assert.throws(() => p.addFile(NEW_CHAT, 'a', Buffer.alloc(MAX_FILE + 1)), { status: 413 });
  const old = Date.now() / 1000 - 2 * 86400;
  fs.utimesSync(f.path, old, old); p.maintain();
  assert.equal(fs.existsSync(f.path), false);
  fs.symlinkSync(cfg.stateDir, path.join(cfg.stateDir, 'photos', 'linked'));
  assert.throws(() => p.addFile('linked', 'a', Buffer.from('x')), { status: 409 });
});

test('photos: only pictures, under our own name, readable only by you', (t) => {
  const cfg = normalizeConfig({ stateDir: tmp(t), timeZone: 'Europe/Berlin' });
  const p = new Photos(cfg, { now: () => Date.parse('2026-12-07T23:30:00Z') });
  const a = p.add('agent-1', JPG).path;
  assert.match(a, /photos\/agent-1\/2026-12-08-0030-[0-9a-f]{8}\.jpg$/);
  assert.equal(fs.statSync(a).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(a)).mode & 0o777, 0o700);
  assert.ok(fs.readFileSync(a).equals(JPG));
  assert.match(p.add('agent-1', PNG).path, /\.png$/);
  for (const bad of ['<svg onload="x">', '#!/bin/sh\n', '']) assert.throws(() => p.add('agent-1', Buffer.from(bad)), { status: 415 });
  assert.throws(() => p.add('../x', JPG), { status: 400 });
  assert.equal(photoType(Buffer.concat([Buffer.from('RIFF1234WEBP'), Buffer.alloc(40)])), 'webp');
});

test('photos: old ones are deleted, other files and links never', (t) => {
  const cfg = normalizeConfig({ stateDir: tmp(t), photos: { keepDays: 7 } });
  const p = new Photos(cfg);
  const old = p.add('a', JPG).path;
  const past = Date.now() / 1000 - 8 * 86400;
  const mine = path.join(path.dirname(old), 'notes.jpg');
  fs.writeFileSync(mine, 'x');
  for (const f of [old, mine]) fs.utimesSync(f, past, past);
  const outside = path.join(cfg.stateDir, 'outside.jpg');
  fs.writeFileSync(outside, 'x');
  const link = path.join(path.dirname(old), '2020-01-01-0000-00000000.jpg');
  fs.symlinkSync(outside, link);
  const fresh = p.add('b', JPG).path;
  assert.deepEqual([old, mine, outside, fresh].map((f) => fs.existsSync(f)), [false, true, true, true]);
  assert.ok(fs.lstatSync(link));
  // a folder that can't be read, and one that is a link
  fs.mkdirSync(path.join(cfg.stateDir, 'photos', 'closed'), { mode: 0 });
  p.maintain();
  fs.symlinkSync(cfg.stateDir, path.join(cfg.stateDir, 'photos', 'linked'));
  assert.throws(() => p.add('linked', JPG), /is a link.*real folder/);
  cfg.photos.keepDays = 0;
  fs.utimesSync(fresh, past, past);
  p.maintain();
  assert.ok(fs.existsSync(fresh), '0 = keep');
});

test('answer and photo routes: login, same-origin header, input checked, read-only mode', async (t) => {
  const dir = tmp(t);
  const cfg = normalizeConfig({ stateDir: dir, tmuxSocket: path.join(dir, 'none'), passwordHash: 'scrypt$x$y', cookieSecret: 'c'.repeat(40) });
  const calls = [];
  let fail = null;
  const input = { answer: async (...a) => { calls.push(a); if (fail) throw fail; } };
  const exp = Date.now() + 1e6;
  const token = `${exp}.${new Logins(dir).add(exp)}`;
  const server = createServer(cfg, { input });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const go = (p, body, headers = {}) => fetch(base + p, { method: 'POST', body, headers: { cookie: `cd_session=${token}.${sign(cfg, token)}`, 'x-coord-dash': '1', 'content-type': 'application/json', ...headers } });
  const id = crypto.randomBytes(12).toString('hex');
  const good = JSON.stringify({ s: 'a', id, n: 2 });
  assert.equal((await go('/api/answer', good, { cookie: '' })).status, 401);
  assert.equal((await go('/api/answer', good, { 'x-coord-dash': '' })).status, 403);
  assert.equal((await go('/api/answer', good, { origin: 'https://evil.example' })).status, 403);
  for (const b of [{ s: 'a b', id, n: 1 }, { s: 'a', id, n: 0 }, { s: 'a', id, n: 10 }, { s: 'a', id, n: '1' }, { s: 'a', id: 'x', n: 1 }, { s: 'a', n: 1 }]) {
    assert.equal((await go('/api/answer', JSON.stringify(b))).status, 400, JSON.stringify(b));
  }
  assert.equal(calls.length, 0);
  assert.equal((await go('/api/answer', good)).status, 200);
  assert.deepEqual(calls, [['a', id, 2, []]]);
  fail = new InputError('changed', 'something else now');
  const r = await go('/api/answer', good);
  assert.deepEqual([r.status, (await r.json()).code], [409, 'changed']);
  cfg.controls.readOnlySessions = ['a'];
  calls.length = 0;
  assert.equal((await go('/api/answer', good)).status, 423);
  assert.equal(calls.length, 0, 'read-only: refused before anything else');
  const photo = { 'content-type': 'image/jpeg' };
  assert.equal((await go('/api/photo?s=a', JPG, { ...photo, cookie: '' })).status, 401);
  assert.equal((await go('/api/photo?s=a', JPG, { ...photo, 'x-coord-dash': '' })).status, 403);
  assert.equal((await go('/api/photo?s=a', JPG, photo)).status, 404, 'only for a running session');
  assert.equal(fs.existsSync(path.join(dir, 'photos')), false);
  // the home screen icon needs no login: the phone fetches it without one
  for (const [p, type] of [['/manifest.webmanifest', 'application/manifest+json'], ['/icon-180.png', 'image/png'], ['/icon-512.png', 'image/png']]) {
    const i = await fetch(base + p);
    assert.deepEqual([i.status, i.headers.get('content-type')], [200, type]);
  }
  const m = JSON.parse(fs.readFileSync(new URL('../public/manifest.webmanifest', import.meta.url)));
  for (const i of m.icons) assert.ok(fs.existsSync(new URL(`../public${i.src}`, import.meta.url)), i.src);
});
