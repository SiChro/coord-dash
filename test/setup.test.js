// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The guided setup (setup.js, src/setup): with answers instead of a person, programs that only pretend,
// and releases of llama.cpp made here. Nothing is downloaded, and no service of this computer is touched.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { check } from '../src/setup/doctor.js';
import * as engine from '../src/setup/engine.js';
import { readConfig, Setup } from '../src/setup/flow.js';
import { render, Services } from '../src/setup/service.js';
import { atLeast, shown, Sys } from '../src/setup/system.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-setup-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
let n = 0;

const program = (file, script) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 }); };
// A computer of its own: home folder, programs in ~/bin
function computer(programs = {}, more = {}) {
  const home = path.join(TMP, `home ${++n}`);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const [name, script] of Object.entries({ tmux: 'case "$*" in *-V) echo "tmux 3.4";; *list-sessions*) cat "$HOME/sessions" 2>/dev/null;; *new-session*) echo main >> "$HOME/sessions";; *) exit 1;; esac', git: 'echo git version 2.43.0', ps: 'true', curl: 'true', ...programs })) if (script) program(path.join(bin, name), script);
  const sys = new Sys({ home, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, USER: 'me', DISPLAY: ':0', ...more.env }, platform: more.platform || 'linux', arch: more.arch || 'x64', uid: 1000, fetch: more.fetch || (async () => { throw new Error('offline'); }) });
  const find = sys.find.bind(sys);
  sys.find = (p) => { const f = path.join(bin, p); return fs.existsSync(f) ? f : ['sh', 'bash', 'tar'].includes(p) ? find(p) : null; }; // nothing of the real computer
  sys.live = async (file, args, opts) => { sys.lived = [...(sys.lived || []), shown([path.basename(file), ...args])]; return more.live ? more.live(file, args, { home, bin, opts }) : 0; };
  return sys;
}
// Answers by a part of the question; everything that is said is kept
function person(answers) {
  const left = answers.map(([q, a]) => ({ q, a }));
  const said = [];
  const next = (q) => { said.push(`? ${q}`); const x = left.shift(); assert.ok(x, `a question too many: ${q}`); assert.match(q, x.q); return x.a; };
  return {
    said, left, n: 0, paint: (_, s) => s, say: (s = '') => said.push(s), head: (s) => said.push(`# ${s}`), good: (s) => said.push(`ok ${s}`), note: (s) => said.push(`! ${s}`), bad: (s) => said.push(`x ${s}`),
    info: (s) => said.push(s), command: (s) => said.push(`$ ${s}`), progress() {}, progressEnd() {},
    ask: async (q, def) => { const a = next(q); return a === '' ? def : a; }, hidden: async (q) => next(q), yes: async (q) => next(q),
    choose: async (q, options) => { const a = next(q); said.push(...options.map(([, t]) => `- ${t}`)); const o = options.find(([, t]) => a.test(t)); assert.ok(o, `${a} is on offer: ${options.map((x) => x[1])}`); return o[0]; },
  };
}
const none = { problem: async () => 'no services in this test', running: async () => null, linger: async () => true, dir: ROOT };
const hw = { cpu: { name: 'A processor' }, ram: { total: 32e9, free: 28e9 }, gpus: [] };

const CLAUDE = 'case "$1" in --version) echo "2.1.0 (Claude Code)";; auth) if [ -e "$HOME/in" ]; then echo \'{"loggedIn":true}\'; else echo \'{"loggedIn":false}\'; exit 1; fi;; esac';

