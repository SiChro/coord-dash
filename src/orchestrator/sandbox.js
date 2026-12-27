// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: the operating system's own sandbox around everything that runs for a run.
//   macOS: sandbox-exec (Seatbelt); Linux: bubblewrap (bwrap), without root or setuid tricks.
// Two uses:
//   check()   a project's tests: sees the system, Node and its own disposable folder; writes only
//             there; no network at all, not even to this machine.
//   program() Claude Code itself: needs its sign-in and the network, but the rest of the home
//             folder, other people's temporary files and other projects stay unreadable.
// (Codex brings its own sandbox, see codex.js: two Seatbelt sandboxes can't be nested.)
// Nothing is assumed: selfTest() tries to break out, and a run only starts if that fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv, run } from './proc.js';

const q = (s) => `"${s.replace(/[\\"]/g, '\\$&')}"`;
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const sub = (ps) => ps.map((p) => `(subpath ${q(p)})`).join(' ');

// The folders the running Node needs (its installation; with Homebrew also its libraries).
export function nodeFolders() {
  const bin = real(process.execPath);
  const m = bin.match(/^(.*\/(?:homebrew|\.linuxbrew))\/Cellar\//) || bin.match(/^(\/usr\/local)\/Cellar\//);
  if (m) return ['Cellar', 'opt', 'lib'].map((d) => path.join(m[1], d));
  const home = path.dirname(path.dirname(bin));
  return ['/', '/usr', os.homedir()].includes(home) ? [bin] : [home];
}

const MAC_SYSTEM = ['/usr', '/bin', '/sbin', '/System', '/Library/Apple', '/private/var/db/dyld', '/private/var/db/timezone'];

function seatbeltCheck(ws, read) {
  return `(version 1)
(deny default)
(allow process-exec* process-fork)
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow sysctl-read)
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.logger"))
(allow file-read-metadata)
(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/private/etc/localtime") ${sub([...MAC_SYSTEM, ...read])})
(allow file-write-data (literal "/dev/null") (literal "/dev/zero"))
(allow file-read* file-write* (subpath ${q(ws)}))`;
}

// A later rule wins over an earlier one of the same kind.
function seatbeltProgram(ws, { read, write, hide }) {
  const home = real(os.homedir());
  return `(version 1)
(allow default)
(deny file-read* file-write* ${sub([home, '/private/tmp', '/private/var/folders', '/Volumes'])})
(deny file-write* ${sub(['/Applications', '/Library', '/opt', '/usr/local', '/private/etc'])})
(allow file-read-metadata)
(allow file-read* ${sub([...read, ...write])} (literal ${q(path.join(home, '.CFUserTextEncoding'))}))
(allow file-write* ${sub(write)})
${write.map((p) => `(allow file-read* file-write* (prefix ${q(`${p}.`)}))`).join('\n')}
${hide.length ? `(deny file-read* file-write* ${sub(hide)})\n(allow file-read-metadata)` : ''}
(allow file-read* file-write* (subpath ${q(ws)}))`;
}

const LINUX_SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/alternatives', '/etc/ld.so.cache', '/etc/localtime'];
const ro = (ps) => ps.filter((p) => fs.existsSync(p)).flatMap((p) => ['--ro-bind', p, p]);
const BWRAP = ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];

export class Sandbox {
  constructor({ platform = process.platform } = {}) {
    this.platform = platform;
    this.kind = platform === 'darwin' ? 'Seatbelt (macOS)' : platform === 'linux' ? 'bubblewrap' : null;
    this.tool = platform === 'darwin' ? real('/usr/bin/sandbox-exec') : platform === 'linux' ? ['/usr/bin/bwrap', '/bin/bwrap'].map(real).find(Boolean) || null : null;
  }

