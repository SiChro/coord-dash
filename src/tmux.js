// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The only place coord-dash runs tmux. Every call is checked against a short allow-list, so
// coord-dash can never stop, kill or attach to anything, whatever a bug elsewhere does:
// - reading: list-sessions, display-message -p, capture-pane -p
// - typing (only through src/input.js: a message, a key button, a queued message): send-keys,
//   load-buffer, paste-buffer
// - resizing (only when the user presses Fit): set-option -w window-size manual, resize-window
// - a new chat (src/sessions.js): new-session -d, only with coord-dash's own start script
// None of these starts a tmux server: with no server running they fail, and coord-dash waits.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NAME_RE } from './config.js';

const TARGET = /^=[A-Za-z0-9_-]{1,64}:$/;
const BUFFER = /^coord-dash-[A-Za-z0-9-]{1,64}$/;
const isTarget = (a) => TARGET.test(a);
const isFormat = (a) => typeof a === 'string' && !a.startsWith('-') && !a.includes('#('); // "#(…)" would run a program
const WHICH = '#{session_id} #{session_created}'; // tells a session from a later one of the same name
export const START_SCRIPT = fileURLToPath(new URL('./start-chat.sh', import.meta.url));
const LAUNCH = /^\/[^\n]*\/starts\/[0-9a-f-]{36}$/;
const isFolder = (a) => typeof a === 'string' && a.startsWith('/') && !/[#\n]/.test(a); // tmux would expand "#{…}" and "#(…)"
const isInt = (a) => /^\d{1,4}$/.test(a);
const same = (a, shape) => a.length === shape.length && shape.every((s, i) => (typeof s === 'function' ? s(a[i]) : s === a[i]));

// The exact forms each command may have.
const FORMS = {
  'list-sessions': (a) => same(a, ['-F', isFormat]),
  'display-message': (a) => same(a, ['-p', '-t', isTarget, isFormat]),
  'capture-pane': (a) => {
    let p = false;
    let t = false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] === '-p') p = true;
      else if (a[i] === '-e' || a[i] === '-J') continue;
      else if (a[i] === '-S' && /^(-|-?\d{1,6})$/.test(a[i + 1])) i++;
      else if (a[i] === '-E' && /^-?\d{1,6}$/.test(a[i + 1])) i++;
      else if (a[i] === '-t' && isTarget(a[i + 1])) { t = true; i++; } else return false;
    }
    return p && t;
  },
  'send-keys': (a) => same(a, ['-t', isTarget, '-l', '--', (x) => typeof x === 'string']) // text
    || same(a, ['-X', '-t', isTarget, 'cancel']) // leave tmux's scroll mode
    || (a.length > 2 && a[0] === '-t' && isTarget(a[1]) && a.slice(2).every((k) => KEY_NAMES.has(k))),
  'load-buffer': (a) => same(a, ['-b', (x) => BUFFER.test(x), '-']), // from stdin only
  'paste-buffer': (a) => same(a, ['-p', '-d', '-b', (x) => BUFFER.test(x), '-t', isTarget]),
  'set-option': (a) => same(a, ['-w', '-t', isTarget, 'window-size', 'manual']),
  'new-session': (a) => same(a, ['-d', '-P', '-F', WHICH, '-s', (x) => NAME_RE.test(x), '-x', isInt, '-y', isInt, '-c', isFolder, 'bash', '-l', START_SCRIPT, (x) => LAUNCH.test(x)]),
  'resize-window': (a) => same(a, ['-t', isTarget, '-x', isInt, '-y', isInt]),
};

// Split "cmd a b ; cmd2 c" argv into commands, like tmux does: it also ends a command at an
// argument that merely ends in ";" (unless written "\;"), so such an argument is refused.
function commands(args) {
  const out = [[]];
  for (const a of args) {
    if (typeof a !== 'string') throw new Error('tmux: arguments must be text');
    if (a === ';') out.push([]);
    else if (a.endsWith(';') && !a.endsWith('\\;')) throw new Error('tmux: an argument ends in an unescaped ";"');
    else out[out.length - 1].push(a);
  }
  return out;
}

// Throws unless every command in argv has one of the forms above. Exported for tests.
export function checkTmuxArgs(args) {
  if (!Array.isArray(args) || args.length === 0) throw new Error('tmux: no command');
  for (const [cmd, ...rest] of commands(args)) {
    if (!Object.hasOwn(FORMS, cmd)) throw new Error(`tmux: command not allowed: ${cmd}`);
    if (!FORMS[cmd](rest)) throw new Error(`tmux: ${cmd} is not allowed with these arguments`);
  }
}

export function tmux(cfg, args, input) {
  checkTmuxArgs(args);
  // -N: without a running server fail, instead of starting one that would belong to coord-dash
  const full = [...(args[0] === 'new-session' ? ['-N'] : []), ...(cfg.tmuxSocket ? ['-S', cfg.tmuxSocket] : []), ...args];
  return new Promise((resolve, reject) => {
    const child = execFile('tmux', full, { timeout: 5000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.message = (stderr || err.message).trim();
        reject(err);
      } else resolve(stdout);
    });
    child.stdin.on('error', reject); // a child can exit before reading the paste
    if (input !== undefined) child.stdin.end(input);
  });
}

