// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Claude Code and Codex for the setup: are they here, are they signed in, and the official commands to
// install them and to sign in. The sign-in happens in the programs themselves: coord-dash never sees it.
export const PROGRAMS = {
  claude: {
    title: 'Claude Code', maker: 'Claude', needs: 'a paid Claude plan (or an Anthropic Console account)',
    install: 'curl -fsSL https://claude.ai/install.sh | bash', login: () => ['auth', 'login'], help: 'https://code.claude.com/docs/en/setup',
  },
  codex: {
    title: 'Codex', maker: 'ChatGPT', needs: 'a ChatGPT plan (or an OpenAI account)',
    install: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', login: (remote) => (remote ? ['login', '--device-auth'] : ['login']), help: 'https://developers.openai.com/codex/cli',
  },
};

// → { id, title, file, version, signedIn (null: it didn't say) }
export async function look(sys, id) {
  const { title } = PROGRAMS[id];
  const file = sys.find(id);
  if (!file) return { id, title, file: null, version: null, signedIn: false };
  const v = await sys.run(file, ['--version']);
  const version = /\d+\.\d+\.\d+/.exec(v.out)?.[0] || null;
  let signedIn = null;
  if (id === 'claude') {
    const s = await sys.run(file, ['auth', 'status']);
    try { signedIn = JSON.parse(s.out).loggedIn === true; } catch { /* an older version doesn't say */ }
  } else {
    const s = await sys.run(file, ['login', 'status']);
    if (s.code === 0) signedIn = true;
    else if (/not logged in/i.test(`${s.out}${s.err}`)) signedIn = false;
  }
  return { id, title, file, version, signedIn };
}
