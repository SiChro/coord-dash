# coord-dash

A web app for working with **Claude Code, Codex and models on your own computer**, from any browser, also
your phone. Chat with them, hand them whole developments, watch the terminals they run in, and find again
what they did. It runs on your own Linux or macOS machine, next to your agents: one Node.js process, no npm
packages, no cloud of its own, with the Claude and ChatGPT plans you have.

```bash
curl -fsSL https://raw.githubusercontent.com/SiChro/coord-dash/main/install.sh | sh
```

This installs it and leads you through the setup: password, Claude, ChatGPT, models on this computer. It asks
before it installs anything. [Installation and help](docs/install.md)

![Demo: a chat with Claude Code, its question answered on a phone, a private letter from a local model, and a development with plan, tests and review](docs/demo.webp)

*Recorded with simulated agents and made-up data; waiting times are shortened.*

![Chat in a desktop browser: Claude Code asks for permission, with a button for each answer](docs/screenshot-chat.png)

<img src="docs/screenshot-phone.png" alt="The same chat on a phone" width="260">

![The Live page: two terminal sessions side by side, key bar at the bottom](docs/screenshot-desktop.png)

> coord-dash is an independent open-source project. It is **not affiliated with, endorsed by or
> supported by Anthropic or OpenAI.** "Claude" and "Claude Code" are Anthropic's names for its products,
> "ChatGPT" and "Codex" OpenAI's.

## Features

**Working with AIs**

