#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Simon Chromec
# Installs coord-dash into ~/coord-dash and starts its setup:
#   curl -fsSL https://raw.githubusercontent.com/SiChro/coord-dash/main/install.sh | sh
# It asks before it installs anything. If Node.js is missing or too old, it can put one into
# ~/.local/share/coord-dash (from nodejs.org, checked, without root).
# COORD_DASH_DIR=/another/folder chooses the place.
set -eu

DIR="${COORD_DASH_DIR:-$HOME/coord-dash}"
REPO="${COORD_DASH_REPO:-https://github.com/SiChro/coord-dash.git}"
NODE_LINE=v24
OWN="$HOME/.local/share/coord-dash"

say() { printf '%s\n' "$*"; }
stop() { printf '\n%s\n' "$*" >&2; exit 1; }
# the script itself comes in on standard input, so questions go to the terminal
yes() {
  printf '%s (Y/n) ' "$1" >/dev/tty
  read -r answer </dev/tty || return 1
  case "$answer" in '' | [YyJj]*) return 0 ;; *) return 1 ;; esac
}
have() { command -v "$1" >/dev/null 2>&1; }
good_node() { "$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)' >/dev/null 2>&1; }

# Installs packages with the system's own package manager, after asking
packages() {
  if [ "$(id -u)" = 0 ]; then sudo=''; else sudo='sudo '; fi
  if [ -n "$sudo" ] && [ "$(uname -s)" != Darwin ] && ! have sudo; then stop "Please ask whoever looks after this computer to install: $*"; fi
  if [ "$(uname -s)" = Darwin ]; then
    have brew || stop "Please install Homebrew first (https://brew.sh), then run this again. Missing: $*"
    cmd="brew install $*"
  elif have apt-get; then cmd="${sudo}apt-get install -y $*"
  elif have dnf; then cmd="${sudo}dnf install -y $*"
  elif have pacman; then cmd="${sudo}pacman -S --noconfirm --needed $*"
  elif have zypper; then cmd="${sudo}zypper install -y $*"
  elif have apk; then cmd="${sudo}apk add $*"
  else stop "Please install these first: $*"
  fi
  say "Needed first: $*"
  say ''
  say "    $cmd"
  say ''
  yes 'Run it now?' || stop "Stopped. Run it yourself, then start this again."
  case "$cmd" in *'apt-get install'*) sh -c "${sudo}apt-get update -qq" </dev/tty || true ;; esac
  sh -c "$cmd" </dev/tty || stop 'That did not work. See the messages above.'
}

install_node() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) kind=linux-x64 ;; Linux-aarch64 | Linux-arm64) kind=linux-arm64 ;;
    Darwin-arm64) kind=darwin-arm64 ;; Darwin-x86_64) kind=darwin-x64 ;;
    *) stop "Please install Node.js 22.13 or newer (https://nodejs.org), then run this again." ;;
  esac
  # Node's own programs need glibc; Alpine has another one
  if [ "$kind" != "${kind#linux}" ] && have ldd && ldd --version 2>&1 | grep -qi musl; then packages nodejs npm; node=$(command -v node); return; fi
  base="https://nodejs.org/dist/latest-$NODE_LINE.x"
  sums=$(curl -fsSL "$base/SHASUMS256.txt") || stop 'nodejs.org can’t be reached. Is this computer online?'
  line=$(printf '%s\n' "$sums" | grep -E "  node-v[0-9.]+-$kind\.tar\.gz\$") || stop 'No Node.js was found for this computer.'
  sum=${line%% *}
  name=${line##* }
  yes "Node.js 22.13 or newer is missing. Put ${name%.tar.gz} from nodejs.org into $OWN (about 50 MB)?" || stop 'Stopped. Install Node.js yourself (https://nodejs.org), then run this again.'
  mkdir -p "$OWN"
  tmp=$(mktemp -d "$OWN/new-XXXXXX")
  trap 'rm -rf "${tmp:?}"' EXIT
  curl -fL --progress-bar "$base/$name" -o "$tmp/node.tar.gz" || stop 'The download failed.'
  if have sha256sum; then got=$(sha256sum "$tmp/node.tar.gz"); else got=$(shasum -a 256 "$tmp/node.tar.gz"); fi
  [ "${got%% *}" = "$sum" ] || stop 'The download is damaged (wrong checksum). Nothing was installed.'
  tar -xzf "$tmp/node.tar.gz" -C "$tmp"
  [ -d "$OWN/${name%.tar.gz}" ] || mv "$tmp/${name%.tar.gz}" "$OWN/"
  ln -sfn "$OWN/${name%.tar.gz}" "$OWN/node"
  rm -rf "${tmp:?}"
  trap - EXIT
  node="$OWN/node/bin/node"
}

main() {
  case "$(uname -s)" in Linux | Darwin) ;; *) stop 'coord-dash runs on Linux and macOS. On Windows, use it inside WSL.' ;; esac
  ( : </dev/tty ) 2>/dev/null || stop 'This needs a terminal, because it asks questions.'
  say 'coord-dash: installation'
  say ''
  missing=''
  for p in git curl tmux; do have "$p" || missing="$missing $p"; done
  # shellcheck disable=SC2086
  [ -z "$missing" ] || packages $missing

  node=''
  for n in "$(command -v node || true)" "$OWN/node/bin/node"; do
    if [ -n "$n" ] && good_node "$n"; then node=$n; break; fi
  done
  [ -n "$node" ] || install_node
  good_node "$node" || stop "Node.js does not run here: $node"

  if [ -e "$DIR/server.js" ] && [ -d "$DIR/.git" ]; then
    say "coord-dash is in $DIR already. Getting the newest version."
    git -C "$DIR" pull --ff-only || say 'It could not be updated (see above), so the version that is there is used.'
  elif [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
    stop "$DIR exists and is not empty. Choose another folder: COORD_DASH_DIR=/another/folder"
  else
    git clone --quiet "$REPO" "$DIR"
    say "coord-dash is in $DIR"
  fi
  cd "$DIR"
  PATH="$(dirname "$node"):$PATH"
  export PATH
  exec "$node" setup.js </dev/tty
}
main "$@"
