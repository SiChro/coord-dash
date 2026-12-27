// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The ready-made AGENTS.md files (templates/agents-md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EXAMPLES } from '../src/brief.js';
import { agentFile, agentFiles, GROUPS, parse } from '../src/templates.js';
import { firstWords } from '../src/title.js';

test('every file is readable, short, and has what a good AGENTS.md needs', () => {
  const list = agentFiles();
  assert.equal(list.length, fs.readdirSync(new URL('../templates/agents-md/', import.meta.url)).filter((f) => f.endsWith('.md')).length, 'none is skipped');
  assert.deepEqual([...new Set(list.map((x) => x.group))], GROUPS);
  assert.equal(list[0].slug, 'any-project');
  const names = [...list, ...EXAMPLES.instructions].map((x) => x.name.toLowerCase());
  assert.equal(new Set(names).size, names.length, 'names are different');
  for (const x of list) {
    assert.ok(x.name.length <= 80 && x.about && x.about.length <= 300, x.slug);
    assert.match(x.text, /^# /, x.slug);
    assert.ok(x.text.split('\n').length <= 60, `${x.slug}: longer files are followed less well`);
    assert.match(x.text, /\b([Nn]ever|Nobody)\b/, `${x.slug}: limits`);
    assert.match(x.text, /Done means|When you stop|Checking|Finish with/, `${x.slug}: when it is done`);
    assert.doesNotMatch(x.text.replace(/\b[A-Z]+\.md\b|README/g, ''), /[A-Z]{6,}/, `${x.slug}: no shouting`);
  }
});

test('commands of a new environment are filled in, the rest stays to be filled in', () => {
  const js = agentFile('any-project', 'js');
  assert.match(js, /^- Test everything: `npm test`$/m);
  assert.match(js, /^- Run: `<start>`$/m);
  assert.match(agentFile('python-tool', 'python'), /^- Test: `python3 -m unittest`$/m);
  assert.match(agentFile('any-project', 'other'), /^- Test everything: `<test>`$/m);
  for (const bad of ['../../README', 'nothing', '', null, {}]) assert.equal(agentFile(bad), null);
});

test('a file without the lines at the top is left out', () => {
  assert.equal(parse('x', '# Only text'), null);
  assert.equal(parse('x', '---\nname: A\ngroup: Unknown\n---\ntext'), null);
  assert.equal(parse('x', '---\r\nname: A: b\r\ngroup: Software\r\n---\r\n# T\r\n').name, 'A: b');
});

test('the first name of a chat leaves out what was attached', () => {
  assert.equal(firstWords('Terminal of tester:\n```\n● 3 failed\n```\nWhat went\nwrong here?', 80), 'What went wrong here?');
  assert.equal(firstWords('  Build a gallery  ', 9), 'Build a g');
  assert.equal(firstWords('```\nonly code\n```', 80), '``` only code ```');
});
