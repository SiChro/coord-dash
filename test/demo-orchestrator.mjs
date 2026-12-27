// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Only for the demo in Docker (test/docker-demo.sh), loaded before server.js with --import: the
// Orchestrator with simulated `claude` and `codex` programs, a made-up project and, in this
// throwaway container, without isolation. coord-dash itself has no switch for any of this.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { CONFIG_PATH } from '../src/config.js';
import { CodexAdapter } from '../src/orchestrator/codex.js';
import { Orchestrator } from '../src/orchestrator/engine.js';
import { Sandbox } from '../src/orchestrator/sandbox.js';
import { fakeLlm } from './fixtures/fake-llm.mjs';
import { NoSandbox, request, setup } from './fixtures/orchestrator/harness.mjs';

const fine = async () => ({ ok: true, problems: [], kind: 'none (demo)' });
const plain = new NoSandbox();
const tmp = '/srv/work/orchestrator';
fs.mkdirSync(tmp, { recursive: true });
const s = setup({ tmp });
fs.appendFileSync(s.scenarioFile, '\nmodule.exports.pause = 2500;\n'); // so that you can watch
process.env.PATH = `${path.join(tmp, 'bin')}:${process.env.PATH}`;
// Model lists and chats in tmux are played by another pretend program (test/docker-demo.sh put it there).
for (const name of ['claude', 'codex']) {
  const bin = path.join(tmp, 'bin', name);
  const chat = `/root/.local/bin/${name}`;
  if (!fs.existsSync(chat) || fs.readFileSync(bin, 'utf8').includes('app-server')) continue;
  if (!fs.existsSync(`${bin}.run`)) fs.renameSync(bin, `${bin}.run`);
  fs.writeFileSync(bin, `#!/bin/sh\nif [ -t 1 ] || [ "$1" = debug ] || [ "$1" = plugin ] || [ "$1" = app-server ] || [ "$2" = --input-format ]; then exec ${chat} "$@"; fi\nexec ${bin}.run "$@"\n`, { mode: 0o755 });
}
Object.assign(Sandbox.prototype, { check: plain.check, program: plain.program, selfTest: fine });
CodexAdapter.prototype.selfTest = fine;
const create = Orchestrator.prototype.create;
Orchestrator.prototype.create = function (r) { // every run tells the same story from its beginning
  for (const f of fs.readdirSync(tmp)) if (/^scenario\.cjs\..*\.count$/.test(f)) fs.rmSync(path.join(tmp, f));
  return create.call(this, r);
};
const start = Orchestrator.prototype.start;
Orchestrator.prototype.start = function () { // one run is there from the beginning
  start.call(this);
  if (!this.store.runs().length) this.preflight('price-labels').then((p) => this.create(request({ commit: p.commit }))).catch((e) => console.warn(`demo run: ${e.message}`));
};
const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
if (!raw.ask?.llamaCpp || raw.ask.model === 'llama.cpp:demo-model') { // a pretend model for the Chat page and for simple tasks
  const { helper } = createRequire(import.meta.url)('./fixtures/orchestrator/demo.cjs');
  const { url, state } = await fakeLlm({
    llama: [{ id: 'demo-model', context_length: 32768, status: { value: 'loaded' } }], delay: 60,
    answer: (b) => `This is a pretend model, so I can only say that you wrote ${b.messages.at(-1).content.length} characters. A real one would answer here, **with formatting**, lists and code:\n\n\`\`\`js\nconst total = prices.reduce((a, b) => a + b, 0);\n\`\`\`\n\nNothing you write leaves this machine.`.match(/.{1,12}/gs),
    plan: (b) => {
      const k = /Create src\/(\w+)\.ts/.exec(b.messages[1]?.content || '')?.[1];
      if (!k) return state.none;
      return [{ action: 'read', path: 'src/format.ts', from: 1 }, { action: 'write', path: `src/${k}.ts`, content: helper(k).source }, { action: 'write', path: `test/${k}.test.ts`, content: helper(k).test }, { action: 'finish', status: 'done', summary: `Added src/${k}.ts with a test.`, problems: '' }][b.messages.filter((m) => m.role === 'assistant').length];
    },
    none: { words: [], from: '', to: '', agent: '' },
  });
  raw.ask = { ollama: '', llamaCpp: url, model: 'llama.cpp:demo-model' };
}
raw.orchestrator = { enabled: true, ...(raw.ask.model ? { local: { model: raw.ask.model } } : {}), projects: { 'price-labels': { path: s.dir, providers: ['claude', 'codex'], checks: [{ id: 'tests', argv: ['node', '--test'], tests: true, timeoutSec: 60 }] } } };
fs.writeFileSync(CONFIG_PATH, JSON.stringify(raw), { mode: 0o600 });