test('somebody new: password, Claude installed and signed in, first tmux session, everything saved', async () => {
  let from = null;
  const sys = computer({}, { live: (file, args, { home, bin, opts }) => { if (args.join(' ').includes('install.sh')) program(path.join(bin, 'claude'), CLAUDE); if (args[0] === 'auth') fs.writeFileSync(path.join(home, 'in'), ''); if (args[0] === '/exit') { from = opts.cwd; fs.writeFileSync(path.join(home, '.claude.json'), '{"hasCompletedOnboarding":true}'); } return 0; } });
  const ui = person([
    [/^Password/, 'short'], [/^Password/, 'long enough 1'], [/again/, 'different 123'], [/^Password/, 'long enough 1'], [/again/, 'long enough 1'],
    [/use Claude\?/, true], [/Run it now/, true], [/Sign in to Claude/, true], [/use ChatGPT\?/, false],
    [/Which one/, /Not now/], [/Folder for new projects/, ''], [/Switch developments on/, false], [/Answer them now/, true],
  ]);
  assert.equal(await new Setup({ ui, sys, services: none, detect: async () => hw }).run(), 0);
  assert.equal(ui.left.length, 0);
  const cfg = readConfig(sys.config);
  const [, salt, hash] = cfg.passwordHash.split('$');
  assert.equal(crypto.scryptSync('long enough 1', Buffer.from(salt, 'base64'), 32).toString('base64'), hash);
  assert.ok(cfg.cookieSecret.length >= 32);
  assert.deepEqual([cfg.host, cfg.sessions, cfg.environments.base, cfg.health.sessions], ['127.0.0.1', ['main'], '~/projects', []]);
  assert.equal(fs.statSync(sys.config).mode & 0o777, 0o600);
  assert.ok(fs.statSync(path.join(sys.home, 'projects')).isDirectory());
  assert.match(fs.readFileSync(path.join(sys.home, '.config/coord-dash/sessions'), 'utf8'), /^main \| ~\/projects \|$/m);
  assert.deepEqual(sys.lived, ["bash -c 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash'", 'claude auth login', 'claude /exit']);
  assert.equal(from, path.join(sys.home, 'projects'), 'the first questions of Claude Code, in the folder for projects');
  const text = ui.said.join('\n');
  assert.match(text, /ok Signed in to Claude/);
  assert.doesNotMatch(text, /long enough 1/, 'the password is never shown');
  assert.match(text, /can’t be started with this computer: no services in this test/);
});

test('again later: values stay, only what is chosen changes; a broken file is left alone', async () => {
  const sys = computer({ claude: CLAUDE });
  fs.mkdirSync(path.dirname(sys.config), { recursive: true });
  const before = { passwordHash: 'scrypt$a$b', cookieSecret: 'c'.repeat(40), port: 9000, files: { hardDeny: { names: ['x'], paths: [] } }, orchestrator: { enabled: false, projects: { a: { path: '/a' } } } };
  fs.writeFileSync(sys.config, JSON.stringify(before), { mode: 0o600 });
  const ui = person([[/Which one/, /Folder for projects/], [/Folder for new/, '~/work'], [/Switch developments on/, true], [/Which one/, /Nothing more/]]);
  assert.equal(await new Setup({ ui, sys, services: none, detect: async () => hw }).run(), 0);
  assert.deepEqual(readConfig(sys.config), { ...before, environments: { base: '~/work' }, orchestrator: { enabled: true, projects: { a: { path: '/a' } } } });
  assert.match(ui.said.join('\n'), /count from the next start/);
  fs.writeFileSync(sys.config, '{ "port": 9000, }');
  assert.throws(() => new Setup({ ui, sys, services: none }), /not valid JSON.*Nothing was changed/s);
  assert.equal(fs.readFileSync(sys.config, 'utf8'), '{ "port": 9000, }');
});

test('without a screen: codes instead of a browser; missing tools are offered with the right command', async () => {
  const sys = computer({ tmux: null, 'apt-get': 'true', sudo: 'true', codex: 'case "$1" in --version) echo "codex-cli 0.178.0";; login) [ -e "$HOME/in" ] || { echo "Not logged in" >&2; exit 1; };; esac' }, { env: { SSH_CONNECTION: '10.0.0.2 1 10.0.0.1 22' }, live: () => 0 });
  const ui = person([[/Run it now/, false]]);
  assert.equal(await new Setup({ ui, sys, services: none }).run(), 1);
  assert.match(ui.said.join('\n'), /\$ sudo apt-get install -y tmux\n/);
  assert.equal(fs.existsSync(sys.config), false);
  const s = new Setup({ ui: person([[/use Claude\?/, false], [/Sign in to ChatGPT/, true]]), sys, services: none });
  await s.programs();
  assert.deepEqual(sys.lived, ['codex login --device-auth']);
  assert.match(s.ui.said.join('\n'), /! Not signed in yet. Later: node setup.js {3}or: ~\/bin\/codex login --device-auth/);
});

