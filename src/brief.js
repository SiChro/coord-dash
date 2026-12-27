// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// What a new chat is told before your first message: about you (Settings), the system prompt of your
// own model if you chose one, ready-made instructions, and where the chosen knowledge is. The same text for
// Claude Code (--append-system-prompt-file), Codex (developer_instructions) and local models; the
// programs' own instructions and a project's CLAUDE.md or AGENTS.md still apply.
import { zoned } from './time.js';

export const MAX_BRIEF = 100e3; // bytes: more would hardly be followed, and one argument of a program may have 128 KB

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const ids = (v) => { if (v === undefined || v === null) return []; if (!Array.isArray(v) || v.length > 20 || v.some((x) => typeof x !== 'string')) throw fail('At most 20 of each kind.'); return v; };

// Words in a system prompt that stand for something else, written as in other chat programs
function fillIn(text, cfg, now) {
  if (!text.includes('{{')) return text;
  const t = zoned(now, cfg.timeZone);
  const words = { CURRENT_DATE: t.date, CURRENT_TIME: t.time, CURRENT_DATETIME: `${t.date} ${t.time}`, CURRENT_WEEKDAY: new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: cfg.timeZone }).format(now), CURRENT_TIMEZONE: cfg.timeZone || '', USER_NAME: cfg.you?.name || 'the user' };
  return text.replace(/\{\{\s*([A-Z_]{1,30})\s*\}\}/g, (all, w) => (Object.hasOwn(words, w) ? words[w] : all));
}

export function aboutYou(you) {
  if (!you?.on) return '';
  const lines = [you.name && `Their name: ${you.name}`, you.about, you.style && `How they would like answers:\n${you.style}`].filter(Boolean);
  return lines.length ? `# About the person you work for\n${lines.join('\n\n')}` : '';
}

// use: { assistant: id, instructions: [ids], knowledge: [ids] }
// → { text, folders, names: { assistant, id, instructions, knowledge }, use } (use: with what your own model brings along)
// documents: false for a local model: it opens no folders, but gets the passages that fit (src/chats.js)
export function brief({ cfg, library, use = {}, documents = true, now = new Date() }) {
  if (!use || typeof use !== 'object' || Array.isArray(use)) throw fail('Choose from the lists.');
  const a = use.assistant ? library.list().assistants.find((x) => x.id === use.assistant) : null;
  if (use.assistant && !a) throw fail('This model of yours does not exist any more.', 404);
  const all = {
    assistant: a?.id || null,
    instructions: [...new Set([...(a?.instructions || []), ...ids(use.instructions)])],
    knowledge: [...new Set([...(a?.knowledge || []), ...ids(use.knowledge)])],
  };
  all.full = (a?.full || []).filter((id) => all.knowledge.includes(id));
  const lib = library.compose({ ...all, knowledge: documents ? all.knowledge : [] });
  if (!documents) lib.names.knowledge = library.list().knowledge.filter((b) => all.knowledge.includes(b.id)).map((b) => b.name);
  const text = [aboutYou(cfg.you), a && fillIn(a.text, cfg, now).trim(), lib.text].filter(Boolean).join('\n\n');
  if (Buffer.byteLength(text) > MAX_BRIEF) throw fail('The instructions and the knowledge told in full are too long together (at most about 100,000 characters). Choose fewer, or switch “In full” off.');
  return { text, folders: lib.folders, names: { assistant: a?.name || '', ...(a ? { id: a.id } : {}), ...lib.names }, use: all };
}

// A few to begin with, offered on the Settings page. Written for coord-dash.
export const EXAMPLES = {
  instructions: [
    { name: 'Plain words', about: 'For people who don’t program', text: 'The person you work for is not a developer.\n- Explain in plain words what you did and why it matters to them. Leave out internals unless they ask.\n- When they have to run something, give one command at a time, say on which machine, and what they should see.\n- When there is a choice, recommend one option and say in one sentence what speaks against it.\n- Say plainly what you did not check or could not finish.' },
    { name: 'Careful with a server', about: 'Look first, change later', text: '- Begin with commands that only look. List what you found before you change anything.\n- Before a change: say what it does, how to undo it, and make a copy of every file you will edit.\n- Never restart or stop a service, delete data or change access rights without a clear yes for exactly that.\n- One change at a time; check after each that everything still works.\n- Never print passwords, keys or tokens.' },
    { name: 'Good software work', about: 'Tests, small steps, honest reports', text: '- Read the code around a change first and follow its style. Reuse what is there; add no dependency without asking.\n- Work in small steps. For every behaviour you add or repair, add or adapt a test, and run the project’s tests before you say that something is done.\n- Fix the cause, not the symptom. Never weaken or skip a test to make it pass.\n- Don’t touch what the task doesn’t need. Never commit secrets.\n- At the end: what changed, how it was checked, what is still open.' },
    { name: 'Thorough review', about: 'Looks for real mistakes', text: 'Review, don’t rewrite.\n- Look for mistakes that lead to wrong results, lost data, security holes or crashes, and say with which input they happen.\n- Check each one against the code before you report it. Leave out matters of taste.\n- Order by importance. For each: file and line, what goes wrong, the smallest repair.\n- If you find nothing, say so, and say what you did not look at.' },
    { name: 'Keep going', about: 'For long work without you', text: '- Work on your own until the goal is reached. Choose sensible defaults, write down what you decided, and don’t stop for questions that you can answer yourself.\n- Keep a list of tasks up to date and do one after the other.\n- Stop and ask only before something that can’t be undone, costs money or leaves this machine.\n- After each larger step: test, save the state, and go on with the next.' },
    { name: 'Research with sources', about: 'Checks before it claims', text: '- Say where each important statement comes from, with a link or a file name.\n- Prefer original sources and check how old they are. Two independent sources for anything that matters.\n- Separate what is known, what is likely and what is a guess.\n- Begin with the answer in two sentences, then the details.' },
  ],
  prompts: [
    { name: 'summary', about: 'Sum up what happened here', text: 'Sum up this conversation in at most ten short points: what was decided, what was done, what is still open, and what you need from me.' },
    { name: 'plan', about: 'A plan before work begins', text: 'Before you change anything, make a plan for: {{goal}}\n\nList the steps in order, what could go wrong, and how you will check that it works. Then wait for my OK.' },
    { name: 'explain', about: 'Explain something simply', text: 'Explain {{topic}} in plain words, with one everyday example. Then say in one sentence why it matters here.' },
    { name: 'review', about: 'Check the last changes', text: 'Look at the changes since {{commit or date}} with fresh eyes. Report only real mistakes: where, when they happen, and the smallest repair. Don’t change anything yet.' },
    { name: 'handover', about: 'Notes for the next session', text: 'Write a handover for the next session: the goal, what is done (with commits), what is open, what was decided and why, traps to avoid, and the next step.' },
  ],
};
