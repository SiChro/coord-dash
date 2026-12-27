#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Simon Chromec
# Run every test on Linux in Docker (Node 22, tmux, Playwright's Chromium), including the ones
# that need a real tmux. Each container has its own tmux; yours is never touched.
#   test/docker-test.sh            unit tests + browser tests
#   test/docker-test.sh unit       unit tests only
# The parts don't depend on each other and run at the same time, each in its own container:
# the unit tests, the browser tests of the Live page's layout, the other browser tests in four
# groups (a test that matches no group runs with "pages"), the Orchestrator and the Chat page.
set -uo pipefail
cd "$(dirname "$0")/.."
docker build -q -t coord-dash-test test/docker >/dev/null || exit 1
LAYOUT='^(desktop 1280|phone 375|wide 2560|stacked 900|a scroll without|same session in two)'
CONTROLS='^(Needs you:|Chat with|a photo:|Send when idle|Send:|Health|Settings|Confirmations|Read-only|"Wrong|Ctrl menu)'
MOVING='^(eight panels|phone (upright|sideways|with)|Live|a message not sent|after logging|Overview refreshes)'
MORE='^(a link to an agent|long session|lost connection|Back goes|Changes: (an opened|a diff opened)|small things)'
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
run() { # name, command…
  local name=$1; shift
  docker run --rm -v "$PWD":/app:ro ${SHOT_DIR:+-e SHOT_DIR=/shots -v "$SHOT_DIR":/shots} coord-dash-test "$@" >"$out/$name" 2>&1
}
browser() { local name=$1; shift; run "$name" node --test --test-concurrency=1 "$@" test/browser.test.mjs; }
names=(unit) pids=()
run unit npm test & pids+=($!)
if [ "${1:-all}" = all ]; then
  names+=(layout controls moving more pages orchestrator chat accounts)
  browser layout "--test-name-pattern=$LAYOUT" & pids+=($!)
  browser controls "--test-name-pattern=$CONTROLS" & pids+=($!)
  browser moving "--test-name-pattern=$MOVING" & pids+=($!)
  browser more "--test-name-pattern=$MORE" & pids+=($!)
  browser pages "--test-skip-pattern=$LAYOUT" "--test-skip-pattern=$CONTROLS" "--test-skip-pattern=$MOVING" "--test-skip-pattern=$MORE" & pids+=($!)
  run orchestrator node --test test/orchestrator-browser.test.mjs & pids+=($!)
  run chat node --test test/chat-browser.test.mjs & pids+=($!)
  run accounts node --test test/accounts-browser.test.mjs & pids+=($!)
fi
rc=0
for i in "${!pids[@]}"; do
  wait "${pids[$i]}" || rc=1
  echo "== ${names[$i]}"
  cat "$out/${names[$i]}"
done
exit $rc