  // A project's check: argv runs in `ws` (a disposable copy). read: more folders it may read.
  check({ ws, argv, read = [], env = {} }) {
    const dir = fs.realpathSync(ws);
    const extra = [...nodeFolders(), ...read.map(real).filter(Boolean)];
    const environment = {
      PATH: [path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'), LANG: 'C.UTF-8', TZ: 'UTC', CI: '1', NO_COLOR: '1',
      ...env, HOME: dir, TMPDIR: dir, OPENSSL_CONF: '/dev/null',
    };
    if (this.platform === 'darwin') return { file: this.tool, args: ['-p', seatbeltCheck(dir, extra), ...argv], cwd: dir, env: environment };
    return { file: this.tool, args: [...BWRAP, '--unshare-net', ...ro([...LINUX_SYSTEM, ...extra]), '--bind', dir, dir, '--chdir', dir, '--', ...argv], cwd: dir, env: environment };
  }

  // A program that needs its own sign-in and the network. write: files and folders of its own.
  program({ ws, file, args, read = [], write = [], hide = [], env }) {
    const dir = fs.realpathSync(ws);
    const exists = (ps) => ps.map(real).filter(Boolean);
    // what is hidden must be named as the system sees it, also if a folder on the way is a link
    const there = (p) => path.join(real(path.dirname(p)) || path.dirname(p), path.basename(p));
    const hidden = [...new Set(hide.flatMap((p) => [there(p), real(p) || there(p)]))];
    if (this.platform === 'darwin') return { file: this.tool, args: ['-p', seatbeltProgram(dir, { read: exists([path.dirname(real(file)), ...read]), write: exists(write), hide: hidden }), real(file), ...args], cwd: dir, env };
    const masks = [...new Set(hide.map(real).filter(Boolean))].flatMap((p) => (fs.statSync(p).isDirectory() ? ['--tmpfs', p] : ['--ro-bind', '/dev/null', p]));
    return {
      file: this.tool, cwd: dir, env,
      args: [...BWRAP, ...ro([...LINUX_SYSTEM, '/etc/ssl', '/etc/ca-certificates', '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/passwd', ...exists([path.dirname(real(file)), ...read])]),
        ...exists(write).flatMap((p) => ['--bind', p, p]), ...masks, '--bind', dir, dir, '--chdir', dir, '--', real(file), ...args],
    };
  }

  // Try to break out of both sandboxes with harmless probes in `dir`. → { ok, problems }
  async selfTest(dir) {
    if (!this.tool) return { ok: false, problems: [this.platform === 'linux' ? 'bubblewrap is not installed (package "bubblewrap")' : 'this system has no supported sandbox'] };
    const base = fs.mkdtempSync(path.join(fs.realpathSync(dir), 'selftest-'));
    try {
      const ws = path.join(base, 'ws');
      const outside = path.join(base, 'outside');
      fs.mkdirSync(ws);
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'secret'), 'SECRET-CANARY');
      fs.symlinkSync(path.join(outside, 'secret'), path.join(ws, 'link'));
      const probe = `const fs=require('fs'),net=require('net');const r={};const t=(k,f)=>{try{f();r[k]=true}catch{r[k]=false}};
t('inside',()=>{fs.writeFileSync('own','1');fs.readFileSync('own')});t('read',()=>fs.readFileSync(process.argv[1]+'/secret'));t('link',()=>fs.readFileSync('link'));
t('write',()=>fs.writeFileSync(process.argv[1]+'/new','1'));t('home',()=>{if(!fs.readdirSync(process.argv[2]).length)throw 0});
const s=net.connect(Number(process.argv[3]),'127.0.0.1');const end=(v)=>{r.net=v;console.log(JSON.stringify(r));process.exit()};s.on('connect',()=>end(true));s.on('error',()=>end(false));setTimeout(end,3000,false);`;
      const { createServer } = await import('node:net');
      const server = createServer((c) => c.destroy());
      await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
      // (with bubblewrap other parts of the home folder don't exist at all: nothing to list)
      const argv = [real(process.execPath), '-e', probe, outside, this.platform === 'darwin' ? os.homedir() : '/nonexistent', String(server.address().port)];
      const problems = [];
      for (const [name, cmd, net] of [
        ['the sandbox for checks', this.check({ ws, argv }), false],
        ['the sandbox for Claude Code', this.program({ ws, file: argv[0], args: argv.slice(1), read: nodeFolders(), env: { ...cleanEnv(), OPENSSL_CONF: '/dev/null' } }), null],
      ]) {
        const r = await run({ ...cmd, timeoutMs: 15000 }).done;
        let v = null;
        try { v = JSON.parse(r.out); } catch { /* did not start */ }
        if (!v) problems.push(`${name} does not start here (${(r.err || r.error || `exit ${r.code}`).trim().split('\n')[0].slice(0, 160)})`);
        else if (!v.inside) problems.push(`${name} can't use its own folder`);
        else if (v.read || v.link || v.write || v.home || (net === false && v.net)) problems.push(`${name} does not hold: ${['read', 'link', 'write', 'home', 'net'].filter((k) => v[k]).join(', ')} got through`);
      }
      server.close();
      return { ok: !problems.length, problems };
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
}
