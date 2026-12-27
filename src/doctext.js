// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { spawn } from 'node:child_process';
export const READABLE = ['.pdf', '.docx', '.odt', '.pptx', '.xlsx', '.html', '.htm'];
const fail = () => { throw Error('bad document'); };
function zip(b) {
  const u16 = p => { if (p < 0 || p + 2 > b.length) fail(); return b.readUInt16LE(p); };
  const u32 = p => { if (p < 0 || p + 4 > b.length) fail(); return b.readUInt32LE(p); };
  let end = -1;
  for (let p = b.length - 22; p >= Math.max(0, b.length - 65557); p--) if (u32(p) === 0x06054b50 && p + 22 + u16(p + 20) === b.length) { end = p; break; }
  if (end < 0 || u16(end + 4) || u16(end + 6) || u16(end + 8) !== u16(end + 10)) fail();
  const count = u16(end + 10), size = u32(end + 12), start = u32(end + 16);
  if (count >= 65535 || count > 5000 || start === 0xffffffff || size === 0xffffffff || start + size !== end) fail();
  const entries = new Map(); let p = start, total = 0;
  for (let i = 0; i < count; i++) {
    if (u32(p) !== 0x02014b50 || p + 46 > end) fail();
    const flags = u16(p + 8), method = u16(p + 10), crc = u32(p + 16), c = u32(p + 20), n = u32(p + 24), nl = u16(p + 28), el = u16(p + 30), cl = u16(p + 32), off = u32(p + 42), next = p + 46 + nl + el + cl;
    if (next > end || flags & 1 || ![0, 8].includes(method) || u16(p + 34) || [c,n,off].includes(0xffffffff) || n > 60 * 1048576 || (total += n) > 120 * 1048576) fail();
    for (let q = p + 46 + nl; q < p + 46 + nl + el;) { const id = u16(q), len = u16(q + 2); q += 4; if (id === 1 || q + len > p + 46 + nl + el) fail(); q += len; }
    const name = b.toString('utf8', p + 46, p + 46 + nl);
    if (entries.has(name) || u32(off) !== 0x04034b50 || u16(off + 6) !== flags || u16(off + 8) !== method) fail();
    const ln = u16(off + 26), extra = u16(off + 28), data = off + 30 + ln + extra;
    if (data + c > start || b.toString('utf8', off + 30, off + 30 + ln) !== name || (!(flags & 8) && (u32(off + 14) !== crc || u32(off + 18) !== c || u32(off + 22) !== n))) fail();
    for (let q = off + 30 + ln; q < data;) { const id = u16(q), len = u16(q + 2); q += 4; if (id === 1 || q + len > data) fail(); q += len; }
    if (flags & 8) { let q = data + c; if (u32(q) === 0x08074b50) q += 4; if (q + 12 > start || u32(q) !== crc || u32(q + 4) !== c || u32(q + 8) !== n) fail(); }
    entries.set(name, { data, c, n, method, crc }); p = next;
  }
  if (p !== end) fail();
  return (name, required = true) => {
    const e = entries.get(name); if (!e) { if (required) fail(); return ''; }
    const input = b.subarray(e.data, e.data + e.c), out = e.method === 8 ? inflateRawSync(input, { maxOutputLength: Math.max(1, e.n) }) : input;
    if (out.length !== e.n) fail();
    let crc = 0xffffffff; for (const x of out) { crc ^= x; for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
    if (((crc ^ 0xffffffff) >>> 0) !== e.crc) fail();
    return out.toString('utf8');
  };
}
const entities = { amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:'\u00a0',auml:'ä',ouml:'ö',uuml:'ü',Auml:'Ä',Ouml:'Ö',Uuml:'Ü',szlig:'ß',eacute:'é',egrave:'è',ndash:'–',mdash:'—',hellip:'…',euro:'€',laquo:'«',raquo:'»',bdquo:'„',ldquo:'“',rdquo:'”',lsquo:'‘',rsquo:'’',sbquo:'‚',copy:'©',reg:'®',deg:'°' };
function decode(s) { return s.replace(/&(#(?:x[0-9a-fA-F]{1,8}|[0-9]{1,8})|[a-zA-Z]{1,12});/g, (all,n) => { if (n[0] !== '#') return entities[n] ?? all; const v = n[1]?.toLowerCase() === 'x' ? parseInt(n.slice(2),16) : Number(n.slice(1)); return v > 0 && v <= 0x10ffff && !(v >= 0xd800 && v <= 0xdfff) ? String.fromCodePoint(v) : ''; }); }
// How much text may still come out of the document that is being read (reading it is one step, nothing
// else runs in between). A small file can stand for gigabytes of text; what is over the limit is left out.
let left = Infinity;
const spend = (n) => { left -= n; return left >= 0; };
function scan(s, cb, rawText = false) {
  let p = 0;
  while (p < s.length && left >= 0) {
    const a = s.indexOf('<', p); if (a < 0) { cb('text','',{},decode(s.slice(p))); break; }
    if (a > p) cb('text','',{},decode(s.slice(p,a)));
    if (s.startsWith('<!--',a)) { const e = s.indexOf('-->',a+4); if (e < 0) break; p = e+3; continue; }
    const e = s.indexOf('>',a+1); if (e < 0) break; const raw = s.slice(a+1,e); p = e+1;
    if (!raw || raw[0] === '!' || raw[0] === '?') continue;
    const m = /^\s*(\/?)\s*([^\s/>]+)/.exec(raw); if (!m) continue;
    const attrs = {}; let q = m[0].length;
    while (q < raw.length) {
      while (q < raw.length && /[\s/>]/.test(raw[q])) q++;
      const start = q; while (q < raw.length && !/[\s=/>]/.test(raw[q])) q++;
      const key = raw.slice(start,q); if (!key) { q++; continue; }
      while (q < raw.length && /\s/.test(raw[q])) q++;
      if (raw[q] !== '=') continue; q++;
      while (q < raw.length && /\s/.test(raw[q])) q++;
      const quote = raw[q++]; if (quote !== '"' && quote !== "'") continue;
      const end = raw.indexOf(quote,q); if (end < 0) break;
      attrs[key] = decode(raw.slice(q,end)); q = end + 1;
    }
    if (m[1]) cb('end',m[2],attrs); else {
      cb('start',m[2],attrs);
      if (rawText && /^(script|style)$/i.test(m[2])) { // A less-than sign here does not start a tag.
        const close = new RegExp(`</${m[2]}\\s*>`,'ig'); close.lastIndex = p;
        if (!close.exec(s)) break;
        p = close.lastIndex; cb('end',m[2],{});
      } else if (/\/\s*$/.test(raw)) cb('end',m[2],attrs);
    }
  }
}
function office(xml, type) {
  const lines = []; let para = null, cell = null, row = null, deleted = 0, instr = 0, list = 0, text = 0;
  scan(xml,(k,n,a,v) => {
    if (k === 'start') {
      if (n === 'w:del') deleted++; if (n === 'w:instrText') instr++; if (n === 'text:list') list++;
      if (['w:tr','table:table-row'].includes(n)) row = [];
      if (['w:tc','table:table-cell'].includes(n)) cell = [];
      if (['w:p','text:p','text:h','a:p'].includes(n)) para = { text:'', heading:n === 'text:h' ? Math.min(6,Math.max(1,Number(a['text:outline-level']) || 1)) : 0, list:list > 0 };
      if (para && n === 'w:pStyle') { const style = a['w:val'] || '', m = /^(?:Heading|Überschrift|berschrift)([1-6])$/i.exec(style); if (m) para.heading = Number(m[1]); else if (/^title$/i.test(style)) para.heading = 1; }
      if (para && n === 'w:numPr') para.list = true;
      if (para && ['w:tab','text:tab','a:tab'].includes(n)) para.text += '\t';
      if (para && ['w:br','w:cr','text:line-break','a:br'].includes(n)) para.text += '\n';
      if (para && ['w:t','a:t'].includes(n)) text++;
      if (para && n === 'text:s') { const c = Math.min(1000,Number(a['text:c']) || 1); if (spend(c)) para.text += ' '.repeat(c); }
    } else if (k === 'text') { if (para && !deleted && !instr && (type === 'odt' || text) && spend(v.length)) para.text += v; }
    else {
      if (['w:t','a:t'].includes(n) && text) text--;
      if (['w:p','text:p','text:h','a:p'].includes(n) && para) { const t = para.text.trim(); if (cell) cell.push(t); else if (t) lines.push((para.heading ? '#'.repeat(para.heading)+' ' : para.list ? '- ' : '') + t); para = null; }
      if (['w:tc','table:table-cell'].includes(n) && cell) { if (row) row.push(cell.join(' ')); cell = null; }
      if (['w:tr','table:table-row'].includes(n) && row) { if (row.some(Boolean)) lines.push(row.join(' | ')); row = null; }
      if (n === 'text:list') list--; if (n === 'w:del') deleted--; if (n === 'w:instrText') instr--;
    }
  }); return lines.join('\n');
}
function relations(xml,base) { const out = {}; scan(xml,(k,n,a) => { if (k === 'start' && n === 'Relationship' && a.Id && a.Target && a.TargetMode !== 'External') { const t = a.Target.startsWith('/') ? a.Target.slice(1) : path.posix.normalize(base+'/'+a.Target); if (!t.startsWith('../')) out[a.Id] = t; } }); return out; }
function presentation(get) {
  const rel = relations(get('ppt/_rels/presentation.xml.rels'),'ppt'), ids = [];
  scan(get('ppt/presentation.xml'),(k,n,a) => { if (k === 'start' && n === 'p:sldId') ids.push(a['r:id']); });
  return ids.map((id,i) => { if (!rel[id]) fail(); return `# Slide ${i+1}\n${office(get(rel[id]),'pptx')}`; }).join('\n\n');
}
function spreadsheet(get) {
  const rel = relations(get('xl/_rels/workbook.xml.rels'),'xl'), sheets = [], shared = []; let item = null, capture = false;
  scan(get('xl/sharedStrings.xml',false),(k,n,a,v) => { if (k === 'start' && n === 'si') item = ''; else if (k === 'start' && n === 't') capture = true; else if (k === 'text' && capture && item !== null) item += v; else if (k === 'end' && n === 't') capture = false; else if (k === 'end' && n === 'si') { shared.push(item); item = null; } });
  scan(get('xl/workbook.xml'),(k,n,a) => { if (k === 'start' && n === 'sheet') sheets.push(a); });
  return sheets.map(sheet => {
    if (!rel[sheet['r:id']]) fail(); const rows = []; let row = null, cell = null, field = '', capture = false, next = 0;
    scan(get(rel[sheet['r:id']]),(k,n,a,v) => {
      if (k === 'start' && n === 'row') { row = []; next = 0; }
      else if (k === 'start' && n === 'c' && row) { const m = /^([A-Za-z]+)/.exec(a.r || ''); let col = 0; if (m) for (const c of m[1].toUpperCase()) col = col*26+c.charCodeAt(0)-64; cell = { index:m ? col-1 : next, type:a.t, value:'' }; if (cell.index > 16383) fail(); }
      else if (k === 'start' && cell && (n === 'v' || n === 't')) { capture = true; field = n; }
      else if (k === 'text' && cell && capture) cell.value += v;
      else if (k === 'end' && n === field) capture = false;
      else if (k === 'end' && n === 'c' && cell) { let v = cell.value; if (cell.type === 's') v = shared[Number(v)] ?? ''; if (cell.type === 'b') v = v === '1' ? 'TRUE' : 'FALSE'; row[cell.index] = v; next = cell.index+1; cell = null; }
      else if (k === 'end' && n === 'row' && row) { if (row.some(Boolean) && spend(row.reduce((c,v) => c+(v || '').length,row.length*3))) rows.push(Array.from({length:row.length},(_,i) => row[i] || '').join(' | ')); row = null; }
    }); return `# ${sheet.name || 'Sheet'}\n${rows.join('\n')}`;
  }).join('\n\n');
}
function html(b) {
  let s; const hint = b.subarray(0,4096).toString('latin1');
  if (/charset\s*=\s*["']?\s*(?:iso-8859-1|windows-1252)/i.test(hint)) s = new TextDecoder('windows-1252').decode(b); else { try { s = new TextDecoder('utf-8',{fatal:true}).decode(b); } catch { s = new TextDecoder('windows-1252').decode(b); } }
  let out = '', skip = 0, title = false; const ignored = new Set(['script','style','template','noscript','head']), blocks = new Set(['p','div','section','article','header','footer','main','li','tr','br','hr','ul','ol','table','blockquote']);
  scan(s,(k,n,a,v) => { n = n.toLowerCase(); if (k === 'start') { if (n === 'title' && skip === 1) { title = true; return; } if (ignored.has(n)) { skip++; return; } if (skip) return; if (blocks.has(n) || /^h[1-6]$/.test(n)) out += '\n'; if (/^h[1-6]$/.test(n)) out += '#'.repeat(Number(n[1]))+' '; }
    else if (k === 'end') { if (n === 'title' && title) { title = false; out += '\n'; return; } if (ignored.has(n) && skip) { skip--; return; } if (!skip && (blocks.has(n) || /^h[1-6]$/.test(n))) out += '\n'; }
    else if (!skip || title) out += v.replace(/\s+/g,' ');
  },true); return out;
}
function pdf(file,program,timeout,limit) {
  return new Promise(resolve => {
    let child, output = [], bytes = 0, errors = '', done = false, reason = '';
    const finish = result => { if (!done) { done = true; clearTimeout(timer); resolve(result); } };
    try { child = spawn(program,['-enc','UTF-8','-nopgbrk','-q',file,'-'],{env:{PATH:process.env.PATH || '',LANG:'C.UTF-8'},stdio:['ignore','pipe','pipe']}); } catch { resolve({text:'',problem:'This PDF could not be read.'}); return; }
    const timer = setTimeout(() => { reason = 'This PDF took too long to read.'; child.kill('SIGKILL'); },Math.max(1,timeout));
    child.stdout.on('data',b => { bytes += b.length; if (bytes > Math.max(1024,limit*4)) { reason = 'This PDF contains too much text to read.'; child.kill('SIGKILL'); } else output.push(b); });
    child.stderr.on('data',b => { if (errors.length < 8192) errors += b.toString().slice(0,8192-errors.length); });
    child.on('error',e => finish({text:'',problem:e.code === 'ENOENT' ? 'PDF files can only be read here if the program pdftotext (package poppler-utils) is installed.' : 'This PDF could not be read.'}));
    child.on('close',code => { if (reason) return finish({text:'',problem:reason}); if (/password/i.test(errors)) return finish({text:'',problem:'This PDF is protected by a password.'}); if (code !== 0) return finish({text:'',problem:'This PDF could not be read.'}); const text = Buffer.concat(output).toString('utf8'); finish(text.trim().length < 10 ? {text:'',problem:'This PDF holds pictures of pages, no text.'} : {text}); });
  });
}
export async function documentText(file,name,{pdftotext='pdftotext',timeoutMs=60000,maxChars=5_000_000}={}) {
  try {
    const ext = path.extname(name).toLowerCase(); let text; const most = Math.max(0,Math.floor(maxChars))*1.2+20000;
    if (ext === '.pdf') { const result = await pdf(file,pdftotext,timeoutMs,maxChars); if (result.problem) return result; text = result.text; }
    else { const b = await fs.readFile(file); left = most; if (ext === '.html' || ext === '.htm') text = html(b); else { const get = zip(b); if (ext === '.docx') text = office(get('word/document.xml'),'docx'); else if (ext === '.odt') text = office(get('content.xml'),'odt'); else if (ext === '.pptx') text = presentation(get); else if (ext === '.xlsx') text = spreadsheet(get); else return {text:'',problem:'This type of document cannot be read.'}; } }
    text = text.replace(/\r\n?/g,'\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'').replace(/\n{3,}/g,'\n\n').trim();
    const limit = Math.max(0,Math.floor(maxChars)); if (text.length > limit) { const at = text.lastIndexOf('\n',limit); text = at >= 0 ? text.slice(0,at).trimEnd() : text.slice(0,limit).trimEnd(); }
    return {text};
  } catch { return {text:'',problem:'This document could not be read.'}; }
}
