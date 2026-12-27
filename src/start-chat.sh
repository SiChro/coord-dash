# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Simon Chromec
# Runs in the tmux session of a chat started from the Chat page (src/sessions.js):
#   bash -l start-chat.sh <file>
# The file holds the program and its arguments, each ending in a NUL byte, so nothing in a message is
# ever read as a command. When the program ends, a normal shell stays: the session is not lost.
# If <file>.end exists by then ("End chat"), the session ends too.
file=$1
cmd=()
while IFS= read -r -d '' arg; do cmd+=("$arg"); done < "$file"
rm -f -- "$file"
[ "${#cmd[@]}" -gt 0 ] || exit 1
set -m # the program gets the terminal for itself, as if it had been typed
"${cmd[@]}"
if [ -e "$file.end" ]; then rm -f -- "$file.end"; exit 0; fi
printf '\nThe program has quit; this terminal stays open (type exit to close it).\n"Continue" on the Chat page goes on with the conversation.\n'
exec bash -l