// A new detached session that runs `file` (written by src/sessions.js) through the start script. → which one it is
export const startSession = async (cfg, session, folder, file) => (await tmux(cfg, ['new-session', '-d', '-P', '-F', WHICH, '-s', session, '-x', '160', '-y', '48', '-c', folder, 'bash', '-l', START_SCRIPT, file])).trim();
// name → which one it is, of every running session
export async function sessionsNow(cfg) {
  let out = '';
  try { out = await tmux(cfg, ['list-sessions', '-F', `#{session_name} ${WHICH}`]); } catch (e) { if (!/no server running|error connecting|no sessions/i.test(e.message)) throw e; }
  return new Map(out.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]).filter(([n]) => NAME_RE.test(n)));
}

// `=name:` = exact session name, its current window's active pane.
export const target = (name) => `=${name}:`;

// strict: an error if tmux didn't answer, instead of the empty list that means nothing is running.
export async function listSessions(cfg, { strict = false } = {}) {
  try {
    const out = await tmux(cfg, ['list-sessions', '-F', '#{session_name}']);
    return out.split('\n').filter((s) => NAME_RE.test(s));
  } catch (e) {
    if (strict && e.code !== 'ENOENT' && !/no server running|error connecting|no sessions/i.test(e.message)) throw e;
    return []; // no tmux server running
  }
}

// Keys the UI may send: button id -> tmux key names, sent in order by one `send-keys`.
// A chord like 'C-x C-s' is one allow-listed id that expands to several keys.
// Exactly the keys that have a button in public/index.html (a test checks this). Never add
// C-d or C-z. C-b goes straight to the pane: send-keys bypasses the tmux prefix.
export const KEYS = new Map(
  [
    // bottom bar
    'Left', 'Right', 'Up', 'Down', 'Enter', 'Escape', 'BTab', 'C-c',
    // ☰ Ctrl sheet
    'C-b', 'C-x C-s', 'Escape Escape', 'C-x C-k C-x C-k', 'C-c C-c',
    'C-o', 'C-t', 'C-r', 'C-l',
    'C-s', 'C-j', 'C-_', 'C-w', 'C-u',
  ].map((id) => [id, id.split(' ')]),
);

const KEY_NAMES = new Set([...KEYS.values()].flat());

// tmux argv for an allow-listed key id, or null if the id is not allowed.
export function keyArgs(key, tgt) {
  const seq = typeof key === 'string' ? KEYS.get(key) : undefined;
  return seq ? ['send-keys', '-t', tgt, ...seq] : null;
}

// Terminal size a browser panel may ask for (same limits as public/lib.js).
export const SIZE = { minCols: 20, minRows: 6, maxCols: 500, maxRows: 200 };

// tmux argv that pins the window to cols × rows, or null if the size is out of range.
// window-size manual: tmux keeps this size instead of following attached clients
// (sessions started in the background would otherwise stay at default-size, 80×24).
export function resizeArgs(tgt, cols, rows) {
  const ok = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!ok(cols, SIZE.minCols, SIZE.maxCols) || !ok(rows, SIZE.minRows, SIZE.maxRows)) return null;
  return ['set-option', '-w', '-t', tgt, 'window-size', 'manual', ';',
    'resize-window', '-t', tgt, '-x', String(cols), '-y', String(rows)];
}

const FMT = '#{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{cursor_flag} #{history_size} #{pane_id}';
export const SPLIT = '@@coord-dash-split@@';

// One atomic tmux call: pane info, the last `histLines` lines of scrollback, the visible screen.
export async function snapshot(cfg, name, histLines) {
  const t = target(name);
  const out = await tmux(cfg, [
    'display-message', '-p', '-t', t, FMT, ';',
    'capture-pane', '-p', '-e', '-S', `-${histLines}`, '-E', '-1', '-t', t, ';',
    'display-message', '-p', '-t', t, SPLIT, ';',
    'capture-pane', '-p', '-e', '-t', t,
  ]);
  const nl = out.indexOf('\n');
  const [cols, rows, cx, cy, cursor, hs] = out.slice(0, nl).split(' ').map(Number);
  const pane = out.slice(0, nl).split(' ')[6];
  const rest = out.slice(nl + 1);
  const cut = rest.startsWith(`${SPLIT}\n`) ? 0 : rest.indexOf(`\n${SPLIT}\n`) + 1;
  const n = Math.min(histLines, hs); // with no history tmux still prints one empty line
  const hist = n ? rest.slice(0, cut).replace(/\n$/, '').split('\n').slice(-n) : [];
  const lines = rest.slice(cut + SPLIT.length + 1).replace(/\n$/, '').split('\n');
  return { pane, hs, hist, screen: { cols, rows, cx, cy, cursor: cursor === 1, lines } };
}
