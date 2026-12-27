#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Simon Chromec
# The setup, from any folder, also when Node.js was put there by install.sh and is not in your PATH:
#   ~/coord-dash/setup.sh            set up, or change something later
#   ~/coord-dash/setup.sh --check    look at everything and say what is missing
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
for node in "$(command -v node || true)" "$HOME/.local/share/coord-dash/node/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  [ -n "$node" ] && [ -x "$node" ] || continue
  "$node" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)' 2>/dev/null && exec "$node" "$dir/setup.js" "$@"
done
echo "Node.js 22.13 or newer was not found. See $dir/docs/install.md" >&2
exit 1
