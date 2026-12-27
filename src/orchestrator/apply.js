// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const refusal = () => Object.assign(new Error('The folder has changed since then (new commits or unsaved changes), so the result was not put into it. Use the patch instead.'), { status: 409 });
const environment = () => ({ PATH: process.env.PATH, HOME: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_AUTHOR_NAME: 'coord-dash', GIT_AUTHOR_EMAIL: 'coord-dash@localhost', GIT_COMMITTER_NAME: 'coord-dash', GIT_COMMITTER_EMAIL: 'coord-dash@localhost' });

function run(folder, args, { input, index } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false', '-C', folder, ...args], { env: { ...environment(), ...(index ? { GIT_INDEX_FILE: index } : {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let size = 0;
    child.stdout.on('data', (b) => { size += b.length; if (size > 32 * 1024 * 1024) child.kill(); else out.push(b); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 && size <= 32 * 1024 * 1024 ? resolve(Buffer.concat(out)) : reject(refusal()));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function applyPatch({ folder, base, patch, message }) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base || '') || !Buffer.isBuffer(patch) || typeof message !== 'string' || !message.trim() || message.includes('\0')) throw refusal();
  let temporary;
  try {
    const git = (args, opts) => run(folder, args, opts);
    const text = async (args, opts) => (await git(args, opts)).toString().trim();
    const top = await text(['rev-parse', '--show-toplevel']);
    if (fs.realpathSync(top) !== fs.realpathSync(folder)) throw refusal();
    const dir = await text(['rev-parse', '--absolute-git-dir']);
    const branch = await text(['symbolic-ref', 'HEAD']);
    if (!branch.startsWith('refs/heads/')) throw refusal();
    const clean = async () => {
      if (await text(['rev-parse', 'HEAD']) !== base || await text(['symbolic-ref', 'HEAD']) !== branch) throw refusal();
      if (await text(['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'])) throw refusal();
      for (const n of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) if (fs.existsSync(path.join(dir, n))) throw refusal();
    };
    await clean();
    // Repository filters can execute programs during checkout.
    const filters = await git(['config', '--local', '--name-only', '--get-regexp', '^filter\\.']).catch(() => Buffer.alloc(0));
    if (filters.length) throw refusal();
    temporary = fs.mkdtempSync(path.join(dir, 'coord-dash-index-'));
    const index = path.join(temporary, 'index');
    await git(['read-tree', base], { index });
    await git(['apply', '--cached', '--binary', '-'], { index, input: patch });
    const tree = await text(['write-tree'], { index });
    const raw = await git(['diff-tree', '-r', '-z', '--raw', '--no-renames', base, tree]);
    const parts = raw.toString('utf8').split('\0').filter(Boolean);
    for (let i = 0; i < parts.length; i += 2) {
      const modes = parts[i].slice(1).split(' ').slice(0, 2);
      if (modes.some((m) => m === '120000' || m === '160000') || parts[i + 1].split('/').some((s) => s.toLowerCase() === '.git')) throw refusal();
    }
    if (!parts.length) throw refusal();
    const commit = await text(['commit-tree', tree, '-p', base], { input: Buffer.from(message + '\n') });
    await clean();
    await git(['read-tree', '-m', '-u', base, commit]);
    try { await git(['update-ref', branch, commit, base]); }
    catch (e) { await git(['read-tree', '-m', '-u', commit, base]).catch(() => {}); throw e; }
    return { commit };
  } catch { throw refusal(); }
  finally { if (temporary) fs.rmSync(temporary, { recursive: true, force: true }); }
}
