// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Which Claude Code runs in which tmux session, and where its transcript is. Read-only.
//
// Claude Code keeps a small file per running instance, ~/.claude/sessions/<pid>.json, with the
// conversation id (sessionId), working folder, version and an idle/busy status. The transcript
// is ~/.claude/projects/<folder>/<sessionId>.jsonl. A tmux pane runs a shell, and Claude Code is
// a child of it: so the Claude of a tmux session is the process below the pane's process that
// has such a file. This works even when two sessions share one project folder.
// Older Claude Code versions have no sessions folder: then the newest transcript of the pane's
// folder is used, but only if no other tmux session works in the same folder.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRecords, taskList } from './transcripts.js';

export function claudeHome(cfg) {
  return cfg.claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

// Claude Code's folder name for a project: every character that is not a letter or digit
// becomes "-" (/home/me/my.app → -home-me-my-app).
export const projectDirName = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');

// pid → parent pid of every process, or null if `ps` can't be run. The map's `stat` property
// holds each process's state (e.g. "S+": in the foreground of its terminal, "T": stopped).
export function processTable() {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,stat=,comm='], { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(null);
      const parent = new Map();
      parent.stat = new Map();
      parent.command = new Map();
      for (const line of out.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)(?:\s+(.+))?$/);
        if (!m) continue;
        parent.set(Number(m[1]), Number(m[2]));
        parent.stat.set(Number(m[1]), m[3]);
        if (m[4]) parent.command.set(Number(m[1]), path.basename(m[4]));
      }
      resolve(parent);
    });
  });
}

// Is `pid` the process `root` or below it?
export function isBelow(parent, pid, root) {
  for (let p = pid, n = 0; p && n < 64; p = parent.get(p), n++) if (p === root) return true;
  return false;
}

// The running Claude Code instances that announce themselves: [{ pid, sessionId, cwd, status, … }].
// Only <digits>.json is read; nothing else in that folder.
export function claudeInstances(home) {
  const dir = path.join(home, 'sessions');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const o = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (!o || typeof o.sessionId !== 'string' || !/^[0-9a-f-]{8,64}$/i.test(o.sessionId)) continue;
      out.push({
        pid: Number(o.pid) || Number(n.slice(0, -5)),
        sessionId: o.sessionId,
        cwd: typeof o.cwd === 'string' ? o.cwd : null,
        status: typeof o.status === 'string' ? o.status : null,
        statusAt: Number(o.statusUpdatedAt) || null,
        name: typeof o.name === 'string' ? o.name : null,
        version: typeof o.version === 'string' ? o.version : null,
      });
    } catch { /* being rewritten: next time */ }
  }
  return out;
}

// Transcript file of a conversation id, or null. Looks in the folder of `cwd` first, then in all
// project folders (the conversation may have started in another folder).
export function transcriptOf(home, sessionId, cwd) {
  const projects = path.join(home, 'projects');
  const file = `${sessionId}.jsonl`;
  if (cwd) {
    const p = path.join(projects, projectDirName(cwd), file);
    if (fs.existsSync(p)) return p;
  }
  try {
    for (const d of fs.readdirSync(projects)) {
      const p = path.join(projects, d, file);
      if (fs.existsSync(p)) return p;
    }
  } catch { /* no projects folder */ }
  return null;
}

// The task list of a conversation as Claude Code keeps it, ~/.claude/tasks/<id>/<n>.json, in the
// order the tasks were made; null if it has none there (older versions, or no tasks).
export function tasksOf(home, sessionId) {
  const dir = path.join(home, 'tasks', sessionId);
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  const items = [];
  for (const n of names.filter((x) => /^\d{1,9}\.json$/.test(x)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).slice(0, 200)) {
    try {
      const st = fs.lstatSync(path.join(dir, n));
      if (st.isFile() && st.size < 256 * 1024) items.push(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
    } catch { /* being rewritten: next time */ }
  }
  const list = taskList(items);
  return list.length ? list : null;
}

// Newest transcript in the project folder of `cwd` (fallback for old Claude Code versions). Two folders can
// have the same project folder (/a/b and /a-b): the folder a conversation began in decides, which never changes.
const beganIn = new Map(); // transcript → folder
function folderOf(file) {
  if (!beganIn.has(file)) {
    const cwd = readRecords(file, 0, 64 * 1024).records.map(({ r }) => r.cwd).find((x) => typeof x === 'string');
    if (!cwd) return null; // only just begun
    if (beganIn.size > 5000) beganIn.clear();
    beganIn.set(file, cwd);
  }
  return beganIn.get(file);
}
export function newestTranscript(home, cwd) {
  const dir = path.join(home, 'projects', projectDirName(cwd));
  try {
    const files = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).map((n) => ({ file: path.join(dir, n), m: fs.statSync(path.join(dir, n)).mtimeMs }));
    return files.sort((a, b) => b.m - a.m).find((f) => folderOf(f.file) === cwd)?.file || null;
  } catch { return null; } // no such folder
}

// For each tmux session { name, panePid, cwd }: its Claude Code and transcript.
// Returns Map name → { instance|null, transcript|null, how: 'process'|'folder'|'shared-folder'|'none' }.
export function matchSessions(home, panes, parent, instances = claudeInstances(home)) {
  const out = new Map();
  const byCwd = new Map();
  for (const p of panes) if (p.cwd) byCwd.set(projectDirName(p.cwd), (byCwd.get(projectDirName(p.cwd)) || 0) + 1);
  for (const p of panes) {
    // the pane's own process or one below it; one in the foreground before a paused one
    const below = parent ? instances.filter((i) => isBelow(parent, i.pid, p.panePid)) : [];
    const front = (i) => { const st = parent.stat?.get(i.pid); return st === undefined || (st.includes('+') && !st.startsWith('T')); };
    const found = below.find(front) || below[0];
    const inst = found ? { ...found, foreground: front(found) } : null;
    if (inst) {
      out.set(p.name, { instance: inst, transcript: transcriptOf(home, inst.sessionId, inst.cwd || p.cwd), how: 'process' });
    } else if (instances.length === 0 && p.cwd && byCwd.get(projectDirName(p.cwd)) === 1) {
      out.set(p.name, { instance: null, transcript: newestTranscript(home, p.cwd), how: 'folder' });
    } else {
      out.set(p.name, { instance: null, transcript: null, how: p.cwd && byCwd.get(projectDirName(p.cwd)) > 1 && instances.length === 0 ? 'shared-folder' : 'none' });
    }
  }
  return out;
}
