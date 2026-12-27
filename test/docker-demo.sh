#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Simon Chromec
# Local demo: Debian + Node 22 + tmux container with three fake "coordinator" sessions.
# Dashboard: http://localhost:8099, without a password: test/demo-front.mjs logs in for you.
# The Orchestrator works with simulated agents (test/demo-orchestrator.mjs): no AI, no account.
# ntfy (notifications): http://localhost:8097, topic "demo"
# Stop: docker rm -f coord-dash-demo coord-dash-demo-ntfy && docker network rm coord-dash-demo
# Ask page with a real model: start llama.cpp's server on this computer and set ASK_LLAMA to its port, e.g.
#   ASK_LLAMA=8080 test/docker-demo.sh   (the container reaches it as its own 127.0.0.1:8099)
#   ASK_MODEL=llama.cpp:NAME             (optional: already chosen on the page)
# The agent log runs every 10 s here (60 s by default) and stays inside the container.
set -euo pipefail
cd "$(dirname "$0")/.."
docker rm -f coord-dash-demo coord-dash-demo-ntfy >/dev/null 2>&1 || true
docker network create coord-dash-demo >/dev/null 2>&1 || true
# a throwaway ntfy server for the notifications, reachable from the demo as http://coord-dash-demo-ntfy
docker run -d --name coord-dash-demo-ntfy --network coord-dash-demo -p 127.0.0.1:8097:80 binwiederhier/ntfy serve >/dev/null
docker run -d --name coord-dash-demo -e ASK_LLAMA="${ASK_LLAMA:-}" -e ASK_MODEL="${ASK_MODEL:-}" --network coord-dash-demo -p 127.0.0.1:8099:8080 -v "$PWD":/app:ro node:22-bookworm sleep infinity >/dev/null
docker exec coord-dash-demo bash -c 'apt-get update -qq >/dev/null && apt-get install -y -qq tmux socat >/dev/null 2>&1'
docker exec coord-dash-demo bash -c '
set -e
mkdir -p -m 700 /root/.config/coord-dash
node -e "
const c=require(\"crypto\"),s=c.randomBytes(16);
require(\"fs\").writeFileSync(\"/root/.config/coord-dash/config.json\",JSON.stringify({host:\"127.0.0.1\",port:7681,sessions:[\"demo-a\",\"demo-b\"],log:{intervalSec:10},status:{intervalSec:2},health:{intervalSec:10,sessions:[\"demo-a\",\"demo-b\",\"builder\",\"writer\",\"tester\"]},claudeHome:\"/root/demo-claude\",environments:{base:\"/srv/projects\"},ask:{llamaCpp:process.env.ASK_LLAMA?\"http://127.0.0.1:8099\":\"\",ollama:\"\",model:process.env.ASK_MODEL||\"\"},
passwordHash:\"scrypt\$\"+s.toString(\"base64\")+\"\$\"+c.scryptSync(\"test-password-123\",s,32).toString(\"base64\"),
cookieSecret:c.randomBytes(32).toString(\"base64url\")}),{mode:0o600});"
cat > /root/fake.sh <<"EOS"
#!/bin/bash
printf "\e[1;35m✻ Fake coordinator\e[0m — session %s\n" "$1"
trap "printf \"\n\e[33m[got Ctrl-C]\e[0m\n\"" INT
while true; do IFS= read -r -p $'"'"'\e[36m> \e[0m'"'"' l || continue; printf "\e[90m%s\e[0m received: \e[1m%s\e[0m\n" "$(date +%T)" "$l"; done
EOS
chmod +x /root/fake.sh
export LANG=C.UTF-8
tmux new -d -s demo-a -x 120 -y 32 "/root/fake.sh demo-a"
tmux new -d -s demo-b -x 100 -y 30 "/root/fake.sh demo-b"
tmux new -d -s third -x 90 -y 20 top
# a session that keeps printing, so the agent log (every 10 s in this demo) has something to save
tmux new -d -s chatty -x 100 -y 30 "i=0; while true; do i=\$((i+1)); printf \"\e[90m%s\e[0m step %d: checked %d files, all good\n\" \"\$(date +%T)\" \$i \$((i*7)); [ \$((i % 10)) = 0 ] && printf \"\e[1mAnswer %d:\e[0m the build is green, nothing is waiting on you.\n\" \$((i/10)); sleep 2; done"
# pretend programs for new chats (test/fixtures/fake-chat.cjs); "codex" is a copy of Node, so that it has the right name
mkdir -p /root/.local/bin /root/pretend
cp "$(command -v node)" /root/pretend/codex
printf "#!/bin/sh\nexport CLAUDE_CONFIG_DIR=/root/demo-claude\nexec node /app/test/fixtures/fake-chat.cjs claude \"\$@\"\n" > /root/.local/bin/claude
printf "#!/bin/sh\nexec /root/pretend/codex /app/test/fixtures/fake-chat.cjs codex \"\$@\"\n" > /root/.local/bin/codex
chmod +x /root/.local/bin/claude /root/.local/bin/codex
# three fake Claude Code agents (test/fixtures/fake-claude.cjs) with transcripts, for the overview
mkdir -p /srv/work/shop /srv/work/docs
# notifications on, to the demo ntfy (what the Settings page would save)
cat > /root/.config/coord-dash/settings.json <<"EOS"
{ "notify.enabled": true, "notify.server": "http://coord-dash-demo-ntfy", "notify.topic": "demo",
  "notify.link": "http://localhost:8099", "notify.delaySec": 5, "notify.details": true }
EOS
chmod 600 /root/.config/coord-dash/settings.json
node /app/test/docker-demo-agents.cjs /root/demo-claude
# builder reacts to an answer; a message with the word "dialog" makes it ask again
tmux new -d -s builder -x 110 -y 32 -c /srv/work/shop "node /app/test/fixtures/input-agent.cjs /root/demo-claude \$(cat /root/demo-claude/builder.id) std /root/builder.log; sleep 1000000"
sleep 1; tmux send-keys -t =builder: -l "clean up, then open the dialog"; tmux send-keys -t =builder: Enter
for a in writer tester; do
  d=/srv/work/shop; [ $a = writer ] && d=/srv/work/docs
  tmux new -d -s $a -x 110 -y 32 -c $d "bash -c \"node /app/test/fixtures/fake-claude.cjs /root/demo-claude \$(cat /root/demo-claude/$a.id) /root/demo-claude/$a.screen; sleep 1000000\""
done
[ -z "$ASK_LLAMA" ] || (nohup socat TCP-LISTEN:8099,bind=127.0.0.1,fork,reuseaddr TCP:host.docker.internal:$ASK_LLAMA >/dev/null 2>&1 &)
cd /app && (nohup node --import ./test/demo-orchestrator.mjs server.js >/root/server.log 2>&1 &)
# the server only binds loopback; this exposes it to the published container port, already logged in
(nohup node test/demo-front.mjs 8080 7681 test-password-123 >/root/front.log 2>&1 &)
sleep 2; cat /root/server.log'
echo "Open http://localhost:8099 (no password needed); notifications: http://localhost:8097/demo"