// A release as on GitHub: the newest version only points to its build
function github({ damage = false, cpu = null } = {}) {
  const dir = path.join(TMP, `gh${++n}`);
  const pack = (name, files) => { const d = path.join(dir, name); for (const [f, t] of Object.entries(files)) program(path.join(d, f), t); execFileSync('tar', ['-czf', `${d}.tar.gz`, '-C', d, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } }); return fs.readFileSync(`${d}.tar.gz`); };
  const server = (devices, ok = true) => (ok ? `case "$1" in --version) echo "version: 1.2.0 (b9999)" >&2;; --list-devices) echo "${devices}";; --help) echo "--models-preset --sleep-idle-seconds --no-webui";; esac` : 'echo "libcudart.so.13: cannot open shared object file" >&2; exit 127');
  const files = {
    'llama-b9999-bin-ubuntu-x64.tar.gz': pack('cpu', { 'llama-b9999/llama-server': cpu || server('CPU') }),
    'llama-b9999-bin-ubuntu-cuda-13.5-x64.tar.gz': pack('cuda', { 'llama-b9999/llama-server': server('CUDA0: a card').replace('case', '[ -e "$(dirname "$0")/libcudart.so.13" ] || exit 127\ncase') }),
    'cudart-llama-b9999-bin-ubuntu-cuda-13.5-x64.tar.gz': pack('rt', { 'libcudart.so.13': 'x' }),
    'llama-b9999-bin-ubuntu-vulkan-x64.tar.gz': pack('vulkan', { 'llama-b9999/llama-server': server('', false) }),
  };
  const asked = [];
  const base = 'https://github.com/ggml-org/llama.cpp/releases/download';
  const json = (o) => new Response(JSON.stringify(o));
  const fetch = async (url) => {
    asked.push(url);
    if (url.endsWith('/releases/latest')) return json({ tag_name: 'v1.2.0', assets: [{ name: 'nightly-tag.txt', size: 5 }] });
    if (url === `${base}/v1.2.0/nightly-tag.txt`) return new Response('b9999\n');
    if (url.endsWith('/releases/tags/b9999')) return json({ tag_name: 'b9999', assets: [...Object.entries(files).map(([name, b]) => ({ name, size: b.length, digest: `sha256:${crypto.createHash('sha256').update(damage ? 'x' : b).digest('hex')}`, browser_download_url: `${base}/b9999/${name}` })), { name: 'no-checksum.tar.gz', size: 1, browser_download_url: `${base}/b9999/no-checksum.tar.gz` }] });
    const f = files[url.split('/').at(-1)];
    return f ? new Response(f) : new Response('', { status: 404 });
  };
  return { fetch, asked, files };
}

test('llama.cpp: the right build, checked, in the home folder; the next one if it does not run here', async () => {
  const gh = github();
  const sys = computer({}, { fetch: gh.fetch });
  const rel = await engine.release(sys);
  assert.equal(rel.tag, 'b9999');
  assert.equal(rel.files.has('no-checksum.tar.gz'), false);
  const names = [...rel.files.keys()];
  const kinds = (g, more = {}) => engine.choices(names, { platform: 'linux', arch: 'x64', ...more }, g).map((c) => c.kind);
  assert.deepEqual(kinds({ nvidia: [13, 6], gpu: true, vulkan: true }), ['NVIDIA graphics (CUDA 13.5)', 'graphics card (Vulkan)', 'processor only']);
  assert.deepEqual(kinds({ nvidia: [12, 8], gpu: true, vulkan: true }), ['graphics card (Vulkan)', 'processor only'], 'never newer than the driver');
  assert.deepEqual(kinds({}), ['processor only']);
  assert.deepEqual(kinds({}, { arch: 'riscv64' }), []);
  assert.deepEqual(kinds({}, { musl: true }), []);
  const [cuda, vulkan, cpu] = engine.choices(names, { platform: 'linux', arch: 'x64' }, { nvidia: [13, 5], gpu: true, vulkan: true });
  const a = await engine.installBuild(sys, rel, cuda);
  assert.equal(a.server, path.join(sys.data, 'llama.cpp', 'current', 'llama-server'));
  assert.equal(fs.existsSync(path.join(path.dirname(a.server), 'libcudart.so.13')), true, 'its libraries are next to it');
  await assert.rejects(engine.installBuild(sys, rel, vulkan), (e) => e.build === true && /cannot open shared object/.test(e.message));
  assert.equal((await sys.run(a.server, ['--version'])).code, 0, 'the one before still works');
  const b = await engine.installBuild(sys, rel, cpu);
  assert.equal(b.server, a.server);
  assert.match(b.version, /1\.2\.0/);
  const asked = gh.asked.length;
  await engine.installBuild(sys, rel, cpu);
  assert.equal(gh.asked.length, asked, 'what is there is not downloaded again');
  assert.deepEqual(fs.readdirSync(path.join(sys.data, 'llama.cpp')).filter((f) => f.startsWith('new-')), []);
  const bad = computer({}, { fetch: github({ damage: true }).fetch });
  await assert.rejects(async () => engine.installBuild(bad, await engine.release(bad), cpu), /damaged/);
  assert.deepEqual(fs.readdirSync(path.join(bad.data, 'llama.cpp')), []);
});

