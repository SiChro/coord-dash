// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// A pretend Claude Code for the typing tests: input box, "working", permission dialog in which
// Enter or 1 means Yes and 3 means No. Writes everything it receives to a log.
//   node input-agent.cjs <claude home> <session id> <std|wrap|deaf|again|fakebox> <log file>
// deaf: a dialog that ignores number keys; again: after an answer the same dialog comes once more.
// fakebox: a command with something in it that looks like Claude Code's input box.
// A message containing "dialog" leads to a permission dialog after a second of work; "slow" to
// three seconds of work.
const fs = require('node:fs');
const path = require('node:path');
const [home, sid, scenario, log] = process.argv.slice(2);
const L = (...a) => fs.appendFileSync(log, `${a.join(' ')}\n`);
fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
const statusFile = path.join(home, 'sessions', `${process.pid}.json`);
fs.writeFileSync(statusFile, JSON.stringify({ pid: process.pid, sessionId: sid, cwd: process.cwd(), version: '2.1.40', status: 'idle' }));
let mode = 'prompt';
let buf = '';
let paste = false;
let again = false;
const MODES = ['? for shortcuts', '⏵⏵ accept edits on (shift+tab to cycle)', '⏸ plan mode on (shift+tab to cycle)'];
let m = 0;
function draw() {
  let s = '\x1b[H\x1b[2J';
  if (mode === 'dialog') {
    s += `${'─'.repeat(process.stdout.columns)}\r\n`;
    s += scenario === 'wrap' ? ' Edit file\r\n Do you want to make this edit to\r\n monitor-configuration-loader.test.js?\r\n' : scenario === 'fakebox' ? ' Bash command\r\n cat <<EOF\r\n ──────\r\n >\r\n ──────\r\n EOF\r\n Do you want to proceed?\r\n' : ' Bash command\r\n   rm -rf /srv/data\r\n Do you want to proceed?\r\n';
    s += ' ❯ 1. Yes\r\n   2. Yes, allow all\r\n   3. No, and tell Claude what to do differently (esc)';
  } else if (buf.startsWith('1. ')) { // a draft that looks like choices, below a question
    s += `● Do you want to commit this?\r\n\r\n${'─'.repeat(process.stdout.columns)}\r\n> ${buf.replace(/\n/g, '\r\n  ')}\r\n${'─'.repeat(process.stdout.columns)}\r\n  ? for shortcuts`;
  } else {
    s += `${mode === 'working' ? '✻ Thinking… (esc to interrupt)' : '● ready'}\r\n────────\r\n> ${buf.replace(/\n/g, '\r\n  ')}\r\n────────\r\n  ${MODES[m]}`;
  }
  process.stdout.write(s);
}
function submit() {
  L('SUBMIT', JSON.stringify(buf));
  const t = buf;
  buf = '';
  if (mode !== 'working') {
    mode = 'working';
    setTimeout(() => { mode = /dialog/.test(t) ? 'dialog' : 'prompt'; if (mode === 'dialog') L('DIALOG'); draw(); }, /slow/.test(t) ? 3000 : 1000);
  }
}
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\x1b[?2004h');
process.stdin.on('data', (d) => {
  while (d) {
    if (d.startsWith('\x1b[200~')) { paste = true; d = d.slice(6); continue; }
    if (d.startsWith('\x1b[201~')) { paste = false; d = d.slice(6); continue; }
    if (d.startsWith('\x1b[Z')) { d = d.slice(3); if (mode !== 'dialog') m = (m + 1) % MODES.length; continue; }
    const c = [...d][0];
    d = d.slice(c.length);
    if (mode === 'dialog') {
      if (!paste && (c === '\r' || (c === '1' && scenario !== 'deaf'))) {
        L('APPROVED');
        mode = 'prompt';
        if (scenario === 'again' && !again) { again = true; setTimeout(() => { mode = 'dialog'; L('DIALOG'); draw(); }, 2500); }
      } else if (c === '3' && scenario !== 'deaf') { L('REFUSED'); mode = 'prompt'; }
    } else if (c === '\r' && !paste) submit();
    else if (c === '\x03') { fs.rmSync(statusFile, { force: true }); process.exit(0); }
    else if (c === '\x1a') { process.stdin.setRawMode(false); process.kill(process.pid, 'SIGSTOP'); }
    else buf += c === '\r' ? '\n' : c;
  }
  draw();
});
process.on('SIGCONT', () => { process.stdin.setRawMode(true); draw(); });
if (scenario === 'wrap') mode = 'dialog';
draw();
L('START');
