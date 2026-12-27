// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// What is a session doing? Decided from three sources, each a fallback for the others:
// - the visible screen (a permission dialog, the "esc to interrupt" line while working, errors),
// - the Claude Code transcript (is the turn finished, did it end with a question, tool calls
//   still waiting, API errors),
// - Claude Code's own status file (idle / busy), when this version writes one.
// Pure functions: no tmux, no files. Every result says which signal decided it ("reason").

export const LABELS = {
  working: 'Working',
  permission: 'Needs permission',
  question: 'Waiting for your answer',
  idle: 'Idle',
  error: 'Error',
  sessions: 'Conversation list open',
  menu: 'Menu open',
  'no-claude': 'Claude not running',
  other: 'Other program',
  missing: 'Session missing',
  unknown: 'Unknown',
};
export const NEEDS_YOU = new Set(['permission', 'question', 'error']);

const SHELLS = /^-?(bash|zsh|sh|dash|fish|ksh|tcsh|csh)$/;
// Claude Code shows up as "claude", "node", or its version number (native installs run a
// binary named after the version, e.g. 2.1.40).
// "node" alone proves nothing (any Node program): it counts only with Claude Code's status file.
const CLAUDE_CMD = /^(claude|\d+\.\d+\.\d+)$/;

// Is Claude Code what the pane shows? inst: its status-file entry if one was found below the
// pane; inst.foreground false = paused with Ctrl+Z or in the background, so something else has
// the screen.
export function isClaudePane(command, inst) {
  if (inst) return inst.foreground !== false;
  return CLAUDE_CMD.test(command || '');
}

const BOX = /^[\s│┃|]+|[\s│┃|]+$/g;
const clean = (l) => l.replace(BOX, '').trim();
const nonEmpty = (lines) => lines.map(clean).filter(Boolean);

// The bottom part of the screen, where Claude Code's status and dialogs are (empty rows below
// the content, on a screen that isn't full yet, don't count).
function bottom(lines, n) {
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  return lines.slice(Math.max(0, end - n), end);
}

