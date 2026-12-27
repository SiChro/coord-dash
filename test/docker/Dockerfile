# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Simon Chromec
# Test image: Debian + Node 22 + tmux + Playwright's Chromium. Used by test/docker-test.sh, so
# every test (including the ones that need a real tmux) runs on Linux, away from your own tmux.
FROM node:22-bookworm
RUN apt-get update -qq && apt-get install -y -qq tmux socat >/dev/null && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/pw
RUN npm init -y >/dev/null && npm i --no-audit --no-fund playwright-core@1 >/dev/null \
 && npx playwright-core install --with-deps chromium >/dev/null
ENV PW_CORE=/opt/pw/node_modules/playwright-core/index.mjs BROWSER_CONFIG=none LANG=C.UTF-8
WORKDIR /app
