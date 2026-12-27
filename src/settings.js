// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Settings changed from the dashboard's Settings page. They are kept in their own file,
// settings.json next to config.json (mode 600), so the page never rewrites the file with the
// password hash and cookie secret. On start, coord-dash reads config.json, then lays
// settings.json over it. Only the fields listed below can be changed this way, each with a
// plain label, an explanation, limits, and a check on the server. Security settings (listen
// address, password, allowed logins) are not among them.
import fs from 'node:fs';
import path from 'node:path';
import { ASK_MODEL_RE, CONFIG_PATH, NAME_RE, validTimeZone } from './config.js';
import { DenyList, rootProblem } from './paths.js';

export const SETTINGS_PATH = process.env.COORD_DASH_SETTINGS || path.join(path.dirname(CONFIG_PATH), 'settings.json');

const EVENTS = ['needsYou', 'error', 'finished'];

// section: the page of the Settings area it is shown on (public/settings.js)
// type: bool | int | num | choice | ai | long | models | text | url | time | timezone | secret | names | matrix | team | pathmap | pinmap | patterns | paths | units
export const GROUPS = [
  {
    title: 'Look', section: 'appearance',
    fields: [
      { key: 'ui.theme', type: 'choice', options: [['dark', 'Dark'], ['black', 'Black (OLED)'], ['light', 'Light'], ['system', 'As the device']], label: 'Theme', help: 'The terminals on the Live page stay dark in every theme.' },
      { key: 'ui.accent', type: 'choice', options: [['blue', 'Blue'], ['violet', 'Violet'], ['green', 'Green'], ['orange', 'Orange'], ['pink', 'Pink'], ['grey', 'Grey']], label: 'Accent colour', help: 'For main buttons, links and what is selected.' },
      { key: 'ui.font', type: 'choice', options: [['system', 'System'], ['humanist', 'Soft'], ['serif', 'Serif'], ['mono', 'Typewriter']], label: 'Font' },
      { key: 'ui.scale', type: 'int', min: 80, max: 150, unit: '%', label: 'Text size', help: 'For everything except the terminals on the Live page, which have their own A− and A+.' },
      { key: 'ui.density', type: 'choice', options: [['comfortable', 'Comfortable'], ['compact', 'Compact']], label: 'Spacing' },
      { key: 'ui.motion', type: 'bool', label: 'Animations', help: 'Off: menus and panels appear without moving.' },
    ],
  },
  {
    title: 'Conversations', section: 'appearance',
    fields: [
      { key: 'ui.width', type: 'choice', options: [['narrow', 'Narrow'], ['normal', 'Normal'], ['wide', 'Wide'], ['full', 'Whole window']], label: 'Width of a conversation' },
      { key: 'ui.times', type: 'bool', label: 'Show the time under each message' },
      { key: 'ui.steps', type: 'choice', options: [['folded', 'Folded'], ['open', 'Opened'], ['hidden', 'Hidden']], label: 'Steps of an agent (commands, files)', help: 'What it did between two answers.' },
      { key: 'ui.tabTitle', type: 'bool', label: 'Show the title of the chat in the browser tab' },
    ],
  },
  {
    title: 'Writing', section: 'chat',
    fields: [
      { key: 'chat.enter', type: 'choice', options: [['send', 'Sends the message'], ['newline', 'Makes a new line']], label: 'The Enter key', help: 'The other one is always Shift+Enter, or ⌘/Ctrl+Enter for sending. On a phone Enter makes a new line.' },
      { key: 'chat.keepDrafts', type: 'bool', label: 'Keep unsent text', help: 'What you have written in a chat is still there when you come back to it in the same browser tab.' },
      { key: 'chat.tips', type: 'bool', label: 'Suggestions on the start page', help: 'Your own models and prompts as cards below the message box.' },
      { key: 'chat.start', type: 'choice', options: [['last', 'What I used last'], ['assistant', 'The first of my own models']], label: 'A new chat starts with' },
    ],
  },
  {
    title: 'Reading', section: 'chat',
    fields: [
      { key: 'chat.follow', type: 'bool', label: 'Follow the conversation', help: 'Scrolls along while an answer is written, unless you have scrolled up.' },
      { key: 'chat.sound', type: 'bool', label: 'Play a sound when an answer is ready', help: 'Only in a browser window where the Chat page is open.' },
      { key: 'chat.notify', type: 'bool', label: 'Browser notification when an answer is ready', help: 'While the Chat page is open in the background. The browser asks for permission once. For notifications on your phone, see "Notifications".' },
      { key: 'chat.confirmEnd', type: 'bool', label: 'Ask before ending or deleting a chat' },
    ],
  },
  {
    title: 'About you', section: 'personal',
    help: 'Every new chat gets to know this, whether with Claude Code, Codex or a model on this machine. Chats that are already running are not changed. Leave out what you would not tell the providers.',
    fields: [
      { key: 'you.on', type: 'bool', label: 'Tell new chats about me' },
      { key: 'you.name', type: 'text', max: 60, pattern: '^[^\\n]{0,60}$', patternHelp: 'Up to 60 characters.', label: 'What should it call you?' },
      { key: 'you.about', type: 'long', max: 4000, label: 'What should it know about you?', help: 'For example what you do, what you know well and what needs explaining.' },
      { key: 'you.style', type: 'long', max: 4000, label: 'How should it answer?', help: 'For example: short, in plain words, one command at a time.' },
    ],
  },
  {
    title: 'Models on this machine', section: 'local',
    help: 'For private chats. Every model can have its own values below; these are for all others.',
    fields: [
      { key: 'local.context', type: 'int', min: 4096, max: 262144, unit: 'tokens', label: 'Context', help: 'How much a chat reads and writes at once, unless you choose otherwise in the chat. A page of text has about 500 tokens. More needs more time. A model never gets more than it was started with.' },
      { key: 'local.tokens', type: 'int', min: 256, max: 32000, unit: 'tokens', label: 'Longest answer', help: 'At most a third of the context.' },
      { key: 'local.temperature', type: 'num', min: 0, max: 2, step: 0.05, label: 'Temperature', help: 'Low: sober and repeatable. High: more varied, but also more mistakes. Usual are 0.2 to 1.' },
      { key: 'local.passages', type: 'int', min: 1000, max: 60000, unit: 'characters', label: 'Text from knowledge bases per question', help: 'The passages that fit best are given to the model with your question, at most this much and never more than half of the context.' },
      { key: 'local.titles', type: 'bool', label: 'Let the model name a new chat', help: 'After its first answer. Off: a chat is called like the first words you wrote.' },
      { key: 'local.keepDays', type: 'int', min: 0, max: 3650, unit: 'days', label: 'Delete private chats after', help: 'Counted from the last message. 0 = keep them. Pinned chats always stay. A temporary chat goes after one day.' },
      { key: 'local.models', type: 'models', label: 'Values of single models' },
    ],
  },
  {
    title: 'Developments', section: 'dev',
    help: 'What a new development starts with. You can change it for each one before it begins, and the team also while it runs.',
    fields: [
      { key: 'dev.team', type: 'team', label: 'Who does what' },
      { key: 'dev.parallel', type: 'int', min: 1, max: 4, unit: 'tasks', label: 'At the same time', help: 'Only tasks that don’t build on each other. The config file (limits.runs) may allow fewer.' },
      { key: 'dev.reserve', type: 'int', min: 0, max: 90, unit: '%', label: 'Keep for your other agents', help: 'A development pauses when only this much of the Claude Code or Codex allowance is left.' },
      { key: 'dev.perDay', type: 'int', min: 0, max: 2000, unit: 'steps', label: 'Steps of Claude Code and Codex per day', help: '0 = no limit.' },
      { key: 'dev.endless', type: 'bool', label: 'Go on when the goal is reached', help: 'The lead then keeps looking for useful improvements.' },
    ],
  },
  {
    title: 'Activity timer', section: 'nudge',
    help: 'In every chat you can switch on a timer (⏱ at the top) that writes to the agent when it has been idle for a while, so that it goes on by itself. It never answers questions or permission prompts, and never types over what you are writing in the terminal. These are the values a chat starts with.',
    fields: [
      { key: 'nudge.minutes', type: 'int', min: 1, max: 1440, unit: 'minutes', label: 'Wake it after' },
      { key: 'nudge.max', type: 'int', min: 0, max: 500, unit: 'times', label: 'At most, one after the other', help: 'Counts from the beginning again when you write to the agent. 0 = no limit; every message uses some of your allowance.' },
      { key: 'nudge.text', type: 'long', max: 4000, label: 'Message', help: 'Empty: asks whether there is anything left to do, and to go on.' },
      { key: 'nudge.stopWhenDone', type: 'bool', label: 'Stop when it answers "ALL DONE"' },
    ],
  },
  {
    title: 'Notifications', section: 'notifications',
    help: 'coord-dash can send a message to your phone and computer through ntfy (a small notification service you run yourself) when an agent needs you, stops with an error, or finishes a piece of work. Install the ntfy app on your devices and subscribe to the same server and topic.',
    fields: [
      { key: 'notify.enabled', type: 'bool', label: 'Send notifications', help: 'Off: nothing is sent. Fill in the server and topic below first, then use "Send a test notification".' },
      { key: 'notify.server', type: 'url', label: 'ntfy server', help: 'Address of your ntfy server, starting with http:// or https://. Use one that only your own devices can reach (for example over Tailscale).' },
      { key: 'notify.topic', type: 'text', pattern: '^[A-Za-z0-9_-]{1,64}$', label: 'Topic', help: 'Like a channel name: the ntfy apps subscribe to it. Letters, digits, - and _. Pick something not easy to guess.' },
      { key: 'notify.token', type: 'secret', label: 'Access token (optional)', help: 'Only if your ntfy server requires a login: an access token made on the server ("ntfy token add"). Stored on this machine, never shown again.' },
      { key: 'notify.link', type: 'url', label: 'Address of this dashboard', help: 'Tapping a notification opens this address at the right agent. Use the address you open coord-dash with, e.g. https://your-machine.your-tailnet.ts.net:8443. Empty: notifications don\'t open anything.' },
      { key: 'notify.events.needsYou', type: 'bool', label: 'When an agent needs you', help: 'A permission prompt, or a question waiting for your answer.' },
      { key: 'notify.events.error', type: 'bool', label: 'When an agent stops with an error', help: 'For example an API error that ended its turn.' },
      { key: 'notify.events.finished', type: 'bool', label: 'When an agent finishes a piece of work', help: 'It was working for at least the time set below and is now idle, without a question for you.' },
      { key: 'notify.finishedMinutes', type: 'int', min: 0, max: 240, unit: 'minutes', label: 'Count as a piece of work after', help: 'Shorter work (a quick answer) sends no "finished" message.' },
      { key: 'notify.delaySec', type: 'int', min: 0, max: 600, unit: 'seconds', label: 'Wait before notifying', help: 'Only notify if the agent is still in that state after this long. Questions you answer right away then don\'t buzz your phone.' },
      { key: 'notify.details', type: 'bool', label: 'Include the question text', help: 'Off: the notification only says which agent needs you. On: it also shows the start of the question or permission prompt. The text goes to your ntfy server only.' },
      { key: 'notify.sessions', type: 'matrix', label: 'Per agent', help: 'Turn notifications off for some agents or some events. Agents not listed follow the choices above.' },
    ],
  },
  {
    title: 'Quiet hours', section: 'notifications',
    help: 'No notifications during these hours, unless you allow them below. Times are in the time zone set under "Dashboard".',
    fields: [
      { key: 'quiet.enabled', type: 'bool', label: 'Use quiet hours' },
      { key: 'quiet.from', type: 'time', label: 'From', help: '24-hour clock, e.g. 22:00.' },
      { key: 'quiet.to', type: 'time', label: 'Until', help: 'If earlier than "From", quiet hours run past midnight (e.g. 22:00 to 07:00).' },
      { key: 'quiet.allowNeedsYou', type: 'bool', label: 'Still notify when an agent needs you' },
      { key: 'quiet.allowError', type: 'bool', label: 'Still notify about errors' },
    ],
  },
  {
    title: 'Summary', section: 'notifications',
    help: 'The Summary page shows what every agent did overnight (or in another period), counted from the history.',
    fields: [
      { key: 'summary.from', type: 'time', label: 'The night begins at', help: '"Since last evening" on the Summary page starts here. 24-hour clock, e.g. 20:00.' },
      { key: 'summary.notify', type: 'bool', label: 'Send a summary every morning', help: 'One notification a day: who needs you, who worked how long, commits, failed tests, server problems. Names and counts only. Needs notifications to be switched on above.' },
      { key: 'summary.time', type: 'time', label: 'Send it at', help: 'Sent at this time also during quiet hours.' },
    ],
  },
  {
    title: 'Files', section: 'files',
    help: 'The Files page shows each agent\'s project folder, read-only. Secrets (.env files, keys, the .git folder) and the folders on the protected list in the config file are never shown, whatever you set here.',
    fields: [
      { key: 'files.roots', type: 'pathmap', label: 'Project folder per agent', help: 'Normally found automatically: the git project the agent works in. Fill in a full path (e.g. /home/me/my-app) only to choose a different one. Your home folder itself is not allowed.' },
      { key: 'files.deny', type: 'patterns', label: 'Also hide these names', help: 'File or folder names to hide everywhere, separated by commas. * means "anything", e.g. *.log, private-*, backups.' },
      { key: 'files.pinAuto', type: 'bool', label: 'Pin notes automatically', help: 'Shows STATUS.md, QUESTIONS.md, handoff notes, CLAUDE.md, AGENTS.md and the 3 newest reports first, on the Files page and above each agent\'s screen.' },
      { key: 'files.pins', type: 'pinmap', label: 'Extra pinned files per agent', help: 'Paths inside the project folder, separated by commas, e.g. orchestration/QUESTIONS.md, docs/plan.md.' },
    ],
  },
  {
    title: 'Controls', section: 'controls',
    help: 'What the dashboard may type into the agents. Read-only mode is also a switch at the top of the Live page.',
    fields: [
      { key: 'controls.readOnly', type: 'bool', label: 'Read-only mode for all agents', help: 'On: nothing can be typed into any agent from the dashboard (messages, keys, Fit, queued messages). Watching, logs and everything else still work.' },
      { key: 'controls.readOnlySessions', type: 'names', label: 'Always read-only', help: 'Agents that never get input from the dashboard, even when read-only mode is off. Separated by commas.' },
      { key: 'controls.idleSec', type: 'int', min: 3, max: 600, unit: 'seconds', label: '"Send when idle" waits until the agent was idle for', help: 'A queued message is typed in once the agent has finished, asks nothing, and stayed like that this long.' },
    ],
  },
  {
    title: 'Server health', section: 'health',
    help: 'The strip under the header shows disk, memory, load, GPU, the backup jobs and the sessions; it turns red when something needs attention. Details are on the Overview page.',
    fields: [
      { key: 'health.units', type: 'units', label: 'Backup jobs to watch', help: 'systemd units, separated by commas, e.g. backup.service. Put user: in front of your own (user) units, e.g. user:nightly-backup.service. Shows when each last finished and whether it worked.' },
      { key: 'health.backupMaxHours', type: 'int', min: 1, max: 8760, unit: 'hours', label: 'A backup is too old after', help: 'Red if the last successful run of a job is older than this. 26 hours suits nightly backups.' },
      { key: 'health.sessions', type: 'names', label: 'Sessions that must be running', help: 'Red if one of these tmux sessions is missing (e.g. after a reboot). Separated by commas.' },
      { key: 'health.disks', type: 'paths', label: 'Also watch these disks', help: 'Folders on other disks, e.g. /mnt/backup. The system disk is always watched. Separated by commas.' },
      { key: 'health.diskWarnPct', type: 'int', min: 1, max: 100, unit: '% full', label: 'Disk: yellow from' },
      { key: 'health.diskBadPct', type: 'int', min: 1, max: 100, unit: '% full', label: 'Disk: red from' },
      { key: 'health.memBadPct', type: 'int', min: 1, max: 100, unit: '% used', label: 'Memory: red from', help: 'Yellow from 10 points below.' },
      { key: 'health.gpuTempBad', type: 'int', min: 30, max: 120, unit: '°C', label: 'GPU: red from', help: 'Yellow from 10 degrees below. Only shown if the machine has an NVIDIA GPU.' },
    ],
  },
  {
    title: 'History', section: 'data',
    help: 'The History page keeps what each agent did, day by day: messages, commands and tests, file edits, commits, when it needed you, and a picture of its screen every few minutes.',
    fields: [
      { key: 'history.keepDays', type: 'int', min: 0, max: 36500, unit: 'days', label: 'Keep the history for', help: '0 = keep everything.' },
      { key: 'history.maxMB', type: 'int', min: 0, max: 1000000, unit: 'MB', label: 'History size limit', help: 'Above this, the oldest days are deleted first (screens before events). 0 = no limit.' },
      { key: 'history.snapshotMinutes', type: 'int', min: 0, max: 1440, unit: 'minutes', label: 'Save each agent\'s screen every', help: 'Only when the screen changed. 0 = don\'t save screens.' },
    ],
  },
  {
    title: 'Ask', section: 'ask',
    help: 'The Ask page answers questions about the history with a language model on this machine (llama.cpp or Ollama). Nothing is sent to the internet; models that Ollama would run in its cloud are refused.',
    fields: [
      { key: 'ask.model', type: 'text', pattern: ASK_MODEL_RE.source, patternHelp: 'A model name without spaces.', label: 'Model', help: 'Easiest to choose on the Ask page, which lists the installed ones. Empty: questions are off.' },
      { key: 'ask.contextTokens', type: 'int', min: 4096, max: 262144, unit: 'tokens', label: 'Text per question', help: 'How much the model reads and writes for one answer. More finds more, but takes longer and needs more memory. With llama.cpp at most what it was started with (--ctx-size).' },
    ],
  },
  {
    title: 'Logs and replies', section: 'data',
    help: 'How long coord-dash keeps what it saves. Older days are deleted once a day.',
    fields: [
      { key: 'log.keepDays', type: 'int', min: 0, max: 36500, unit: 'days', label: 'Keep the screen log for', help: '0 = keep everything.' },
      { key: 'log.maxMB', type: 'int', min: 0, max: 1000000, unit: 'MB', label: 'Screen log size limit', help: 'All screen logs together. Above this, the oldest days are deleted first. 0 = no limit.' },
      { key: 'replies.keepDays', type: 'int', min: 0, max: 36500, unit: 'days', label: 'Keep replies for', help: 'Your prompts and the agents\' answers. 0 = keep everything (recommended: they are small).' },
      { key: 'photos.keepDays', type: 'int', min: 0, max: 36500, unit: 'days', label: 'Keep photos sent to agents for', help: 'Photos and screenshots you add to a message with 📷. 0 = keep everything (up to 1 GB, then the oldest go first).' },
    ],
  },
  {
    title: 'Dashboard', section: 'general',
    fields: [
      { key: 'timeZone', type: 'timezone', label: 'Time zone', help: 'For all times shown, the logs and quiet hours. A name like Europe/Berlin or America/New_York.' },
      { key: 'sessions', type: 'names', label: 'Sessions shown at first', help: 'tmux sessions a browser shows the first time it opens the live page, separated by commas. After that each browser remembers its own choice.' },
    ],
  },
  {
    title: 'Setup assistant', section: 'helper',
    help: 'An AI that changes settings for you, and finds, downloads and tunes models for this machine. It works with a fixed set of abilities and can’t run commands on your files or settings. It sees your settings, never passwords or keys. With Claude Code or Codex these go to the provider, with a local model they stay here.',
    fields: [
      { key: 'helper.model', type: 'ai', label: 'Which AI does this?', help: 'Large models do this better than small ones.' },
      { key: 'helper.effort', type: 'choice', options: [['', 'Usual'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']], label: 'Effort', help: 'For Claude Code and Codex.' },
      { key: 'helper.ask', type: 'bool', label: 'Ask me before every change', help: 'Off: harmless settings (look, chat, answers) are changed at once and can be undone. Everything else always waits for your click.' },
    ],
  },
];
export const FIELDS = GROUPS.flatMap((g) => g.fields);

const getPath = (o, key) => key.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
function setPath(o, key, v) {
  const parts = key.split('.');
  let x = o;
  for (const k of parts.slice(0, -1)) {
    if (!x[k] || typeof x[k] !== 'object') x[k] = {};
    x = x[k];
  }
  x[parts[parts.length - 1]] = v;
}
// What a single local model can have of its own.
export const MODEL_VALUES = {
  label: { type: 'text', max: 60, pattern: '^.{0,60}$', label: 'Name' },
  about: { type: 'text', max: 200, pattern: '^.{0,200}$', label: 'Description' },
  hidden: { type: 'bool', label: 'Hide it in the menus' },
  context: { type: 'int', min: 4096, max: 262144, label: 'Context' },
  tokens: { type: 'int', min: 256, max: 32000, label: 'Longest answer' },
  temperature: { type: 'num', min: 0, max: 2, step: 0.05, label: 'Temperature', help: 'Low: sober. High: more varied.' },
  topP: { type: 'num', min: 0.01, max: 1, step: 0.01, label: 'Top P', help: 'Only the likeliest words that together reach this share.' },
  topK: { type: 'int', min: 0, max: 1000, label: 'Top K', help: 'Only this many of the likeliest words. 0 = no limit.' },
  minP: { type: 'num', min: 0, max: 1, step: 0.01, label: 'Min P', help: 'Leaves out words far less likely than the best one.' },
  repeat: { type: 'num', min: 0.5, max: 2, step: 0.01, label: 'Against repetition', help: '1 = off. 1.05 to 1.15 helps when it goes round in circles.' },
  presence: { type: 'num', min: -2, max: 2, step: 0.05, label: 'New topics', help: 'Above 0: rather uses words it has not used yet.' },
  seed: { type: 'int', min: 0, max: 2147483647, label: 'Seed', help: 'The same number and the same question give the same answer.' },
  think: { type: 'bool', label: 'Let it think first', help: 'Slower, often better. Only if the model can do it and its server allows it.' },
  system: { type: 'long', max: 8000, label: 'Its instructions', help: 'Added to every chat with this model.' },
};

const bad = (msg) => { throw Object.assign(new Error(msg), { invalid: true }); };
const safeName = (name) => NAME_RE.test(name) && !['__proto__', 'constructor', 'prototype'].includes(name);

// The value to store for field f, or an error with a message for the page. cfg: for checks that
// need the configuration (project folders against the protected list).
export function validate(f, v, cfg = null) {
  switch (f.type) {
    case 'bool':
      if (typeof v !== 'boolean') bad('Choose on or off.');
      return v;
    case 'int': {
      const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
      if (!Number.isInteger(n) || n < f.min || n > f.max) bad(`A whole number from ${f.min} to ${f.max}.`);
      return n;
    }
    case 'ai':
      if (v === '') return v;
      if (typeof v !== 'string' || !/^(claude|codex|local):[^\s\x00-\x1f]{1,400}$/.test(v)) bad('Choose a model from the list.');
      return v;
    case 'text': case 'secret': {
      if (typeof v !== 'string') bad('Text expected.');
      const t = v.trim();
      if (t.length > (f.max || 512)) bad('Too long.');
      if (/[\x00-\x1f\x7f]/.test(t)) bad('No control characters, please.');
      if (t && f.pattern && !new RegExp(f.pattern).test(t)) bad(f.patternHelp || 'Only letters, digits, - and _ (up to 64).');
      return t;
    }
    case 'num': {
      const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
      if (typeof n !== 'number' || !Number.isFinite(n) || n < f.min || n > f.max) bad(`A number from ${f.min} to ${f.max}.`);
      return Math.round(n * 1000) / 1000;
    }
    case 'choice':
      if (!f.options.some(([x]) => x === v)) bad('Choose one from the list.');
      return v;
    case 'long': {
      if (typeof v !== 'string') bad('Text expected.');
      const t = v.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
      if (t.length > f.max) bad(`At most ${f.max} characters.`);
      return t;
    }
    case 'models': { // name of a local model → its own values
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length > 200) bad('A table expected.');
      const out = {};
      for (const [id, m] of Object.entries(v)) {
        if (!ASK_MODEL_RE.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id)) bad('That is not the name of a model.');
        if (!m || typeof m !== 'object' || Array.isArray(m)) bad('A table expected.');
        const own = {};
        for (const [k, x] of Object.entries(m)) {
          if (x === null || x === '') continue; // as for all models
          const r = Object.hasOwn(MODEL_VALUES, k) ? MODEL_VALUES[k] : bad('Unknown value of a model.');
          own[k] = validate(r, x);
        }
        if (Object.keys(own).length) out[id] = own;
      }
      return out;
    }
    case 'url': {
      if (typeof v !== 'string') bad('Text expected.');
      const t = v.trim().replace(/\/+$/, '');
      if (!t) return '';
      let u;
      try { u = new URL(t); } catch { bad('Not an address. It should look like https://example.ts.net'); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') bad('Must start with http:// or https://');
      if (u.username || u.password) bad('Please don\'t put a user name or password in the address.');
      if (u.search || u.hash) bad('Just the address, without ? or #.');
      return t;
    }
    case 'time': {
      if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim())) bad('A time like 07:00 or 22:30.');
      return v.trim();
    }
    case 'timezone': {
      if (typeof v !== 'string' || !validTimeZone(v.trim()) || !v.trim()) bad('Unknown time zone. Use a name like Europe/Berlin.');
      return v.trim();
    }
    case 'names': {
      const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : bad('A list of names expected.');
      const out = list.map((x) => String(x).trim()).filter(Boolean);
      const wrong = out.find((x) => !NAME_RE.test(x));
      if (wrong) bad(`"${wrong}" is not a tmux session name (letters, digits, - and _).`);
      return [...new Set(out)];
    }
    case 'team': { // its shape; whether the models exist is checked when a development starts
      if (v === null) return null;
      const text = (x, max) => (typeof x === 'string' && x.length <= max && !/[\x00-\x1f]/.test(x) ? x : bad('This is not a team.'));
      if (typeof v !== 'object' || !['auto', 'pick', 'rules'].includes(v.mode) || !Array.isArray(v.workers) || v.workers.length > 12) bad('This is not a team.');
      const workers = v.workers.map((w) => ({
        id: /^w[1-9]\d{0,2}$/.test(w?.id) ? w.id : bad('This is not a team.'), name: text(w.name, 40), provider: ['claude', 'codex', 'local'].includes(w.provider) ? w.provider : bad('This is not a team.'),
        model: w.model === null ? null : text(w.model, 400), effort: w.effort === null ? null : text(w.effort, 20), context: w.context === null || Number.isInteger(w.context) ? w.context : bad('This is not a team.'), about: text(w.about ?? '', 200),
      }));
      const rules = Object.entries(v.rules || {}).map(([k, r]) => [/^[a-z]{1,20}$/.test(k) ? k : bad('This is not a team.'), Array.isArray(r) && r.every((id) => workers.some((w) => w.id === id)) ? [...r] : bad('This is not a team.')]);
      return { mode: v.mode, workers, rules: Object.fromEntries(rules) };
    }
    case 'matrix': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) bad('A table expected.');
      const out = {};
      for (const [name, ev] of Object.entries(v)) {
        if (!safeName(name)) bad(`"${name}" is not a tmux session name.`);
        if (!ev || typeof ev !== 'object') bad('A table expected.');
        out[name] = {};
        for (const e of EVENTS) {
          if (ev[e] === undefined) continue;
          if (typeof ev[e] !== 'boolean') bad('Choose on or off.');
          out[name][e] = ev[e];
        }
        if (Object.keys(ev).some((k) => !EVENTS.includes(k))) bad('Unknown event.');
      }
      return out;
    }
    case 'pathmap': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) bad('A table expected.');
      const out = {};
      for (const [name, p] of Object.entries(v)) {
        if (!safeName(name)) bad(`"${name}" is not a tmux session name.`);
        if (typeof p !== 'string') bad('Text expected.');
        const t = p.trim().replace(/\/+$/, '');
        if (!t) continue; // empty: found automatically
        if (!path.isAbsolute(t)) bad(`${name}: a full path starting with /, please.`);
        if (cfg) { const why = rootProblem(t, new DenyList(cfg)); if (why) bad(`${name}: ${why}.`); }
        out[name] = path.normalize(t);
      }
      return out;
    }
    case 'pinmap': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) bad('A table expected.');
      const out = {};
      for (const [name, list] of Object.entries(v)) {
        if (!safeName(name)) bad(`"${name}" is not a tmux session name.`);
        const items = (Array.isArray(list) ? list : typeof list === 'string' ? list.split(',') : bad('A list expected.'))
          .map((x) => String(x).trim().replace(/^\.\//, '')).filter(Boolean);
        for (const x of items) {
          if (x.startsWith('/') || x.split('/').includes('..') || x.includes('\0') || x.length > 512) bad(`${name}: "${x}" must be a path inside the project folder.`);
        }
        if (items.length) out[name] = [...new Set(items)];
      }
      return out;
    }
    case 'patterns': {
      const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : bad('A list expected.');
      const out = list.map((x) => String(x).trim()).filter(Boolean);
      for (const x of out) if (x.includes('/') || x.length > 100 || /[\x00-\x1f]/.test(x)) bad(`"${x}": a name or pattern without "/", please.`);
      return [...new Set(out)];
    }
    case 'paths': {
      const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : bad('A list expected.');
      const out = list.map((x) => String(x).trim()).filter(Boolean).map((x) => (x.length > 1 ? x.replace(/\/+$/, '') : x));
      for (const x of out) if (!path.isAbsolute(x) || x.length > 512 || /[\x00-\x1f]/.test(x)) bad(`"${x}": a full path starting with /, please.`);
      return [...new Set(out)];
    }
    case 'units': {
      const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : bad('A list expected.');
      const out = list.map((x) => String(x).trim()).filter(Boolean);
      for (const x of out) if (!/^(user:)?[A-Za-z0-9@._-]{1,200}\.(service|timer)$/.test(x)) bad(`"${x}": a systemd unit name ending in .service or .timer (user: in front for your own units).`);
      return [...new Set(out)];
    }
    default:
      return bad('Unknown setting.');
  }
}

