// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The guided setup: one topic after the other. Every step looks at what is there first, asks before
// it installs anything, saves what it did at once, and can be done again later.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { askUrl, isAllowedHost, normalizeConfig } from '../config.js';
import { hardware } from '../hardware.js';
import { Llm } from '../llm.js';
import { LocalModels } from '../localmodels.js';
import * as engine from './engine.js';
import { look, PROGRAMS, startedBefore } from './programs.js';
import { atLeast, shown } from './system.js';

const gb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
export const MIN_NODE = '22.13';

export function readConfig(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(`${file} can’t be read (${e.code}).`); }
  let raw;
  try { raw = JSON.parse(text); } catch (e) { throw new Error(`${file} is not valid JSON (${e.message}). Repair it, or move it away to begin again. Nothing was changed.`); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file} must contain { … }. Nothing was changed.`);
  return raw;
}
export function saveConfig(file, cfg) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file; // it may be a link into somebody's dotfiles
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, target);
}

export class Setup {
  constructor({ ui, sys, services, detect = hardware, local = null }) {
    Object.assign(this, { ui, sys, services, detect, _local: local });
    this.raw = readConfig(sys.config);
    this.first = !this.raw.passwordHash;
    this.changed = false;
  }

  set(more) { this.raw = { ...this.raw, ...more }; saveConfig(this.sys.config, this.raw); this.changed = true; }
  home(p) { return p.startsWith(`${this.sys.home}/`) ? `~/${p.slice(this.sys.home.length + 1)}` : p; }
  get url() { const h = this.raw.host || '127.0.0.1'; return `http://${['127.0.0.1', '::1'].includes(h) ? 'localhost' : h}:${this.raw.port || 7681}`; }

  // Offers to run a command that installs something → did it work?
  async offer(what, words, { def = true } = {}) {
    this.ui.info(`${what} The command is:`);
    this.ui.command(shown(words));
    if (words[0] === 'sudo') this.ui.info('It asks for your password on this computer, not for the one of coord-dash.');
    if (!await this.ui.yes('Run it now?', def)) return false;
    this.ui.say('');
    const code = await this.sys.live(words[0], words.slice(1));
    this.ui.say('');
    if (code !== 0) this.ui.bad(`The command ended with an error${code === null ? '' : ` (${code})`}.`);
    return code === 0;
  }

  // --- 1: this computer ---------------------------------------------------------------------
  async computer() {
    const { ui, sys } = this;
    ui.head('This computer');
    if (!atLeast(process.versions.node, MIN_NODE)) { ui.bad(`Node.js ${process.versions.node} is too old: ${MIN_NODE} or newer is needed.`); return false; }
    ui.good(`Node.js ${process.versions.node}`);
    for (const [name, why, need] of [['tmux', 'It keeps your agents running when no window is open.', true], ['git', 'Projects and their history need it.', false]]) {
      const version = async () => { const f = sys.find(name); return f ? /\d+\.\d+/.exec((await sys.run(f, [name === 'git' ? '--version' : '-V'])).out)?.[0] || '?' : null; };
      let v = await version();
      if (!v) {
        const words = sys.install(name);
        ui.note(`${name} is missing. ${why}`);
        if (words) await this.offer(`I can install it.`, words);
        else ui.info(sys.platform === 'darwin' ? 'Install Homebrew first (https://brew.sh), then run this setup again.' : `Install the package “${name}” with your system’s package manager, then run this setup again.`);
        v = await version();
      }
      if (v) ui.good(`${name} ${v}`);
      else if (need) { ui.bad(`${name} is needed. Run “node setup.js” again when it is there.`); return false; }
      if (v && v !== '?' && name === 'tmux' && !atLeast(v, '3.0')) { ui.bad(`tmux ${v} is too old: 3.0 or newer is needed.`); return false; }
    }
    return true;
  }

  // --- 2: password --------------------------------------------------------------------------
  async password() {
    const { ui } = this;
    ui.head('A password for the dashboard');
    ui.info('Whoever has it can write to your agents. At least 12 characters; nothing appears while you type.');
    for (;;) {
      const a = await ui.hidden('Password');
      if (a.length < 12) { ui.info(`That is too short (${a.length} of 12 characters).`); continue; }
      if (await ui.hidden('The same again') !== a) { ui.info('They are not the same. Once more, please.'); continue; }
      const salt = crypto.randomBytes(16);
      this.set({ passwordHash: `scrypt$${salt.toString('base64')}$${crypto.scryptSync(a, salt, 32).toString('base64')}`, ...(this.raw.cookieSecret ? {} : { cookieSecret: crypto.randomBytes(32).toString('base64url') }) });
      break;
    }
    if (this.first) {
      const port = await this.sys.freePort(this.raw.port || 7681);
      this.set({ host: this.raw.host || '127.0.0.1', port, sessions: this.raw.sessions || await this.sessionsNow(), timeZone: this.raw.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone });
    }
    ui.good(`Saved in ${this.home(this.sys.config)} (only its check value, not the password)`);
  }

  async sessionsNow() {
    const f = this.sys.find('tmux');
    return f ? (await this.sys.run(f, [...(this.raw.tmuxSocket ? ['-S', this.raw.tmuxSocket] : []), 'list-sessions', '-F', '#{session_name}'])).out.split('\n').filter((s) => /^[A-Za-z0-9_-]{1,64}$/.test(s)) : [];
  }

  // --- 3: Claude and ChatGPT ----------------------------------------------------------------
  async programs() {
    const { ui } = this;
    ui.head('Claude and ChatGPT');
    ui.info('coord-dash works with the programs Claude Code and Codex, with your own accounts. One is enough;\nboth can work together. You sign in with the makers: coord-dash never sees your password or key.');
    this.ai = {};
    for (const id of ['claude', 'codex']) this.ai[id] = await this.program(id);
  }

  async program(id) {
    const { ui, sys } = this;
    const p = PROGRAMS[id];
    let now = await look(sys, id);
    if (!now.file) {
      if (!await ui.yes(`Do you want to use ${p.maker}? You need ${p.needs}.`)) { ui.info(`Skipped. Later: node setup.js`); return now; }
      for (const tool of ['curl', 'bash'].filter((t) => !sys.find(t))) {
        const w = sys.install(tool);
        if (!w || !await this.offer(`The installer needs ${tool}.`, w)) { ui.info(`Install ${p.title} yourself: ${p.help}`); return now; }
      }
      if (!await this.offer(`${p.title} is not here yet. Its maker’s own installer puts it into your home folder. It downloads a few\nhundred MB, and may show nothing for some minutes while it does.`, ['bash', '-c', `set -o pipefail; ${p.install}`])) { ui.info(`You can do it yourself: ${p.help}\nThen run “node setup.js” again.`); return now; }
      now = await look(sys, id);
      if (!now.file) { ui.bad(`${p.title} was not found after the installation. Open a new terminal and run “node setup.js” again.`); return now; }
    }
    ui.good(`${p.title} ${now.version || ''} (${this.home(now.file)})`);
    if (now.signedIn === false) {
      if (await ui.yes(`Sign in to ${p.maker} now?`)) {
        if (sys.remote) ui.info(id === 'codex' ? 'You get an address and a code. Open the address on any device and type the code there.\n(If ChatGPT says it is switched off: Settings → Security → device code sign-in.)' : 'You get an address. Open it on any device, sign in, and paste the code you get here.');
        ui.say('');
        await sys.live(now.file, p.login(sys.remote));
        ui.say('');
        now = await look(sys, id);
      }
      if (now.signedIn) ui.good(`Signed in to ${p.maker}`);
      else ui.note(`Not signed in yet. Later: node setup.js   or: ${/\s/.test(this.home(now.file)) ? shown([now.file]) : this.home(now.file)} ${p.login(sys.remote).join(' ')}`);
    } else if (now.signedIn) ui.good(`Signed in to ${p.maker}`);
    else ui.info(`Whether it is signed in can’t be seen here. Start “${id}” once to check.`);
    return now;
  }

  // The questions of Claude Code's very first start, answered here once instead of in the first chat.
  // “/exit” makes it end by itself afterwards; nothing is sent to a model.
  async firstStart() {
    const { ui, sys } = this;
    const c = this.ai?.claude;
    const base = path.resolve((this.raw.environments?.base || '~/projects').replace(/^~(?=\/|$)/, sys.home));
    if (!c?.file || c.signedIn === false || startedBefore(sys) || !fs.existsSync(base)) return;
    ui.info('\nClaude Code asks a few questions the first time it starts: colours, safety notes, and whether you trust your\nfolder for projects (arrow keys, Enter). Your first chat would wait for them. It comes back here by itself.');
    if (await ui.yes('Answer them now?')) { await sys.live(c.file, ['/exit'], { cwd: base }); ui.say(''); }
    if (startedBefore(sys)) ui.good('Claude Code is ready for chats');
    else ui.note(`Not done yet. Before your first chat, start it once in a terminal: ${this.home(c.file)}`);
  }

  // --- 4: models on this computer -----------------------------------------------------------
  async models() {
    const { ui, sys } = this;
    ui.head('Models on this computer (optional)');
    ui.info('Private chats, summaries and simple tasks can use a model that runs here: free, and nothing leaves this computer.');
    const [llama, ollama, hw] = await Promise.all([engine.findLlama(sys), engine.findOllama(sys), this.detect()]);
    const memory = hw.gpus?.length ? `${hw.gpus.map((g) => `${g.name} (${gb(g.total)})`).join(', ')}, ${gb(hw.ram.total)} of memory` : `${gb(hw.ram.total)} of memory${hw.unified ? ', shared with the graphics' : ', no graphics card found'}`;
    ui.good(`${hw.cpu.name && hw.cpu.name !== 'unknown' ? `${hw.cpu.name}, ` : ''}${memory}`);
    const own = this.raw.ask?.llamaCpp;
    const mine = own && llama.find((x) => x.url === own);
    if (own) ui[mine ? 'good' : 'note'](mine ? `llama.cpp is set up and answers at ${own}` : `llama.cpp is set up at ${own}, but does not answer now`);
    const options = [];
    if (own) options.push(['keep', 'Keep it as it is']);
    for (const x of llama.filter((y) => y.url !== own)) options.push([x, `Use the llama.cpp server that runs here already (${x.url})`]);
    if (ollama) options.push(['ollama', `Use Ollama, which runs here already (${ollama.models} model${ollama.models === 1 ? '' : 's'})`]);
    options.push(['install', own ? 'Update or repair: install llama.cpp’s newest version' : 'Install llama.cpp here (recommended: fast, and the setup assistant can fit models to this computer)']);
    options.push(['none', own ? 'Switch models on this computer off' : 'Not now']);
    const small = !own && !llama.length && !ollama && (hw.ram?.total || 0) < 7e9 && !hw.gpus?.length;
    if (small) ui.note('This computer has little memory: only very small models would run, slowly.');
    const a = await ui.choose('Which one?', options, small ? 'none' : options[0][0]);
    if (a === 'keep') return;
    if (a === 'none') { if (own) this.set({ ask: { ...this.raw.ask, llamaCpp: '' } }); ui.info('Later: node setup.js'); return; }
    if (a === 'ollama') {
      this.set({ ask: { ...this.raw.ask, ollama: ollama.url } });
      ui.good('Ollama is connected.');
      if (!ollama.models) ui.info('It has no model yet. For example: ollama pull qwen3.5:4b');
      return;
    }
    if (typeof a === 'object') return this.useLlama(a);
    await this.installLlama(hw);
  }

  async useLlama(x) {
    const { ui } = this;
    let keyFile = null;
    if (x.key) {
      ui.info('This server asks for a key. coord-dash reads it from the file the server was started with (--api-key-file).');
      for (;;) {
        const f = await ui.ask('Path of that file (empty: leave it out)', x.keyFile?.startsWith('/') ? x.keyFile : '');
        if (!f) break;
        const full = f.replace(/^~(?=\/)/, this.sys.home);
        if (path.isAbsolute(full) && fs.existsSync(full)) { keyFile = full; break; }
        ui.info('There is no such file. Write the whole path, from / or ~/.');
      }
      if (!keyFile) { ui.note('Not connected: without the key it can’t be used.'); return; }
    }
    const url = askUrl(x.url);
    this.set({ ask: { ...this.raw.ask, llamaCpp: url, llamaCppKeyFile: keyFile || '' } });
    try { const { models } = await this.local().llm.models(); ui.good(`Connected: ${models.filter((m) => m.engine === 'llama.cpp').length} model(s)`); } catch (e) { ui.note(e.message); }
  }

  local() {
    if (this._local) return this._local;
    const cfg = normalizeConfig(this.raw);
    return new LocalModels(cfg, { llm: new Llm(cfg) });
  }

  async installLlama(hw) {
    const { ui, sys, services } = this;
    const g = await engine.graphics(sys, hw.gpus);
    if (sys.platform === 'linux' && g.gpu && !g.nvidia && !g.vulkan) {
      const words = sys.install('vulkan');
      ui.note('To use this graphics card, the Vulkan libraries are needed.');
      if (words && await this.offer('I can install them.', words)) g.vulkan = (await engine.graphics(sys, hw.gpus)).vulkan;
    }
    let server = null;
    try {
      const rel = await engine.release(sys);
      const builds = engine.choices([...rel.files.keys()], sys, g);
      if (!builds.length) {
        const words = sys.platform === 'darwin' ? sys.install('llama.cpp') : null;
        ui.info(`llama.cpp has no ready-made program for this computer (${sys.platform}, ${sys.arch}).`);
        if (words && await this.offer('Homebrew can install it.', words)) server = sys.find('llama-server');
        if (!server) { ui.info('Build it yourself: https://github.com/ggml-org/llama.cpp/blob/master/docs/build.md\nStart it, then run “node setup.js” again.'); return; }
      }
      for (const b of builds) {
        const bytes = b.names.reduce((n, x) => n + rel.files.get(x).bytes, 0);
        ui.info(`llama.cpp ${rel.tag} for: ${b.kind}. Download: ${gb(bytes)} from github.com/ggml-org/llama.cpp, into ${this.home(path.join(sys.data, 'llama.cpp'))}`);
        if (!await ui.yes('Download and install it?')) return;
        try {
          const done = await engine.installBuild(sys, rel, b, {
            progress: (n, all) => ui.progress(`${Math.floor((n / all) * 100)} % of ${gb(all)}`),
            library: async (lib) => {
              const words = sys.library(lib);
              if (!words) return false;
              ui.progressEnd();
              return this.offer(`It is downloaded. To run, it also needs ${lib}, a small part of the system that is missing here.`, words);
            },
          });
          ui.progressEnd();
          ui.good(`llama.cpp ${done.version || rel.tag} runs here (${b.kind})`);
          server = done.server;
          break;
        } catch (e) {
          ui.progressEnd();
          ui.bad(e.message);
          if (!e.build || b === builds.at(-1)) return;
          ui.info('There is another build that needs less of the graphics card.');
        }
      }
    } catch (e) { ui.progressEnd(); ui.bad(e.message); return; }
    if (!server) return;
    const files = engine.serverFiles(sys);
    const dir = this.raw.models?.dir || '~/models';
    fs.mkdirSync(dir.replace(/^~(?=\/)/, sys.home), { recursive: true });
    const again = this.raw.models?.server === server && this.raw.ask?.llamaCpp;
    const port = again ? Number(new URL(this.raw.ask.llamaCpp).port) : await sys.freePort(9931);
    let args;
    try { args = await engine.serverArgs(sys, server, { port, ...files }); } catch (e) { ui.bad(e.message); return; }
    this.set({ ask: { ...this.raw.ask, llamaCpp: `http://127.0.0.1:${port}`, llamaCppKeyFile: files.keyFile }, models: { ...this.raw.models, dir, server, presets: files.presets } });
    const why = await services.problem();
    const failed = why || await services.install('coord-dash-llama', { args });
    const up = !failed && await this.answers(`http://127.0.0.1:${port}/health`, 20);
    if (up) ui.good(`Its server runs at http://127.0.0.1:${port}, only for this computer, and starts by itself`);
    else {
      ui.note(why ? `It can’t start by itself: ${why}. Start it in a terminal (or tmux) of its own:` : `Its service did not start${failed ? `: ${failed}` : ''}. Try it in a terminal to see why:`);
      ui.command(shown(args));
    }
    await this.firstModel(up);
  }

  async firstModel(up) {
    const { ui } = this;
    const local = this.local();
    if ((await local.files()).some((f) => f.kind === 'model')) { ui.info('There are model files already. The setup assistant (in the menu of the dashboard) can offer them in chats.'); return; }
    ui.info('Now a first model. Looking what fits this computer…');
    const { found, problem } = await engine.starters(local);
    if (!found.length) { ui.note(problem ? `The list of models can’t be read now: ${problem}` : 'None of the usual models fits here well.'); ui.info('The setup assistant in the dashboard can search for others.'); return; }
    const how = { gpu: 'fast', 'gpu+ram': 'uses graphics and normal memory', ram: 'on the processor, slower' };
    const pick = await ui.choose('Which model?', [...found.map((x) => [x, `${x.title}: ${x.about}. ${gb(x.file.bytes)}, ${how[x.how]}`]), [null, 'None now']]);
    if (!pick) return;
    let hub;
    try {
      const plan = await local.plan({ repo: pick.repo, files: [pick.file.id] });
      hub = await local.hub();
      ui.info(`From huggingface.co/${pick.repo}${plan.license ? ` (licence: ${plan.license})` : ''}, into ${this.home(plan.dir)}. If you stop, it goes on when coord-dash runs.`);
      const id = await plan.begin();
      let last = { done: 0, at: Date.now() };
      for (;;) {
        await new Promise((ok) => { setTimeout(ok, 1000); });
        const j = hub.list().find((x) => x.id === id);
        if (!j || j.state === 'failed') throw new Error(j?.error || 'The download was stopped.');
        const speed = (j.done - last.done) / ((Date.now() - last.at) / 1000);
        last = { done: j.done, at: Date.now() };
        ui.progress(j.state === 'checking' ? 'Checking the file…' : `${Math.floor((j.done / j.bytes) * 100)} % of ${gb(j.bytes)}${speed > 1e5 ? `, ${(speed / 1e6).toFixed(0)} MB/s, about ${Math.max(1, Math.round((j.bytes - j.done) / speed / 60))} min` : ''}`);
        if (j.state === 'done') break;
      }
      ui.progressEnd();
      const base = path.basename(plan.groups[0].files[0].path);
      const file = (await local.files()).find((f) => f.kind === 'model' && path.basename(f.file) === base);
      if (!file) throw new Error('The model was downloaded, but its file was not found.');
      const tuner = await local.tuner();
      if (!up) tuner.router = null; // it reads the list when it starts
      await tuner.preset({ name: pick.name, file: file.file, args: { 'ctx-size': 32768 } });
      const key = `llama.cpp:${pick.name}`;
      if (!this.raw.ask?.model) this.set({ ask: { ...this.raw.ask, model: key } });
      ui.good(`${pick.title} is ready for chats`);
    } catch (e) { ui.progressEnd(); ui.bad(e.message); ui.info('The setup assistant in the dashboard can try again.'); } finally { hub?.close(); }
  }

  // --- 5: projects --------------------------------------------------------------------------
  async projects() {
    const { ui, sys } = this;
    ui.head('Projects');
    ui.info('New projects made in the dashboard get their own folder. Existing ones stay where they are.');
    for (;;) {
      const a = await ui.ask('Folder for new projects', this.raw.environments?.base || '~/projects');
      const full = path.resolve(a.replace(/^~(?=\/|$)/, sys.home));
      if (!(a.startsWith('/') || a.startsWith('~/')) || full === sys.home || full === '/') { ui.info('Write a folder like ~/projects (not your whole home folder).'); continue; }
      try { fs.mkdirSync(full, { recursive: true }); fs.accessSync(full, fs.constants.W_OK); } catch (e) { ui.info(`That folder can’t be used (${e.code}).`); continue; }
      this.set({ environments: { ...this.raw.environments, base: a } });
      ui.good(this.home(full));
      break;
    }
    if (this.raw.orchestrator?.enabled === true) { ui.good('Developments are switched on'); return this.sandbox(); }
    ui.info('\nDevelopments: Claude and ChatGPT (or a model on this computer) plan a project, write it, test it and check\neach other, for hours if you like. They work in copies; you decide what is accepted.');
    if (!await ui.yes('Switch developments on?')) return;
    this.set({ orchestrator: { ...this.raw.orchestrator, enabled: true, projects: this.raw.orchestrator?.projects || {} } });
    ui.good('Switched on');
    await this.sandbox();
  }

  // Linux: the tests of a project run in bubblewrap. macOS has its own sandbox.
  async sandbox() {
    const { ui, sys } = this;
    if (sys.platform !== 'linux') return;
    const works = async () => { const f = sys.find('bwrap'); return f ? (await sys.run(f, ['--unshare-all', '--ro-bind', '/', '/', 'true'])).code === 0 : null; };
    let w = await works();
    if (w === null) {
      const words = sys.install('bwrap');
      ui.note('Developments need bubblewrap, which keeps the work of an AI in its own folder.');
      if (words) await this.offer('I can install it.', words);
      w = await works();
    }
    if (w) ui.good('bubblewrap works');
    else if (w === false) ui.note('bubblewrap is here, but the system does not let it work. See “bubblewrap” in docs/install.md: on Ubuntu it takes three commands.');
    else ui.note('Without bubblewrap, developments stay off until it is installed.');
  }

  // --- 6: start by itself -------------------------------------------------------------------
  async answers(url, seconds) {
    for (let i = 0; i < seconds * 2; i++) {
      if (await this.sys.get(url, { ms: 1000 })) return true;
      await new Promise((ok) => { setTimeout(ok, 500); });
    }
    return false;
  }

  async start() {
    const { ui, sys, services } = this;
    ui.head('Start');
    await this.firstSession();
    const why = await services.problem();
    if (why) {
      ui.note(`coord-dash can’t be started with this computer: ${why}.`);
      ui.info('Start it yourself, best in a tmux session of its own:');
      ui.command(`cd ${shown([services.dir])} && ${sys.find('node') ? 'node' : shown([sys.node()])} server.js`);
      return false;
    }
    const was = await services.running('coord-dash');
    const env = sys.env.COORD_DASH_CONFIG ? { COORD_DASH_CONFIG: path.resolve(sys.env.COORD_DASH_CONFIG) } : {};
    if (was !== null) {
      if (!await ui.yes(`Restart coord-dash now, so that it uses the new settings? Your agents keep running.`)) { this.changed = false; return was; }
    } else if (!await ui.yes('Start coord-dash now, and by itself when this computer starts?')) {
      ui.info('Start it yourself with:');
      ui.command(`cd ${shown([services.dir])} && ${sys.find('node') ? 'node' : shown([sys.node()])} server.js`);
      return false;
    }
    // A service somebody has changed by hand stays as it is
    const mine = was === null || fs.readFileSync(services.file('coord-dash'), 'utf8') === services.text('coord-dash', { env })
      || await ui.yes(`${this.home(services.file('coord-dash'))} differs from what this setup would write. Replace it? A copy is kept.`, false);
    if (this.raw.orchestrator?.enabled) services.room();
    const failed = mine ? await services.install('coord-dash', { env }) : await services.start('coord-dash');
    this.changed = false;
    if (failed || !await this.answers(`${this.url.replace('localhost', '127.0.0.1')}/login`, 15)) {
      ui.bad(`It did not start${failed ? `: ${failed}` : ''}.`);
      const log = await services.log('coord-dash');
      if (log) ui.info(`It said:\n${log}`);
      ui.info('Help: docs/install.md, or run: node setup.js --check');
      return false;
    }
    ui.good('coord-dash is running');
    if (!await services.linger(true)) {
      ui.note('It stops when you log out, until you allow it to go on (once):');
      ui.command(`sudo loginctl enable-linger ${sys.env.USER || '$USER'}`);
    }
    return true;
  }

  // coord-dash never starts tmux by itself, so that a restart can never take your agents with it.
  // Somebody new has nothing running yet: a first session, which also comes back with the computer.
  async firstSession() {
    const { ui, sys, services } = this;
    if ((await this.sessionsNow()).length) return;
    const list = path.join(sys.env.XDG_CONFIG_HOME || path.join(sys.home, '.config'), 'coord-dash', 'sessions');
    if (!fs.existsSync(list)) {
      fs.mkdirSync(path.dirname(list), { recursive: true, mode: 0o700 });
      fs.writeFileSync(list, `# tmux sessions that start with this computer: name | folder | command (see sessions.example)\nmain | ${this.raw.environments?.base || '~'} |\n`, { mode: 0o600 }); // what is in it is run
    }
    const always = !await services.problem() && !await services.install('coord-dash-sessions');
    if (!(await this.sessionsNow()).length) await sys.run('/bin/sh', [path.join(services.dir, 'scripts', 'start-sessions.sh'), list]);
    const now = await this.sessionsNow();
    if (!now.length) { ui.note('tmux did not start. Chats with agents need it: start it with “tmux new -d -s main”.'); return; }
    if (!this.raw.sessions?.length) this.set({ sessions: now, health: { ...this.raw.health, sessions: this.raw.health?.sessions || [] } });
    ui.good(`tmux is running (session “${now[0]}”)${always ? ', and starts with this computer' : ''}: your agents open next to it`);
  }

  // --- 7: other devices ---------------------------------------------------------------------
  async reach(running) {
    const { ui, sys } = this;
    const port = this.raw.port || 7681;
    ui.say(`\n${ui.paint('1;32', running ? 'Ready.' : 'Set up.')} Open it in a browser on this computer:`);
    ui.command(this.url);
    if (sys.env.SSH_CONNECTION) {
      ui.info('You are here over SSH. To open it on the computer you sit at, run this there and leave it open:');
      ui.command(`ssh -L ${port}:127.0.0.1:${port} ${sys.env.USER || 'you'}@${sys.env.SSH_CONNECTION.split(' ')[2] || 'this-computer'}`);
    }
    const ts = sys.find('tailscale');
    if (ts && (await sys.run(ts, ['status'])).code === 0) {
      const now = (await sys.run(ts, ['serve', 'status'])).out;
      if (now.includes(`127.0.0.1:${port}`)) ui.info(`Your own devices reach it through Tailscale: ${/https:\/\/\S+/.exec(now)?.[0] || ''}`);
      else { ui.info('For your phone and your other devices (only yours, through Tailscale):'); ui.command(`tailscale serve --bg ${port}`); if (/https?:\/\//.test(now)) ui.info('Tailscale already serves something else here. Choose another port for this: --https=8443'); }
    } else ui.info('For your phone: see “Reach it from your phone” in the README. Don’t open it to the internet.');
    ui.info('Check everything at any time: node setup.js --check      Change something: node setup.js');
  }

  // --- all of it ----------------------------------------------------------------------------
  async advanced() {
    const { ui } = this;
    ui.head('Address, port, who may open it');
    for (;;) {
      const host = await ui.ask('Listen address (127.0.0.1, or this computer’s 100.x address in Tailscale)', this.raw.host || '127.0.0.1');
      if (isAllowedHost(host)) { this.set({ host }); break; }
      ui.info('Only 127.0.0.1 or a Tailscale address: the dashboard must not be open to a whole network.');
    }
    for (;;) {
      const port = Number(await ui.ask('Port', String(this.raw.port || 7681)));
      if (Number.isInteger(port) && port >= 1024 && port < 65536) { this.set({ port }); break; }
      ui.info('A number from 1024 to 65535, please.');
    }
    const none = (s) => (s === '-' ? '' : s).split(',').map((x) => x.trim()).filter(Boolean);
    this.set({ allowedTailscaleLogins: none(await ui.ask('Only these Tailscale logins, with commas (- for all of your devices)', (this.raw.allowedTailscaleLogins || []).join(','))) });
    for (;;) {
      const timeZone = await ui.ask('Time zone, e.g. Europe/Berlin', this.raw.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone);
      try { new Intl.DateTimeFormat('en', { timeZone }); this.set({ timeZone }); break; } catch { ui.info('That name is not known. Use one like Europe/Berlin or America/New_York.'); }
    }
  }

  async run() {
    const { ui } = this;
    if (this.first) {
      ui.say(ui.paint('1', 'coord-dash: setup'));
      ui.say('Seven short steps. Enter takes the suggested answer. Nothing is installed without asking,\nand you can stop with Ctrl+C and go on later: node setup.js');
      if (!await this.computer()) return 1;
      await this.password();
      await this.programs();
      await this.models();
      await this.projects();
      await this.firstStart();
      await this.reach(await this.start());
      return 0;
    }
    ui.say(ui.paint('1', 'coord-dash is set up here. What do you want to change?'));
    for (;;) {
      ui.n = 0;
      const a = await ui.choose('Which one?', [
        ['done', 'Nothing more'], ['programs', 'Claude and ChatGPT: install, sign in'], ['models', 'Models on this computer'], ['projects', 'Folder for projects, developments'],
        ['password', 'Password'], ['advanced', 'Address, port, time zone, who may open it'], ['start', 'Start with this computer, restart'], ['all', 'Everything, from the beginning'],
      ]);
      if (a === 'done') break;
      if (a === 'all') { if (!await this.computer()) return 1; await this.programs(); await this.models(); await this.projects(); await this.firstStart(); await this.reach(await this.start()); break; }
      await this[a]();
      if (a === 'programs') await this.firstStart();
      if (a === 'start') await this.reach(await this.services.running('coord-dash'));
    }
    if (this.changed) { if (await this.services.running('coord-dash') !== null) await this.start(); else ui.info('The new settings count from the next start of coord-dash.'); }
    return 0;
  }
}
