// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Windows of the Chat page: the activity timer of an agent, the values of a private chat, and the
// words a ready-made prompt asks for.
'use strict';
(() => {
  // title, lines = [{ label, node, help }], buttons = [{ text, value, primary }], save(value) may throw
  function sheet(el, { title, text = '', lines, buttons, save }) {
    const err = el('p', { className: 'err' });
    err.setAttribute('role', 'alert');
    const dlg = el('dialog', { className: 'mid' });
    let n = 0;
    const f = el('form', { noValidate: true }, el('h2', { textContent: title }), text ? el('p', { className: 'help', textContent: text }) : null,
      ...lines.filter(Boolean).map((x) => { if (!x.label) return x.node; x.node.id ||= `sheet-${++n}`; return el('div', { className: 'dfield' }, el('label', { htmlFor: x.node.id, textContent: x.label }), x.node, x.help ? el('p', { className: 'help', textContent: x.help }) : null); }),
      err, el('div', { className: 'row' }, ...buttons.map((b) => el('button', { type: 'submit', value: b.value, className: b.primary ? 'primary' : '', textContent: b.text })), (() => { const b = el('button', { type: 'button', textContent: 'Back' }); b.addEventListener('click', () => dlg.close()); return b; })()));
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      try { await save(e.submitter?.value ?? buttons[0].value); dlg.close(); } catch (x) { err.textContent = x.message; }
    });
    dlg.addEventListener('close', () => dlg.remove());
    dlg.append(f);
    document.body.append(dlg);
    dlg.showModal();
    return dlg;
  }
  const num = (el, value, min, max, step = 1, placeholder = '') => el('input', { type: 'number', value: value ?? '', min, max, step, placeholder });

  // now: as GET /api/nudge gives it; save(changes)
  const STATE = { off: 'Off', waiting: 'On', done: 'Finished: the agent answered that everything is done.', limit: 'Stopped: it has been woken as often as you allowed. Write to the agent, or switch it on again.', failed: 'Stopped' };
  CoordDash.timerSheet = (el, { now, name, save }) => {
    const minutes = num(el, now.minutes, 1, 1440);
    const max = num(el, now.max, 0, 500);
    const text = el('textarea', { rows: 4, maxLength: 4000, value: now.text });
    const from = el('input', { type: 'time', value: now.from || '' });
    const to = el('input', { type: 'time', value: now.to || '' });
    const stop = el('input', { type: 'checkbox', checked: now.stopWhenDone });
    sheet(el, {
      title: 'Activity timer',
      text: `Writes to ${name} when it has been idle for a while, so that it goes on by itself. It never answers a question or a permission for you.`,
      lines: [
        now.on || now.state === 'failed' ? { node: el('p', { className: `notice${now.state === 'failed' ? ' bad' : ''}` }, `${STATE[now.state]}${now.state === 'waiting' ? `. Woken ${now.sent}${now.max ? ` of ${now.max}` : ''} times since you last wrote.` : ''}${now.why ? ` ${now.why}` : ''}`) } : null,
        { node: el('div', { className: 'dgrid' }, el('label', {}, 'Wake it after (minutes)', minutes), el('label', {}, 'At most, one after the other', max)) },
        { node: el('p', { className: 'help', textContent: '0 = no limit. Every message uses some of your allowance. The count begins again when you write to the agent.' }) },
        { label: 'Message', node: text },
        { node: el('div', { className: 'dgrid' }, el('label', {}, 'Only from (empty = always)', from), el('label', {}, 'to', to)) },
        { node: el('label', { className: 'opt' }, stop, ' Stop when it answers “ALL DONE”') },
      ],
      buttons: now.on ? [['done', 'limit', 'failed'].includes(now.state) ? { text: 'Switch on again', value: 'again', primary: true } : { text: 'Save', value: 'on', primary: true }, { text: 'Switch off', value: 'off' }] : [{ text: 'Switch on', value: 'on', primary: true }],
      save: (v) => save(v === 'off' ? { on: false } : { on: true, ...(v === 'again' ? { again: true } : {}), minutes: Number(minutes.value), max: max.value === '' ? 0 : Number(max.value), text: text.value, from: from.value || null, to: to.value || null, stopWhenDone: stop.checked }),
    });
  };

  // Values of one private chat. defs: MODEL_VALUES of the server; own: what is set now
  CoordDash.valuesSheet = (el, { defs, own, save }) => {
    const reads = {};
    const lines = Object.entries(defs).map(([k, d]) => {
      let node;
      if (d.type === 'bool') {
        node = el('select', {}, ...[['', 'As usual'], ['1', 'Yes'], ['0', 'No']].map(([v, t]) => el('option', { value: v, textContent: t, selected: v === (own[k] === undefined ? '' : own[k] ? '1' : '0') })));
        reads[k] = () => (node.value === '' ? null : node.value === '1');
      } else if (d.type === 'long') {
        node = el('textarea', { rows: 4, maxLength: d.max, value: own[k] || '' });
        reads[k] = () => node.value.replace(/\r\n?/g, '\n').trim() || null;
      } else {
        node = num(el, own[k], d.min, d.max, d.step || 1, 'as usual');
        reads[k] = () => (node.value.trim() === '' ? null : Number(node.value));
      }
      return { label: k === 'system' ? 'Instructions for this chat' : d.label, node, help: k === 'system' ? '' : d.help };
    });
    lines.sort((a, b) => (b.node.tagName === 'TEXTAREA') - (a.node.tagName === 'TEXTAREA'));
    sheet(el, { title: 'Values of this chat', text: 'Empty: as set for the model (Settings, Local models).', lines, buttons: [{ text: 'Save', value: 'on', primary: true }], save: () => save(Object.fromEntries(Object.entries(reads).map(([k, r]) => [k, r()]).filter(([, v]) => v !== null))) });
  };

  // "Explain {{topic}}" → asks for topic, then done(text)
  CoordDash.fillPrompt = (el, { name, text, done }) => {
    const words = [...new Set([...text.matchAll(/\{\{\s*([^{}\n]{1,60}?)\s*\}\}/g)].map((m) => m[1]))];
    if (!words.length) { done(text); return; }
    const boxes = new Map(words.map((w) => [w, el('textarea', { rows: 1, maxLength: 4000 })]));
    sheet(el, { title: `/${name}`, lines: [...boxes].map(([w, node]) => ({ label: w[0].toUpperCase() + w.slice(1), node })), buttons: [{ text: 'Use it', value: 'on', primary: true }],
      save: async () => done(text.replace(/\{\{\s*([^{}\n]{1,60}?)\s*\}\}/g, (_, w) => boxes.get(w).value.trim())) });
  };
})();
