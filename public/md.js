// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// A small Markdown viewer, no dependencies. parse(text) turns Markdown into a plain outline
// (blocks and inline pieces; runs in the browser and under `node --test`); render(outline)
// builds DOM elements from it with createElement and text nodes only. No HTML string is ever
// parsed, so a file cannot inject markup or scripts: raw HTML in Markdown shows as text, and
// links only work for http(s), mailto and files of the same project.
// Covers what notes and READMEs use: headings, paragraphs, emphasis, code, quotes, lists (nested,
// task lists), tables, links, images, rules.
'use strict';
(function (root) {
  // ---------------------------------------------------------------- inline
  const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

  // Inline Markdown → [{ t: 'text'|'code'|'em'|'strong'|'del'|'link'|'image'|'br', … }]
  function inline(s) {
    const out = [];
    let buf = '';
    const flush = () => { if (buf) { out.push({ t: 'text', v: buf }); buf = ''; } };
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '\\' && i + 1 < s.length && PUNCT.test(s[i + 1])) { buf += s[i + 1]; i += 2; continue; }
      if (c === '\\' && s[i + 1] === '\n') { flush(); out.push({ t: 'br' }); i += 2; continue; }
      if (c === ' ' && s.startsWith('  \n', i)) { flush(); out.push({ t: 'br' }); i += 3; while (s[i] === ' ') i++; continue; }
      if (c === '`') {
        let n = 0;
        while (s[i + n] === '`') n++;
        const fence = '`'.repeat(n);
        const end = s.indexOf(fence, i + n);
        if (end > 0 && s[end + n] !== '`') {
          flush();
          let v = s.slice(i + n, end).replace(/\n/g, ' ');
          if (/^ .* $/.test(v) && v.trim()) v = v.slice(1, -1);
          out.push({ t: 'code', v });
          i = end + n;
          continue;
        }
        buf += fence; i += n; continue;
      }
      if (c === '!' && s[i + 1] === '[') {
        const l = linkAt(s, i + 1);
        if (l) { flush(); out.push({ t: 'image', src: l.href, alt: plain(inline(l.text)) }); i = l.end; continue; }
      }
      if (c === '[') {
        const l = linkAt(s, i);
        if (l) { flush(); out.push({ t: 'link', href: l.href, c: inline(l.text) }); i = l.end; continue; }
      }
      if (c === '<') {
        const m = s.slice(i).match(/^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i);
        if (m) { flush(); out.push({ t: 'link', href: m[1], c: [{ t: 'text', v: m[1].replace(/^mailto:/i, '') }] }); i += m[0].length; continue; }
      }
      if ((c === 'h' || c === 'H') && /^https?:\/\//i.test(s.slice(i, i + 8)) && !/[\w/]/.test(s[i - 1] || ' ')) {
        const url = s.slice(i).match(/^https?:\/\/[^\s<>]+/i);
        if (!url) { buf += c; i++; continue; }
        let m = url[0];
        // trailing punctuation belongs to the sentence; a ")" only if it has no "(" in the URL
        for (;;) {
          const t = m.replace(/[.,;:!?'"\]]+$/, '');
          if (t.endsWith(')') && (t.match(/\(/g) || []).length < (t.match(/\)/g) || []).length) m = t.slice(0, -1);
          else { m = t; break; }
        }
        flush(); out.push({ t: 'link', href: m, c: [{ t: 'text', v: m }] }); i += m.length; continue;
      }
      if (c === '*' || c === '_' || c === '~') {
        const em = emphasisAt(s, i);
        if (em) { flush(); out.push({ t: em.t, c: inline(em.inner) }); i = em.end; continue; }
      }
      buf += c;
      i++;
    }
    flush();
    return out;
  }

  // How far a closing bracket or star is looked for: without a limit, a long line full of them
  // (by accident or not) freezes the page.
  const REACH = 2000;

  // [text](href "title") starting at s[i] === '['. Brackets may nest.
  function linkAt(s, i) {
    let depth = 0;
    let j = i;
    const stop = Math.min(s.length, i + REACH);
    if (!s.slice(i, stop).includes(']')) return null;
    for (; j < stop; j++) {
      if (s[j] === '\\') { j++; continue; }
      if (s[j] === '[') depth++;
      else if (s[j] === ']' && --depth === 0) break;
    }
    if (j >= stop || s[j + 1] !== '(') return null;
    const m = s.slice(j + 1, j + 1 + REACH).match(/^\(\s*(<[^>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+("[^"]*"|'[^']*'))?\s*\)/);
    if (!m) return null;
    return { text: s.slice(i + 1, j), href: m[1].replace(/^<|>$/g, ''), end: j + 1 + m[0].length };
  }

  // **strong**, __strong__, *em*, _em_ (not inside words), ~~del~~
  function emphasisAt(all, at) {
    const from = Math.max(0, at - 1); // one character before, for the snake_case check
    const s = all.slice(from, at + REACH);
    const i = at - from;
    for (const [d, t] of [['**', 'strong'], ['__', 'strong'], ['~~', 'del'], ['*', 'em'], ['_', 'em']]) {
      if (!s.startsWith(d, i)) continue;
      if (/\s/.test(s[i + d.length] || ' ')) continue; // opening must touch text
      if (d[0] === '_' && /\w/.test(s[i - 1] || '')) continue; // snake_case is not emphasis
      let k = i + d.length + 1;
      let tries = 0;
      while (tries++ < 30 && (k = s.indexOf(d, k)) !== -1) {
        if (!/\s/.test(s[k - 1]) && !(d[0] === '_' && /\w/.test(s[k + d.length] || '')) && !(d === '*' && s[k + 1] === '*' && s[k - 1] !== '*')) {
          return { t, inner: s.slice(i + d.length, k), end: from + k + d.length };
        }
        k += d.length;
      }
    }
    return null;
  }

  const plain = (nodes) => nodes.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : n.c ? plain(n.c) : n.alt || '')).join('');

  // ---------------------------------------------------------------- blocks
  const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
  const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
  const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const QUOTE = /^ {0,3}> ?/;
  const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
  const TABLE_SEP = /^ {0,3}\|?(?:[ \t]*:?-+:?[ \t]*\|)+(?:[ \t]*:?-+:?[ \t]*)?\|?[ \t]*$|^ {0,3}\|?[ \t]*:?-+:?[ \t]*\|[ \t]*$/;
  const isBlank = (l) => !l.trim();

  function cells(line) {
    let l = line.trim();
    if (l.startsWith('|')) l = l.slice(1);
    if (l.endsWith('|') && !l.endsWith('\\|')) l = l.slice(0, -1);
    const out = [];
    let cur = '';
    for (let i = 0; i < l.length; i++) {
      if (l[i] === '\\' && l[i + 1] === '|') { cur += '|'; i++; continue; }
      if (l[i] === '|') { out.push(cur.trim()); cur = ''; continue; }
      cur += l[i];
    }
    out.push(cur.trim());
    return out;
  }

  // Does this line start a block other than a paragraph (so it ends a paragraph)?
  const startsBlock = (l) => FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || ITEM.test(l);

  function blocks(lines, depth = 0) {
    // Keep excessive nesting readable without exhausting the browser’s stack.
    if (depth >= 64) return [{ t: 'p', c: [{ t: 'text', v: lines.join('\n') }] }];
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const l = lines[i];
      if (isBlank(l)) { i++; continue; }
      let m;
      if ((m = l.match(FENCE))) {
        const fence = m[1];
        const body = [];
        i++;
        while (i < lines.length && !new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`).test(lines[i])) body.push(lines[i++]);
        i++;
        out.push({ t: 'code', lang: m[2] || '', text: body.join('\n') });
        continue;
      }
      if ((m = l.match(HEADING))) { out.push({ t: 'h', level: m[1].length, c: inline(m[2] || '') }); i++; continue; }
      if (HR.test(l)) { out.push({ t: 'hr' }); i++; continue; }
      if (QUOTE.test(l)) {
        const body = [];
        while (i < lines.length && !isBlank(lines[i]) && (QUOTE.test(lines[i]) || !startsBlock(lines[i]))) body.push(lines[i++].replace(QUOTE, ''));
        out.push({ t: 'quote', c: blocks(body, depth + 1) });
        continue;
      }
      if ((m = l.match(ITEM))) { i = list(lines, i, out, depth); continue; }
      if (/^( {4}|\t)/.test(l)) {
        const body = [];
        while (i < lines.length && (/^( {4}|\t)/.test(lines[i]) || isBlank(lines[i]))) body.push(lines[i++].replace(/^( {4}|\t)/, ''));
        while (body.length && isBlank(body[body.length - 1])) body.pop();
        out.push({ t: 'code', lang: '', text: body.join('\n') });
        continue;
      }
      if (l.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
        const head = cells(l);
        const align = cells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : /^:-+/.test(c) ? 'left' : null));
        i += 2;
        const rows = [];
        while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) rows.push(cells(lines[i++]).map(inline));
        out.push({ t: 'table', align, head: head.map(inline), rows });
        continue;
      }
      // paragraph (a following === or --- line makes it a heading)
      const body = [l.trim()];
      i++;
      while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines[i]) && !/^ {0,3}(=+|-+)[ \t]*$/.test(lines[i])
        && !(lines[i].includes('|') && TABLE_SEP.test(lines[i + 1] || ''))) body.push(lines[i++].replace(/^[ \t]+/, ''));
      if (i < lines.length && /^ {0,3}(=+|-+)[ \t]*$/.test(lines[i])) {
        out.push({ t: 'h', level: lines[i].trim()[0] === '=' ? 1 : 2, c: inline(body.join('\n')) });
        i++;
        continue;
      }
      out.push({ t: 'p', c: inline(body.join('\n')) });
    }
    return out;
  }

  // A list from line i; returns the index after it.
  function list(lines, i, out, depth) {
    const first = lines[i].match(ITEM);
    const ordered = /\d/.test(first[2]);
    const marker = ordered ? first[2].slice(-1) : first[2];
    const node = { t: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items: [], loose: false };
    while (i < lines.length) {
      const m = lines[i].match(ITEM);
      if (!m || /\d/.test(m[2]) !== ordered || (ordered ? m[2].slice(-1) : m[2]) !== marker) break;
      const indent = m[1].length + m[2].length + (m[3] ? Math.min(m[3].length, 4) : 1);
      const body = [m[4]];
      i++;
      let blankSeen = false;
      while (i < lines.length) {
        const l = lines[i];
        if (isBlank(l)) { blankSeen = true; body.push(''); i++; continue; }
        const lead = l.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
        if (lead >= indent) { body.push(l.replace(/^[ \t]*/, ' '.repeat(Math.max(0, lead - indent)))); blankSeen = false; i++; continue; }
        if (blankSeen || ITEM.test(l) || startsBlock(l)) break;
        body.push(l.trim()); // lazy continuation of the paragraph
        i++;
      }
      while (body.length && isBlank(body[body.length - 1])) { body.pop(); if (i < lines.length && ITEM.test(lines[i])) node.loose = true; }
      let task = null;
      const tm = (body[0] || '').match(/^\[([ xX])\][ \t]+/);
      if (tm) { task = tm[1] !== ' '; body[0] = body[0].slice(tm[0].length); }
      node.items.push({ task, c: blocks(body, depth + 1) });
      if (i < lines.length && isBlank(lines[i - 1] || 'x') && !ITEM.test(lines[i])) break;
    }
    out.push(node);
    return i;
  }

  function parse(text) {
    return blocks(String(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'));
  }

  // ---------------------------------------------------------------- DOM
  // opts.link(href) → { href } for a relative link (a file of the project), or null;
  // opts.image(src) → URL for a relative image, or null;
  // opts.textOnly: links and images become plain text, and headings get no id. opts.noIds: only the latter.
  function safeHref(href) {
    if (/^(https?:|mailto:)/i.test(href)) return href;
    return null;
  }

  function render(outline, opts = {}, doc = root.document) {
    const el = (tag, cls) => { const e = doc.createElement(tag); if (cls) e.className = cls; return e; };
    const slugs = new Map();
    const slug = (s) => {
      const b = s.toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-') || 'section';
      const n = slugs.get(b) || 0;
      slugs.set(b, n + 1);
      return n ? `${b}-${n}` : b;
    };
    function inl(nodes, parent) {
      for (const n of nodes) {
        if (n.t === 'text') parent.append(doc.createTextNode(n.v));
        else if (n.t === 'br') parent.append(el('br'));
        else if (n.t === 'code') { const c = el('code'); c.textContent = n.v; parent.append(c); }
        else if (n.t === 'em' || n.t === 'strong' || n.t === 'del') { const e = el(n.t === 'del' ? 'del' : n.t); inl(n.c, e); parent.append(e); }
        else if (opts.textOnly && n.t === 'link') inl(n.c, parent);
        else if (opts.textOnly && n.t === 'image') parent.append(doc.createTextNode(n.alt || ''));
        else if (n.t === 'link') {
          const ext = safeHref(n.href);
          const local = !ext && !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(n.href) && opts.link ? opts.link(n.href) : null;
          if (ext || local) {
            const a = el('a');
            a.href = ext || local.href;
            if (ext) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
            if (local?.onclick) a.addEventListener('click', local.onclick);
            inl(n.c, a);
            parent.append(a);
          } else {
            const sp = el('span', 'badlink');
            sp.title = `Link not opened: ${n.href}`;
            inl(n.c, sp);
            parent.append(sp);
          }
        } else if (n.t === 'image') {
          const src = /^data:image\/(png|jpeg|gif|webp);/i.test(n.src) ? n.src
            : !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(n.src) && opts.image ? opts.image(n.src) : null;
          if (src) { const im = el('img'); im.src = src; im.alt = n.alt; im.loading = 'lazy'; parent.append(im); }
          else { const sp = el('span', 'badlink'); sp.textContent = `[image: ${n.alt || n.src}]`; sp.title = n.src; parent.append(sp); }
        }
      }
    }
    function blk(list, parent) {
      for (const b of list) {
        if (b.t === 'p') { const p = el('p'); inl(b.c, p); parent.append(p); }
        else if (b.t === 'h') { const h = el(`h${b.level}`); inl(b.c, h); if (!opts.textOnly && !opts.noIds) h.id = slug(h.textContent); parent.append(h); }
        else if (b.t === 'hr') parent.append(el('hr'));
        else if (b.t === 'code') {
          const pre = el('pre', 'mdcode');
          if (b.lang) pre.dataset.lang = b.lang;
          const c = el('code');
          c.textContent = b.text;
          pre.append(c);
          parent.append(pre);
        } else if (b.t === 'quote') { const q = el('blockquote'); blk(b.c, q); parent.append(q); }
        else if (b.t === 'list') {
          const l = el(b.ordered ? 'ol' : 'ul');
          if (b.ordered && b.start !== 1) l.start = b.start;
          for (const it of b.items) {
            const li = el('li');
            if (it.task !== null) {
              li.className = 'task';
              const box = el('input');
              box.type = 'checkbox';
              box.checked = it.task;
              box.disabled = true;
              li.append(box, doc.createTextNode(' '));
            }
            // tight lists: paragraphs without <p>
            if (!b.loose && it.c.length && it.c[0].t === 'p') { inl(it.c[0].c, li); blk(it.c.slice(1), li); } else blk(it.c, li);
            l.append(li);
          }
          parent.append(l);
        } else if (b.t === 'table') {
          const wrap = el('div', 'tablewrap');
          const t = el('table');
          const tr = el('tr');
          b.head.forEach((c, k) => { const th = el('th'); if (b.align[k]) th.style.textAlign = b.align[k]; inl(c, th); tr.append(th); });
          const thead = el('thead');
          thead.append(tr);
          const tbody = el('tbody');
          for (const row of b.rows) {
            const r = el('tr');
            b.head.forEach((_, k) => { const td = el('td'); if (b.align[k]) td.style.textAlign = b.align[k]; inl(row[k] || [], td); r.append(td); });
            tbody.append(r);
          }
          t.append(thead, tbody);
          wrap.append(t);
          parent.append(wrap);
        }
      }
    }
    const frag = doc.createDocumentFragment();
    blk(outline, frag);
    return frag;
  }

  root.CoordDashMd = { parse, inline, render };
})(globalThis);
