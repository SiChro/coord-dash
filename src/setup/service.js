// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Starts coord-dash (and llama.cpp's server, and the first tmux session) with the computer: systemd user
// services on Linux, launchd agents on macOS. From the files in services/, always as your own user.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const unit = (s) => s.replace(/%/g, '%%');
// a word in ExecStart="…": $ and % have a meaning there
const word = (s) => unit(s).replace(/[\\"]/g, '\\$&').replace(/\$/g, '$$$$');
const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The text of a service. values: { NODE, DIR, PATH, HOME }; args: a whole command line, for @ARGS@
export function render(text, values, { mac = false, args = [], env = {} } = {}) {
  for (const v of [...Object.values(values), ...args, ...Object.values(env)]) if (/[\x00-\x1f]/.test(v)) throw new Error('A path contains a character that can’t be used here.');
  const more = Object.entries(env);
  let out = text;
  if (mac && more.length) out = out.replace('    <key>PATH</key>', `${more.map(([k, v]) => `    <key>${k}</key>\n    <string>${xml(v)}</string>`).join('\n')}\n    <key>PATH</key>`);
  if (!mac && more.length) out = out.replace('[Service]\n', `[Service]\n${more.map(([k, v]) => `Environment="${k}=${word(v).replace(/\$\$/g, '$')}"`).join('\n')}\n`);
  return out.split('\n').map((line) => {
    if (/^\s*(#|<!--)/.test(line)) return line;
    return line.replace(/@(NODE|DIR|PATH|HOME|ARGS)@/g, (all, k) => {
      if (k === 'ARGS') return args.map((a) => (mac ? `    <string>${xml(a)}</string>` : `"${word(a)}"`)).join(mac ? '\n' : ' ');
      if (values[k] === undefined) return all;
      if (mac) return xml(values[k]);
      return line.startsWith('ExecStart=') ? word(values[k]) : line.startsWith('WorkingDirectory=') ? unit(values[k]) : unit(values[k]).replace(/[\\"]/g, '\\$&');
    });
  }).join('\n');
}

export class Services {
  // dir: the folder of coord-dash
  constructor(sys, dir) {
    Object.assign(this, { sys, dir, mac: sys.platform === 'darwin' });
    this.folder = this.mac ? path.join(sys.home, 'Library', 'LaunchAgents') : path.join(sys.env.XDG_CONFIG_HOME || path.join(sys.home, '.config'), 'systemd', 'user');
  }

  // Developments run Claude Code, Codex and tests as a part of coord-dash's service, whose own limits are
  // small: a file next to it allows more. One that is there already stays. (macOS: no such limits.)
  room(memory = os.totalmem()) {
    const file = path.join(this.folder, 'coord-dash.service.d', 'orchestrator.conf');
    if (this.mac || fs.existsSync(file)) return null;
    const gb = Math.max(1, Math.min(8, Math.floor(memory / 2 ** 30 / 2)));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `# Written by coord-dash's setup: room for developments (docs/orchestrator.md)\n[Service]\nMemoryMax=${gb}G\nCPUQuota=${Math.max(100, Math.min(400, os.cpus().length * 50))}%\n# if a worker runs out of memory, only the worker ends, not the dashboard\nOOMPolicy=continue\n`);
    return file;
  }

  // Can services be installed here? → '' or why not
  async problem() {
    if (this.mac) return this.sys.uid === 0 ? 'the setup runs as root; run it as your own user' : '';
    if (this.sys.uid === 0) return 'the setup runs as root; run it as your own user';
    return await this.sys.systemd() ? '' : 'systemd is not running for your user here (often so in containers, in WSL, or after “su”)';
  }

  file(name) { return path.join(this.folder, this.mac ? `${name}.plist` : `${name}.service`); }
  exists(name) { return fs.existsSync(this.file(name)); }

  text(name, { args = [], env = {} } = {}) {
    const { sys } = this;
    const source = fs.readFileSync(path.join(this.dir, 'services', path.basename(this.file(name))), 'utf8');
    return render(source, { NODE: sys.node(), DIR: this.dir, PATH: sys.path(), HOME: sys.home }, { mac: this.mac, args, env });
  }

  // Writes it (a copy of a different one is kept) and starts it → '' or what went wrong
  async install(name, opts = {}) {
    const text = this.text(name, opts);
    const file = this.file(name);
    fs.mkdirSync(this.folder, { recursive: true });
    if (this.mac) fs.mkdirSync(path.join(this.sys.home, 'Library', 'Logs'), { recursive: true });
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (old !== null && old !== text) fs.copyFileSync(file, `${file}.before-setup`);
    if (old !== text) fs.writeFileSync(file, text, { mode: 0o644 });
    return this.start(name, { changed: old !== text });
  }

  async start(name, { changed = false } = {}) {
    const { sys } = this;
    if (this.mac) {
      const domain = await this.domain();
      if (name === 'coord-dash-sessions' && await this.running(name) !== null) return (await sys.run('launchctl', ['kickstart', `${domain}/${name}`])).code === 0 ? '' : 'launchd did not start it';
      if (changed && await this.running(name) !== null) { await sys.run('launchctl', ['bootout', `${domain}/${name}`]); await new Promise((ok) => { setTimeout(ok, 1500); }); }
      const r = await this.running(name) === null ? await sys.run('launchctl', ['bootstrap', domain, this.file(name)]) : await sys.run('launchctl', ['kickstart', '-k', `${domain}/${name}`]);
      return r.code === 0 ? '' : (r.err || r.out).trim().slice(0, 300) || 'launchd did not accept it';
    }
    await sys.run('systemctl', ['--user', 'daemon-reload']);
    const on = await sys.run('systemctl', ['--user', 'enable', `${name}.service`]);
    // the sessions are only ever started, never restarted
    const r = on.code === 0 ? await sys.run('systemctl', ['--user', name === 'coord-dash-sessions' ? 'start' : 'restart', `${name}.service`], { timeout: 60000 }) : on;
    return r.code === 0 ? '' : (r.err || r.out).trim().slice(0, 300) || 'systemd did not accept it';
  }

  async domain() { const gui = `gui/${this.sys.uid}`; return (await this.sys.run('launchctl', ['print', gui])).code === 0 ? gui : `user/${this.sys.uid}`; }

  // → true, false (installed, but not running), null (not installed)
  async running(name) {
    if (this.mac) {
      const r = await this.sys.run('launchctl', ['print', `${await this.domain()}/${name}`]);
      return r.code !== 0 ? null : /^\s*state = running/m.test(r.out);
    }
    if (!this.exists(name)) return null;
    return (await this.sys.run('systemctl', ['--user', 'is-active', `${name}.service`])).out.trim() === 'active';
  }

  // The last lines it wrote, to show when it doesn't start
  async log(name, lines = 8) {
    if (this.mac) return (await this.sys.run('tail', ['-n', String(lines), path.join(this.sys.home, 'Library', 'Logs', `${name}.log`)])).out.trim();
    return (await this.sys.run('journalctl', ['--user', '-u', name, '-n', String(lines), '--no-pager', '-o', 'cat'])).out.trim();
  }

  // Linux: may services run while nobody is logged in? Without it they stop when you log out.
  async linger(set = false) {
    if (this.mac) return true;
    const user = this.sys.env.USER || this.sys.env.LOGNAME || (await this.sys.run('id', ['-un'])).out.trim();
    const on = async () => (await this.sys.run('loginctl', ['show-user', user, '--property=Linger'])).out.includes('=yes');
    if (await on()) return true;
    if (set) await this.sys.run('loginctl', ['--no-ask-password', 'enable-linger', user]);
    return on();
  }
}