// "✻ Thinking… (esc to interrupt · 12s)" or a footer "… · esc to interrupt": only as Claude Code
// prints it, after a bracket, a dot or at the start, not quoted in a reply.
export function screenWorking(lines) {
  return bottom(lines, 20).some((l) => /(^|[(·•])\s*esc to (interrupt|cancel the request)\b/i.test(clean(l)));
}

const RULE = /[─━═]{6,}/;

// Text of a line with colour codes, without what the program only hints at: Claude Code's
// placeholder ("Try …") and suggestions are dim or grey, with the cursor on the first letter.
function typedText(raw) {
  let dim = false;
  let inverse = false;
  let out = '';
  for (const part of raw.split(/(\x1b\[[0-9;:]*m)/)) {
    const m = part.match(/^\x1b\[([0-9;:]*)m$/);
    if (!m) {
      if (!dim && !(inverse && [...part].length === 1)) out += part;
      else if (inverse) out += '\u0000'; // the cursor on a letter: decided by what follows
      continue;
    }
    const c = m[1].split(/[;:]/).map(Number);
    for (let i = 0; i < c.length; i++) {
      if (c[i] === 0) { dim = false; inverse = false; }
      else if (c[i] === 2) dim = true;
      else if (c[i] === 22 || c[i] === 39) dim = false;
      else if (c[i] === 7) inverse = true;
      else if (c[i] === 27) inverse = false;
      else if (c[i] === 90) dim = true;
      else if (c[i] === 38 && c[i + 1] === 5) { dim = c[i + 2] >= 236 && c[i + 2] <= 249; i += 2; }
      else if (c[i] === 38 && c[i + 1] === 2) {
        const v = c.slice(i + 2).filter((x) => Number.isFinite(x)).slice(-3);
        dim = Math.max(...v) - Math.min(...v) <= 14 && Math.max(...v) < 190;
        i = c.length;
      } else if (c[i] >= 30 && c[i] <= 37) dim = false;
    }
  }
  return out;
}

// A choice with the pointer on it: "❯ 1. Yes".
const CHOSEN = /^\s*[│┃|]?\s*[❯›>➜▶]\s*\d+\.\s+\S/;

// Claude Code's input box at the bottom: between two rules, starting with ">" or "❯".
// A command waiting for permission can contain lines that look like one. Taking those for the
// input box would hide the dialog, and a message would then approve it. So it counts only from the
// first column (a dialog's content is indented) and without a choice to pick after its first line.
// raw: screen lines with colour codes. → { text: what is typed in it } or null if not visible.
export function promptBox(rawLines) {
  const raw = rawLines.map((l) => l.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')); // links, titles
  const txt = raw.map((l) => l.replace(/\x1b\[[0-9;:]*m/g, ''));
  let end = txt.length;
  while (end > 0 && !txt[end - 1].trim()) end--;
  const rules = [];
  for (let i = end - 1; i >= Math.max(0, end - 40) && rules.length < 2; i--) if (/^[╭╰─━═]/.test(txt[i]) && RULE.test(txt[i])) rules.push(i);
  if (rules.length < 2 || end - rules[0] > 8 || rules[0] - rules[1] < 2) return null;
  if (txt.slice(rules[1] + 2).some((l) => CHOSEN.test(l))) return null;
  const inside = [];
  for (let i = rules[1] + 1; i < rules[0]; i++) inside.push(i);
  if (!/^(?:[│┃|]\s*)?[❯›>](\s|$)/.test(txt[inside[0]])) return null;
  const boxed = /^[╭┌]/.test(txt[rules[1]]);
  const typed = inside.map((i) => {
    const line = typedText(raw[i]);
    return boxed ? line.replace(/^[│┃|]/, '').replace(/[│┃|]\s*$/, '') : line;
  }).join('\n').replace(/^\s*[❯›>]/, '');
  // a lone cursor letter in front of a hint is part of the hint
  const text = typed.replace(/\u0000/g, '').trim();
  return { text };
}

// A dialog asking you to choose: "Do you want to proceed?" with numbered options (permission),
// or a question with options to pick (Claude's own questions). Returns
// { kind: 'permission'|'choice', question, context, options } or null.
export function screenDialog(lines) {
  const tail = bottom(lines, 40);
  const opt = (l) => /^\s*[│┃|]?\s*[❯›>➜▶]?\s*\d+\.\s+\S/.test(l);
  // With Claude Code's input box in view there is no dialog: it is a reply that quotes one. (Unless
  // the "box" begins with a number: then rather take it for a dialog, so that nothing is typed.)
  const box = promptBox(lines);
  const quoted = box && !/^\d+\.\s/.test(box.text);
  let qi = -1; // line where the question ends (a long one wraps over several lines)
  let qText = '';
  for (let i = tail.length - 1; i >= 0 && qi < 0 && !quoted; i--) {
    if (!/\b(Do you want to|Would you like to)\b/i.test(tail[i])) continue;
    let text = '';
    for (let k = i; k < Math.min(tail.length, i + 5); k++) {
      if (k > i && opt(tail[k])) break;
      text = `${text} ${clean(tail[k])}`.trim();
      if (/\?/.test(text)) { if (tail.slice(k + 1, k + 8).some(opt)) { qi = k; qText = text; } break; }
    }
    if (qi >= 0) { tail.splice(i, qi - i + 1, qText); qi = i; }
  }
  if (qi >= 0) {
    const context = [];
    for (let i = qi - 1; i >= 0 && context.length < 6; i--) {
      if (/^\s*[╭┌─━═]{3,}|^[─━═\s]{10,}$/.test(tail[i])) break; // top of the dialog box
      const c = clean(tail[i]);
      if (c) context.unshift(c);
    }
    const options = nonEmpty(tail.slice(qi + 1, qi + 8).filter(opt)).map((l) => l.replace(/^[❯›>➜▶]\s*/, ''));
    return { kind: 'permission', question: qText, context, options };
  }
  // any other list of numbered options with a pointer on one of them, and no input box below it
  // (your own numbered message, echoed as "❯ 1. …", has the input box below)
  const at = tail.findLastIndex((l) => /^\s*[│┃|]?\s*[❯›➜▶]\s*\d+\.\s+\S/.test(l));
  if (at >= 0 && tail.filter(opt).length >= 2 && tail.length - at <= 24 && !promptBox(lines)) {
    let first = at;
    while (first > 0 && tail.slice(Math.max(0, first - 4), first).some(opt)) first--;
    while (first < at && !opt(tail[first])) first++;
    const question = nonEmpty(tail.slice(Math.max(0, first - 4), first)).pop() || '';
    return { kind: 'choice', question, context: [], options: nonEmpty(tail.slice(first).filter(opt)).map((l) => l.replace(/^[❯›>➜▶]\s*/, '')) };
  }
  if (bottom(lines, 6).some((l) => /Enter to (select|confirm)|↑\/↓ to (navigate|select)/i.test(l))) {
    const optLines = tail.filter(opt);
    if (optLines.length >= 2) {
      const first = tail.findIndex(opt);
      const question = nonEmpty(tail.slice(Math.max(0, first - 4), first)).pop() || '';
      return { kind: 'choice', question, context: [], options: nonEmpty(optLines).map((l) => l.replace(/^[❯›>➜▶]\s*/, '')) };
    }
  }
  return null;
}

// Claude Code's own list of conversations (recent versions show it after /exit, which only
// moves a conversation to the background). Text typed there starts a NEW conversation, so this
// must never look like an idle agent. Returns { needInput, completed } or null.
export function screenSessionList(lines) {
  const tail = bottom(lines, 60);
  const prompt = tail.slice(-8).some((l) => /^\s*[❯›>]\s*describe a task for a new session\b/i.test(l));
  const head = tail.map((l) => l.match(/\b(\d+) awaiting input\b/i)).find(Boolean);
  const hint = tail.slice(-4).some((l) => /\benter to return\b.*\bspace to reply\b/i.test(l));
  if (!prompt && !hint) return null;
  const done = tail.map((l) => l.match(/\b(\d+) completed\b/i)).find(Boolean);
  return { needInput: head ? Number(head[1]) : 0, completed: done ? Number(done[1]) : 0 };
}

// Any other menu that takes over the keyboard (resume, rewind, model, settings, trust this
// folder, …): a line of key hints at the bottom, and no input box.
export function screenMenu(lines) {
  if (promptBox(lines)) return false;
  return bottom(lines, 6).some((l) => /\b(enter|return|↵|space)\s+to\s+(select|confirm|continue|restore|resume|open|set|toggle|submit)\b|\besc(ape)?\s+to\s+(cancel|exit|close|go back|dismiss)\b/i.test(l));
}

const ERROR_RE = /\b(API Error|Request timed out|Connection error|overloaded_error|rate[ _]limit|credit balance is too low|Please run \/login|OAuth token (has )?expired|Invalid API key|Claude usage limit reached)\b/i;
export function screenError(lines) {
  const hit = bottom(lines, 14).map(clean).reverse().find((l) => ERROR_RE.test(l));
  return hit || null;
}

// "2 background tasks", "1 shell running", …: shown by Claude Code at the bottom.
export function screenBackground(lines) {
  for (const l of bottom(lines, 8)) {
    const m = l.match(/(\d+)\s+(?:background\s+(?:tasks?|shells?|agents?|bash(?:es)?)|(?:shells?|bash(?:es)?|tasks?|agents?)\s+running)\b/i);
    if (m) return Number(m[1]);
  }
  return null;
}

const SECTION_RE = /^\s*(?:#{1,6}\s*|\*\*|__)?\s*(waiting (?:on|for) you|needs? (?:from )?you|needs your (?:decision|input|ok|answer)|questions? for you|open questions|decisions? (?:needed|for you)|action needed|your (?:call|decision|input|answer|go|ok)\b)/i;

// Does a finished reply wait for you? A "Waiting on you"-style section (its items), or a last
// paragraph ending in a question mark. Returns the text to show, or null.
export function replyQuestion(text) {
  if (!text) return null;
  const lines = text.split('\n');
  const si = lines.findIndex((l) => SECTION_RE.test(l));
  if (si >= 0) {
    const out = [lines[si].replace(/[#*_:]+/g, ' ').trim()];
    for (let i = si + 1; i < lines.length && out.length < 12; i++) {
      if (/^\s*#{1,6}\s/.test(lines[i]) && out.length > 1) break; // next heading
      if (!lines[i].trim()) { if (out.length > 1 && !lines[i + 1]?.trim().match(/^([-*•]|\d+\.)\s/)) break; continue; }
      out.push(lines[i].trim());
    }
    return out.join('\n');
  }
  const paras = text.trim().split(/\n\s*\n/);
  const last = paras[paras.length - 1].trim();
  // "Should I drop the table? I will wait for your go-ahead.": asks, though it doesn't end in "?"
  const waits = /\b(wait(ing)? (for|on) (you|your)|let me know (if|which|whether|what|how|when|and)|(your|the) go-ahead|before I (continue|proceed|start|go on)|once you (confirm|decide|approve|answer)|please (confirm|decide|choose|approve))\b/i;
  if (/\?[*_)"'”»\s]*$/.test(last) || waits.test(last)) return last.length > 400 ? `…${last.slice(-400)}` : last;
  return null;
}

// input: { running, pane: { command, alt }, claude: { instance, how } | null,
//          screen: [lines], summary: TranscriptSummary | null, now }
// → { state, reason, question?, permission?, error? }
export function detectState({ running, pane = {}, claude = null, screen = [], summary = null, now = Date.now() }) {
  if (!running) return { state: 'missing', reason: 'no tmux session with this name' };
  const inst = claude?.instance || null;
  const cmd = String(pane.command || '');
  if (!isClaudePane(cmd, inst)) {
    const paused = inst ? '; Claude Code is paused in the background (fg brings it back)' : '';
    if (SHELLS.test(cmd)) return { state: 'no-claude', reason: `the session shows a ${cmd} prompt${paused}` };
    return { state: 'other', reason: `runs ${cmd || 'an unknown program'}${paused}` };
  }

  const dialog = screenDialog(screen);
  if (dialog?.kind === 'permission') return { state: 'permission', reason: 'screen: permission dialog', permission: dialog };
  if (dialog?.kind === 'choice') return { state: 'question', reason: 'screen: a question with choices', question: [dialog.question, ...dialog.options].filter(Boolean).join('\n') };
  if (screenWorking(screen)) return { state: 'working', reason: 'screen: "esc to interrupt"' };
  const convs = screenSessionList(screen);
  if (convs) {
    const n = convs.needInput;
    return { state: 'sessions', reason: `screen: Claude Code's list of conversations${n ? ` (${n} waiting for input)` : ''}. Enter opens the selected one; typed text would start a new one` };
  }

  if (screenMenu(screen)) return { state: 'menu', reason: 'screen: a menu waits for a choice (Esc usually closes it)' };

  const waiting = summary?.waitingTool();
  if (waiting?.kind === 'question') return { state: 'question', reason: 'transcript: the agent asked a question', question: waiting.text };
  if (waiting?.kind === 'plan') return { state: 'permission', reason: 'transcript: a plan waits for approval', permission: { question: waiting.text, context: [], options: [] } };
  if (inst?.status === 'busy') return { state: 'working', reason: 'Claude Code status: busy' };

  // Claude Code itself says idle, and said so after the newest transcript record: believe it
  // (some commands, like /model, leave a record that looks like an unanswered prompt)
  const saysIdle = inst?.status === 'idle' && inst.statusAt && summary?.lastTime && inst.statusAt > summary.lastTime + 2000;
  if (summary && !summary.turnEnded && !saysIdle && (summary.lastPrompt || summary.pending.size)) {
    const quiet = summary.lastTime ? now - summary.lastTime : 0;
    if (quiet > 15 * 60e3) return { state: 'unknown', reason: `transcript: turn not finished, but nothing new for ${Math.round(quiet / 60e3)} min` };
    return { state: 'working', reason: summary.pending.size ? 'transcript: a tool is running' : 'transcript: waiting for the model' };
  }

  // Errors: the transcript knows whether the last turn ended in one; an error line on screen is
  // used only without a transcript (it may be an old one the agent has recovered from).
  if (summary?.error && summary.turnEnded) return { state: 'error', reason: 'transcript: the turn ended with an error', error: summary.error.text };
  const scrErr = summary ? null : screenError(screen);
  if (scrErr) return { state: 'error', reason: 'screen: error message', error: scrErr };

  if (summary?.turnEnded || inst?.status === 'idle' || !summary) {
    const q = summary?.interrupted ? null : replyQuestion(summary?.lastReply?.text);
    if (q) return { state: 'question', reason: 'transcript: the last reply asks you something', question: q };
    const why = summary?.interrupted ? 'transcript: interrupted' : summary?.turnEnded ? 'transcript: turn finished'
      : inst?.status === 'idle' ? 'Claude Code status: idle' : 'screen: nothing running';
    return { state: 'idle', reason: why };
  }
  return { state: 'unknown', reason: 'no clear signal' };
}

// Claude Code's permission mode as its last lines show it ("⏵⏵ auto mode on (shift+tab to cycle)").
// 'manual' (it asks) has no line of its own in every version. null: can't be told.
const MODES = [[/\bauto mode on\b/i, 'auto'], [/\baccept edits on\b/i, 'acceptEdits'], [/\bplan mode on\b/i, 'plan'], [/\bbypass permissions on\b/i, 'bypassPermissions'], [/\bmanual mode on\b|^\s*\? for shortcuts/i, 'manual']];
export function screenMode(screen) {
  for (const l of screen.filter((x) => x.trim()).slice(-8).reverse()) for (const [re, mode] of MODES) if (re.test(l)) return mode;
  return null;
}
