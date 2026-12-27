// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// What the setup (setup.js) needs from this computer: find and run programs, which package manager
// there is, and whether there is a screen. Nothing here changes anything by itself.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { findProgram } from '../sessions.js';

// tool → its package, where the name differs
const PACKAGES = {
  bwrap: { default: 'bubblewrap' },
  // what llama.cpp's ready-made programs need, and a small system may not have
  'libgomp.so.1': { apt: 'libgomp1', dnf: 'libgomp', pacman: 'gcc-libs', zypper: 'libgomp1' },
  'libssl.so.3': { apt: 'libssl3', dnf: 'openssl-libs', pacman: 'openssl', zypper: 'libopenssl3' },
  'libcrypto.so.3': { apt: 'libssl3', dnf: 'openssl-libs', pacman: 'openssl', zypper: 'libopenssl3' },
  vulkan: { apt: 'libvulkan1 mesa-vulkan-drivers', dnf: 'vulkan-loader mesa-vulkan-drivers', pacman: 'vulkan-icd-loader vulkan-radeon', zypper: 'libvulkan1 libvulkan_radeon', apk: 'vulkan-loader mesa-vulkan-ati' },
};
const MANAGERS = [['apt', 'apt-get', 'apt-get install -y'], ['dnf', 'dnf', 'dnf install -y'], ['pacman', 'pacman', 'pacman -S --noconfirm --needed'], ['zypper', 'zypper', 'zypper install -y'], ['apk', 'apk', 'apk add']];

export class Sys {
  constructor({ env = process.env, home = os.homedir(), platform = process.platform, arch = process.arch, uid = process.getuid?.() ?? 0, fetch: f = globalThis.fetch } = {}) {
    Object.assign(this, { env, home, platform, arch, uid, fetch: f });
    this.config = env.COORD_DASH_CONFIG || path.join(home, '.config', 'coord-dash', 'config.json');
    this.data = path.join(home, '.local', 'share', 'coord-dash');
  }

  find(name) { return findProgram(name, { env: this.env, home: this.home }); }

  // → { code, out, err }; never an error: code is null when it could not run or took too long
  run(file, args = [], { timeout = 15000 } = {}) {
    return new Promise((ok) => {
      const child = execFile(file, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 8e6, env: this.env }, (e, out, err) => ok({ code: e ? (typeof e.code === 'number' ? e.code : null) : 0, out: String(out), err: String(err) }));
      child.stdin?.end();
    });
  }

  // In this terminal, so that it can ask and be answered → its exit code
  live(file, args = [], { cwd } = {}) {
    return new Promise((ok) => {
      const quiet = () => {}; // Ctrl+C is for the program, not for the setup
      process.on('SIGINT', quiet);
      const done = (code) => { process.off('SIGINT', quiet); ok(code); };
      const child = spawn(file, args, { stdio: 'inherit', env: this.env, cwd });
      child.on('error', () => done(null));
      child.on('exit', (code) => done(code));
    });
  }

  // The command that installs this library here ("libgomp.so.1"), or null if it is not one we know
  library(lib) { return this.platform === 'linux' && /\.so\./.test(lib) && Object.hasOwn(PACKAGES, lib) ? this.install(lib) : null; }

  // The command that installs a package here, as [words], or null
  install(tool) {
    const name = (m) => PACKAGES[tool]?.[m] || PACKAGES[tool]?.default || tool;
    if (this.platform === 'darwin') return this.find('brew') ? ['brew', 'install', ...name('brew').split(' ')] : null;
    const m = MANAGERS.find(([, bin]) => this.find(bin));
    if (!m || (this.uid !== 0 && !this.find('sudo'))) return null; // without rights, somebody else has to
    return [...(this.uid === 0 ? [] : ['sudo']), ...m[2].split(' '), ...name(m[0]).split(' ')];
  }

  // No screen of its own here (a server, or a terminal over SSH): a browser can't open by itself
  get remote() { return !!(this.env.SSH_CONNECTION || this.env.SSH_TTY) || (this.platform === 'linux' && !this.env.DISPLAY && !this.env.WAYLAND_DISPLAY); }

  // Alpine and other systems without glibc
  get musl() { try { return this.platform === 'linux' && fs.readdirSync('/lib').some((f) => f.startsWith('ld-musl')); } catch { return false; } }

  // Is systemd there for your own services?
  async systemd() { return this.platform === 'linux' && !!this.find('systemctl') && (await this.run('systemctl', ['--user', 'show-environment'])).code === 0; }

  // Where the services look for programs: their folders, then the usual ones
  path() {
    const dirs = ['node', 'tmux', 'claude', 'codex', 'git'].map((p) => this.find(p)).filter(Boolean).map((f) => path.dirname(f));
    return [...new Set([path.dirname(this.node()), ...dirs, path.join(this.home, '.local', 'bin'), ...(this.platform === 'darwin' ? ['/opt/homebrew/bin'] : []), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].filter((d) => !d.includes(':')).join(':');
  }

  // This Node.js by a path that survives an update: Homebrew's own folder has the version in its name
  node() {
    const real = fs.realpathSync(process.execPath);
    for (const f of [this.find('node'), path.join(this.data, 'node', 'bin', 'node'), '/opt/homebrew/opt/node/bin/node', process.execPath]) {
      try { if (f && fs.realpathSync(f) === real) return f; } catch { /* the next one */ }
    }
    return process.execPath;
  }

  // The first free port from this one on
  async freePort(from, host = '127.0.0.1') {
    for (let p = from; p < Math.min(from + 50, 65536); p++) {
      const free = await new Promise((ok) => { const s = net.createServer(); s.once('error', () => ok(false)); s.listen(p, host, () => s.close(() => ok(true))); });
      if (free) return p;
    }
    throw new Error(`No free port was found from ${from} on.`);
  }

  // GET → { status, headers, text } or null if nobody answers
  async get(url, { ms = 3000, headers = {} } = {}) {
    try { const r = await this.fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(ms) }); return { status: r.status, headers: r.headers, text: await r.text() }; } catch { return null; }
  }
}

// "sudo apt-get install -y tmux" for people to read and copy
export const shown = (words) => words.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`)).join(' ');
export const atLeast = (have, want) => { const a = String(have).match(/\d+/g)?.map(Number) || [0]; const b = want.split('.').map(Number); for (let i = 0; i < b.length; i++) if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; return true; };
