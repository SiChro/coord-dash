// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Settings page: the accounts of other people and what each may do (main account only), and the own
// password (everybody else). What is allowed is decided and checked on the server (src/gate.js).
'use strict';
CoordDash.accountsPage = ({ el, api, box }) => {
  const RIGHTS = [
    ['see', 'See agents', 'Their status, their screens and the conversation with them.'],
    ['write', 'Type into agents', 'Messages, keys and answers. Whoever may do this can do on this machine whatever the agent can do.'],
    ['history', 'Read what agents did', 'History, logs and questions about past days, for the agents ticked below.'],
    ['files', 'Files and changes', 'Read and download the files in the project folders of the agents ticked below.'],
    ['start', 'Start new chats with Claude or Codex', 'Uses your subscriptions, and the agent works on this machine with your permissions.'],
    ['develop', 'Developments', 'Start, steer and accept all developments, in every project that is set up for them.'],
    ['settings', 'Settings of coord-dash', 'Settings that are the same for everybody: local models, read-only mode, developments, storage and so on. Names of all agents can be seen there. Accounts, notifications, project folders and the setup assistant stay with you.'],
  ];
  const must = async (path, body) => { const r = await api(path, body); if (!r.ok) throw new Error(r.error || `Error ${r.status}`); return r; };
  const press = (textContent, run, className = '') => {
    const b = el('button', { type: 'button', textContent, className });
    b.addEventListener('click', async () => { b.disabled = true; try { await run(); } catch (e) { note(e.message, true); } finally { b.disabled = false; } });
    return b;
  };
  const status = el('p');
  status.setAttribute('role', 'status');
  const note = (text, bad = false) => { status.textContent = text; status.className = bad ? 'err' : 'help'; };
  let data = null;
  const same = (r, p) => Object.keys(p).every((k) => JSON.stringify(r[k]) === JSON.stringify(p[k]));
  const presetOf = (r) => Object.keys(data.presets).find((k) => same(r, data.presets[k])) || 'own';
  const some = (l, all, one, many) => (l === 'all' ? all : l.length === 1 ? `1 ${one}` : `${l.length} ${many}`);
  function summary(r) {
    const p = presetOf(r);
    if (p === 'full') return 'Full access';
    const parts = [r.chat ? `chat with ${some(r.models, 'all local models', 'local model', 'local models')}` : null,
      r.see || r.history || r.files ? `${some(r.agents, 'all agents', 'agent', 'agents')}: ${[r.see && 'see', r.write && 'type', r.history && 'history', r.files && 'files'].filter(Boolean).join(', ')}` : null,
      r.start ? `new chats with ${r.programs.map((x) => ({ claude: 'Claude', codex: 'Codex' })[x]).join(' and ')}` : null,
      ...RIGHTS.slice(5).map(([k, t]) => (r[k] ? t.toLowerCase() : null))].filter(Boolean);
    return p === 'chat' ? 'Chat only, with all local models' : parts.length ? parts.join(' · ').replace(/^./, (c) => c.toUpperCase()) : 'Nothing yet';
  }
  const day = (ms) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

  function dialog(title, parts, buttons) {
    const err = el('p', { className: 'err' });
    err.setAttribute('role', 'alert');
    const dlg = el('dialog', { className: 'wide acc' });
    dlg.setAttribute('aria-label', title);
    const close = () => { dlg.close(); dlg.remove(); };
    dlg.addEventListener('close', () => dlg.remove());
    const row = el('div', { className: 'row' }, ...buttons.map(([text, run, cls]) => {
      const b = el('button', { type: 'button', textContent: text, className: cls || '' });
      b.addEventListener('click', async () => { err.textContent = ''; b.disabled = true; try { if (!run || await run() !== false) close(); } catch (e) { err.textContent = e.message; } finally { b.disabled = false; } });
      return b;
    }));
    dlg.append(el('h2', { textContent: title }), ...parts, err, row);
    document.body.append(dlg);
    dlg.showModal();
    return dlg;
  }

  // The first password: shown once, here only.
  function hand(name, password) {
    const code = el('code', { className: 'firstpw', textContent: password });
    dialog(`Password for ${name}`, [
      el('p', { textContent: 'Give this person the name and this first password. It is shown only now and is good for 7 days. At the first login they choose a password of their own, which you don’t get to see.' }),
      el('dl', { className: 'facts' }, el('dt', { textContent: 'Address' }), el('dd', { textContent: location.origin }), el('dt', { textContent: 'Name' }), el('dd', { textContent: name }), el('dt', { textContent: 'First password' }), el('dd', {}, code)),
      data.tailscale ? el('p', { className: 'notice', textContent: 'coord-dash lets in only certain Tailscale users. Add this person’s Tailscale login to “allowedTailscaleLogins” in the config file, or they won’t get as far as the login.' })
        : el('p', { className: 'help', textContent: 'They also have to be able to reach this address, for example because you share this machine with them in Tailscale.' }),
    ], [['Copy', async () => { try { await navigator.clipboard.writeText(`${location.origin}\nName: ${name}\nFirst password: ${password}`); note('Copied.'); } catch { getSelection().selectAllChildren(code); } return false; }], ['Done', null, 'primary']]);
  }

  function edit(a) {
    const rights = structuredClone(a ? a.rights : data.presets.chat);
    let preset = presetOf(rights);
    const name = el('input', { type: 'text', value: a?.name || '', maxLength: 40, autocomplete: 'off' });
    const space = el('input', { type: 'number', min: 10, max: 100000, value: a?.maxMB ?? 500 });
    const body = el('div');
    const tick = (label, about, checked, change, disabled = false) => {
      const i = el('input', { type: 'checkbox', checked, disabled });
      i.setAttribute('aria-label', label);
      i.addEventListener('change', () => { change(i.checked); draw(label); });
      return el('label', { className: 'aright' }, i, el('span', {}, el('strong', { textContent: label }), about ? el('span', { className: 'help', textContent: about }) : null));
    };
    // all of them (new ones too), or some
    const choose = (title, key, list) => {
      const known = [...list, ...(rights[key] === 'all' ? [] : rights[key].filter((v) => !list.some(([x]) => x === v)).map((v) => [v, `${v} (not there now)`]))];
      return el('div', { className: 'asub' }, tick(`All ${title}, new ones too`, '', rights[key] === 'all', (on) => { rights[key] = on ? 'all' : list.map(([v]) => v); }),
        ...(rights[key] === 'all' ? [] : known.length ? known.map(([v, t]) => tick(t, '', rights[key].includes(v), (on) => { rights[key] = on ? [...rights[key], v] : rights[key].filter((x) => x !== v); })) : [el('p', { className: 'help', textContent: 'There are none at the moment.' })]));
    };
    function draw(focus) {
      const radio = (v, title, about) => {
        const i = el('input', { type: 'radio', name: 'acc-preset', value: v, checked: preset === v });
        i.addEventListener('change', () => { preset = v; if (data.presets[v]) Object.assign(rights, structuredClone(data.presets[v])); draw(); body.querySelector(`input[value="${v}"]`).focus(); });
        return el('label', {}, i, el('span', {}, el('strong', { textContent: title }), el('span', { className: 'help', textContent: about })));
      };
      const modes = el('div', { className: 'ticks tmodes' }, radio('chat', 'Chat only', 'Private chats with the models on this machine, with their own knowledge and prompts. Sees nothing of your agents, files or chats.'),
        radio('full', 'Full access', 'Everything except accounts, notifications, project folders, the setup assistant and other people’s private chats. Only for people you trust with this machine.'), radio('own', 'My own choice', 'Tick what this person may do.'));
      modes.setAttribute('role', 'radiogroup');
      body.replaceChildren(modes, ...(preset !== 'own' ? [] : [
        tick('Chat with local models', 'Private chats, knowledge, prompts and models of their own. Nothing leaves this machine.', rights.chat, (on) => { rights.chat = on; if (on && !rights.models.length) rights.models = 'all'; }),
        rights.chat ? choose('local models', 'models', data.models.map((m) => [m.id, m.label])) : null,
        ...RIGHTS.flatMap(([k, t, about]) => [tick(t, about, rights[k], (on) => { rights[k] = on; if (k === 'write' && on) rights.see = true; if (k === 'see' && !on) rights.write = false; if (k === 'start' && on && !rights.programs.length) rights.programs = ['claude', 'codex']; }),
          k === 'files' && (rights.see || rights.history || rights.files) ? el('div', {}, el('p', { className: 'help asub', textContent: 'For these agents:' }), choose('agents', 'agents', data.agents.map((n) => [n, n]))) : null,
          k === 'start' && rights.start ? el('div', { className: 'asub' }, ...[['claude', 'Claude Code'], ['codex', 'Codex']].map(([v, l]) => tick(l, '', rights.programs.includes(v), (on) => { rights.programs = ['claude', 'codex'].filter((x) => (x === v ? on : rights.programs.includes(x))); })),
            el('p', { className: 'help', textContent: 'In the folders of the agents above and in environments they create. They always see the chats they started.' })) : null]),
      ].filter(Boolean)),
      preset === 'chat' ? '' : el('p', { className: 'notice', textContent: rights.write || rights.start || rights.develop ? 'An agent can read and change on this machine whatever your user can. This person could reach everything through it, also what is not ticked here. Whether others may use your Claude and ChatGPT subscriptions depends on the terms of Anthropic and OpenAI.' : 'What agents have read or written can be seen on their screens and in their history.' }));
      if (focus) [...body.querySelectorAll('input[aria-label]')].find((i) => i.getAttribute('aria-label') === focus)?.focus();
    }
    draw();
    const field = (label, input, help) => { input.setAttribute('aria-label', label); return el('div', { className: 'dfield' }, el('strong', { textContent: label }), input, help ? el('p', { className: 'help', textContent: help }) : null); };
    dialog(a ? a.name : 'New account', [field('Name', name, 'Used to log in.'), el('div', { className: 'dfield' }, el('strong', { textContent: 'What may this person do?' }), body), field('Storage in MB', space, 'For their private chats and the documents in their knowledge bases.')],
      [[a ? 'Save' : 'Create account', async () => {
        const send = { name: name.value.trim(), rights, maxMB: Number(space.value) };
        if (a) { await must('/api/accounts/save', { id: a.id, ...send }); note(`Saved. It applies to ${send.name} at once.`); await load(); return true; }
        const r = await must('/api/accounts/create', send);
        await load();
        setTimeout(() => hand(send.name, r.password));
        return true;
      }, 'primary'], ['Cancel', null]]);
    if (!a) name.focus();
  }

  function remove(a) {
    const inp = el('input', { type: 'text', autocomplete: 'off' });
    inp.setAttribute('aria-label', 'Name of the account');
    dialog(`Delete ${a.name}?`, [el('p', { textContent: `The account goes for good, with its private chats, knowledge, prompts and settings (${a.usedMB} MB). This can’t be undone. To only keep this person out, block the account instead. Chats with Claude or Codex they started stay with you.` }),
      el('div', { className: 'dfield' }, el('strong', { textContent: `Write “${a.name}” to confirm` }), inp)],
    [['Delete for good', async () => { await must('/api/accounts/delete', { id: a.id, name: inp.value.trim() }); note(`${a.name} was deleted.`); await load(); }, 'danger'], ['Cancel', null]]);
  }

  function draw() {
    box.replaceChildren(
      el('h2', { className: 'same', textContent: 'Accounts' }),
      el('p', { className: 'help', textContent: 'You are the main account: only you see this page. Everybody else has a name and password of their own, their own private chats, knowledge and look, and may do only what you allow. Nobody can sign up by themselves.' }),
      el('div', { className: 'row' }, press('New account…', async () => edit(null), 'primary')), status,
      ...(data.accounts.length ? data.accounts.map((a) => el('div', { className: `lrow litem acc${a.blocked ? ' off' : ''}` },
        el('div', { className: 'lname' }, el('strong', { textContent: a.name }), ' ', a.blocked ? el('span', { className: 'chip', textContent: 'Blocked' }) : a.change ? el('span', { className: 'chip', textContent: a.expired ? 'First password expired' : 'Has not logged in yet' }) : null,
          el('p', { textContent: summary(a.rights) }),
          el('p', { className: 'help', textContent: [`${a.usedMB} of ${a.maxMB} MB used`, a.seen ? `last login ${day(a.seen)}` : `created ${day(a.created)}`, a.logins ? `logged in on ${a.logins} browser${a.logins === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ') })),
        press('Change…', async () => edit(a)),
        press('New password…', async () => {
          if (!confirm(`Give ${a.name} a new first password? The old one stops working and ${a.name} is logged out everywhere.`)) return;
          const { password } = await must('/api/accounts/password', { id: a.id });
          await load();
          hand(a.name, password);
        }),
        press(a.blocked ? 'Unblock' : 'Block', async () => {
          if (!a.blocked && !confirm(`Block ${a.name}? They are logged out at once and can’t log in until you unblock them. Nothing is deleted.`)) return;
          await must('/api/accounts/save', { id: a.id, blocked: !a.blocked });
          await load();
          note(a.blocked ? `${a.name} can log in again.` : `${a.name} is blocked.`);
        }),
        press('Delete…', async () => remove(a), 'danger'))) : [el('p', { className: 'muted', textContent: 'No other accounts yet.' })]));
  }
  async function load() { data = await must('/api/accounts'); draw(); }
  return { load };
};

// The own password, for everybody but the main account. done(): what happens afterwards
CoordDash.passwordForm = ({ el, api, min, done }) => {
  const field = (label, autocomplete) => { const i = el('input', { type: 'password', autocomplete, required: true }); return [i, el('label', { className: 'dfield' }, el('strong', { textContent: label }), i)]; };
  const [old, a] = field('Current password', 'current-password');
  const [next, b] = field(`New password, at least ${min} characters`, 'new-password');
  const [again, c] = field('New password once more', 'new-password');
  const said = el('p');
  said.setAttribute('role', 'status');
  const form = el('form', { className: 'pwform' }, a, b, c, el('div', { className: 'row' }, el('button', { type: 'submit', textContent: 'Change password' })), said);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    said.className = 'err';
    if (next.value !== again.value) { said.textContent = 'The two new passwords are not the same.'; return; }
    try {
      const r = await api('/api/me/password', { old: old.value, password: next.value });
      if (!r.ok) { said.textContent = r.error; return; }
      form.reset();
      said.className = 'help';
      said.textContent = 'Changed. Your other browsers have to log in again.';
      done?.();
    } catch (x) { said.textContent = x.message; }
  });
  return form;
};
