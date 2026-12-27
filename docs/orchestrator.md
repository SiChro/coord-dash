# Orchestrator

Give one task to two AIs: one changes the code in a disposable copy of your project, coord-dash runs
the project's own tests, the other AI reviews the exact patch, and **you** decide. Claude Code can be
the one that writes and Codex the one that reviews, or the other way round. Both use the subscription
they are signed in with on that computer.

It is **off by default** and independent of the tmux sessions: it starts its own short-lived
programs and never types into, reads or stops one of your sessions.

There are two ways to use it:

- **A run** (page Orchestrator): one task, one patch, you decide.
- **A development** (page Chat): you describe a goal. A leading AI plans the tasks, and coord-dash works
  through them day and night, each as a run of its own, until the goal is reached or it needs you.

## A run

| Step | What happens |
|:--|:--|
| Preflight | Both programs, their sign-in, the isolation and the project are checked. The page shows the commit the AIs will get and how many uncommitted changes are **not** included. |
| Implement | The AI gets a fresh copy of the commit, without `.git`. It answers in a fixed form. The patch is worked out by Git from the files, not from what the AI says. |
| Validate | coord-dash runs the approved checks, each in its own copy and without network, before and after the change. Failing, missing or fewer tests, more skipped tests, protected files, files outside the scope, an empty or too large patch: the patch goes back or the run is blocked. |
| Review | The other AI gets the task, the exact patch, the results and a copy it can only read. A finding above "minor" or a missing test means changes are needed, even if it says "approve". |
| Repair | One automatic round by default. Every new patch starts over with checks and review. A repair that changes nothing ends the attempt. |
| Decide | **Accept**, **Request changes** or **Reject**, on a computer or a phone. Accept counts only for the patch you were shown, and only if the checks and the other AI passed exactly that patch. |

Accepting records your decision and lets you download the patch. coord-dash **never** applies it,
commits, merges, pushes or deploys. To use it, in the project folder: `git apply coord-dash-….patch`.

A run that needs you is in "Needs you" on the overview, in the number on every page, and in the
notifications (same rules and quiet hours as for your agents, once per event).

**Pause** lets the current step finish. **Cancel** stops the program now and deletes the copies.
**Emergency stop** stops all runs, and stays on, also after a restart, until you allow runs again.
If coord-dash itself has a problem in a step (a full disk, for example), the run is "Blocked" with its
work so far, and you can repeat the step. After a crash or restart in the middle of a step, the run is "Interrupted" and asks what to do:
nothing is sent to an AI a second time by itself. Read-only mode holds everything back except
pausing, cancelling and the emergency stop.

## A development

On the **Chat** page choose "Development", the project and who leads (Claude Code, Codex or your local model), and write
what you want. What happens then:

1. **The lead** reads a copy of the project (it can change nothing) and answers in the chat with a plan of
   small tasks, each with a goal and what "done" means. It also says who should do each one: Claude Code,
   Codex, or a **local model** for simple work.
2. **Each task is a run** as described above: a fresh copy, the project's checks before and after, and at least two automatic repair rounds available, with review as configured for the chosen team. What passes is added to the development's own copy, on which the next
   task builds. A task that fails goes back to the lead, or from the local model to one of the others.
3. **The lead looks again** after the tasks, on failures, and when you write. It plans more, asks you,
   or says the goal is reached. Write whenever you like: a wish, a correction, an answer.
4. **You accept** the result: one patch with everything done so far, for the commit it started from. As with
   a run, nothing is applied, merged or published. You can accept in between, and go on.

