// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Questions in the terminal, for setup.js. Each question opens its own reader and closes it again, so
// that a program started in between (a sign-in) has the keyboard to itself.
import readline from 'node:readline';

export class Stopped extends Error {}

export class Ui {
  // again: how to start the setup here, for every “node setup.js” in a text
  constructor({ input = process.stdin, output = process.stdout, env = process.env, again = 'node setup.js' } = {}) {
    Object.assign(this, { input, output, again, colour: !!output.isTTY && !env.NO_COLOR && env.TERM !== 'dumb', n: 0 });
  }

  paint(code, s) { return this.colour ? `\x1b[${code}m${s}\x1b[0m` : s; }
  say(s = '') { this.output.write(`${s.replaceAll('node setup.js', this.again)}\n`); }
  head(title) { this.say(`\n${this.paint('1;36', `${++this.n}. ${title}`)}`); }
  good(s) { this.say(`   ${this.paint('32', '✓')} ${s}`); }
  note(s) { this.say(`   ${this.paint('33', '!')} ${s}`); }
  bad(s) { this.say(`   ${this.paint('31', '✗')} ${s}`); }
  info(s) { for (const l of s.split('\n')) this.say(`   ${l}`); }
  command(s) { this.say(`\n       ${this.paint('1', s)}\n`); }
  progress(s) { if (this.output.isTTY) this.output.write(`\r\x1b[K   ${s}`); }
  progressEnd() { if (this.output.isTTY) this.output.write('\r\x1b[K'); }

  question(q, { hidden = false } = {}) {
    return new Promise((ok, no) => {
      const rl = readline.createInterface({ input: this.input, output: this.output, terminal: true, historySize: 0 });
      if (hidden) {
        // readline draws "question + typed text" again on every key: only the question is shown
        rl._writeToOutput = (s) => { if (s.startsWith(q)) this.output.write(q); else if (/[\r\n]/.test(s)) this.output.write('\n'); };
      }
      let answered = false;
      rl.on('SIGINT', () => rl.close());
      rl.on('close', () => { if (!answered) { this.say(''); no(new Stopped()); } });
      rl.question(q, (a) => { answered = true; rl.close(); ok(a); });
    });
  }

  async ask(q, def = '') { return (await this.question(`   ${q}${def ? ` [${def}]` : ''}: `)).trim() || def; }
  hidden(q) { return this.question(`   ${q}: `, { hidden: true }); }
  async yes(q, def = true) {
    for (;;) {
      const a = (await this.question(`   ${q} ${def ? '(Y/n)' : '(y/N)'} `)).trim().toLowerCase();
      if (!a) return def;
      if (/^(y|yes|j|ja)$/.test(a)) return true;
      if (/^(n|no|nein)$/.test(a)) return false;
      this.info('Please type y or n.');
    }
  }
  // options: [[value, text], …]; Enter takes the first, or `def`
  async choose(q, options, def = options[0][0]) {
    this.say('');
    options.forEach(([, t], i) => this.info(`${i + 1}) ${t}`));
    const d = options.findIndex(([v]) => v === def) + 1 || 1;
    for (;;) {
      const a = await this.ask(q, String(d));
      if (/^\d+$/.test(a) && options[a - 1]) return options[a - 1][0];
      this.info(`Please type a number from 1 to ${options.length}.`);
    }
  }
}
