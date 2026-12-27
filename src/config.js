// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Configuration: ~/.config/coord-dash/config.json (or $COORD_DASH_CONFIG), mode 600.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { orchestratorConfig } from './orchestrator/config.js';

export const CONFIG_PATH =
  process.env.COORD_DASH_CONFIG || path.join(os.homedir(), '.config', 'coord-dash', 'config.json');

// tmux session names coord-dash accepts anywhere (URLs, file names, tmux targets).
export const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function die(msg) {
  console.error(`coord-dash: ${msg}`);
  process.exit(1);
}

export function isAllowedHost(h) {
  if (h === '127.0.0.1' || h === '::1' || h === 'localhost') return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 100 && b >= 64 && b <= 127; // Tailscale CGNAT range 100.64.0.0/10
  }
  if (net.isIPv6(h)) return h.toLowerCase().startsWith('fd7a:115c:a1e0:'); // Tailscale ULA
  return false;
}

const clampNum = (v, lo, hi, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};

export function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// Where coord-dash keeps what it writes (agent logs, action log): never inside a project.
export function defaultStateDir() {
  if (process.env.COORD_DASH_STATE) return process.env.COORD_DASH_STATE;
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'coord-dash');
}

export const ASK_MODEL_RE = /^(llama\.cpp:)?[^\s\x00-\x1f]{1,400}$/;
// 10.x, 172.16-31.x, 192.168.x: another machine, or one of this machine's own networks (Docker's
// is usually 172.17.0.1). src/llm.js uses one only while it is this machine's own address.
export function isPrivateIPv4(h) {
  if (!net.isIPv4(h)) return false;
  const [a, b] = h.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
// Where a language model may be: on this machine or in the tailnet, like `host`; else undefined.
export function askUrl(v) {
  try {
    const u = new URL(v);
    const plain = !u.username && !u.password && !u.search && !u.hash && u.pathname === '/';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    return plain && ['http:', 'https:'].includes(u.protocol) && (isAllowedHost(host) || isPrivateIPv4(host)) ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

// Fill in defaults and clamp values. Pure apart from the time zone check; used by loadConfig
// and by tests.
export function normalizeConfig(raw = {}) {
  const cfg = {
    host: '127.0.0.1',
    port: 7681,
    sessions: [],
    pollMs: 500,
    allowedTailscaleLogins: [],
    tmuxSocket: null,
    ...raw,
  };
  cfg.pollMs = clampNum(cfg.pollMs, 200, 5000, 500);
  cfg.sessions = (Array.isArray(cfg.sessions) ? cfg.sessions : []).filter((s) => NAME_RE.test(s));
  if (cfg.secureCookie === undefined) cfg.secureCookie = cfg.host === '127.0.0.1' || cfg.host === '::1' || cfg.host === 'localhost';
  cfg.timeZone = typeof cfg.timeZone === 'string' && validTimeZone(cfg.timeZone)
    ? cfg.timeZone
    : Intl.DateTimeFormat().resolvedOptions().timeZone;
  cfg.stateDir = process.env.COORD_DASH_STATE || (typeof cfg.stateDir === 'string' && cfg.stateDir) || defaultStateDir();
  const log = raw.log && typeof raw.log === 'object' ? raw.log : {};
  cfg.log = {
    enabled: log.enabled !== false,
    intervalSec: clampNum(log.intervalSec, 2, 900, 60),
    keepDays: Math.round(clampNum(log.keepDays, 0, 36500, 365)), // 0 = keep forever
    maxMB: clampNum(log.maxMB, 0, 1e6, 2048), // 0 = no size limit
    sessions: (Array.isArray(log.sessions) ? log.sessions : []).filter((s) => NAME_RE.test(s)), // [] = every session
  };
  const status = raw.status && typeof raw.status === 'object' ? raw.status : {};
  cfg.status = { intervalSec: clampNum(status.intervalSec, 1, 60, 5) };
  const replies = raw.replies && typeof raw.replies === 'object' ? raw.replies : {};
  cfg.replies = {
    enabled: replies.enabled !== false,
    keepDays: Math.round(clampNum(replies.keepDays, 0, 36500, 0)), // 0 = keep forever
  };
  const photos = raw.photos && typeof raw.photos === 'object' ? raw.photos : {};
  cfg.photos = { keepDays: Math.round(clampNum(photos.keepDays, 0, 36500, 30)) }; // sent to agents; 0 = keep forever
  cfg.claudeHome = typeof raw.claudeHome === 'string' && raw.claudeHome ? raw.claudeHome : null; // null: ~/.claude
  // Notifications (ntfy) and quiet hours: the defaults here; src/settings.js validates values
  // from the config file and the Settings page.
  cfg.notify = {
    enabled: false, server: '', topic: '', token: '', link: '',
    delaySec: 30, finishedMinutes: 3, details: false,
    events: { needsYou: true, error: true, finished: true },
    sessions: {}, // name → { needsYou, error, finished }; missing = the events above
  };
  cfg.quiet = { enabled: false, from: '22:00', to: '07:00', allowNeedsYou: false, allowError: false };
  // The summary (src/summary.js): when the "night" begins, and the notification in the morning.
  cfg.summary = { from: '20:00', notify: false, time: '07:30' };
  // Questions to the history (src/ask.js). The addresses come only from this file, never from the
  // Settings page: whoever they lead to gets to read the history. '' switches Ollama off;
  // undefined marks an address that is not allowed.
  const ask = raw.ask && typeof raw.ask === 'object' ? raw.ask : {};
  cfg.ask = {
    ollama: ask.ollama === undefined ? 'http://127.0.0.1:11434' : ask.ollama ? askUrl(ask.ollama) : null,
    llamaCpp: ask.llamaCpp ? askUrl(ask.llamaCpp) : null,
    llamaCppKeyFile: typeof ask.llamaCppKeyFile === 'string' && ask.llamaCppKeyFile ? ask.llamaCppKeyFile.replace(/^~(?=\/)/, os.homedir()) : null, // the file of its --api-key-file
    model: typeof ask.model === 'string' && ASK_MODEL_RE.test(ask.model) ? ask.model : '', // '' = not chosen yet
    contextTokens: Math.round(clampNum(ask.contextTokens, 4096, 262144, 8192)),
  };
  // How the pages look and behave, what every new chat gets to know about you, and the local
  // models' own settings: changed on the Settings page (src/settings.js).
  cfg.ui = { theme: 'dark', accent: 'blue', scale: 100, font: 'system', width: 'normal', density: 'comfortable', times: true, steps: 'folded', tabTitle: true, motion: true };
  cfg.chat = { enter: 'send', follow: true, sound: false, notify: false, confirmEnd: true, tips: true, start: 'last', keepDrafts: true };
  cfg.you = { on: true, name: '', about: '', style: '' };
  cfg.local = { context: 25600, temperature: 0.6, tokens: 4000, passages: 6000, models: {}, titles: true, keepDays: 0 };
  cfg.nudge = { minutes: 10, max: 10, text: '', stopWhenDone: true };
  const strings = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
  const health = raw.health && typeof raw.health === 'object' ? raw.health : {};
  cfg.health = {
    intervalSec: Math.round(clampNum(health.intervalSec, 2, 600, 30)),
    disks: strings(health.disks).filter((p) => p.startsWith('/')), // more mount points to watch besides /
    units: strings(health.units).filter((u) => /^(user:)?[A-Za-z0-9@._-]{1,200}\.(service|timer)$/.test(u)), // backup jobs
    sessions: Array.isArray(health.sessions) ? health.sessions.filter((s) => NAME_RE.test(s)) : cfg.sessions.slice(), // must be running; default: the sessions shown at first
    diskWarnPct: Math.round(clampNum(health.diskWarnPct, 1, 100, 80)),
    diskBadPct: Math.round(clampNum(health.diskBadPct, 1, 100, 90)),
    memBadPct: Math.round(clampNum(health.memBadPct, 1, 100, 90)),
    loadBadPerCpu: clampNum(health.loadBadPerCpu, 0.1, 100, 1.5),
    gpuTempBad: Math.round(clampNum(health.gpuTempBad, 30, 120, 85)),
    backupMaxHours: Math.round(clampNum(health.backupMaxHours, 1, 8760, 26)),
  };
  const controls = raw.controls && typeof raw.controls === 'object' ? raw.controls : {};
  cfg.controls = {
    readOnly: controls.readOnly === true, // no input to any session
    readOnlySessions: Array.isArray(controls.readOnlySessions) ? controls.readOnlySessions.filter((s) => NAME_RE.test(s)) : [],
    idleSec: Math.round(clampNum(controls.idleSec, 3, 600, 10)), // "send when idle": idle this long first
  };
  const history = raw.history && typeof raw.history === 'object' ? raw.history : {};
  cfg.history = {
    enabled: history.enabled !== false,
    keepDays: Math.round(clampNum(history.keepDays, 0, 36500, 365)), // 0 = keep forever
    maxMB: clampNum(history.maxMB, 0, 1e6, 1024), // 0 = no size limit
    snapshotMinutes: Math.round(clampNum(history.snapshotMinutes, 0, 1440, 10)), // 0 = no screen snapshots
  };
  // Local model files and llama.cpp's server, for the setup assistant (src/localmodels.js finds them
  // itself when nothing is set here). Only the config file can name a program.
  cfg.models = Object.fromEntries(['dir', 'server', 'presets'].map((k) => {
    const v = raw.models?.[k];
    if (typeof v !== 'string' || !v) return [k, null];
    const full = v.startsWith('~/') ? path.join(os.homedir(), v.slice(2)) : v;
    if (!path.isAbsolute(full) || /[\x00-\x1f]/.test(full)) { console.warn(`config: ignoring models.${k}: a full path is needed`); return [k, null]; }
    return [k, path.resolve(full)];
  }));
  cfg.helper = { model: '', effort: '', ask: false };
  const base = raw.environments?.base;
  const expanded = typeof base === 'string' && (path.isAbsolute(base) || base.startsWith('~/'))
    ? path.resolve(base.startsWith('~/') ? path.join(os.homedir(), base.slice(2)) : base) : null;
  cfg.environments = { base: expanded && expanded !== path.parse(expanded).root && expanded !== path.resolve(os.homedir()) ? expanded : null };
  cfg.orchestrator = orchestratorConfig(raw.orchestrator); // off unless switched on in the config file
  // What a new development starts with, also from the Settings page.
  cfg.dev = { team: null, parallel: 2, reserve: cfg.orchestrator?.limits?.reservePct ?? 20, perDay: cfg.orchestrator?.limits?.stepsPerDay ?? 100, endless: false };
  // Read-only file browser (src/files.js, src/paths.js). hardDeny comes only from this file,
  // never from the Settings page: folders and name patterns that must never be reachable.
  const files = raw.files && typeof raw.files === 'object' ? raw.files : {};
  const hard = files.hardDeny && typeof files.hardDeny === 'object' ? files.hardDeny : {};
  cfg.files = {
    roots: {}, // session → folder, overriding the detected one (Settings page)
    deny: [], // extra name patterns (Settings page)
    pinAuto: true, // pin STATUS.md, CLAUDE.md, recent reports, … automatically
    pins: {}, // session → extra files to pin, relative to its folder (Settings page)
    maxTextKB: Math.round(clampNum(files.maxTextKB, 16, 16384, 1024)),
    maxDownloadMB: Math.round(clampNum(files.maxDownloadMB, 1, 1024, 20)),
    hardDeny: { paths: strings(hard.paths), names: strings(hard.names) },
  };
  return cfg;
}

// Mistakes in files.hardDeny, in words. The list protects what must never be shown, so a typo
// must stop the start, not be skipped quietly.
export function hardDenyProblems(raw) {
  const out = [];
  if (raw.hardDeny !== undefined) out.push('"hardDeny" belongs inside "files"');
  if (raw.files === undefined) return out;
  if (!raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files)) return [...out, '"files" must be { … }'];
  for (const k of Object.keys(raw.files)) if (k !== 'hardDeny' && k.toLowerCase().replace(/[^a-z]/g, '') === 'harddeny') out.push(`"files.${k}" must be written "hardDeny"`);
  const h = raw.files.hardDeny;
  if (h === undefined) return out;
  if (!h || typeof h !== 'object' || Array.isArray(h)) return [...out, '"files.hardDeny" must be { "paths": […], "names": […] }'];
  for (const [k, v] of Object.entries(h)) {
    if (k !== 'paths' && k !== 'names') { out.push(`"files.hardDeny.${k}" is unknown (only "paths" and "names")`); continue; }
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) { out.push(`"files.hardDeny.${k}" must be a list of texts: ["…", "…"]`); continue; }
    for (const x of v.map((y) => y.trim())) {
      if (k === 'paths' && !x.startsWith('/') && x !== '~' && !x.startsWith('~/')) out.push(`files.hardDeny.paths: "${x}" must start with / or ~/`);
      if (k === 'names' && x.includes('/')) out.push(`files.hardDeny.names: "${x}" contains "/": names are compared with one file or folder name; use "paths" for a folder`);
    }
  }
  return out;
}

export function loadConfig() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    die(`cannot read ${CONFIG_PATH} (${e.message}). Run: node setup.js`);
  }
  if (fs.statSync(CONFIG_PATH).mode & 0o077) die(`${CONFIG_PATH} must not be readable by others: chmod 600 it`);
  const wrong = hardDenyProblems(raw);
  if (wrong.length) die(`${CONFIG_PATH}: ${wrong.join('; ')}. Not starting: the files you want protected would be visible.`);
  const cfg = normalizeConfig(raw);
  if (!/^scrypt\$/.test(cfg.passwordHash || '')) die('passwordHash missing. Run: node setup.js');
  if (!cfg.cookieSecret || cfg.cookieSecret.length < 32) die('cookieSecret missing. Run: node setup.js');
  if (!isAllowedHost(cfg.host))
    die(`refusing to listen on "${cfg.host}": use 127.0.0.1 (behind tailscale serve) or this machine's 100.x Tailscale IP`);
  for (const k of ['ollama', 'llamaCpp']) if (cfg.ask[k] === undefined) die(`ask.${k} "${raw.ask[k]}": only an address of this machine (like http://127.0.0.1:11434) or a 100.x Tailscale IP, because the model there reads the history`);
  if (cfg.ask.llamaCppKeyFile && !path.isAbsolute(cfg.ask.llamaCppKeyFile)) die('ask.llamaCppKeyFile: write the whole path, from / or ~/');
  if (raw.timeZone !== undefined && cfg.timeZone !== raw.timeZone) die(`unknown timeZone "${raw.timeZone}" (example: "Europe/Berlin")`);
  return cfg;
}
