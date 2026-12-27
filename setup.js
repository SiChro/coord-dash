#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The setup of coord-dash. It asks; nothing is installed without your OK.
//   node setup.js            set up, or change something later
//   node setup.js --check    look at everything and say what is missing (changes nothing)
//   node setup.js --rotate   log out every browser
const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(`coord-dash needs Node.js 22.13 or newer; this is ${process.versions.node}. See docs/install.md.`);
  process.exit(1);
}
const { default: crypto } = await import('node:crypto');
const { default: path } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const { shown, Sys } = await import('./src/setup/system.js');
const { Services } = await import('./src/setup/service.js');
const { Stopped, Ui } = await import('./src/setup/ui.js');
const { readConfig, saveConfig, Setup } = await import('./src/setup/flow.js');

const args = process.argv.slice(2);
const sys = new Sys();
const dir = path.dirname(fileURLToPath(import.meta.url));
const services = new Services(sys, dir);
const here = path.join(dir, 'setup.sh');
const ui = new Ui({ again: here.startsWith(`${sys.home}/`) && !/[^\w./-]/.test(here) ? here.replace(sys.home, '~') : shown([here]) });

async function main() {
  if (args.some((a) => !['--check', '--rotate'].includes(a))) {
    ui.say('node setup.js            set up, or change something later\nnode setup.js --check    look at everything and say what is missing (changes nothing)\nnode setup.js --rotate   log out every browser');
    return args.some((a) => ['--help', '-h'].includes(a)) ? 0 : 1;
  }
  if (args.includes('--check')) {
    const { check } = await import('./src/setup/doctor.js');
    const list = await check({ sys, services });
    for (const x of list) {
      ui[x.ok ? 'good' : x.ok === null ? 'note' : 'bad'](x.what);
      if (!x.ok && x.fix) ui.info(`  ${x.fix}`);
    }
    const n = list.filter((x) => x.ok === false).length;
    ui.say(n ? `\n${n} thing${n === 1 ? '' : 's'} to repair. More help: docs/install.md` : '\nEverything needed is there.');
    return n ? 1 : 0;
  }
  if (args.includes('--rotate')) {
    const raw = readConfig(sys.config);
    if (!raw.passwordHash) { ui.say('coord-dash is not set up yet. Run: node setup.js'); return 1; }
    saveConfig(sys.config, { ...raw, cookieSecret: crypto.randomBytes(32).toString('base64url') });
    ui.say('Every browser is logged out once coord-dash has been restarted.');
    return 0;
  }
  if (sys.uid === 0) { ui.note('You are root. Better run this as the user your agents run as: everything belongs to that user.'); if (!await ui.yes('Go on anyway?', false)) return 1; }
  if (!process.stdin.isTTY) { ui.say('The setup asks questions, so it needs a terminal. Run it there: node setup.js'); return 1; }
  return new Setup({ ui, sys, services }).run();
}

main().then((code) => process.exit(code), (e) => {
  if (e instanceof Stopped) { ui.say('\nStopped. What is done is saved. Go on later with: node setup.js'); process.exit(130); }
  console.error(`\nThe setup could not go on: ${e.message}`);
  if (process.env.DEBUG) console.error(e);
  process.exit(1);
});
