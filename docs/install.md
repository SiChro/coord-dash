# Install coord-dash, and what to do when something doesn’t work

**First help for everything:** this command looks at the whole installation and says what is missing and
how to repair it. It changes nothing, and its answer contains no password, key or token, so you can paste
it into a question (it does contain folder names).

```bash
~/coord-dash/setup.sh --check
```

- [What you need](#what-you-need)
- [Install](#install)
- [What the setup does](#what-the-setup-does)
- [Update, go back, uninstall](#update-go-back-uninstall)
- [By hand](#by-hand)
- [When something doesn’t work](#when-something-doesnt-work): [installation](#the-installation-stops) ·
  [login](#the-page-or-the-login) · [Claude](#claude) · [ChatGPT](#chatgpt-codex) ·
  [models on this computer](#models-on-this-computer) · [developments, bubblewrap](#bubblewrap) ·
  [starting with the computer](#it-doesnt-start-with-the-computer) · [phone](#phone-and-other-devices) ·
  [Windows and containers](#windows-wsl-and-containers)

## What you need

- A computer with **Linux** or **macOS** that stays on while the agents work. Windows: inside WSL.
- For Claude: a paid Claude plan or an Anthropic Console account. For ChatGPT: a ChatGPT plan or an
  OpenAI account. One of the two is enough. Neither is needed if you only use models on your own computer.
- About 1 GB of free space; each local model needs 3 to 25 GB more.

Everything else (Git, tmux, Node.js 22.13 or newer) is installed by the setup if you agree.

## Install

Run this as the user your agents work as, not as root:

```bash
curl -fsSL https://raw.githubusercontent.com/SiChro/coord-dash/main/install.sh | sh
```

It puts coord-dash into `~/coord-dash` and starts the setup. If you prefer to read a script before you run it:

```bash
git clone https://github.com/SiChro/coord-dash.git ~/coord-dash
```

```bash
~/coord-dash/setup.sh
```

Another folder: `curl … | COORD_DASH_DIR=/another/folder sh`.

## What the setup does

It asks one thing after the other. Enter takes the suggested answer. Before it installs anything it shows
the command and asks. You can stop with Ctrl+C; what is done is saved, and running it again goes on.

| Step | What happens |
| --- | --- |
| 1. This computer | Looks for Node.js, tmux and Git. |
| 2. Password | For the dashboard, at least 12 characters. Only its scrypt hash is saved. |
| 3. Claude and ChatGPT | Installs Claude Code and Codex with their makers’ own installers, and starts their own sign-in. coord-dash never sees your password or key. |
| 4. Models on this computer | Uses a llama.cpp or Ollama that runs already, or installs llama.cpp (the program that runs the models) for your graphics card, with a first model that fits. |
| 5. Projects | The folder for new projects, and whether AIs may work on whole developments. Then the questions of Claude Code’s very first start. |
| 6. Start | Starts coord-dash and a first tmux session, now and with every start of the computer. |
| 7. Other devices | Shows the address, and how your phone reaches it. |

**Run it again** (`~/coord-dash/setup.sh`) to change one of these, for example to add ChatGPT later, choose
a new password or another port.

**Other AI programs:** any program that runs in a tmux session can be watched and typed into on the Live
page. Chats, model lists and developments are made for Claude Code, Codex, llama.cpp and Ollama.

**Where everything is**

| What | Where |
| --- | --- |
| The program | `~/coord-dash` |
| Settings, key of llama.cpp, list of tmux sessions | `~/.config/coord-dash` |
| History, logs, private chats, accounts | `~/.local/state/coord-dash` |
| llama.cpp and Node.js, if the setup installed them | `~/.local/share/coord-dash` |
| Models | `~/models`, or the folder you chose |
| Services, Linux | `~/.config/systemd/user/coord-dash*.service` |
| Services, macOS | `~/Library/LaunchAgents/coord-dash*.plist` |

## Update, go back, uninstall

**Update.** Your agents go on working meanwhile.

```bash
git -C ~/coord-dash pull --ff-only
```

Then restart it on Linux:

```bash
systemctl --user restart coord-dash
```

or on macOS:

```bash
launchctl kickstart -k "gui/$(id -u)/coord-dash"
```

**Newer llama.cpp:** run the setup, choose “Models on this computer”. The version before stays until the new
one has shown that it runs.

**Go back** to an older version: note `git -C ~/coord-dash log -1 --oneline` before the update, then
`git -C ~/coord-dash checkout <that version>` and restart.

**Uninstall on Linux:**

```bash
systemctl --user disable --now coord-dash coord-dash-llama
```

```bash
systemctl --user disable coord-dash-sessions
```

(Without `--now`: your tmux sessions belong to that service. If one of these services was never installed,
the message about it doesn’t matter.) On macOS: `launchctl bootout "gui/$(id -u)/coord-dash"`, and the same
for `coord-dash-llama`. Then delete the service files and folders of the table above. `~/.local/state/coord-dash`
holds your History and chats: keep it if you may come back. Claude Code, Codex and your projects are not
part of coord-dash and stay.

## By hand

Without the setup’s services, for example under another service manager:

```bash
cd ~/coord-dash && node server.js
```

The files in [`services/`](../services) are templates: `@NODE@`, `@DIR@`, `@PATH@` and `@HOME@` stand for the
Node.js program, this folder, the folders in which `claude`, `codex`, `node` and `tmux` are, and your home folder.

**tmux sessions that start with the computer:** `~/.config/coord-dash/sessions`, one per line as
`name | folder | command` (see [`sessions.example`](../sessions.example)). Sessions that run already are left
alone. A command is typed into a normal shell, so quitting Claude Code leaves the session open.

> `systemctl --user stop` or `restart` of `coord-dash-sessions` leaves your sessions running
> (`KillMode=process`). `systemctl --user kill coord-dash-sessions` would end all of them.

**llama.cpp of your own:** start it with `--models-preset <file>` and `--api-key-file <file>`, and it is found by
the setup. Details: [Local models](local-models.md).

## When something doesn’t work

### The installation stops

- **“This needs a terminal”**: the script asks questions, so it can’t run from a cron job or a tool without a
  terminal. Log in to the computer and run it there.
- **“Please ask whoever looks after this computer”**: a package is missing and you have no `sudo`. Ask for
  the packages it names (`git`, `curl`, `tmux`); everything after that goes into your home folder.
- **No package manager was found on macOS**: install [Homebrew](https://brew.sh) first.
- **“exists and is not empty”**: `~/coord-dash` is something else. Choose another folder, see [Install](#install).
- **“is not valid JSON”**: the settings file was changed by hand and has a mistake in the place it names, often a
  comma too many. Nothing was changed. Correct the file, or rename it and set up anew.
- **“must not be readable by others”:** the settings file holds the login key. Run
  `chmod 600 ~/.config/coord-dash/config.json`.

### The page or the login

- **Nothing answers:** run the check above. On Linux, `journalctl --user -u coord-dash -n 50` says why it
  stopped; on macOS, `~/Library/Logs/coord-dash.log`.
- **“address already in use” (EADDRINUSE):** another program has the port. Setup, “Address, port”.
- **After the login you are back at the login:** the browser didn’t keep the login. Over plain `http`, open it
  as `http://localhost:7681` or `http://127.0.0.1:7681`, not with the computer’s name. For other addresses use
  `tailscale serve` (https). If you do that and it still happens, allow cookies for this page.
- **“too many attempts”:** wait 10 minutes. Restarting coord-dash ends it, too.
- **Password forgotten:** setup, “Password”, on the computer itself. For another account, the main account
  makes a new first password in Settings, Accounts.
- **You are on another computer:** by default only the computer itself can open the page. Over SSH, run this on
  the computer you sit at, leave it open, and open `http://localhost:7681` there:

  ```bash
  ssh -L 7681:127.0.0.1:7681 you@the-computer
  ```

### Claude

- **“Claude Code was not found after the installation”:** open a new terminal, so that `~/.local/bin` is in the
  `PATH`, and run the setup again.
- **Sign-in without a screen:** it shows an address. Open it on any device, sign in, and paste the code it
  gives you into the terminal.
- **Signed in, but the dashboard says it isn’t:** coord-dash must run as the same user. On macOS the sign-in is in
  the keychain, which opens when you log in at the computer: start coord-dash there, not over SSH.
- **The model list is empty:** start `claude` once in a terminal; it says what is wrong. Then open “New chat” again.
- **A new chat waits for something:** Claude Code asks whether you trust the folder. Answer in the chat or in its
  terminal. If it is the very first chat on this computer, Claude Code first wants to know about colours and shows
  safety notes: open its terminal and press Enter, or run the setup, “Claude and ChatGPT”.

### ChatGPT (Codex)

- **Sign-in without a screen:** `codex login --device-auth` shows an address and a code. If ChatGPT says that this
  is switched off, allow device code sign-in in ChatGPT’s security settings (in a company: the administrator).
  Or sign in on a computer with a browser: with `ssh -L 1455:localhost:1455 you@the-computer`, `codex login` there
  works as if you sat in front of it.
- **It works in the terminal, but not in the dashboard:** Codex was installed with a Node.js that the service doesn’t
  know (nvm, for example). Run the setup, “Start with this computer”: it notes the folders anew.

### Models on this computer

- **“doesn’t answer (ECONNREFUSED)”:** llama.cpp isn’t running. On Linux:

  ```bash
  systemctl --user restart coord-dash-llama
  ```

  and `journalctl --user -u coord-dash-llama -n 50` says why it stopped.
- **The graphics card is not used:** the setup says which kind it installed. NVIDIA needs the maker’s driver
  (`nvidia-smi` must work); other cards need the Vulkan libraries of your system (`mesa-vulkan-drivers` on
  Debian, Ubuntu and Fedora). Then run the setup again, “Models on this computer”.
- **“cannot open shared object file”:** a library of the system is missing. The setup offers to install the usual one
  (`libgomp`). By hand, on Ubuntu and Debian: `sudo apt-get install -y libgomp1`; then run the setup again.
- **GLIBC is too old:** the ready-made program doesn’t fit your system. The setup tries the next kind
  by itself. If none runs, [build llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/docs/build.md), start
  it, and run the setup again.
- **It is very slow, or the computer hardly reacts:** the model is bigger than the memory of the graphics card. Choose a
  smaller one, or ask the setup assistant in the dashboard to fit it to your computer. A smaller context
  (Settings, AI) helps as well.
- **The first answer takes long:** the model is being loaded. It is unloaded after 30 minutes without a question.
- **A download stopped:** start it again, in the setup or with the setup assistant. It goes on where it stopped.
- **Alpine Linux:** there is no ready-made llama.cpp. Build it, or use Ollama’s container.

### bubblewrap

Developments run in a closed-off copy of your project. On Linux this needs the package `bubblewrap`, and the
system must allow it. This must print `ok`:

```bash
bwrap --unshare-all --ro-bind / / true && echo ok
```

**Ubuntu 24.04 and newer** forbid it at first (“setting up uid map: Permission denied”). Ubuntu has a rule that
allows it for this one program. Three commands switch it on:

```bash
sudo apt install apparmor-profiles apparmor-utils
```

```bash
sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict
```

```bash
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
```

**In a container** it usually can’t work. Use coord-dash without developments there.

**The Orchestrator page says that the service allows too little memory:** the service allows little by default. The setup writes a file with
more when you switch developments on; see [Orchestrator, set up](orchestrator.md#set-up).

### It doesn’t start with the computer

- **It stops when you log out (Linux):** allow it once, then it also starts without a login:

  ```bash
  sudo loginctl enable-linger "$USER"
  ```

- **“systemd is not running for your user”:** you came with `su` or `sudo -i`. Log in as that user directly (at the
  computer or over SSH) and run the setup again.
- **macOS:** it starts when you log in, not before. Switch on automatic login if the Mac has to work by itself, and keep it
  from sleeping (System Settings, Energy).
- **“tmux is not running”:** coord-dash never starts tmux by itself, so that restarting it can never take your agents
  with it. Start a first session; chats open next to it:

  ```bash
  tmux new -d -s main
  ```

### Phone and other devices

Use [Tailscale](https://tailscale.com) on both devices, then see “Reach it from your phone” in the
[README](../README.md#reach-it-from-your-phone-tailscale). **Never** open the port in your router and never use
`tailscale funnel`: whoever gets in can write to agents that can change your computer.

- **“forbidden”:** your Tailscale login isn’t on the list of allowed ones. Setup, “Address, port, time zone, who may
  open it”.
- **The page opens, but the terminals stay empty:** something between you and coord-dash holds back WebSocket
  connections. `tailscale serve` doesn’t; some company proxies do.

### Windows (WSL) and containers

- **WSL:** use WSL 2 and switch systemd on: put `[boot]` and below it `systemd=true` into `/etc/wsl.conf`, then run
  `wsl --shutdown` in Windows and open it again. Windows ends WSL when it isn’t used; keep a window open.
- **Containers:** there is no systemd, so start coord-dash and tmux yourself, see [By hand](#by-hand).

### Still stuck

Open an issue with the answer of `~/coord-dash/setup.sh --check`, your system, and what you did last. Leave out
passwords, keys and names you don’t want to be public. Security problems: please report them privately, as a
[security advisory](https://github.com/SiChro/coord-dash/security/advisories/new).