- **Chat** (`/chat`): Claude Code, Codex and private chats with a model on your own computer, in one place.
  Choose the model, how hard it thinks and the project folder; add files, photos, instructions and
  knowledge. Chats with Claude Code and Codex are real sessions in tmux, so closing the page never loses
  them. See [Chat](#chat).
- **Workspace:** your own models (a model with a name, instructions and knowledge), knowledge bases, prompts
  and instructions, with 17 ready-made `AGENTS.md` files to start from: website, API, Python tool, data
  analysis, server, research and more. See [Workspace](#workspace-and-conversations).
- **Developments** (off by default): an AI plans a project, hands out the tasks, has them tested and checked by
  the other one, and goes on for hours or days. Simple tasks can go to a model on your computer. Everything
  happens in copies; you decide what is accepted. See [docs/orchestrator.md](docs/orchestrator.md).
- **Models on your own computer** through llama.cpp or Ollama. A **setup assistant** finds models, downloads them
  and fits them to your hardware. See [Setup assistant](#setup-assistant) and [Local models](docs/local-models.md).
- **Accounts:** give other people a login, for private chats only or for as much as you choose. See
  [Accounts](#accounts).
- **Activity timer:** wakes an agent that has gone idle, within limits you set. See [Activity timer](#activity-timer).

**Watching your agents**

- **Live panels:** every tmux session you pick, with its own scrollback (up to 3000 lines) and a
  full-screen **History** view. On a desktop the panels fill the window down to the key bar, as
  many side by side as fit (about 480 px each), the rest in further rows.
- **Resizable:** drag the dividers between panels (side by side and between rows; mouse or touch).
  Double-click or double-tap a divider for equal sizes. Each panel stays at least 20 columns ×
  6 rows. **⤢** maximizes a panel; click it again for the previous sizes. Sizes and the
  maximized panel are remembered per browser (equal sizes if they don't fit the screen).
- **Your sessions keep their size:** coord-dash never resizes a tmux window by itself. A panel
  shows the window at whatever size it has, scaling the font to fit (if it's still taller than
  the panel, the bottom rows, where the prompt is, stay in view). The label in the panel header is
  the real tmux size.
- **Fit** (desktop only): resizes that session's tmux window to exactly what fits its panel
  (`resize-window`, with `window-size manual` so tmux keeps it), once, when you press it. Claude
  Code redraws for the new size. Fit is highlighted when the window and the panel differ. There
  is no Fit on phones, so a session is never squeezed to phone width by accident.
- **Overview** (`/overview`): one card per session: working, needs permission, waiting for your
  answer, idle, error, Claude not running, or session missing, with the reason, since when, the
  last activity, the current task, background tasks and token use. See
  [Status and "Needs you"](#status-and-needs-you).
- **Needs you:** the permission prompts and questions the agents are waiting on, collected at the
  top of the overview, with a count on every page. Answer right there: a button for each choice of
  a dialog, or a box for a written answer. **Open →** goes to that session's panel. See
  [Answer buttons](#answer-buttons).
- **Notifications** to your phone and computer through a self-hosted [ntfy](https://ntfy.sh)
  server when an agent needs you, stops with an error, or finishes a piece of work, per agent,
  with quiet hours. See [Notifications](#notifications).
- **Claude allowance:** how much of your Claude plan's 5-hour window and week is used, and when each
  starts again, on the Overview and in the strip on every page. Has to be switched on once. See
  [Claude allowance and task lists](#claude-allowance-and-task-lists).
- **Task lists:** what each agent has done, is doing and still has to do, on its card.
- **Summary** (`/summary`, from the Overview): what every agent did overnight, or in another period:
  time worked, files, commits, tests, errors, its last reply, who needs you, and server problems.
  Also as one notification every morning, if you like. See [Summary](#summary).
- **Ask** (`/ask`, from the Overview and the History): questions in your own words ("What happened last
  night?", "Why did we switch providers?"), answered from the History by a language model on your
  own machine, with links to the entries it used. See [Ask](#ask).
- **Settings** (`/settings`): appearance, chat, AI, data and machine settings, with search and
  a preview of appearance changes. See [Settings](#settings).
- **Server health** in a thin strip under the header of every page: disk space, memory, load,
  GPU (NVIDIA), the last result of your backup jobs, and whether the expected tmux sessions are
  running, turning red when something needs attention. Details on the Overview page. See
  [Server health](#server-health).
- **History** (`/history`): what each agent did, day by day: your prompts and its replies, the
  commands and test runs (passed or failed), files it edited, sub-agents, commits, when it needed
  you or finished, and a picture of its screen every 10 minutes. Filters and search across all
  days. See [History](#history).
- **Changes** (`/changes`): each project's git state, read-only: branch, commits not pushed or
  not pulled yet, uncommitted changes, worktrees, recent commits, and the changes themselves
  (green added, red removed lines). **Since you last looked** lists the new commits, the files
  they changed and the messages with the agent since you last pressed "Mark as seen". See
  [Changes](#changes).
- **Files** (`/files`): each agent's project folder, read-only: folders, Markdown notes drawn as
  formatted text, code with line numbers, images, downloads, and search in file names and
  contents. Notes like `STATUS.md` and `CLAUDE.md` are pinned at the top, and above each agent's
  screen. Secrets and protected folders are never shown. See [Files](#files).
- **Replies:** your prompts and the agents' answers, copied as clean text from the Claude Code
  and Codex transcripts into daily files, kept even after the programs delete their old transcripts. Read and
  search them on the Logs page.
- **Agent log:** every minute, the lines that scrolled through each session are appended to a
  plain-text file per session and day, and the visible screen is saved too. The **Logs** page
  (header, or **Log** on a panel) shows the days, the current screen, and searches all of them
  (see [Agent log](#agent-log)).
- **Phone** (< 600 px): one panel at a time, chosen with tabs at the top; the key bar serves the
  visible panel.
- **Message box per panel:** Enter sends, Shift+Enter adds a line. Multi-line text arrives as one
  bracketed paste, so Claude Code sees one message. Untick "+ Enter" to type without submitting.
- **Photos:** 📷 next to the message box (or pasting a picture into it) adds a photo or screenshot:
  it is saved on the server, outside every project, and its path is put into your message for the
  agent to open. See [Photos](#photos).
- **Send when idle:** queue a message instead; it is typed in once the agent has finished and
  stayed idle for a few seconds (not while it works, asks a question or waits for permission).
  Waiting messages are listed under the box, where you can change or cancel them.
- **Read-only mode:** the 🔓/🔒 switch in the header turns all input off (messages, keys, Fit,
  queued messages); the server refuses it too. Some agents can be read-only always (Settings).
- **Key bar** (always at the bottom, never covering a panel):
  ← ↑ ↓ → Enter · Esc · **mode** (Shift+Tab) · **Stop** (Ctrl+C) · **Copy** · **☰ Ctrl**.
  Esc, mode and Stop ask before sending.
- **☰ Ctrl menu**, a bottom sheet that closes after each tap; every item shows its shortcut:
  - *Recent*: your last 3 (per browser)
  - *Run*: Background task (Ctrl+B), Send queued now (Ctrl+X Ctrl+S), Rewind (Esc Esc, confirms),
    Stop subagents (Ctrl+X Ctrl+K twice, confirms), Quit Claude (Ctrl+C twice in one go, confirms;
    the tmux session stays open with a shell). Confirmed keys also ask when used from *Recent*.
  - *View*: Transcript (Ctrl+O), Task list (Ctrl+T), History search (Ctrl+R), Redraw (Ctrl+L)
  - *Prompt*: Stash/restore (Ctrl+S), New line (Ctrl+J), Undo edit (Ctrl+_), Delete word (Ctrl+W),
    Clear line (Ctrl+U)
- **Panel targeting:** the key bar and the menu act on the **highlighted panel**, the last one you
  tapped. Its name is shown on the bar (`Keys → name`).
- **Copy:** copies the mouse/touch selection in the targeted panel, or its whole visible screen
  if nothing is selected, and shows "Copied". Uses the browser clipboard only; nothing goes to tmux.
- **Light:** about 60 MB of RAM plus up to about 1 MB of scrollback per watched session. tmux is
  polled for the live view (`capture-pane`, 2× per second) only while a browser is watching;
  background tabs disconnect. The agent log reads each session once a minute. The only thing
  coord-dash can change about a window is its size, and only when you press Fit; a tmux client you
  attach yourself sees that size too.

## Requirements

- **Linux or macOS** (Windows: WSL 2) with **tmux ≥ 3.0**, **Git** and **Node.js ≥ 22.13**. The setup installs what
  is missing.
- **Claude Code** and/or **Codex**, signed in, as the same user that runs coord-dash; or only models on your own
  computer
- For developments on Linux: the package `bubblewrap`
- **Tailscale** (recommended) or another VPN to reach it from other devices
- systemd for the optional user service (Linux), or launchd (macOS)

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/SiChro/coord-dash/main/install.sh | sh
```

or, step by step:

```bash
git clone https://github.com/SiChro/coord-dash.git ~/coord-dash
~/coord-dash/setup.sh
```

The setup asks for a dashboard password, installs and signs in Claude Code and Codex if you want them,
installs llama.cpp with a first model if you want one, and starts everything together with the computer
(systemd on Linux, launchd on macOS). Run `~/coord-dash/setup.sh` again to change something.

**Something doesn't work?** This says what is missing and how to repair it:

```bash
~/coord-dash/setup.sh --check
```

[docs/install.md](docs/install.md) has the details: what the setup does, updating, uninstalling, doing it by
hand, and help for the usual problems.

**Only look first?** `test/docker-demo.sh` starts a demo with pretend agents in Docker, on
`http://localhost:8099`, without a login or an AI account.

## Configuration

All machine-specific values live in the config file, never in the code. The repository contains
[`config.example.json`](config.example.json); your real file stays outside the repo
(`~/.config/coord-dash/config.json`, or the path in `COORD_DASH_CONFIG`). `config.json` is
gitignored in case you keep a copy here.

| Key | Default | Meaning |
| --- | --- | --- |
| `host` | `127.0.0.1` | Listen address. Only loopback (`127.0.0.1`, `::1`, `localhost`) or a Tailscale address is accepted. |
| `port` | `7681` | Listen port |
| `sessions` | `[]` | tmux sessions shown on a browser's first visit |
| `pollMs` | `500` | Snapshot interval per watched session (200–5000) |
| `allowedTailscaleLogins` | `[]` | Optional identity allowlist (needs `tailscale serve`) |
| `tmuxSocket` | `null` | Set this if your sessions use `tmux -S <path>` |
| `secureCookie` | auto | `true` on loopback (behind HTTPS), `false` on a Tailscale IP |
| `timeZone` | the machine's | Time zone for log days and times, e.g. `"Europe/Berlin"` (useful when the server clock is UTC) |
| `stateDir` | `~/.local/state/coord-dash` | Where coord-dash writes its logs (or `COORD_DASH_STATE`). Keep it outside your projects. |
| `log.enabled` | `true` | Agent log on or off |
| `log.intervalSec` | `60` | How often each session is read for the log (2–900) |
| `log.keepDays` | `365` | Days of log kept; `0` keeps everything |
| `log.maxMB` | `2048` | Size cap for all logs together: the oldest days go first; `0` = no cap |
| `log.sessions` | `[]` | Only log these sessions; empty = every tmux session |
| `status.intervalSec` | `5` | How often the overview's states are worked out (1–60) |
| `replies.enabled` | `true` | Copy prompts and answers from Claude Code and Codex transcripts into Replies files |
| `replies.keepDays` | `0` | Days of Replies kept; `0` keeps everything |
| `claudeHome` | `~/.claude` | Where Claude Code keeps its data (or `CLAUDE_CONFIG_DIR`) |
| `controls.readOnly` | `false` | Read-only mode: no input to any session (also the 🔓/🔒 switch) |
| `controls.readOnlySessions` | `[]` | Sessions that never get input from the dashboard |
| `controls.idleSec` | `10` | "Send when idle" waits until the session was idle this long |
| `history.enabled` | `true` | Keep the History (needs Node.js 22.13 or newer) |
| `photos.keepDays` | `30` | Days that photos sent to agents are kept; `0` keeps them (up to 1 GB) |
| `history.keepDays` | `365` | Days of history kept; `0` keeps everything |
| `history.maxMB` | `1024` | Size cap of the history file: the oldest days go first, screens before events; `0` = no cap |
| `history.snapshotMinutes` | `10` | Save each session's screen this often (only when it changed); `0` = never |
| `ask.ollama` | `http://127.0.0.1:11434` | Address of Ollama for the Ask page; `""` = don't use it |
| `ask.llamaCpp` | none | Address of llama.cpp's server for the Ask page. With it, mixture-of-experts models are only used from there. |
| `ask.llamaCppKeyFile` | none | The file with llama.cpp's key, if it is started with `--api-key-file` (first line that isn't a comment) |
| `models.dir`, `models.server`, `models.presets` | found automatically | Folder of model files, llama.cpp's `llama-server`, and its list of models, for the [setup assistant](#setup-assistant) |
| `ask.model` | none | The model that answers; easiest to choose on the Ask page |
| `ask.contextTokens` | `8192` | How much the model reads and writes per question (4096–262144) |
| `health.units` | `[]` | systemd units of backup jobs to watch (`user:` in front for user units) |
| `health.sessions` | = `sessions` | tmux sessions that must be running |
| `health.disks` | `[]` | More mount points to watch besides `/` and the state folder |
| `health.diskWarnPct` / `diskBadPct` | `80` / `90` | Disk yellow / red from this % full |
| `health.memBadPct` | `90` | Memory red from this % used (yellow 10 below) |
| `health.loadBadPerCpu` | `1.5` | Load red from this 5-minute load per CPU thread |
| `health.gpuTempBad` | `85` | GPU red from this temperature in °C (yellow 10 below) |
| `health.backupMaxHours` | `26` | A backup job is red if its last successful run is older |
| `health.intervalSec` | `30` | How often the readings are taken |
| `environments.base` | none | Folder for projects created with New environment; for example `~/projects` |
| `files.hardDeny` | none | Folders and name patterns the Files and Changes pages never show (see [Files](#files)) |
| `passwordHash`, `cookieSecret` | none | Written by `setup.js`. The server won't start without them. |

**The Settings page** (`/settings`) changes some of these and other preferences, including
notifications and quiet hours. It saves shared settings in
`~/.config/coord-dash/settings.json` (mode 600, or `COORD_DASH_SETTINGS`), which is laid over
`config.json` at start; "Back to default" returns to the config file's value. The listen address,
password, and allowed logins can't be changed there. Notifications are set up only on the
Settings page.

Run `node setup.js` again to change the usual ones; the rest is changed in the file. `node setup.js --rotate`
also issues a new cookie secret, which logs out every browser.

## Settings

Open **Settings** in the header and choose a section, or search for a setting. Appearance changes
are previewed as you make them; press **Save** to keep changes, or **Undo my changes**. Under
Appearance, **This device has its own look** keeps its appearance in this browser; otherwise the
shared appearance applies across devices.

| Sidebar | Section | What it is for |
| --- | --- | --- |
| You | Appearance | Colours, text, spacing and conversation display. |
| You | Chat | Writing, reading and new-chat preferences. |
| You | About you | Optional details and answer style for new chats. |
| You | Keyboard | Chat keyboard shortcuts. |
| You | Notifications | Notifications, quiet hours and summaries. |
| AI | Models, knowledge, prompts | Opens the [workspace](#workspace-and-conversations). |
| AI | Local models | Defaults and values for models on this machine. |
| AI | Connections | Check programs and available models. |
| AI | Developments | Who does what, tasks at once, and limits for new developments. |
| AI | Activity timer | Defaults for asking idle agents to continue. |
| Data | Conversations | Archived conversations and folders. |
| Data | Storage | Space used and how long data is kept. |
| Data | Export and import | Download or load settings, library and private chats. |
| Data | Files | What the Files page shows. |
| Data | Ask the history | Model and text size for Ask. |
| This machine | General | Time zone and initial sessions. |
| This machine | Controls | Read-only mode and queued messages. |
| This machine | Server health | What to watch and when to warn. |
| This machine | Status reports | Reports made from Overview cards. |
| This machine | Recent actions | Recent dashboard actions. |
| This machine | Accounts | Accounts of other people, and what each may do. Main account only. |
| This machine | Security | Logins, password and access. |
| This machine | About | Version and software information. |

Settings files loaded under Export and import are shown as changes first; save to apply them.
Library downloads contain instructions, prompts and your own models, but not knowledge documents.

## Accounts

Other people can have accounts of their own (Settings, Accounts). Whoever set up coord-dash is the
**main account**: its password is the one from `setup.js`, and only it creates, changes, blocks and
deletes accounts and reads the list of recent actions. Nobody can sign up by themselves.

A new account gets a first password that is shown once and works for 7 days. At the first login the
person must choose a password of their own. Without other accounts the login page asks only for the
password; with them it also asks for a name (leave it empty for the main account).

What an account may do:

| Choice | Means |
| --- | --- |
| Chat only | Private chats with the models on this machine. Sees nothing of agents, files, history or other people's chats. |
| Full access | Everything except what stays with the main account (below) and other people's private chats. |
| My own choice | Chat (all local models or some), see agents, type into them, read their history, read their files (all agents or some), start chats with Claude Code or Codex, developments, settings that are the same for everybody. |

Only the main account can: manage accounts, read the list of actions and the status reports, set up
notifications, choose project folders and hidden names, and use the setup assistant.

- **Separate for each person:** private chats, folders, knowledge, prompts, instructions, own models,
  look, and "About you". They are in `<stateDir>/people/<id>/`, with a limit for storage.
- **Changes apply at once**, also to terminals that are open. Blocking keeps everything and can be
  undone; deleting an account deletes its private data for good. Chats with Claude Code or Codex that
  the person started stay, for the main account. Messages and timers they left for an agent are not
  sent any more once they may not type into it.
- **Seeing an agent** includes the conversation with it, on the Chat page and as an export. The right
  to the history adds the History page, logs and questions about past days.
- **Starting chats** works in the project folders of the allowed agents and in environments the person
  made, not in environments of others.
- **Typing into an agent, starting chats and developments are far-reaching:** an
  agent can read and change whatever the user that runs coord-dash can, also files that the account
  may not open here. Give these rights only to people you would let use the machine itself.
- Chats with Claude Code and Codex use the subscriptions this machine is logged in to. Whether other
  people may use them depends on the providers' terms.
- "Private" means that no other account can open it in coord-dash. The files are not encrypted:
  whoever administers the machine can read them, and so can agents that run on it.
- If `allowedTailscaleLogins` is set, each person's Tailscale login has to be on it, too.

`src/gate.js` lists the right that each page and function needs. A function that is not in the list
can be used by the main account only; a test compares the list with the server's functions.

## Status and "Needs you"

Every `status.intervalSec` seconds (default 5) coord-dash works out what each tmux session is
doing, from three sources that back each other up:

1. **The screen:** a permission dialog ("Do you want to proceed?" with numbered choices), a
   question with choices, or the "esc to interrupt" line Claude Code shows while it works.
2. **The Claude Code transcript** (`~/.claude/projects/<folder>/<id>.jsonl`): whether the last
   turn has finished, ended with an error, or ended with a question for you (a last paragraph
   ending in "?", or a section like "Waiting on you" / "Questions for you"); which tool calls are
   still running; the task list; token use.
3. **Claude Code's status file** (`~/.claude/sessions/<pid>.json`, written by recent versions):
   idle or busy, its version and conversation id.

Each card says which signal decided ("screen: permission dialog", "transcript: turn finished", …),
so a wrong guess is easy to spot. A dialog on screen always wins; an old error line still on
screen is ignored when the transcript shows the agent carried on.

**Which transcript belongs to which session:** coord-dash looks for the Claude Code process under
each tmux pane and reads its status file, so two sessions in the same project folder are told
apart. Older Claude Code versions without status files: the newest transcript of the pane's
folder is used, unless another session works in the same folder; then the card says the
transcript is unknown and only the screen is used.

Codex sessions, including those you start yourself in tmux, are also recognised for status, Replies
and History. Answer Codex questions in the terminal.

For status, coord-dash reads `ps`, the screen, and these files (never the `.key`
files next to the status files), and changes nothing in Claude Code or its settings.

**Replies:** while it runs, coord-dash copies every prompt you sent and every answer an agent
wrote from the transcripts into `<stateDir>/replies/<session>/YYYY-MM-DD.log` (same format and
handling as the agent log). The first time it sees a transcript it copies its whole history.
What was written while coord-dash was not running is copied at the next start, including
conversations begun and ended meanwhile in a folder where one of your sessions works (left out if
several sessions work there, with a line in coord-dash's own log). Each message is copied once,
also when a conversation is resumed under a new id or its file is moved; if the disk is full,
copying waits and goes on later.
Claude Code deletes transcripts after 30 days by default (`cleanupPeriodDays` in
`~/.claude/settings.json`); the Replies stay until `replies.keepDays`.

**Claude Code's list of conversations:** recent versions show it after `/exit`, which only moves a
conversation to the background. Text typed there starts a new conversation, so it is a state of
its own ("Conversation list open") and never counts as idle.

### Answer buttons

For a permission dialog or a question with choices, "Needs you" shows the agent's whole question and
one button per choice. A button presses that number in the terminal, nothing else, and only if a
fresh look shows exactly the same question still on the agent's screen. If it is another one by now,
nothing is sent and the page says so. Further safeguards:

- No buttons when part of the question is outside the agent's screen, when its choices can be read in
  more than one way, or when it contains invisible characters or ones that reorder text (they are
  shown as codes such as `⟨U+202E⟩`). The page says why; open the agent to answer. An agent's own
  question gets buttons with recent versions of Claude Code (seen with 2.1.358), and with older ones
  only if the agent's transcript already has the same question.
- In a permission dialog, every choice other than a plain "Yes" or "No" ("don't ask again", "allow
  all edits", …) asks once more before it is sent.
- A tap just after the buttons appeared or moved is ignored, and so is a second tap on the same question.
- Choices that need typing or ticking boxes are answered in the terminal.
- Read-only mode turns the buttons off, in the page and on the server.

What remains: between the last look and the key press are a few milliseconds in which someone could
answer at the terminal itself. And a button is only as good as your reading of the question above it.

A question Claude Code asks in plain words gets a box for your answer instead. Codex questions must be answered in the terminal. What you type there is
kept if the agent goes on meanwhile, and shared with its message box on the Live page.

### Photos

The browser makes a photo smaller first (2000 pixels on the longer side), which also removes the
place and time stored in it. The server takes only JPEG, PNG and WebP, up to 12 MB, and saves them in
`<stateDir>/photos/<session>/` (mode 600) for `photos.keepDays` days (30). Nothing is sent until you
press Send. An agent that asks before reading files outside its project will ask for this one too.
What the agent reads goes to its AI provider, like everything else it reads.

**Wrong status?** Press "Wrong?" on the card and choose what the agent is really doing. That keeps
what coord-dash saw at that moment (the screen, the end of the last reply, which signals it had) in
`<stateDir>/reports` (mode 600, the newest 50). Nothing is sent anywhere; the Settings page lists the
reports, copies one as text, or deletes it.

**Limits:** the transcript format and the screens are Claude Code's own and change between
versions; coord-dash only reads the few parts it needs and falls back to "unknown" rather than
guessing. A question is recognised by its wording, so an answer that asks something without a
question mark is shown as idle.

### Claude allowance and task lists

Both come from Claude Code itself and need a switch in its settings (`~/.claude/settings.json`).
`setup-claude.js` sets it for you, on the machine the agents run on, as the same user:

```sh
node setup-claude.js            # only looks: what is on, what is off
node setup-claude.js --usage    # the allowance
node setup-claude.js --tasks    # task lists
```

`--remove-usage` and `--remove-tasks` switch them off again. Nothing else in that file is changed,
and the version before is kept beside it as `settings.json.before-coord-dash` (later ones with a
date at the end).

- **Allowance:** uses Claude Code's *status line*: after each answer, Claude Code runs a small
  script (`scripts/claude-usage.mjs`) and hands it, among other things, how much of the plan is
  used. The script keeps only these numbers and the size of the conversation, in
  `<stateDir>/usage/`, and prints nothing. coord-dash never signs in anywhere for this and never
  reads your login. The numbers are as new as the newest answer of any agent on this machine; what
  you use elsewhere shows up with that answer. When a window has started again, nothing is shown for it
  until then. Only with a Claude subscription (not an API key).
  If you already have a status line, the script refuses, because there can be only one. Running
  agents take it over by themselves; the area below their input box can change a little (an empty
  line, no "? for shortcuts").
- **Without that switch**, coord-dash still shows when an agent stopped because a limit was reached,
  and until when.
- **Yellow** from 80%, **red** when a limit is reached.
- **Task lists:** newer Claude models get no tools for a task list unless
  `CLAUDE_CODE_ENABLE_TODO_TOOLS` is set; `--tasks` does that. It takes effect when an agent is
  started the next time. The agents then decide themselves whether a job deserves a list. Tap
  **Tasks: 2 of 5 done** on a card to see it.

## Chat

`/chat` shows everything you talk to as a conversation: the list on the left, messages in the middle, the
task list on the right (on a phone, the list and the tasks slide in).

- **New chat:** choose Claude Code or Codex, a model and a folder, then write your first message.
  Each runs as a real session in its own tmux session, so it survives closing the page or restarting
  coord-dash. A tmux server must already be running. The programs use your usual settings and ask
  for permissions as usual; coord-dash never bypasses them. Claude Code may ask you to trust the
  folder; choose to trust it only if you do. **End** asks the program to quit and closes its session;
  **Continue** resumes a conversation that has ended, when its conversation is known.
- The model lists are asked live from Claude Code and Codex for each new chat without using your
  allowance. You can also choose a local model for a private chat, set up as for [Ask](#ask). It sees
  what you write and any selected instructions and matching knowledge passages; chats are kept in
  `<stateDir>/chats` and can be deleted on the page.
- **Agents:** existing Claude Code and Codex sessions appear with their messages and steps from
  [History](#history). Send messages as on the Live page or open the terminal. Claude Code questions
  can have answer buttons; answer Codex questions in the terminal.
- **New environment:** set `"environments": { "base": "~/projects" }` in config to create a project
  from Chat. Choose JavaScript, Python or Other. Each starts as a Git project; JavaScript and Python
  projects also have starter tests and can be used for developments with both providers allowed.
- **Developments:** choose a model for each program and a lead to plan and work through a goal. A local
  lead can work completely locally, sending nothing to a provider, or use Claude Code and/or Codex
  as helpers for heavy tasks. You accept the result. Needs the [Orchestrator](#orchestrator).
Without the orchestrator or a local model, those parts are simply missing.

### Workspace and conversations

**Workspace**, at the top of the Chat page, holds what you prepare for your chats:

- **Models** of your own: one of the models on offer with its own name, picture, description, system
  prompt, knowledge, suggestions, instructions and values (effort, folder and permission mode; for a
  local model its context and answer values). Choose it in the model menu like any other model, keep
  it in the sidebar, switch it off, duplicate it or export it. A file exported here, or a model
  exported by a chat program that uses the same common format, can be imported again. In the system
  prompt `{{CURRENT_DATE}}`, `{{CURRENT_TIME}}`, `{{CURRENT_WEEKDAY}}` and `{{USER_NAME}}` are filled in.
- **Knowledge**: documents in folders. Drop files or a whole folder, or write a text. The text of
  PDF (needs `pdftotext` from poppler-utils), Word, OpenDocument, PowerPoint, Excel and web pages is
  read out, and you can look at what was read. Adding a folder again replaces what changed and asks
  about what is gone. Attach knowledge to a model, or type `#` in a message.
- **Prompts**: a message you use often. Choose it from + or type `/` and its name. A placeholder such
  as `{{topic}}` asks you for the words first.
- **Instructions**: rules to reuse, like an `AGENTS.md`, for models, new chats and developments. The +
  menu can also send them to an agent that already runs.

New Claude Code and Codex chats get the system prompt, the instructions and the paths of the knowledge
folders, and read the documents themselves. A local model cannot open files or run tools: it gets the
passages that match each question, within its available space, and the sources are shown with the
answer. **Always in full** gives a model every word of a knowledge base from the start, which suits a
character or a few pages of background. The programs' own and the project's instructions still apply.

Use **⋯** beside a conversation to rename, pin, tag, move it to a folder, archive or download it.
Search finds tags and archived conversations; archiving and deleting a folder do not delete the
conversations. Download one as Markdown or JSON, or use Settings to download all private chats and
import supported JSON conversations as private chats. Imports may omit things other than messages.

Messages offer **Copy** where the browser allows it, **Quote** for answers, and **Listen** where a
suitable browser voice is available. In a private chat, edit one of your messages (this replaces it
and everything after it), ask for another answer to the last message, or continue from an answer in
a copy. **Values** sets instructions and model values for that private chat; empty values use the
model's settings. The original conversation remains when you continue in a copy.

If an answer was cut off because it was too long, **Go on** continues it. A new private chat gets its title from the model after the first answer (Settings, Local models). Choose
**Temporary chat** in + for one that deletes itself a day after its last message. Settings can also delete all
private chats after a number of days; pinned ones always stay.

On Chat, Ctrl+Shift+O starts a new chat, Ctrl+K searches, Shift+Esc focuses the message box,
Ctrl+Shift+; copies the last answer, Ctrl+. shows or hides the list, Ctrl+Shift+E renames, and
Ctrl+, opens Settings. Use ⌘ instead of Ctrl on a Mac; Settings has the full list. Enter and
Shift+Enter can be changed in Settings; Ctrl+Enter sends, and on a phone Enter makes a new line.

### Setup assistant

**Setup assistant**, at the top of the Chat page, is an AI that sets up coord-dash for you. Choose
which AI does it on the Settings page (or right there): Claude Code, Codex, or a model on this
machine. Then say what you want in your own words, for example "make the text larger", "tell me on
my phone only when an agent needs me", or "find a good model for programming that fits this machine,
with a context of at least 50,000 tokens, and tune it".

It works with a fixed set of abilities. It can't run commands on your files or settings, and has no other web access:

| It can | Your click needed |
| --- | --- |
| look at settings, this machine, model files, models on offer | no |
| change settings about look, writing and local answers | no, but **Undo** takes it back |
| change any other setting | yes |
| search Hugging Face and check what fits this machine | no |
| download a model (you see source, size and licence; checked against its checksum, goes on after a restart) | yes |
| measure a model: try settings such as layers on the graphics card, experts in memory, caches, drafts | yes |
| put a measured model into llama.cpp's list (with a backup of the list) | yes, and **Undo** |
| make a model of your own from it, with a name and a system prompt | yes, and **Undo** |

- What needs a click is decided by coord-dash, not by the AI, and a click is good for exactly what is
  shown. **Ask me before every change** on the Settings page makes it ask for all of them. It can
  never change its own settings, and never sees or changes passwords, tokens and the notification topic.
- With Claude Code or Codex, your settings (without secrets), names of models and this machine's hardware go to
  the provider. With a local model they stay here; a larger one does this noticeably better.
- Downloads come from huggingface.co without an account, so models that need one can't be downloaded.
  20 GB of disk always stay free.
- While it measures (5 to 60 minutes), use no local model, here or elsewhere. If `ask.llamaCpp` is set and its server
  uses a list of models, coord-dash waits until it has finished its work and unloads its models; other programs, such as
  Ollama, you have to leave idle yourself. The settings are tried with a private server of its own. On Linux with systemd,
  this runs outside coord-dash's own memory and processor limits.
- Claude Code needs bubblewrap for this on Linux, as for the Orchestrator ([docs/orchestrator.md](docs/orchestrator.md)).
- What it knows about models is in [docs/local-models.md](docs/local-models.md).

It finds llama.cpp by itself if `llama-server` is running as your user. To be able to offer new models it needs a
server started with `--models-preset`. If it doesn't find them, say where they are, in config:

```json
"models": { "dir": "~/models", "server": "/path/to/llama-server", "presets": "/path/to/models.ini" }
```

### Who does what in a development

**Change…** under a new development, or in the task panel of a running one, opens the team: the lead decides
who does each task, picks from workers you list (each with a program, model and effort; several may use the same
subscription), or follows your rules for each kind of task, such as tests, repairs or guides. Up to four
tasks that don't build on each other can run at once. Tick **My standard for new developments** to use the
same team on all your devices. More in [docs/orchestrator.md](docs/orchestrator.md).

### Activity timer

For an agent, use ⏱ at the top of its chat or **Activity timer** in +. Choose the idle time
(1–1440 minutes), message, optional hours and maximum consecutive messages (0 means no limit,
up to 500). Each message uses some allowance. The count starts again when you write to the agent
or press **Switch on again**. Settings supplies defaults; the timer is switched on per session.

It writes only after the agent has been idle long enough, with a current status, no waiting queued
message, and inside the chosen hours. It waits while somebody writes to the agent on the Chat page. It never answers a question, permission or menu, writes while
the agent is working, in error, missing or not running, or while the session is read-only. The same
checks as **Send when idle** protect the input box. If typing fails, it stops until you check the
agent and switch it on again. Optionally it stops when the agent replies with just **ALL DONE**
after a timer message.

### The "+" menu

The "+" in the message box adds to the message, and nothing is sent by it:

- **Files or photos** (up to 30 MB): saved on the server, and the agent gets the path. A local model and a
  development can't open files, so there a text file goes into the message itself.
- **File of this project**, **Folder** (one more folder it may work in), **Terminal output** of an agent, and the
  last answer of **another chat**. Chats with a local model are only offered to a local model.
- **Slash commands** and **Plugins**, as Claude Code or Codex report them right now, with the project's own. Typing
  `/` (Claude Code) or `$` (Codex) at the beginning opens the same list.
- **Permission mode**: for a new chat, or for a running Claude Code (coord-dash presses Shift+Tab and checks the
  screen after each press). Modes without any limits are not offered.

### Effort and context

Next to the model you choose its effort, from the levels the program reports for it; developments have it per AI.
For a local model you choose the context instead: how much it reads and writes at once (25k unless you change it, at
most what the model was started with). In a running Claude Code, use **Effort** in the "+" menu.

## Summary

The Summary page (the button **What happened overnight** on the Overview) counts what is in the
[History](#history); nothing is written by an AI and nothing leaves your machine. **Since last
evening** begins at the time set under Settings → Summary (20:00). The other periods are the last 24
hours, yesterday, and the last 7 days. The time an agent worked leaves out waiting for your permission.
Agents that need you come first.

Settings → Summary can also send it as one notification a day (names and counts only, never text from
the agents), also during quiet hours, since you choose the time. If coord-dash was not running at
that time, it is sent up to 2 hours later. Needs [Notifications](#notifications).

## Server health

Every 30 seconds coord-dash takes a reading of the machine and shows it in a thin strip under the
header of every page, problems first; the Overview page has the details. Each item is green,
yellow or red by limits you can change on the Settings page:

- **Disk** space of `/`, coord-dash's state folder and any folders you add (each disk once);
- **Memory** in use (from `/proc/meminfo`'s "available" on Linux);
- **Load**: the 5-minute load average per CPU thread;
- **GPU** temperature, use and memory, if `nvidia-smi` is installed;
- **Backup jobs**: for each systemd unit you list, when its last run finished and whether it
  succeeded (red if it failed or is older than `health.backupMaxHours`), and when its timer runs
  next. System units are read with `systemctl show`, which needs no root; for your own user units
  write `user:` in front;
- **Sessions**: whether the tmux sessions that should run are running (red after a reboot that
  didn't bring one back).

It only reads: `fs.statfs`, `/proc`, `nvidia-smi --query-gpu`, and `systemctl show`, checked
against an allow-list (`src/health.js`). It never starts, stops or restarts anything.

## History

coord-dash keeps a history of what each agent did in `<stateDir>/history.db` (mode 600), using
the SQLite built into Node.js 22 (no extra package). It records:

- your **prompts** and the agent's **replies** (from the Claude Code transcripts, also the ones
  already on disk when coord-dash first sees a transcript);
- the **commands** it ran, with **test runs** recognised (`npm test`, `pytest`, `go test`, …) and
  marked passed or failed (also `npm test | tail`), "started" in the background, or "not run" when
  you declined them;
- the files it **edited** (names of protected files are not recorded), **sub-agents** it
  started, and **API errors**;
- **commits** in its project folder, also ones you pulled (looked up every 5 minutes; the first
  time, the last 30 days);
- when it **needed you**, waited for an answer, stopped with an error, or **finished** a piece of
  work;
- a **snapshot of its screen** every `history.snapshotMinutes` minutes, when it changed.

The **History** page shows one day at a time (◀ ▶ jump between days with activity), for one agent
or all, with a summary ("14 commands · 3 test runs (1 failed) · 5 file edits …"), filters per
kind, and details on click. **Search** looks through every day (all words, any order, not
case-sensitive, accents ignored; the beginning of a word is enough) and opens the day of a hit.

Days older than `history.keepDays` are deleted once an hour; above `history.maxMB`, the oldest
days go first, screen snapshots before events. If you delete `history.db`, coord-dash starts a
new one and reads the transcripts still on disk again; a damaged one is set aside as
`history.db.damaged-…` and replaced the same way. The history holds what the agents printed
and typed, like the logs: commands can contain secrets an agent typed in. It is only reachable
through the dashboard login, or by your user on the machine.

## Ask

The Ask page answers questions about the [History](#history), in the language you ask in. It needs a
language model on the same machine, in [llama.cpp](https://github.com/ggml-org/llama.cpp)'s server or
[Ollama](https://ollama.com); without one, everything else works as before.

1. The model turns your question into a search: words (also in the other languages your agents
   write in), a period ("last night" begins at the time under Settings → Summary), an agent.
2. coord-dash looks up the matching entries itself and numbers them. From a long period it takes a
   selection spread over its days and agents, at most 60 in all.
3. The model answers from these entries. The numbers in the answer lead to the entries, and the
   page also lists what else was read and searched.

**It can be wrong or incomplete.** Check the entries before you rely on an answer, above all if it names
none. For "What do I still have to do?" it also goes through what your agents
left open in their answers of the last 30 days. What the answer then leaves out is listed below it
("Not mentioned in the answer, perhaps still open"). Both can miss something, or name what is done.

**Setting it up.** Ollama is found by itself if it runs on its usual port. For llama.cpp, start its
server (as a service, if it should always be there) and put its address into `config.json`:

```bash
llama-server -m /path/to/model.gguf --host 127.0.0.1 --port 8080 -c 16384 -np 1 --no-ui --sleep-idle-seconds 600
```

```json
"ask": { "llamaCpp": "http://127.0.0.1:8080" }
```

`--sleep-idle-seconds` frees the memory when nobody asks. A path or name with spaces needs a short name
of its own (`--alias my-model`). Then open the Ask page and choose a model.
**A llama.cpp server you already run for other programs** can be used too, also with several models
(`--models-preset`, `--models-dir`):

- If it asks for a key, put the path of its key file into `config.json` (`"llamaCppKeyFile"`).
  coord-dash reads the key when it asks and never shows or stores it.
- It may listen on an address of Docker's network, like `http://172.17.0.1:8080`. coord-dash uses an address of a
  private network only while it belongs to this machine.
- Choose the model the other programs use, or llama.cpp may have to swap models for every question
  (`--models-max 1`). It never swaps out one that is just answering.

**Mixture-of-experts models** (names like "35B-A3B") belong in llama.cpp: it can keep the experts in
normal memory and the rest on the graphics card (`--n-cpu-moe`, `--moe-cache-mib`; by default it
fits the model to your memory by itself). Once `ask.llamaCpp` is set, coord-dash no longer uses such
models from Ollama.

**Privacy.** The entries go only to the addresses in `config.json`, which must be of this machine or
Tailscale's, and can't be changed from the dashboard. Models that Ollama would run in its
cloud are refused. The model gets text and returns text: it can't open files, run anything or
write to an agent. Links and pictures in an answer are shown as plain text. Questions and answers
stay in the browser tab until you close it or log out; coord-dash keeps neither (its action log
has only the length of a question).

One question is answered at a time. A model that is used by other programs too, with another
context size, may be loaded again for each of them.

## Changes

The Changes page shows the git state of the same project folders as the Files page:

- **Now:** the branch, how many commits are not yet pushed or not yet pulled (compared with what
  git knew at its last `fetch`: coord-dash never fetches), and the files with uncommitted
  changes, which you can open as a diff.
- **Worktrees:** the project's other working folders, with their branch and how many files are
  changed there.
- **Recent commits:** the last 30, each opening as a diff (merges against their first parent).
- **Since you last looked:** new commits on any local branch, the files they changed, and your
  messages with the agent (from the Replies) since you last pressed **Mark as seen** for that
  project (the first time: the last 24 hours). The moment is kept on the server, so it is the
  same on your phone and your computer.

It only reads, and never gets in an agent's way: git runs with `--no-optional-locks` (so
`git status` doesn't take or rewrite the index while an agent commits), without hooks, fsmonitor,
filters, external diff or textconv programs, pagers, password prompts or any network access (a
repository's own configuration can't make it run something), only with reading commands
(`status`, `log`, `show`, `diff`, `rev-parse`, `worktree list`), checked against an allow-list in
`src/git.js`, which tests make sure is the only place git runs. Files the Files page would not
show (secrets, protected names, anything outside the project folder) are left out of every list
and diff, with only their number given.

## Files

The Files page shows each tmux session's **project folder**: the main folder of the git
repository the session works in (also when it works in a git worktree of it), or the folder
itself if it isn't in git. Worktrees outside that folder appear as their own entries. You can
choose another folder per agent on the Settings page. Your home folder (or anything above it) is
never accepted as a project folder.

Everything is read-only: there is no way to change, rename or delete a file from the dashboard.

**What is never shown,** on top of "nothing outside the project folder":
- **Secrets and the git folder** (built in): `.env`, `.env.*`, `*.key`, `*.pem`, `*.p12`, `*.pfx`,
  `id_*` (SSH keys), `.ssh`, `.gnupg`, `.git` (including `.git/config`, which can hold
  credentials), `.git-credentials`, `.netrc`, `.npmrc`, `.pypirc`, `.htpasswd`, `.aws`, `.kube`,
  `.docker`, `credentials.json`, … in any folder; a folder with such a name hides everything in it.
- **Protected folders** (built in): `/etc`, `/root`, `/var/lib/docker`, `~/.ssh`, `~/.config`,
  `~/.claude`, coord-dash's own state folder, and others.
- **Your hard deny list** in `config.json`: folders and name patterns that must never be
  reachable, for example another application's data folder or notes with personal data. It can
  only be changed in the config file, not from the dashboard:

  ```json
  "files": { "hardDeny": { "paths": ["/srv/other-app/data"], "names": ["*private*", "*.sqlite"] } }
  ```
- **Your own deny list** on the Settings page (e.g. `*.log`): it can add rules, never remove the
  ones above.

How it is enforced: every request names a project and a path inside it. coord-dash refuses `..`,
backslashes and NUL characters, then checks the path as written and again after following every
symbolic link: it must still be inside the project folder and match no rule. Denied files behave
like missing ones (listings leave them out, saying only how many were not shown). Searches skip
denied files and don't follow links to folders. Files are served with a sandbox policy, so a
downloaded HTML or SVG file can't run scripts in the dashboard; only images are shown inline.
Text is shown up to 1 MB (`files.maxTextKB`), downloads up to 20 MB (`files.maxDownloadMB`).
Every file opened and downloaded is written to the action log.

A denied folder inside a git repository is denied in every worktree of that repository. A mistake
in `hardDeny` (a wrong type, an unknown key, a relative path, a name with `/`) stops coord-dash from
starting, with an explanation, rather than being skipped.

**Residual risk:** the rules match folders and names. Text copied out of a protected place into
a project file with an ordinary name is shown like any other file; so is a separate clone or copy
of a denied folder, or a hard link to a denied file. Add a name rule for those.

**Markdown** is drawn by coord-dash's own small viewer (`public/md.js`), which builds the page
element by element and never parses HTML: HTML in a note is shown as text, links work only for
`http(s)`, `mailto` and other files of the same project, and pictures only from the project.

**Pinned notes:** `STATUS.md`, `QUESTIONS.md`, handoff notes, `CLAUDE.md` and `AGENTS.md` (in the
project folder and in `orchestration/`, `specs/`, `docs/`, `notes/`), plus the three newest files
in `docs/reports/`, `orchestration/reports/`, `specs/reports/` or `reports/`, and any files you
add per agent on the Settings page.

## Notifications

coord-dash sends notifications to an [ntfy](https://ntfy.sh) server, ideally your own, on your
tailnet, so the text stays on your machines. The ntfy apps for Android, iOS, macOS (in the browser
or the app) and the web subscribe to a *topic* on that server.

1. **Run ntfy** where your devices can reach it, e.g. in Docker on the same machine, bound to
   `127.0.0.1` and published on your tailnet with `tailscale serve`, like coord-dash itself.
   See the [ntfy docs](https://docs.ntfy.sh/install/). If you protect it with a login, make an
   access token for coord-dash (`ntfy token add …`).
2. **On your phone and computer**, install the ntfy app, add your server, and subscribe to a topic
   name of your choice.
3. **In coord-dash → Settings → Notifications**, enter the server address, the topic, the token if
   any, and the address you open coord-dash with (so a tap on a notification opens the right
   agent, or its question in "Needs you"). Turn on "Send notifications", save, and press **Send a test notification**.

What is sent, and when:
- **Needs you** (a permission prompt or a question), **error**, and **finished** (it worked for at
  least `Count as a piece of work after` minutes and is now idle without a question). Each can be
  switched off, also per agent.
- Only if the agent is still in that state after `Wait before notifying` (30 s by default), so a
  prompt you answer at once doesn't buzz. Nothing is sent for the states coord-dash finds when it
  starts.
- **Quiet hours** hold notifications back, except, if you choose, needs-you and errors.
- By default a notification only says which agent needs you; "Include the question text" adds the
  start of the question. Titles never contain the agent's text.
- If ntfy can't be reached, coord-dash tries again after 10 s, 30 s and 90 s. The Settings page
  lists the recent notifications and why any were not sent.

**iPhone:** Apple only lets one central service wake an iPhone, so a self-hosted ntfy server
asks ntfy.sh to wake the app (set `upstream-base-url: "https://ntfy.sh"` in the ntfy server
config). Only a message id goes there; the app then fetches the text from your server.

## Orchestrator

Optional, and separate from your tmux sessions. Single tasks are on the page Orchestrator, long
developments on the page [Chat](#chat). Set-up, protection, limits, demo and how to switch
it off: [docs/orchestrator.md](docs/orchestrator.md). To try it with simulated agents:
`node test/orchestrator-demo.mjs`.

## Agent log

coord-dash saves what your sessions print, so you can find an answer again after it has scrolled
out of tmux. Every `log.intervalSec` seconds (default 60), for every tmux session, it reads the
lines that scrolled into tmux's history since the last look and appends them to that day's file:

```
~/.local/state/coord-dash/logs/<session>/2026-12-07.log      today and yesterday: plain text
~/.local/state/coord-dash/logs/<session>/2026-12-05.log.gz   older days: gzipped
~/.local/state/coord-dash/logs/<session>/screen.txt          the visible screen, rewritten each time
~/.local/state/coord-dash/actions.log                        what was done through the dashboard
~/.local/state/coord-dash/replies/<session>/2026-12-07.log   prompts and answers (see above)
~/.local/state/coord-dash/chats/                             private chats
~/.local/state/coord-dash/library/                           your own models with pictures, knowledge, prompts, instructions
~/.local/state/coord-dash/shelf.json                         conversation organisation
~/.local/state/coord-dash/nudges.json                        activity timers
```

Each block starts with a line like `=== coord-dash · 2026-12-07 14:05 ===` (in `timeZone`). Wrapped
lines are joined back into one line. The files are plain text, so `grep`, `zgrep` or any editor
work too. The folders are mode 700 and the files 600.

**Logs page:** `/logs` (**Logs** in the header, or **Log** on a panel) shows either the
**Replies** or the **Screen log**. It lists each session's days (and, for the screen log, its
current screen), opens a day with the newest output at the bottom, and
searches the current screens and all days (plain text, not case-sensitive, newest first, with
the lines around each hit). Click a hit to open that day at that line. A search stops after 200
hits or 5 seconds; **Search older** at the end of the list goes on from there.

**Good to know:**
- tmux keeps only the last `history-limit` lines of each window (often 2000). If a session prints
  more than that between two looks, the overflow is lost, and the log says so with a note
  (`could not line up … some may be missing`). Reading every minute makes this rare; a larger
  `history-limit` in `~/.tmux.conf` makes it rarer still (it applies to new windows).
- The log is what the terminal showed. When a program redraws (Claude Code does after a resize or
  Ctrl+O), some lines can appear twice. A full-screen program (Claude Code's full-screen mode)
  keeps no tmux history: then only `screen.txt` is saved, and the log says so once.
- The newest lines on screen are logged once they scroll up; `screen.txt` covers the rest. When a
  session is restarted, the last screen of its old window is added to the log.
- Size: a busy session prints a few thousand lines a day, roughly 0.1–1 MB, and a tenth of that
  once gzipped. Old days are removed after `log.keepDays`, and the oldest go first if all logs
  together pass `log.maxMB`. The Logs page shows the total.
- The log holds everything the sessions printed, like the live view does. It is only reachable
  through the dashboard login, or by your user on the machine.
- **actions.log** has one JSON line per thing done through the dashboard (login, logout, message,
  key, Fit, file opened or downloaded, settings changed, read-only on/off, messages queued, sent,
  changed or cancelled, input refused): the time, the Tailscale login if known, the session, and
  for a message only its length, never its text. The Settings page lists the last 100.

To turn the log off, set `"log": { "enabled": false }` in the config and restart coord-dash.
The files stay where they are until you delete them.

## Running, updating, logs

The setup installs coord-dash as a service of your user (templates in [`services/`](services)). It runs at low
priority with modest limits; developments need more, which the setup allows when you switch them on.

| What | Linux | macOS |
| --- | --- | --- |
| Logs | `journalctl --user -u coord-dash -f` | `tail -f ~/Library/Logs/coord-dash.log` |
| Restart | `systemctl --user restart coord-dash` | `launchctl kickstart -k "gui/$(id -u)/coord-dash"` |

**Update:** `git -C ~/coord-dash pull --ff-only`, then restart. Restarting coord-dash leaves your tmux sessions
and agents running: it never starts, stops or owns the tmux server (see [Security](#security)). Going back to an
older version, uninstalling and running it without the services: [docs/install.md](docs/install.md).

**tmux sessions that start with the computer** are listed in `~/.config/coord-dash/sessions`, one per line as
`name | folder | command` (see [`sessions.example`](sessions.example)).

## Reach it from your phone (Tailscale)

`tailscale serve` adds HTTPS and keeps coord-dash reachable **only inside your tailnet**. Check
what it already serves first, so you don't overwrite anything:

```bash
tailscale serve status
sudo tailscale serve --bg --https=8443 http://127.0.0.1:7681
tailscale serve status
```

The last command prints the URL, for example `https://<machine>.<tailnet>.ts.net:8443/`. If HTTPS
isn't enabled, turn on MagicDNS and HTTPS certificates in the Tailscale admin console. To stop:
`sudo tailscale serve --https=8443 off`.

**Use `tailscale serve`, never `tailscale funnel`**: funnel publishes to the public internet.

**Home screen icon:** open that address on the phone, then *Share → Add to Home Screen* (iPhone,
Safari) or *⋮ → Add to Home screen* (Android, Chrome). coord-dash then opens like an app, on the
Overview. An iPhone asks for the password once more, because the icon keeps its own login.

Optional: allow only your Tailscale identity. After one login, `journalctl --user -u coord-dash |
grep 'login ok'` shows it; run `setup.sh`, “Address, port, time zone, who may open it”, and enter it there.

Without `tailscale serve`, you can set `host` to the machine's Tailscale IP (`tailscale ip -4`) and
open `http://100.x.y.z:7681`. WireGuard still encrypts the traffic, but the cookie isn't marked
`Secure` and identity checks aren't available (don't combine this with `allowedTailscaleLogins`).

## Security

**Never expose coord-dash to the internet.** Every panel is a live shell, often running an agent
with broad permissions. Reach it only through Tailscale or another VPN.

**Private data:** Private chats, their selected instructions and matching knowledge passages stay
on this machine with a local model. Claude Code and Codex send what they read to their providers,
including messages and selected instructions or documents they read. Optional About you details go
to new chats, including those providers. Notifications go to the ntfy server you choose.

Defaults and layers:

1. **Localhost only by default.** The server refuses to start unless `host` is `127.0.0.1`, `::1`,
   `localhost` or a Tailscale address (100.64.0.0/10, fd7a:115c:a1e0::/48). It never binds 0.0.0.0.
2. **Login always required.** No password hash in the config, no start. The password is stored as
   an scrypt hash. Sessions use an HMAC-signed, `HttpOnly`, `SameSite=Strict` cookie (`Secure`
   behind HTTPS, not on `http://localhost`), valid for 30 days. Logging out or
   changing the password really ends a login. 10 failed logins on one account in 10 minutes block it
   for that visitor (by Tailscale user, where known) for 10 minutes. 60 block that group of visitors;
   the main account, other accounts, and visitors without a Tailscale name are counted apart, so that nobody
   can lock out everybody. Every failure is delayed by 1 second. What other [accounts](#accounts) may do is checked in one place
   (`src/gate.js`) before anything else happens; what is not listed there is for the main account.
3. **Optional Tailscale identity check** (`allowedTailscaleLogins`), applied before the password.
4. **CSRF/XSS:** state-changing requests must be same-origin JSON with a custom header. A strict CSP
   allows only same-origin scripts and blocks framing. Terminal output is drawn by xterm.js, never
   inserted as HTML.
5. **Your sessions are left alone:** every tmux call goes through `src/tmux.js`, which allows only
   reading (`list-sessions`, `display-message -p`, `capture-pane -p`), typing when you send
   something (`send-keys`, `load-buffer`, `paste-buffer`) and Fit (`window-size manual`,
   `resize-window`). New chats may create a detached session using only the supplied start script.
   It cannot kill or attach to sessions, and does not start a tmux server. Tests check that no other
   file runs tmux.
6. **Constrained input:** tmux runs via `execFile` (no shell). Session names must match
   `[A-Za-z0-9_-]`. Only allow-listed keys can be sent (`KEYS` in `server.js`; Ctrl+D and Ctrl+Z
   are deliberately absent). Control characters are stripped from typed text. Logs record the
   length of each message, never its content.
7. **Config file must be mode 600**, or the server refuses to start. Logs are written mode 600 in
   a mode-700 folder.

Anyone who can run processes as your user can already control tmux; coord-dash adds a
loopback port that needs the password. Report security problems privately to the maintainer
(GitHub security advisory on this repository), not in a public issue.

## What happens before anything is typed

Every message, key and queued message goes through one place (`src/input.js`): one at a time per
session, with a fresh look at the screen and the running program right before typing and again
before Enter.

- **A question, permission dialog or menu is open:** a message is not typed (its Enter would choose
  "Yes"). The page shows the question and asks whether to send anyway. The key buttons work as usual,
  that is how you answer.
- **Claude Code is not in front** (quit, paused with Ctrl+Z, another program): the page asks first,
  because the text would run as a command.
- **Someone scrolled up in the terminal** (tmux copy mode): the page offers to leave it first.
- **"Send when idle"** never asks, it waits: until Claude Code itself is in front, not busy, with an
  empty input box and an unchanged screen. The line under the message box says what it waits for.
  Messages that waited while read-only mode was on are held until you release them. A message that
  failed, or was being typed when coord-dash stopped, stays in the list and is never repeated by itself.

## Development and tests

```bash
npm test               # key allow-list, tmux command guard, copy logic, font fitting, terminal
                       # size/layout logic, agent log (lining up, files, search, clean-up),
                       # copying transcripts (restarts, full disk, rewritten files),
                       # the history database (events, screens, search, clean-up),
                       # questions to it (pretend Ollama and llama.cpp servers),
                       # path safety of the file browser, the Markdown viewer, git visibility
                       # against throwaway repositories (ahead/behind, worktrees, secrets),
                       # state detection (test/fixtures/screens + transcripts), matching
                       # sessions to Claude Code, start-sessions.sh against a fake tmux (no
                       # dependencies); the agent log and the status monitor against a real tmux
                       # (with fake Claude Code processes) run when tmux is installed
npm run test:browser   # real server + isolated tmux server + headless Chromium
test/docker-test.sh    # all of the above on Linux in Docker (Node 22, tmux, Chromium included),
                       # in several containers at the same time (about a minute)
node scripts/screenshots.mjs   # regenerate docs/screenshot-desktop.png from neutral demo sessions
```

Every test that needs tmux starts its own tmux server on a private socket in a temporary folder,
so your own sessions are never touched. `test/docker-test.sh` needs only Docker.

The browser test starts the server on port 7699 against its own tmux server. Each pane runs
`test/fixtures/tui.cjs`, which (like Claude Code) redraws a screen full of tokens like `r021c04`
for the window size on every resize. It checks, at 1280 px and 375 px: the panels fill the area,
the key bar has its own space, every message box is uncovered and above it, panels don't overlap,
a mouse selection copies exactly the dragged token (also after scrolling the scrollback and after a
resize), and Copy without a selection copies the visible screen. Throughout, loading, resizing the
browser, dragging dividers, maximizing, reloading, tapping and phone tabs must leave every tmux
window's size unchanged; only Fit changes it. At 2560 px with three panels: after Fit each
terminal is wider than 80 columns, tmux has exactly the panel's size, and the screen is redrawn
without wrapping; dragging a divider resizes the panels only, Fit then follows and stops at 20
columns, double-click resets; maximize and restore; the layout survives a reload. Stacked at
900 px: touch drag and double-tap on the row divider. Phone: tabs, one panel at a time, no Fit.
Two browsers on one session: only Fit in either changes the size. Scrolling: a scroll the user
didn't make (a resize or font change moves the viewport) never stops a panel following the live
screen, while a wheel scroll up survives a resize until **Live** is pressed. Logs: the page shows a
day, searches (one or all sessions), opens a hit at its line, works on a phone; the log API needs a
login and checks names and dates; the action log records Fit and messages without their text.
Files: no secrets or links out of the project in the tree, pinned notes, Markdown drawn without
running anything from the file, links between notes, search, downloads, and the API refusing
`..`, encoded `..`, symlink escapes, secrets and hard-denied folders and names.
History: the agent's messages, commits and screens on its day, filters, search across days, and
the API checking its input.
Changes: branch, uncommitted changes without the committed secret, the working and commit diffs,
"since I last looked" before and after "Mark as seen", and the API refusing anything but commit
ids. Controls: every confirmed key asks first (key bar, Ctrl menu, Recent) and sends nothing when
cancelled; read-only mode greys everything out and the server answers 423 to messages, keys, Fit
and queued messages; "send when idle" waits while the agent asks something, types the (changed)
message once it is idle, and never the cancelled one.
Overview: a card per session, a fake Claude Code whose answer ends with a question shows up in
Needs you and in the badge, **Open →** focuses its message box, its Replies are readable and
searchable, and the page works on a phone.
Answer buttons: exactly the chosen number reaches a pretend Claude Code, once, and nothing after a
cancelled confirmation, a changed list or in read-only mode. Photos: made smaller, saved outside the
project, only their path in the message.
Ask: choosing a model, an answer with links to its entries, nothing in it that runs or loads, Stop.
Not covered: iOS keyboard behaviour, and how good a real model's answers are.

It needs `playwright-core` and a Chromium, which are not dependencies of the project. The simplest
setup is `npm i --no-save playwright-core && npx playwright-core install chromium`; the test then
imports `playwright-core` and uses Playwright's own browser. For anything else, copy `test/browser.config.example.json` to
`test/browser.config.json` (gitignored) and set the paths there, or use the environment variables
`PW_CORE`, `CHROME`, `CHROME_LIB_DIR`, `FONTCONFIG_FILE`, `TEST_PORT`.

`test/docker-demo.sh` runs a throwaway demo in Docker (Debian + Node 22 + tmux, fake sessions) on
`http://localhost:8099`, without a login. With `ASK_LLAMA=<port>` its Ask page uses
llama.cpp's server on that port of your computer.

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first:
contributions require agreeing to a short contributor license agreement.

## License

Copyright (C) 2026 Simon Chromec.

coord-dash is free software under the **GNU Affero General Public License v3.0 only**
([LICENSE](LICENSE), SPDX `AGPL-3.0-only`). If you run a modified version as a network service,
the AGPL requires you to offer its source code to the users of that service.

**Commercial licenses** (for use without the AGPL's obligations) are available on request: open an
issue titled "Commercial license" or contact the maintainer through GitHub.

Third-party code: [xterm.js](https://github.com/xtermjs/xterm.js) and its unicode11 addon, vendored
in `public/vendor/`, are under the MIT license (see the `LICENSE-*.txt` files there).

coord-dash is not affiliated with Anthropic or OpenAI.