It goes on by itself after a restart of coord-dash or the computer. It stops and tells you (page, "Needs
you", notification) when the lead has a question, the goal is reached, or four things in a row went wrong.
**Pause** lets the present step finish. **End** stops everything and deletes the copy; accepted
patches stay.

**So that it can run unattended without using everything up:**

- `limits.stepsPerDay` (100): steps of Claude Code and Codex together per development and day.
- `limits.reservePct` (20): this share of Claude Code's allowance is kept for your other agents. When it is
  reached, the work waits for the reset, or goes on with the other provider or the local model.
  coord-dash has to know how much is used: switch the allowance display on (`node setup-claude.js --usage`,
  see the README). Without it, Claude Code goes on until a limit is reached. Codex reports no allowance
  here, so it always goes on until a limit is reached. Then use `stepsPerDay` to hold them back.
- `limits.loadPerCpu` (1.5): nothing new starts while the computer is busier than this.
- `quiet`: times at which nothing new starts, for backups: `[{ "from": "01:30", "to": "05:00" }]`.
- "Keep looking for improvements" is off unless you choose it. The first two can be changed per development.

### A local model for simple tasks

```json
"ask": { "llamaCpp": "http://127.0.0.1:8080" },
"orchestrator": { "local": { "model": "llama.cpp:NAME" } }
```

The model comes from llama.cpp or Ollama, set up as for the Ask page. It can list, search, read, write
and delete files in its disposable copy and have the checks run; coord-dash does each of these for it, so
it has no shell, no network and no way out of the copy. When Claude Code or Codex leads, it never reviews: its
work passes the same checks and the review by one of them. Your own questions (Ask, Chat) go before its work.
More settings: `stepMinutes` (45), `turns` (60 actions), `contextTokens` (25600).

What it gets is the same as for the others: no left-out files, no protected names. Choose a model that is
good at code, with experts (MoE) if the graphics memory is small; 30 billion parameters or more work well.

### The local model leads

With `local` set up you can also choose the local model as the lead. Then there are two ways:

Claude Code and Codex, when they help it, also get your own words for the goal. If the local model described a
task wrongly, your words count, and the report says so.

- **Completely local** (no helpers): it plans, does every task and reviews every change. Nothing of the
  project is sent to Claude Code or Codex, neither program is started, and they need not be signed in or
  named in `providers`. The engine refuses to start them for this development, whatever the lead asks for.
- **With helpers**: you name Claude Code, Codex or both. The lead may give them heavy tasks, and they take
  over what the local model does not manage. A helper has to be signed in and named in `providers`. If
  all helpers are at their limit, the local tasks that don't build on theirs go on.

| who did the task | who reviews it |
|---|---|
| the local model | the local model, in a new session that sees only the project, the task and the change |
| a helper | the other helper if there is one and it is not at its limit, else the local model |

As the lead and as the reviewer the model can only list, search and read. The project's checks run as
always, and you accept the result as always. But a model that reviews its own kind of work finds less than
another one does: **look at a completely local result more carefully, and have good tests.** Without
helpers, a task that fails goes back to the lead to be described better or split. After four in a row you are
asked. A change too big for its context (`contextTokens`, 25600) is not reviewed but refused; more context helps.
Steps of the local model don't count for `stepsPerDay`. If its server is off, the work waits and tries again.

### Who does what: a team

The lead can give its tasks to several workers, of the same subscription or of different ones. A worker is
a program (Claude Code, Codex, the local model) with a name, and if you like a model, an effort, a
context (local model) and a few words on what it is good for. At most 12. You choose how they are used:

- **The lead decides** (the default): it chooses among the programs that take part. If you have chosen no
  model for a program, it may also name one, and an effort, from the program's current models that cost
  nothing extra. If it names something that is not offered, the usual one is used, and the chat says so.
- **The lead picks from your list**: for every task it chooses one of your workers.
- **Your rules**: the lead only says of which kind a task is: new functions, repairs, tests, tidying up,
  look and operation, guides and texts, or data, scripts and settings. For each kind you name who does it,
  the preferred one first. If that one is at its usage limit, the next one in the list does it. Without a rule for a
  kind, the lead picks.

With a list or rules, only the lead and the programs in your list take part; no other program gets the project.
Who reviews can be set too ("Review"). Another program than the one that wrote the change always goes first.
If there is no other one in the team, a new session of the same program may review, but only if you
have named it under "Review". It finds less than another program would, so look at the result more carefully. The
local model reviews only in a development that it leads.

The team can be changed at any time; that counts from the next task on. A task that is being done by a
program that is no longer in the team is stopped and done anew.

### Several tasks at once

Tasks that don't need each other can be done at the same time, each in its own copy: two by default, up to four. The
lead says which tasks build on which. `limits.runs` in the config file says how many
steps this machine does at the same time, over all runs and developments: 2 unless you set another number (1 to 4).
With 1, everything stays one after the other. The local model always does one task after another.

If something else was finished while a task was being done, both changes are put together, and the project's checks run on
the whole before it counts. If the two changed the same places, or the checks fail, the task is
done again on the new state; after two such times it runs alone. So a result you can accept has always
passed the checks exactly as it is. The review looks at each change by itself, not at the whole again.

More at once also uses up the allowance faster. `stepsPerDay`, the reserve, quiet hours and the load limit hold as before.

### Which models

Each development can have its own models, chosen at the start and changed at any time (it counts from the
next step on, and is noted in the chat). Without a choice, `models` and `local.model` of the config file
count. If a provider does not offer a chosen model (any more), the development stops and asks you for
another one, with what the provider said.

## Set up

Needed: Node 22.13 or newer, Git, Claude Code 2.1.259 or newer and Codex, both signed in with a subscription
(API keys are refused, because they are billed separately). macOS: nothing else. Linux: the package
`bubblewrap`, and user namespaces allowed for it.

Everything is set in `config.json`, never on the page, because it names commands and who may see
your files:

```json
"orchestrator": {
  "enabled": true,
  "projects": {
    "price-labels": {
      "path": "~/code/price-labels",
      "providers": ["claude", "codex"],
      "checks": [{ "id": "tests", "argv": ["node", "--test"], "tests": true, "timeoutSec": 120 }],
      "leaveOut": ["data", "docs/customers/**"],
      "scope": ["src/**", "test/**"],
      "protect": ["package.json"]
    }
  }
}
```

- `providers`: who may receive this project's files. **Naming both is your consent to send the
  committed files of this project to Anthropic and to OpenAI.** Without both, no run starts, except a
  development led by the local model: that needs only its helpers here.
- `checks`: commands as lists, run without a shell. `required` (default yes); `tests: true` = its
  output must show how many tests ran (node --test, jest, vitest, mocha, pytest); `read`: more
  folders it may read, e.g. installed packages; `env`: fixed variables. At least one must be required.
- `leaveOut`: files and folders of this project that no AI gets: database dumps, customer data,
  letters. A pattern without `/` counts at any depth. The AIs are told only how many files are
  missing, not their names. A pattern that matches nothing stops the start, so that a typing mistake can't send
  what it should hold back. Your checks don't get these files either.
- `scope` (default: everything), `protect`, `testFiles`, `requireTests` (default yes). Always
  protected: `.git*`, `.husky`, the usual CI files and instructions for AIs (`CLAUDE.md`, `AGENTS.md`,
  `.claude`, `.codex`, `.cursor` …; the full list is `ALWAYS_PROTECTED` in
  `src/orchestrator/workspace.js`). Add your own build and deploy files to `protect`.
- `quiet`, `local`: see "A development".
- `limits` (per step unless noted): `stepMinutes` 20, `turns` 80, `budgetUsd` 5 (Claude Code's own
  estimate), `outputMB` 30, `patchKB` 200, `files` 40; per run `repairs` 1 and `maxRepairs` 4; `runs` 2 at a time (up to 4).
- `models`: `{ "claude": "…", "codex": "…" }`; default: the programs' own choice.

A mistake here switches only the orchestrator off, with the reason on its page and in the log.

### Try a project's checks first

```bash
node scripts/orchestrator-check.mjs PROJECT
```

It runs the project's checks exactly as a run would, on the same incomplete copy and in the same sandbox,
and names the tests that fail. No AI is started and nothing is sent, so you can do this while
`providers` is still `[]`. A required check that fails here would stop every run from being accepted.

Python: the tests need a folder with their packages that they may read, best outside the project:

```bash
uv venv --python 3.12 ~/.local/share/check-envs/shop
uv pip install --python ~/.local/share/check-envs/shop/bin/python -r requirements-dev.txt
```

```json
{ "id": "tests", "argv": ["/home/you/.local/share/check-envs/shop/bin/python", "-m", "pytest", "-q"], "tests": true,
  "read": ["~/.local/share/check-envs/shop", "~/.local/share/uv/python"] }
```

## What protects you, and what does not

- **Your project** is only read, with a few fixed Git commands. Copies and patches are made in
  `<stateDir>/orchestrator` with a separate short list of Git commands (`src/orchestrator/workspace.js`);
  the read-only list in `src/git.js` is unchanged.
- **What the AIs get**: the files of one commit. Files with protected names (the Files page's lists
  and your `files.hardDeny`), the project's `leaveOut` list, files that contain a recognisable key or password, links that lead
  out, and submodules are left out, and counted on the page. The AIs are told that something is
  missing (by name only where the name is not private), and a patch that creates such a file again is refused. Recognising secrets is a safety net,
  not a guarantee: don't approve a project that contains private data.
- **Claude Code** has file tools only (reviewer: read only), no shell, web, MCP, hooks or plugins,
  and the whole program runs in the system's sandbox. **Codex** runs with a permission profile of
  its own: commands see only the copy (reviewer: read only), no network, no approvals to give.
  (On Linux also Codex's own program file, which its sandbox needs; never its sign-in.)
- **Checks** run your project's code, possibly changed by an AI, in the sandbox: only their own
  copy, no network, no home folder, no keys.
- The isolation is **tested** by trying to break out before runs start, and again regularly. If a
  test fails, nothing starts. There is no switch to go on without it.
- **Other programs come first**: workers and checks run with low priority. On Linux a step starts only
  with 1 GB of free memory, and if memory runs out, the system ends them before anything else.
  (macOS reports no comparable number, so there memory is not checked.)
- Permission questions of a worker are refused, shown and never answered automatically. There is
  no fallback to another AI, an API key or paid extra usage.
- Usage is shown as the provider reports it, else "unknown". Codex reports no plan limits here.

**Limits of this version**

- The two sign-in programs themselves must read their own sign-in and reach the internet. The files
  of the copy are sent to the provider; that is the point of the feature.
- There is no live terminal of a worker to watch or take over, as with your tmux sessions: the page
  shows the current action. To step in, use "Request changes" or cancel.
- Claude Code can't delete or rename files or run programs here; Codex can, inside its copy.
- Packages (`node_modules`, virtual environments) are not in the copy; give a check `read` access
  to them, or use checks without packages.
- Codex still loads your global `~/.codex/AGENTS.md`.
- On macOS a program could leave a process behind that moved to its own process group; it stays in
  its sandbox. After a crash, a leftover that can't be identified for certain is named, not stopped.
- Finished runs and their patches stay in the database; there is no button to delete them yet.
- One coord-dash per state folder: a second one leaves the orchestrator off.
- A question from an AI can be answered with "Answer and continue"; a permission can't be granted.

## Try it

```bash
node test/orchestrator-demo.mjs
```

Own port, database and temporary project; the agents are simulated. With `--real` it uses the real
Claude Code and Codex for the same made-up project.

Tests: `npm test` (whole runs with simulated agents, the copies, the sandbox) and
`test/orchestrator-browser.test.mjs` (the page on a desktop and a phone; part of `npm run test:browser`).

## Switch it off, roll back

Set `"enabled": false` (or remove `"orchestrator"`) and restart coord-dash: the page, its API and its
programs are gone, everything else is as before. Its data is separate: `<stateDir>/orchestrator.db`
and `<stateDir>/orchestrator/`. An older coord-dash ignores all of it. Delete both only when you no
longer need the runs and their patches.

## As a systemd service

The service is small on purpose (`MemoryMax=200M`, `CPUQuota=25%`), and the workers count
as part of it: with these limits no run starts, and the page says so. The setup (`node setup.js`) writes a
file that allows more when you switch developments on. By hand, it is
`~/.config/systemd/user/coord-dash.service.d/orchestrator.conf`:

```ini
[Service]
MemoryMax=4G
CPUQuota=200%
# if a worker runs out of memory, only the worker ends, not the dashboard
OOMPolicy=continue
```

Then `systemctl --user daemon-reload` and `systemctl --user restart coord-dash`. Going back: delete the
file and repeat both.

## Before it runs on a Linux server

Try it on a staging machine, or with a separate user, before a server with other services:

1. `bwrap --version`; `cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns`. On Ubuntu 24.04
   and newer, `1` blocks bubblewrap unless an AppArmor profile allows it. Allow it for
   `/usr/bin/bwrap` only; don't switch the protection off for the whole system.
2. `claude --version`, `claude auth status`, `codex --version`, `codex login status`, as the user
   that runs coord-dash, with the same `PATH` as its service.
3. `node --test test/orchestrator-space.test.js`: "tested with bubblewrap" must be in the output.
4. `node test/orchestrator-demo.mjs`, a complete run; then once with `--real`.
5. If the service has hardening options (`NoNewPrivileges`, `RestrictNamespaces`, `ProtectHome` …),
   repeat the page's "Check project again" from the service itself: they can block the sandbox.
6. Stop coord-dash in the middle of a run: the run must be "Interrupted" and no worker left.
7. Watch memory and load during a run next to the other services.
8. Only then add a real project, starting with one without private data.

## Why built in, and not Omnigent

[Omnigent](https://omnigent.ai) already lets several coding agents work together. For coord-dash a
small native workflow fits better: the decision stays with one person, a patch is never merged or
published by an agent, workers have no approvals switched off, there is no second server or account,
and everything can be tested without an AI. The price is less: one task at a time, two providers and
one local model. Nothing was copied from Omnigent.

## Later (not built)

1. Following the project: a development builds on the commit it started from. When the project has moved on,
   accept what there is, apply it, and start a new one.
