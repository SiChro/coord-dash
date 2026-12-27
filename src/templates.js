// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Ready-made AGENTS.md files (templates/agents-md/*.md): offered in the workspace under
// Instructions, and for the folder of a new environment. A few lines at the top say what it is.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'agents-md');
export const GROUPS = ['Software', 'Data and text', 'Running things', 'Ways of working'];
// The commands of a folder that src/environments.js makes, so that they don't have to be looked up
const KNOWN = {
  js: { 'Set up': 'npm install', Test: 'npm test', 'Test everything': 'npm test', 'Test one file': 'node --test test/start.test.js' },
  python: { Test: 'python3 -m unittest', 'Test everything': 'python3 -m unittest', 'Test one file': 'python3 -m unittest test_start.py' },
};

export function parse(slug, raw) {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(raw.replace(/\r\n/g, '\n'));
  if (!m) return null;
  const head = Object.fromEntries(m[1].split('\n').map((l) => /^(\w+):\s*(.+)$/.exec(l)?.slice(1)).filter(Boolean));
  return head.name && GROUPS.includes(head.group) ? { slug, name: head.name, about: head.about || '', group: head.group, text: m[2].trim() } : null;
}

let all = null;
export function agentFiles(dir = DIR) {
  if (all && dir === DIR) return all;
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => /^[a-z0-9-]+\.md$/.test(f)); } catch { /* an installation without them */ }
  const list = names.map((f) => parse(f.slice(0, -3), fs.readFileSync(path.join(dir, f), 'utf8'))).filter(Boolean)
    .sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || (b.slug === 'any-project') - (a.slug === 'any-project') || a.name.localeCompare(b.name));
  if (dir === DIR) all = list;
  return list;
}

// The text for a new folder of this kind: → null if there is no such file
export function agentFile(slug, kind = 'other') {
  const t = agentFiles().find((x) => x.slug === slug);
  if (!t) return null;
  const known = KNOWN[kind] || {};
  return t.text.replace(/^- ([A-Z][^:\n]*): `<[^\n]*$/gm, (line, what) => (Object.hasOwn(known, what) ? `- ${what}: \`${known[what]}\`` : line));
}
