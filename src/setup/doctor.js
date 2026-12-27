// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// `node setup.js --check`: looks at everything coord-dash needs and says what to do about what is
// missing. It only looks. Its answer can be pasted into a question to others: no password, key or token.
import fs from 'node:fs';
import path from 'node:path';
import { hardDenyProblems, isAllowedHost, normalizeConfig } from '../config.js';
import { Llm } from '../llm.js';
import * as engine from './engine.js';
import { MIN_NODE, readConfig } from './flow.js';
import { look, PROGRAMS, startedBefore } from './programs.js';
import { atLeast, shown } from './system.js';

// → [{ ok: true | false | null (worth knowing), what, fix }]
export async function check({ sys, services }) {
  const out = [];
  const add = (ok, what, fix = '') => out.push({ ok, what, fix });
  const setup = 'Run: node setup.js';

  add(atLeast(process.versions.node, MIN_NODE), `Node.js ${process.versions.node}`, `${MIN_NODE} or newer is needed.`);
  const tmux = sys.find('tmux');
  const words = tmux ? null : sys.install('tmux');
  const v = tmux && /\d+\.\d+/.exec((await sys.run(tmux, ['-V'])).out)?.[0];
  add(!!tmux && atLeast(v || '3.0', '3.0'), tmux ? `tmux ${v || ''}` : 'tmux is not installed', tmux ? '3.0 or newer is needed.' : words ? `Run: ${shown(words)}` : 'Install the package “tmux”.');
  add(sys.find('git') ? true : null, sys.find('git') ? 'git' : 'git is not installed', 'Projects and their changes need it.');

  let raw = null;
  try { raw = readConfig(sys.config); } catch (e) { add(false, e.message); }
  let cfg = null;
  if (raw) {
    if (!Object.keys(raw).length) add(false, 'coord-dash is not set up yet', setup);
    else {
      const wrong = hardDenyProblems(raw);
      cfg = normalizeConfig(raw);
      if (fs.statSync(sys.config).mode & 0o077) wrong.push('other people on this computer can read it');
      if (!/^scrypt\$/.test(raw.passwordHash || '') || !(raw.cookieSecret?.length >= 32)) wrong.push('the password is missing');
      if (!isAllowedHost(cfg.host)) wrong.push(`"host": ${cfg.host} is not an address it may listen on`);
      for (const k of ['ollama', 'llamaCpp']) if (cfg.ask[k] === undefined) wrong.push(`"ask.${k}" is not an address of this computer`);
      add(!wrong.length, `Settings file ${sys.config}`, `${wrong.join('; ')}. ${wrong.some((w) => /read it/.test(w)) ? `Run: chmod 600 ${shown([sys.config])}` : setup}`);
      if (cfg.orchestrator.wanted && !cfg.orchestrator.enabled) add(false, 'Developments are switched on, but stay off', cfg.orchestrator.problems.join('; '));
    }
  }

  if (tmux) {
    const s = await sys.run(tmux, [...(raw?.tmuxSocket ? ['-S', raw.tmuxSocket] : []), 'list-sessions', '-F', '#{session_name}']);
    const n = s.out.split('\n').filter(Boolean).length;
    add(n > 0, n ? `tmux is running with ${n} session${n === 1 ? '' : 's'}` : 'tmux is not running, so no agent can be shown or started', 'Run: tmux new -d -s main');
  }

  if (cfg) {
    const why = await services.problem();
    const run = why ? null : await services.running('coord-dash');
    const base = `http://${cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host === 'localhost' ? '127.0.0.1' : cfg.host}:${cfg.port}`;
    const page = await sys.get(`${base}/login`);
    const ours = page?.status === 200 && /coord-dash/i.test(page.text);
    if (ours) add(true, `coord-dash answers at ${base}`);
    else if (page) add(false, `Another program answers at ${base}`, `Choose another port: ${setup}, then “Address, port”`);
    else add(false, `coord-dash does not answer at ${base}`, run === false ? `Its service is not running. It said: ${(await services.log('coord-dash', 4)).replace(/\n/g, ' / ') || 'nothing'}` : run ? 'Its service runs, but nothing answers. Wait a few seconds and check again.' : `Start it: ${setup}, then “Start with this computer”`);
    if (why) add(null, 'It does not start with this computer', `${why[0].toUpperCase()}${why.slice(1)}.`);
    else if (run === null) add(null, 'It does not start with this computer', `${setup}, then “Start with this computer”`);
    else if (!await services.linger()) add(null, 'It stops when you log out', `Run once: sudo loginctl enable-linger ${sys.env.USER || '$USER'}`);
    try { const st = fs.statfsSync(fs.existsSync(cfg.stateDir) ? cfg.stateDir : sys.home); const free = st.bavail * st.bsize; add(free > 2e9 ? true : null, `${(free / 1e9).toFixed(0)} GB free for its data`, 'History and logs need room.'); } catch { /* not every system says */ }
  }

  const ai = await Promise.all(['claude', 'codex'].map((id) => look(sys, id)));
  for (const p of ai) {
    if (!p.file) add(null, `${p.title} is not installed`, `Only needed for ${PROGRAMS[p.id].maker}. ${setup}`);
    else add(p.signedIn === false ? false : p.signedIn, `${p.title} ${p.version || ''}${p.signedIn ? ', signed in' : p.signedIn === false ? ', not signed in' : ''}`, p.signedIn === false ? `${setup}, then “Claude and ChatGPT”` : `Start “${p.id}” once to see whether it is signed in.`);
    if (p.id === 'claude' && p.signedIn && !startedBefore(sys)) add(null, 'Claude Code was never started here: your first chat waits for its questions', `${setup}, then “Claude and ChatGPT”`);
  }

  if (cfg?.ask.llamaCpp) {
    try {
      const n = (await new Llm({ ask: { ...cfg.ask, ollama: null } }).models());
      add(!n.problems.length, n.problems.length ? 'llama.cpp can’t be used' : `llama.cpp answers at ${cfg.ask.llamaCpp} with ${n.models.length} model${n.models.length === 1 ? '' : 's'}`, `${n.problems.join(' ')}${await services.running('coord-dash-llama').catch(() => null) === false ? ` Its service is not running. It said: ${(await services.log('coord-dash-llama', 4)).replace(/\n/g, ' / ')}` : ''}`);
      if (!n.problems.length && !n.models.length) add(null, 'There is no model yet', 'Ask the setup assistant in the dashboard, or: node setup.js, then “Models on this computer”');
    } catch (e) { add(false, 'llama.cpp can’t be used', e.message); }
  }
  const ollama = cfg?.ask.ollama ? await engine.findOllama(sys, cfg.ask.ollama) : null;
  if (ollama) add(true, `Ollama answers with ${ollama.models} model${ollama.models === 1 ? '' : 's'}`);
  if (cfg && !cfg.ask.llamaCpp && !ollama) add(null, 'No model on this computer', `Optional, for private chats. ${setup}`);

  if (cfg?.orchestrator.enabled && sys.platform === 'linux') {
    const f = sys.find('bwrap');
    const ok = f && (await sys.run(f, ['--unshare-all', '--ro-bind', '/', '/', 'true'])).code === 0;
    add(!!ok, ok ? 'bubblewrap works' : f ? 'bubblewrap is not allowed to work here' : 'bubblewrap is not installed', f ? 'See “bubblewrap” in docs/install.md.' : `Developments need it. ${sys.install('bwrap') ? `Run: ${shown(sys.install('bwrap'))}` : 'Install the package “bubblewrap”.'}`);
  }
  return out;
}
