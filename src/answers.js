// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The numbered choices of a dialog on an agent's screen, for the answer buttons in "Needs you".
//
// A button approves something without the terminal in view, and what is on the screen can come from
// the agent or from a command it wants to run. So buttons are only offered when the whole dialog is
// known, from its top edge to the last line, there is only one way to read its choices, and
// everything in it can be seen. Otherwise `problem` says why not, and the terminal is the place to
// answer. `id` is a fingerprint of the text exactly as shown: src/input.js looks again right before
// typing and refuses when the screen shows anything else.
// Pure functions: no tmux, no files.
import crypto from 'node:crypto';
import { promptBox, screenDialog } from './state.js';

const POINTER = /^(\s*(?:[│┃]\s*)?)[❯›➜▶](\s*\d{1,2}\.\s)/;
const OPTION = /^(\s*(?:[│┃]\s*)?)([❯›➜▶]\s*)?(\d{1,2})\.\s+(\S.*)$/;
const MORE = /^\s*(?:[│┃]\s*)?[↑↓⌃⌄]\s*\d{1,2}\.\s/; // a list that goes on above or below
const BOX_TOP = /^╭[─━═]+╮$/;
const DASHES = /^╌{20,}$/; // Claude Code's lines around a command or diff
// Characters that change how the text around them looks, or can't be seen at all.
const HIDDEN = /(?![\n\t\u200d\ufe0e\ufe0f])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}]/gu;
// These want text or a further key, not only their number: answered in the terminal.
const NEEDS_MORE = /^(type (something|here)|chat about|other\b|\[.?\]|[☐☑☒✔◯◉○●□■])/i;
// More than this once: the page asks again before sending it. In a permission dialog that is
// everything but a plain "Yes" and "No…".
const LASTING = /don['’]?t ask again|\balways\b|\ball edits\b|\ballow all\b|\ball future\b|(during|for) this session|auto[- ]?(accept|mode)|bypass|\btrust\b/i;
const RISKY = /bypass permissions|\btrust\b/i;

const squash = (l) => l.replace(/\s+/g, ' ').trim();
const bare = (s) => s.replace(/\s+/g, '');

// Is what the screen shows exactly one of the questions the agent's transcript is waiting with, from
// its first word to its last choice? head: the lines between the top edge and the first choice (a
// title, then the question), choices: the text of each choice.
function sameAsAsked(head, choices, asked) {
  const from = head.findIndex((l) => l.trim());
  const shown = bare(head.slice(from + 1).map((l) => l.replace(/^\s*[│┃]/, '')).join(''));
  if (!shown) return false;
  const like = asked.filter((q) => bare(q.question).endsWith(shown));
  return like.length > 0 && like.every((q) => bare(q.question) === shown
    && q.options.length > 0 && q.options.length <= choices.length && q.options.every((o, i) => bare(choices[i]).startsWith(bare(o))));
}

// lines: the visible screen, width: the terminal's columns, asked: the questions its transcript is
// waiting with, [{ question, options: [label] }]. → null without such a dialog, else
// { kind, complete, problem, id, text, options: [{ n, label, direct, lasting }] }
export function screenAnswers(lines, width, asked = []) {
  const dialog = screenDialog(lines);
  if (!dialog || promptBox(lines)) return null; // with an input box, a number would be typed into it
  const opts = lines.map((l) => {
    const m = l.match(OPTION);
    return m && { n: Number(m[3]), text: m[4], pointer: !!m[2], col: l.search(/\d/) };
  });
  const at = opts.findLastIndex((o) => o?.pointer); // the choice the pointer is on: this dialog is live
  if (at < 0) return null;
  const { col } = opts[at];
  const rows = [at]; // the lines of choices 1, 2, 3 …: numbered in order, in the same column
  for (let i = at - 1; i >= 0 && opts[rows[0]].n > 1; i--) if (opts[i]?.col === col && opts[i].n === opts[rows[0]].n - 1) rows.unshift(i);
  for (let i = at + 1; i < lines.length; i++) if (opts[i]?.col === col && opts[i].n === opts[rows.at(-1)].n + 1) rows.push(i);
  if (rows.length < 2 || opts[rows[0]].n !== 1) return null;

  // The top edge: a line across the whole terminal, or the top of a box; there must be only one.
  // Where Claude Code indents everything inside, no command or question can draw such a line: true
  // for permission dialogs and, in recent versions, for an agent's own questions ("Ask · …"). In
  // older ones their text starts in the first column, and nothing on the screen can prove where it
  // begins: then it must be, word for word, the one in the agent's transcript.
  const isEdge = (l) => BOX_TOP.test(l) || (width > 0 && l.length === width && /^[─━═]+$/.test(l));
  const edges = [];
  for (let i = rows[0] - 1; i >= 0; i--) if (isEdge(lines[i])) edges.push(i);
  const top = edges[0] ?? -1;
  let end = lines.length;
  while (end > 0 && (!lines[end - 1].trim() || /^\s*╰/.test(lines[end - 1]))) end--;
  const indented = lines.slice(top + 1, end).every((l) => /^(\s|[│┃]|$)/.test(l) || DASHES.test(l));
  const permission = dialog.kind === 'permission' && indented;
  const title = lines.slice(top + 1, rows[0]).find((l) => l.trim()) || '';
  const proven = permission || (indented && /^\s+Ask · \S/.test(title));
  let problem = null;
  if (top < 0) problem = 'Its beginning is not on the agent’s screen.';
  else if (edges.length > 1) problem = 'It could not be read for certain.';
  // A line below the choices belongs to an input box (then this is a draft in it), except the one
  // Claude Code draws in front of its own last choices ("Chat about this").
  for (let i = rows[0] + 1; i < end; i++) {
    if (!/^[╭╰─━═]{6,}/.test(lines[i])) continue;
    let k = i + 1;
    while (k < end && !lines[k].trim()) k++;
    if (!rows.includes(k)) return null;
  }

  // other numbers that could be taken for the choices
  for (let i = top + 1; i < end; i++) {
    if (MORE.test(lines[i])) problem ||= 'It has more choices than the agent’s screen shows.';
    if (opts[i] && !rows.includes(i) && (opts[i].pointer || opts[i].col === col || i > rows[0])) problem ||= 'Its choices could not be read for certain.';
  }

  const boxed = top >= 0 && BOX_TOP.test(lines[top]);
  const inner = (l) => (boxed ? l.replace(/^[│┃]\s?|\s*[│┃]\s*$/g, '') : l).replace(/\s+$/, '');
  const body = lines.slice(top + 1, end).map((l, k) => inner(rows.includes(top + 1 + k) ? l.replace(POINTER, '$1 $2') : l));
  while (body.length && !body[0].trim()) body.shift();
  const indent = Math.min(...body.filter((l) => l.trim() && !DASHES.test(l)).map((l) => l.search(/\S/)));
  const show = (s) => s.replace(HIDDEN, (c) => `⟨U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
  const plain = body.map((l) => (DASHES.test(l) ? '╌'.repeat(20) : l.slice(indent))).join('\n');
  const visible = show(plain);
  if (visible !== plain) problem = 'It contains invisible characters, or ones that change how the text looks (shown as ⟨U+…⟩).';
  const text = visible.replace(/\t/g, '⇥   '); // a tab is worth seeing, but nothing unusual

  const risky = permission ? RISKY.test(plain) : false; // in a question it is just a word
  const options = rows.map((r, k) => {
    // a choice goes on over the lines below it: the rest of a long text, or its explanation
    let e = r + 1;
    while (e < (rows[k + 1] ?? end) && inner(lines[e]).trim() && lines[e].search(/[^\s│┃]/) >= col) e++;
    const own = squash(inner(lines[r]).replace(OPTION, '$4'));
    const block = [own, ...lines.slice(r + 1, e).map((l) => squash(inner(l)))].join(' ');
    // the next line continues the choice, rather than explaining it, if its first word had no room
    const next = e > r + 1 ? inner(lines[r + 1]).trim().split(/\s/)[0] : '';
    const goesOn = next !== '' && lines[r].length + 1 + next.length >= width - 10;
    return {
      n: k + 1,
      block,
      label: show(permission || goesOn ? block : own),
      direct: k < 9 && !NEEDS_MORE.test(own),
      lasting: LASTING.test(block) || (permission && !/^(yes|no\b.*)$/i.test(block)) || (risky && !/^no\b/i.test(block)),
    };
  });
  if (!proven && !problem && !sameAsAsked(lines.slice(top + 1, rows[0]), options.map((o) => o.block), asked)) problem = 'It could not be checked that this is all of it.';
  for (const o of options) delete o.block;
  const id = crypto.createHash('sha256').update(JSON.stringify([dialog.kind, plain])).digest('hex').slice(0, 24);
  return { kind: dialog.kind, complete: !problem, problem, id, text, options };
}
