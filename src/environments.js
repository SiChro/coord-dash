// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { rootProblem } from './paths.js';
import { orchestratorConfig } from './orchestrator/config.js';

const fail = (message, status) => Object.assign(new Error(message), { status });
const env = () => ({ PATH: process.env.PATH, HOME: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'coord-dash', GIT_AUTHOR_EMAIL: 'coord-dash@localhost', GIT_COMMITTER_NAME: 'coord-dash', GIT_COMMITTER_EMAIL: 'coord-dash@localhost' });
const runGit = (dir, args) => new Promise((resolve, reject) => execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', dir, ...args], { env: env(), timeout: 30000 }, (err, out) => err ? reject(err) : resolve(out)));

export class Environments {
  constructor(cfg, { deny, file = path.join(cfg.stateDir, 'environments.json'), now = () => new Date(), git = runGit } = {}) {
    Object.assign(this, { cfg, deny, file, now, git });
  }

  entries() {
    try { const data = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (!Array.isArray(data)) throw new Error(); return data; }
    catch (e) { if (e.code === 'ENOENT') return []; throw fail('The environment list could not be read.', 503); }
  }

  list() { return this.entries().map((e) => ({ ...e, missing: !fs.existsSync(e.folder) })); }

  // rules: written into AGENTS.md, which every agent that works there reads
  async create({ name, kind, rules = '' } = {}) {
    const base = this.cfg.environments?.base;
    if (!base) throw fail('Creating environments is switched off.', 503);
    if (typeof name !== 'string' || !name.trim() || [...name].length > 60 || /[\x00-\x1f\x7f]/.test(name) || !['js', 'python', 'other'].includes(kind)) throw fail('Please choose a name and a project type.', 400);
    let slug = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
    if (slug.length < 2) slug = `project-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`;
    const folder = path.join(base, slug);
    if (this.entries().some((e) => e.name === slug || e.folder === folder)) throw fail('A project with that name already exists.', 409);
    try {
      let part = path.parse(base).root;
      for (const segment of base.slice(part.length).split(path.sep).filter(Boolean)) {
        part = path.join(part, segment);
        try { if (fs.lstatSync(part).isSymbolicLink()) throw fail('The project folder cannot use a link.', 409); }
        catch (e) { if (e.code !== 'ENOENT' || part !== base) throw e; }
      }
      if (this.deny.check(base, base.split(path.sep).filter(Boolean)) || this.deny.check(folder, folder.split(path.sep).filter(Boolean))) throw fail('This project folder is protected.', 409);
      if (!fs.existsSync(base)) fs.mkdirSync(base, { mode: 0o700 });
      if (rootProblem(base, this.deny)) throw fail('Please choose a safe project folder.', 409);
      fs.mkdirSync(folder, { mode: 0o700 });
    } catch (e) {
      if (e.status) throw e;
      if (e.code === 'EEXIST') throw fail('A project with that name already exists.', 409);
      throw fail('The project folder could not be created.', 503);
    }
    const stat = fs.lstatSync(folder);
    try {
      await this.git(folder, ['init', '-b', 'main', '--template=']);
      fs.writeFileSync(path.join(folder, 'README.md'), `# ${name.trim()}\n\nA new project.\n`);
      fs.writeFileSync(path.join(folder, '.gitignore'), 'node_modules/\n__pycache__/\n.venv/\n');
      if (rules) {
        fs.writeFileSync(path.join(folder, 'AGENTS.md'), `${rules.trim()}\n`);
        fs.writeFileSync(path.join(folder, 'CLAUDE.md'), '@AGENTS.md\n'); // Claude Code reads this one
      }
      if (kind === 'js') {
        fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n');
        fs.mkdirSync(path.join(folder, 'test'));
        fs.writeFileSync(path.join(folder, 'test/start.test.js'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('it works', () => assert.ok(true));\n");
      } else if (kind === 'python') fs.writeFileSync(path.join(folder, 'test_start.py'), 'import unittest\n\n\nclass StartTest(unittest.TestCase):\n    def test_it_works(self):\n        self.assertTrue(True)\n');
      await this.git(folder, ['add', '--all']);
      await this.git(folder, ['commit', '-m', 'Start project']);
      const entry = { name: slug, title: name, folder, kind, createdAt: new Date(this.now()).toISOString() };
      const entries = this.entries();
      if (entries.some((e) => e.name === slug || e.folder === folder)) throw fail('A project with that name already exists.', 409);
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      try { fs.writeFileSync(tmp, JSON.stringify([...entries, entry], null, 2) + '\n', { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, this.file); } finally { fs.rmSync(tmp, { force: true }); }
      return entry;
    } catch (e) {
      try { const s = fs.lstatSync(folder); if (s.isDirectory() && s.dev === stat.dev && s.ino === stat.ino) fs.rmSync(folder, { recursive: true, force: true }); } catch { /* already gone */ }
      throw e.status ? e : fail('The project could not be set up.', 503);
    }
  }

  project(name) {
    const entry = this.entries().find((e) => e.name === name);
    if (!entry || entry.kind === 'other') return null;
    const argv = entry.kind === 'js' ? ['node', '--test'] : ['python3', '-m', 'unittest'];
    return orchestratorConfig({ projects: { [name]: { path: entry.folder, providers: ['claude', 'codex'], checks: [{ id: 'test', argv, tests: true }], protect: [] } } }).projects[name] || null;
  }
}
