// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { documentText, READABLE } from '../src/doctext.js';

function zip(files, deflated = false) {
  const local = [], central = []; let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const filename = Buffer.from(name), data = Buffer.from(value), compressed = deflated ? deflateRawSync(data) : data; let crc = 0xffffffff;
    for (const x of data) { crc ^= x; for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); } crc = (crc ^ 0xffffffff) >>> 0;
    const h = Buffer.alloc(30), c = Buffer.alloc(46); h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20,4); h.writeUInt16LE(deflated ? 8 : 0,8); h.writeUInt32LE(crc,14); h.writeUInt32LE(compressed.length,18); h.writeUInt32LE(data.length,22); h.writeUInt16LE(filename.length,26);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20,4); c.writeUInt16LE(20,6); c.writeUInt16LE(deflated ? 8 : 0,10); c.writeUInt32LE(crc,16); c.writeUInt32LE(compressed.length,20); c.writeUInt32LE(data.length,24); c.writeUInt16LE(filename.length,28); c.writeUInt32LE(offset,42);
    local.push(h,filename,compressed); central.push(c,filename); offset += h.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(Object.keys(files).length,8); end.writeUInt16LE(Object.keys(files).length,10); end.writeUInt32LE(directory.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,directory,end]);
}
function setup(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(),'doctext-')); t.after(() => fs.rmSync(dir,{recursive:true,force:true})); const file = path.join(dir,'input'); return {dir,file, read: async (bytes,name,options) => { fs.writeFileSync(file,bytes); return documentText(file,name,options); }}; }
const rel = entries => `<Relationships>${entries.map(([id,target]) => `<Relationship Id="${id}" Target="${target}"/>`).join('')}</Relationships>`;
test('docx and odt paragraphs, lists, changes and tables',async t => {
  const {read} = setup(t);
  const doc = '<w:document><w:p><w:pPr><w:pStyle w:val="berschrift1"/></w:pPr><w:r><w:t>Heizung &amp; Öl</w:t></w:r></w:p><w:p><w:pPr><w:numPr/></w:pPr><w:r><w:t>Keep</w:t><w:tab/><w:t>this</w:t></w:r><w:del><w:r><w:t>lost</w:t></w:r></w:del><w:instrText>secret</w:instrText></w:p><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:document>';
  assert.equal((await read(zip({'word/document.xml':doc},true),'a.DOCX')).text,'# Heizung & Öl\n- Keep\tthis\nA | B');
  const odt = '<office:body><text:h text:outline-level="2">Grüße</text:h><text:list><text:list-item><text:p>Heating</text:p></text:list-item></text:list><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell><text:p>B</text:p></table:table-cell></table:table-row></office:body>';
  assert.equal((await read(zip({'content.xml':odt}),'a.odt')).text,'## Grüße\n- Heating\nA | B');
});
test('slides and sheets follow relationships and order',async t => {
  const {read} = setup(t);
  const ppt = {'ppt/presentation.xml':'<p:sldId r:id="b"/><p:sldId r:id="a"/>','ppt/_rels/presentation.xml.rels':rel([['a','slides/slide1.xml'],['b','slides/slide2.xml']]),'ppt/slides/slide1.xml':'<a:p><a:r><a:t>First</a:t></a:r></a:p>','ppt/slides/slide2.xml':'<a:p><a:r><a:t>Second</a:t></a:r></a:p>'};
  assert.equal((await read(zip(ppt,true),'a.pptx')).text,'# Slide 1\nSecond\n\n# Slide 2\nFirst');
  const x = {'xl/workbook.xml':'<sheet name="Öl" r:id="b"/><sheet name="Heating" r:id="a"/>','xl/_rels/workbook.xml.rels':rel([['a','worksheets/s1.xml'],['b','worksheets/s2.xml']]),'xl/sharedStrings.xml':'<sst><si><t>Grüße</t></si></sst>','xl/worksheets/s1.xml':'<row><c r="A1" t="inlineStr"><is><t>Manual</t></is></c></row>','xl/worksheets/s2.xml':'<row><c r="A1" t="s"><v>0</v></c><c r="C1" t="b"><v>1</v></c><c r="D1"><v>42</v></c></row>'};
  assert.equal((await read(zip(x),'a.xlsx')).text,'# Öl\nGrüße |  | TRUE | 42\n\n# Heating\nManual');
});
test('html encodings, entities, visibility and limits',async t => {
  const {read} = setup(t); assert.deepEqual(READABLE,['.pdf','.docx','.odt','.pptx','.xlsx','.html','.htm']);
  const s = '<head><title>Heating &amp; Öl</title><style>hidden</style></head><h1>Gr&uuml;&szlig;e</h1><p>Read <a href="x">this</a> &euro; &#x1F525;</p><script>hidden</script><template>hidden</template>';
  const r = await read(s,'a.html'); assert.match(r.text,/Heating & Öl/); assert.match(r.text,/# Grüße/); assert.match(r.text,/Read this € 🔥/); assert.doesNotMatch(r.text,/hidden/);
  assert.match((await read(Buffer.from('<meta charset="windows-1252"><p>\xfc</p>','latin1'),'a.htm')).text,/ü/);
  assert.ok((await read(s,'a.html',{maxChars:15})).text.length <= 15);
});
test('HTML script and style contents cannot swallow closing tags or hide the body',async t => {
  const {read} = setup(t);
  for (const [tag, body] of [['script', 'if (a < b) { run(); }'], ['style', 'p::before { content: "<head><style>"; }']]) {
    const s = `<head><${tag}>${body}</${tag}></head><p>Visible paragraph.</p>`;
    assert.deepEqual(await read(s,'a.html'),{text:'Visible paragraph.'});
  }
  assert.deepEqual(await read('<SCRIPT>"</scripture><style>"; if (a < b) {}</sCrIpT ><p>Still visible.</p>','a.htm'),{text:'Still visible.'});
  assert.deepEqual(await read('<p>Before.</p><script>if (a < b) { hidden(); }','a.html'),{text:'Before.'});
});
test('damaged, truncated, encrypted, ZIP64 and bomb archives',async t => {
  const {read} = setup(t), b = zip({'word/document.xml':'<w:p><w:r><w:t>Heating manual</w:t></w:r></w:p>'},true);
  for (let i=0;i<b.length;i++) assert.ok((await read(b.subarray(0,i),'a.docx')).problem,`at ${i}`);
  const encrypted = Buffer.from(b); encrypted.writeUInt16LE(1,6); assert.ok((await read(encrypted,'a.docx')).problem);
  const zip64 = Buffer.from(b); zip64.writeUInt16LE(65535,zip64.length-12); assert.ok((await read(zip64,'a.docx')).problem);
  const bomb = Buffer.from(b); const central = bomb.readUInt32LE(bomb.length-6); bomb.writeUInt32LE(61*1048576,central+24); assert.ok((await read(bomb,'a.docx')).problem);
});
test('hostile XML is handled quickly',async t => {
  const {read} = setup(t); for (const c of ['<','&']) { const start = performance.now(); await read(zip({'content.xml':c.repeat(5*1048576)},true),'a.odt'); assert.ok(performance.now()-start < 2000); }
});
test('PDF process success, empty, output limit, timeout, password and missing',async t => {
  const {dir,file} = setup(t); fs.writeFileSync(file,'pdf'); const script = path.join(dir,'pdftotext');
  const run = async (body, timeoutMs = 15000) => { fs.writeFileSync(script,`#!/bin/sh\n${body}\n`,{mode:0o755}); return documentText(file,'a.pdf',{pdftotext:script,timeoutMs,maxChars:1000}); };
  assert.equal((await run("printf 'Heating manual\\nSecond line'")).text,'Heating manual\nSecond line');
  assert.match((await run('printf x')).problem,/pictures/);
  assert.match((await run('while :; do printf 12345678901234567890; done')).problem,/too much/);
  assert.match((await run('while :; do :; done', 500)).problem,/too long/);
  assert.match((await run('echo password >&2; exit 1')).problem,/password/);
  assert.match((await documentText(file,'a.pdf',{pdftotext:path.join(dir,'missing')})).problem,/poppler-utils/);
});
test('a tiny file that stands for endless text is cut off early',async t => {
  const {read} = setup(t);
  const sheet = body => ({'xl/workbook.xml':'<sheet name="S" r:id="a"/>','xl/_rels/workbook.xml.rels':rel([['a','worksheets/s1.xml']]),'xl/sharedStrings.xml':`<si><t>${'long '.repeat(40000)}</t></si>`,'xl/worksheets/s1.xml':body});
  const from = Date.now();
  const far = await read(zip(sheet('<row><c r="XFD1"><v>1</v></c></row>'.repeat(40000)),true),'far.xlsx');
  assert.ok(far.text.length > 1e6 && far.text.length <= 5e6,`${far.text.length}`);
  const shared = await read(zip(sheet(`<row>${'<c t="s"><v>0</v></c>'.repeat(9000)}</row>`.repeat(20)),true),'shared.xlsx');
  assert.ok(shared.text.length <= 5e6);
  const spaces = await read(zip({'content.xml':`<text:p>x${'<text:s text:c="1000"/>'.repeat(200000)}x</text:p>`},true),'s.odt');
  assert.ok((spaces.text || '').length <= 5e6);
  assert.ok(Date.now()-from < 15000,`${Date.now()-from} ms`);
  assert.equal((await read(zip(sheet('<row><c r="A1"><v>7</v></c></row>')),'next.xlsx')).text,'# S\n7','the next document starts afresh');
});