test('llama.cpp: a library the system lacks is offered, then it goes on without a second download', async () => {
  const script = '[ -e "$HOME/gomp" ] || { echo "llama-server: error while loading shared libraries: libgomp.so.1: cannot open shared object file: No such file or directory" >&2; exit 127; }\ncase "$1" in --version) echo "version: 1.2.0" >&2;; esac';
  const gh = github({ cpu: script });
  const sys = computer({ 'apt-get': 'true', sudo: 'true' }, { fetch: gh.fetch });
  const rel = await engine.release(sys);
  const [cpu] = engine.choices([...rel.files.keys()], { platform: 'linux', arch: 'x64' });
  assert.deepEqual(sys.library('libgomp.so.1'), ['sudo', 'apt-get', 'install', '-y', 'libgomp1']);
  for (const other of ['libevil.so.1', 'tmux', 'constructor', '__proto__']) assert.equal(sys.library(other), null);
  const lacking = [];
  await assert.rejects(engine.installBuild(sys, rel, cpu, { library: async (l) => { lacking.push(l); return true; } }), /libgomp\.so\.1/);
  assert.deepEqual(lacking, ['libgomp.so.1'], 'asked once, not forever');
  assert.deepEqual(fs.readdirSync(path.join(sys.data, 'llama.cpp')), []);
  const before = gh.asked.length;
  const done = await engine.installBuild(sys, rel, cpu, { library: async () => { fs.writeFileSync(path.join(sys.home, 'gomp'), ''); return true; } });
  assert.match(done.version, /1\.2\.0/);
  assert.equal(gh.asked.length, before + 1);
});

test('llama.cpp in the setup: server files, a key, its own port, and the address saved', async () => {
  const sys = computer({}, { fetch: github().fetch });
  fs.mkdirSync(path.dirname(sys.config), { recursive: true });
  fs.writeFileSync(sys.config, JSON.stringify({ passwordHash: 'scrypt$a$b', cookieSecret: 'c'.repeat(40) }), { mode: 0o600 });
  const ui = person([[/Which one/, /Install llama\.cpp/], [/Download and install/, true]]);
  const s = new Setup({ ui, sys, services: none, detect: async () => hw });
  s.firstModel = async (up) => { assert.equal(up, false); };
  await s.models();
  const cfg = readConfig(sys.config);
  const port = Number(new URL(cfg.ask.llamaCpp).port);
  assert.ok(port >= 9931);
  assert.equal(fs.statSync(cfg.ask.llamaCppKeyFile).mode & 0o777, 0o600);
  assert.equal(cfg.models.presets, path.join(sys.home, '.config/coord-dash/llama.cpp/models.ini'));
  const command = ui.said.find((x) => x.startsWith('$ ') && x.includes('llama-server'));
  assert.match(command, new RegExp(`--host 127\\.0\\.0\\.1 --port ${port} --models-preset .*--models-max 1 --api-key-file .*--no-webui --sleep-idle-seconds 1800`));
  assert.doesNotMatch(ui.said.join('\n'), new RegExp(fs.readFileSync(cfg.ask.llamaCppKeyFile, 'utf8').trim()), 'the key is never shown');
  const key = fs.readFileSync(cfg.ask.llamaCppKeyFile, 'utf8');
  engine.serverFiles(sys);
  assert.equal(fs.readFileSync(cfg.ask.llamaCppKeyFile, 'utf8'), key, 'a second time keeps the key');
});

test('a server that is there already is found, by what it answers', async () => {
  const server = http.createServer((req, res) => { res.setHeader('Server', 'llama.cpp'); if (req.url === '/health') return res.end('{}'); res.statusCode = 401; res.end('{}'); });
  const other = http.createServer((req, res) => res.end('hello'));
  const [a, b] = await Promise.all([server, other].map((s) => new Promise((ok) => { s.listen(0, '127.0.0.1', () => ok(s.address().port)); })));
  const sys = computer({ ps: `echo "/opt/x/llama-server --port ${a} --api-key-file /k --models-preset /m.ini"` }, { fetch: globalThis.fetch });
  assert.deepEqual(await engine.findLlama(sys, { ports: [b] }), [{ port: a, file: '/opt/x/llama-server', keyFile: '/k', presets: '/m.ini', url: `http://127.0.0.1:${a}`, key: true, models: null }]);
  for (const s of [server, other]) { s.closeAllConnections(); s.close(); }
});

