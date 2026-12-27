// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The only place coord-dash runs git. Read-only, in a way that never gets in an agent's way:
// - only reading commands (rev-parse, status, log, show, diff, worktree list), checked against
//   an allow-list before every call; never fetch, commit, checkout, reset, gc, …
// - --no-optional-locks / GIT_OPTIONAL_LOCKS=0: `git status` doesn't take the index lock (an
//   agent committing at the same moment is never blocked) and doesn't rewrite the index;
// - no fsmonitor, no hooks, no external diff or textconv programs, no pager, no colours,
//   no password prompts; timeouts and output limits;
// - a repository's own configuration can name programs to run (filters, a remote's upload-pack for
//   missing objects). Every filter is overridden with "none", no transport is allowed, submodules
//   are not entered, and a bare repository lying around in a project is not used.
import { execFile } from 'node:child_process';

// Subcommand → allowed first arguments (null: any arguments)
const ALLOWED = new Map([
  ['rev-parse', null], ['status', null], ['log', null], ['show', null], ['diff', null],
  ['worktree', new Set(['list'])],
]);
// These read files of the working folder, where filters would run.
const RUNS_FILTERS = new Set(['status', 'diff']);
// Options that could write, run programs or reach the network, refused anywhere.
const FORBIDDEN = /^(--output(=|$)|--ext-diff$|--textconv$|-o$|--exec(=|$)|--upload-pack|--receive-pack|-c$|--config-env|--git-dir|--work-tree|--namespace)/;

const SAFE = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'diff.external=',
  '-c', 'color.ui=false', '-c', 'core.quotePath=false', '-c', 'log.showSignature=false', '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false', '-c', 'safe.bareRepository=explicit'];

const ENV = () => ({
  ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false',
  GIT_PAGER: 'cat', PAGER: 'cat', GIT_EXTERNAL_DIFF: '', LC_ALL: 'C.UTF-8',
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', // never fetch a missing object, whatever the config says
});

// The filter programs a repository's configuration defines, each switched off. Passed in the
// environment (GIT_CONFIG_KEY_n), because a name may contain "=".
function noFilters(dir) {
  return new Promise((resolve, reject) => {
    execFile('git', [...SAFE, '-C', dir, 'config', '-z', '--name-only', '--get-regexp', '^filter\\.'], { timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8', env: ENV() }, (err, out) => {
      if (err && err.code !== 1) return reject(new Error('could not read the repository configuration')); // 1: none defined
      const drivers = new Set((out || '').split('\0').filter(Boolean).map((k) => k.slice(0, k.lastIndexOf('.'))));
      const set = [...drivers].flatMap((d) => [[`${d}.clean`, ''], [`${d}.smudge`, ''], [`${d}.process`, ''], [`${d}.required`, 'false']]);
      const env = { GIT_CONFIG_COUNT: String(set.length) };
      set.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
      resolve(env);
    });
  });
}

export function checkGitArgs(args) {
  if (!Array.isArray(args) || !args.length) throw new Error('git: no command');
  const [cmd, ...rest] = args;
  if (!ALLOWED.has(cmd)) throw new Error(`git: command not allowed: ${cmd}`);
  const first = ALLOWED.get(cmd);
  if (first && !first.has(rest[0])) throw new Error(`git: only "${cmd} ${[...first].join('|')}" is allowed`);
  for (const a of rest) {
    if (typeof a !== 'string') throw new Error('git: bad argument');
    if (a === '--') break; // paths follow
    if (FORBIDDEN.test(a)) throw new Error(`git: option not allowed: ${a}`);
  }
}

// Run `git -C dir <args>`; resolves stdout (string), rejects with a short message.
export async function git(dir, args, { maxBuffer = 16 * 1024 * 1024, timeout = 10000 } = {}) {
  checkGitArgs(args);
  let env = ENV();
  if (RUNS_FILTERS.has(args[0])) {
    env = { ...env, ...(await noFilters(dir)) };
    args = [args[0], '--ignore-submodules=dirty', ...args.slice(1)]; // else git runs inside each submodule
  }
  return new Promise((resolve, reject) => {
    execFile('git', [...SAFE, '-C', dir, ...args], { timeout, maxBuffer, encoding: 'utf8', env }, (err, out, stderr) => {
      if (err) {
        const e = new Error(err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'too much output' : (stderr || err.message).trim().split('\n')[0]);
        e.big = err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        reject(e);
      } else resolve(out);
    });
  });
}

export const tryGit = (dir, args, opts) => git(dir, args, opts).catch(() => null);
