// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The setup assistant's conversation on the Chat page (src/helper.js does the work).
'use strict';
CoordDash.helperView = ({ el, call, ask, bubble, note, btn, draw, top, composer, modelBtn, say, now, toEnd, withDays, title, load, pick }) => {
  const EXAMPLES = ['Make the text larger and use the light look', 'Which of my local models is best for programming, and how fast is it?', 'Find a good model for programming that fits this machine, with a context of at least 50,000 tokens, and tune it', 'Tell me on my phone only when an agent needs me'];
  let data = null;
  let timer = null;
  const running = () => data?.entries.some((x) => x.state === 'running');
  function step(x) {
    const key = x.id;
    if (!x.lines?.length && ['done', 'running'].includes(x.state) && !x.progress) return el('p', { className: 'hs-look', data: { key } }, `${x.state === 'running' ? '…' : '✓'} ${x.title}`);
    if (!x.lines?.length) return el('p', { className: 'hs-look bad', data: { key } }, `✕ ${x.title}${x.note ? `: ${x.note}` : ''}`);
    const word = { done: '✓ ', failed: '✕ ', no: '', undone: '', ask: '', running: '' }[x.state];
    const acts = x.state === 'ask' ? [btn('yes', 'Yes, do it', 'primary', { data: { do: 'yes', id: x.id } }), btn('no', 'No', '', { data: { do: 'no', id: x.id } })]
      : x.state === 'running' && x.progress ? [btn('stop-step', 'Stop', '', { data: { do: 'stop-step', id: x.id } })]
        : [x.link ? el('a', { href: x.link, textContent: 'Open' }) : null, x.canUndo ? btn('undo', 'Undo', '', { data: { do: 'undo', id: x.id } }) : null].filter(Boolean);
    const bar = x.state === 'running' && x.progress ? [el('progress', { max: 1, value: x.progress.part }), el('p', { className: 'muted small', textContent: x.progress.text })] : [];
    return el('section', { className: `hs ${x.state}`, data: { key } }, el('h3', { textContent: `${word}${x.title}` }),
      el('dl', {}, ...x.lines.flatMap(([a, b]) => [el('dt', { textContent: a }), el('dd', { textContent: b })])), ...(x.full || []).map(([a, b]) => el('details', {}, el('summary', { textContent: `${a}: all of it` }), el('pre', { textContent: b }))), ...bar,
      x.state === 'no' ? el('p', { className: 'muted small', textContent: x.note || 'Not done.' }) : x.state === 'undone' ? el('p', { className: 'muted small', textContent: 'Taken back.' })
        : x.note ? el('p', { className: x.state === 'failed' ? 'err' : 'small', textContent: x.note }) : null,
      acts.length ? el('div', { className: 'hs-acts' }, ...acts) : null);
  }
  const agreed = new Map(); // step → when you said yes: the second half of a double click is not for what stands there next
  const act = async (what, body = {}) => { data = await call(`/api/helper/${what}`, body); };
  const choose = async (v) => { await call('/api/settings', { changes: { 'helper.model': v } }); await self.load(); if (now() === self) self.draw(); };
  const self = {
    async load() {
      await load();
      data = await call('/api/helper');
      clearTimeout(timer);
      if (data.thinking || running()) timer = setTimeout(() => { if (now() === self && !document.hidden) self.load().then(() => { if (now() === self) self.draw(); }, () => {}); }, 1000);
    },
    busy: () => !!data?.thinking,
    draw() {
      if (now() !== self) return;
      top({ title: 'Setup assistant', sub: 'Changes settings, finds and tunes local models', acts: data?.entries.length ? [btn('clear', 'Start again')] : [] });
      if (!data) return;
      const has = !!data.model;
      const extra = [];
      if (!data.entries.length) {
        extra.push(el('div', { className: 'ch-hello', data: { key: 'hello' } }, el('h2', { textContent: 'What should be different?' }),
          el('p', { className: 'muted', textContent: has ? 'It can look up and change settings, and find, download and tune models for this machine. Anything important waits for your click.' : 'Choose first which AI does this. It sees your settings (never passwords or keys); with a local model they stay on this machine.' }),
          has ? el('div', { className: 'hs-try' }, ...EXAMPLES.map((t) => el('button', { type: 'button', textContent: t, data: { do: 'try', text: t } }))) : btn('pick-model', 'Choose an AI', 'primary')));
      }
      if (data.thinking) extra.push(el('p', { className: 'ch-busy', data: { key: 'busy' } }, el('span', { className: 'spin' }), data.stopping ? 'Stops…' : 'Thinking…'));
      const rows = data.entries.filter((x) => x.kind !== 'ai' || x.text).map((x) => ({ t: x.time, node: x.kind === 'step' ? step(x) : x.kind === 'note' ? (x.bad ? el('p', { className: 'notice bad', data: { key: x.id }, textContent: x.text }) : note(x.id, x.text)) : bubble(x.id, x.kind === 'you' ? 'user' : 'local', x.text, { name: x.name || '', t: x.time, plainText: true }) }));
      draw(withDays(rows), extra);
      composer({ hint: 'What should be different?', off: has ? '' : 'Choose an AI first', stop: data.thinking, pick: [has ? modelBtn(data.model, null) : btn('pick-model', 'Choose an AI ▾', 'ch-model')] });
    },
    async send(text) { toEnd(); await act('send', { text }); self.load().then(self.draw, () => {}); self.draw(); },
    async act(w, b) {
      const id = b?.dataset.id;
      if (['undo', 'stop-step'].includes(w) && Date.now() - (agreed.get(id) || 0) < 1000) return;
      if (w === 'yes') agreed.set(id, Date.now());
      if (w === 'pick-model') { pick(b, data?.model || '', (v) => choose(v).catch((e) => { if (now() === self) say(e.message, true); })); return; }
      if (w === 'try') { await self.send(b.dataset.text); return; }
      if (w === 'clear') { if (!await ask({ title: 'Start again?', text: 'The conversation with the setup assistant is deleted. What it changed stays.', ok: 'Start again' })) return; await act('clear'); }
      else if (w === 'yes' || w === 'no') { toEnd(); await act('answer', { id, yes: w === 'yes' }); }
      else if (w === 'undo') await act('undo', { id });
      else if (w === 'stop-step') await act('stop', { id });
      else if (w === 'stop') await act('stop');
      else return;
      await self.load();
      self.draw();
    },
  };
  return self;
};