test('services: paths with spaces and signs, both systems, no placeholder left, an old file is kept', async () => {
  const odd = { NODE: '/opt/my node/node', DIR: '/home/a b/100% $x "q"', PATH: '/a b:/usr/bin', HOME: '/Users/a & b' };
  for (const f of fs.readdirSync(path.join(ROOT, 'services'))) {
    const mac = f.endsWith('.plist');
    const t = render(fs.readFileSync(path.join(ROOT, 'services', f), 'utf8'), odd, { mac, args: ['/my x/llama-server', '--port', '9931'], env: f.startsWith('coord-dash.') ? { COORD_DASH_CONFIG: '/c d/config.json' } : {} });
    assert.doesNotMatch(t.split('\n').filter((l) => !/^\s*(#|<!--)/.test(l) && !l.includes('…')).join('\n'), /@[A-Z]+@/, f);
    if (mac) assert.doesNotMatch(t, /a & b/, f);
  }
  const unit = render(fs.readFileSync(path.join(ROOT, 'services', 'coord-dash.service'), 'utf8'), odd);
  assert.match(unit, /^ExecStart="\/opt\/my node\/node" "\/home\/a b\/100%% \$\$x \\"q\\"\/server\.js"$/m);
  assert.throws(() => render('x', { DIR: '/a\nExecStart=evil' }), /can’t be used/);
  const sys = computer({ systemctl: 'echo "$*" >> "$HOME/calls"', loginctl: 'echo Linger=yes' });
  const s = new Services(sys, ROOT);
  assert.equal(await s.problem(), '');
  assert.equal(await s.install('coord-dash'), '');
  fs.writeFileSync(s.file('coord-dash'), 'mine');
  await s.install('coord-dash');
  assert.equal(fs.readFileSync(`${s.file('coord-dash')}.before-setup`, 'utf8'), 'mine');
  await s.install('coord-dash-sessions');
  const calls = fs.readFileSync(path.join(sys.home, 'calls'), 'utf8');
  assert.match(calls, /restart coord-dash\.service/);
  assert.match(calls, /start coord-dash-sessions\.service/);
  assert.doesNotMatch(calls, /(restart|stop) coord-dash-sessions/, 'your agents are never restarted');
  assert.match(fs.readFileSync(s.room(16 * 2 ** 30), 'utf8'), /MemoryMax=8G/);
  assert.equal(s.room(), null, 'what is there stays');
  assert.equal(await s.linger(), true);
});

test('--check: says what is missing and how to repair it, without a secret', async () => {
  const sys = computer({ codex: 'case "$1" in --version) echo "codex-cli 0.178.0";; *) echo "Not logged in"; exit 1;; esac' });
  const of = (list, re) => list.find((x) => re.test(x.what));
  let list = await check({ sys, services: none });
  assert.equal(of(list, /not set up yet/).ok, false);
  assert.match(of(list, /tmux is not running/).fix, /tmux new -d -s main/);
  assert.deepEqual([of(list, /Codex/).ok, of(list, /Codex/).fix], [false, 'Run: node setup.js, then “Claude and ChatGPT”']);
  assert.equal(of(list, /Claude Code is not installed/).ok, null);
  const signed = computer({ claude: CLAUDE });
  fs.writeFileSync(path.join(signed.home, 'in'), '');
  assert.match(of(await check({ sys: signed, services: none }), /never started/).fix, /Claude and ChatGPT/);
  fs.writeFileSync(path.join(signed.home, '.claude.json'), '{"hasCompletedOnboarding":true}');
  assert.equal(of(await check({ sys: signed, services: none }), /never started/), undefined);
  fs.mkdirSync(path.dirname(sys.config), { recursive: true });
  fs.writeFileSync(sys.config, JSON.stringify({ host: '0.0.0.0', passwordHash: 'scrypt$SECRET$x', cookieSecret: 'SECRET'.repeat(8) }), { mode: 0o644 });
  fs.chmodSync(sys.config, 0o644);
  list = await check({ sys, services: none });
  assert.match(of(list, /Settings file/).fix, /other people.*0\.0\.0\.0.*chmod 600/s);
  assert.doesNotMatch(JSON.stringify(list), /SECRET/);
  assert.ok(atLeast('22.13.1', '22.13') && !atLeast('22.9', '22.13') && atLeast('next-3.5', '3.0'));
});