export class Settings {
  // cfg: the running configuration (changed in place, so everything sees new values at once).
  // sections: only these, for what each account has of its own (src/people.js).
  constructor(cfg, file = SETTINGS_PATH, { sections = null } = {}) {
    this.cfg = cfg;
    this.file = file;
    this.groups = GROUPS.filter((g) => !sections || sections.includes(g.section));
    this.fields = this.groups.flatMap((g) => g.fields);
    this.byKey = new Map(this.fields.map((f) => [f.key, f]));
    // what config.json (or the built-in default) says: shown as "default", and what Reset restores
    this.base = Object.fromEntries(this.fields.map((f) => [f.key, structuredClone(getPath(cfg, f.key))]));
    this.stored = {};
  }

  // Lay settings.json over the configuration. Unknown or invalid entries are skipped with a warning.
  load() {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn(`settings: cannot read ${this.file}: ${e.message}`);
      return this;
    }
    for (const [key, v] of Object.entries(raw || {})) {
      const f = this.byKey.get(key);
      if (!f) { console.warn(`settings: ignoring unknown "${key}"`); continue; }
      try {
        this.stored[key] = validate(f, v, this.cfg);
        setPath(this.cfg, key, structuredClone(this.stored[key]));
      } catch (e) {
        console.warn(`settings: ignoring "${key}": ${e.message}`);
      }
    }
    return this;
  }

  // For the page: groups and fields with their current and default values. A secret is never
  // sent back, only whether it is set.
  describe() {
    const show = (f, v) => (f.type === 'secret' ? { isSet: !!v } : { value: v });
    return this.groups.map((g) => ({
      title: g.title,
      section: g.section,
      help: g.help || null,
      fields: g.fields.map((f) => ({
        key: f.key, type: f.type, label: f.label, help: f.help || null, unit: f.unit || null, min: f.min, max: f.max, step: f.step, options: f.options,
        ...show(f, getPath(this.cfg, f.key)),
        default: f.type === 'secret' ? null : this.base[f.key],
        changed: Object.hasOwn(this.stored, f.key),
      })),
    }));
  }

  // Would these changes be accepted? → { errors } or { values: { key: value as it would be stored } }
  check(changes) {
    const errors = {}, values = {};
    for (const [key, v] of Object.entries(changes)) {
      const f = this.byKey.get(key);
      if (!f) { Object.defineProperty(errors, key, { value: 'This setting does not exist.', enumerable: true }); continue; }
      if (v === null) { values[key] = null; continue; }
      try { values[key] = validate(f, v, this.cfg); } catch (e) { errors[key] = e.invalid ? e.message : 'Invalid value.'; }
    }
    return Object.keys(errors).length ? { errors } : { values };
  }

  // What is stored now for these keys (null: the default applies), to undo a change
  now(keys) { return Object.fromEntries(keys.map((k) => [k, Object.hasOwn(this.stored, k) ? structuredClone(this.stored[k]) : null])); }

  // changes: { key: value, … }; value null = back to the default. All or nothing: returns
  // { errors: { key: message } } if anything is wrong, else saves, applies and returns { saved }.
  update(changes) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return { errors: { _: 'Nothing to save.' } };
    const errors = {};
    const next = { ...this.stored };
    for (const [key, v] of Object.entries(changes)) {
      const f = this.byKey.get(key);
      if (!f) { Object.defineProperty(errors, key, { value: 'This setting cannot be changed here.', enumerable: true }); continue; }
      if (v === null) { delete next[key]; continue; }
      try { next[key] = validate(f, v, this.cfg); } catch (e) { errors[key] = e.invalid ? e.message : 'Invalid value.'; }
    }
    if (Object.keys(errors).length) return { errors };
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    fs.chmodSync(this.file, 0o600);
    this.stored = next;
    for (const f of this.fields) setPath(this.cfg, f.key, structuredClone(Object.hasOwn(next, f.key) ? next[f.key] : this.base[f.key]));
    return { saved: Object.keys(changes) };
  }
}
