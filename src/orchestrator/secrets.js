// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: recognises credentials by their shape. Files that contain one are not copied
// into a worker's folder, and output is stored with them blacked out. This is a safety net, not
// a guarantee: a password in plain words looks like any other text.
// All patterns must take time in proportion to the text: it comes from repositories, AIs and tests.
const SHAPES = [
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/g,
  /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, // Anthropic, OpenAI
  /\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\btskey-[a-z]+-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
];
// "password = …" and "Authorization: Bearer …": in output only, source code is full of them
const LOOSE = /\b((?:[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY)|authorization)["']?\s*[:=]\s*(?:bearer\s+)?["']?)([^\s"',;]{6,})/gi;

export const hasSecret = (text) => SHAPES.some((re) => { re.lastIndex = 0; return re.test(text); });

// For source code that a worker reads and writes back: only what certainly is a key.
export function hideKeys(text) {
  let s = String(text ?? '');
  for (const re of SHAPES) s = s.replace(re, '[removed]');
  return s;
}
export const redact = (text) => hideKeys(text).replace(LOOSE, '$1[removed]');

// The same for every text inside a structured answer.
export function cleanDeep(v, max = 20000) {
  if (typeof v === 'string') return clean(v, max);
  if (Array.isArray(v)) return v.map((x) => cleanDeep(x, max));
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanDeep(x, max)])) : v;
}

// For the database and the page: no control characters, no secrets, bounded (keeps the end,
// where test runners print their summary).
export function clean(text, max = 20000) {
  const all = String(text ?? '');
  const cut = Math.max(0, all.length - 2 * max - 65536); // of a huge text, only the end is looked at
  let s = redact((cut ? all.slice(cut) : all).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''));
  // a key that was cut in two is not recognised any more: leave out the place where it could be
  if (cut) {
    const end = s.match(/^[\s\S]*-----END (?:[A-Z]+ )*PRIVATE KEY-----/);
    s = s.slice(end ? end[0].length : 4096);
  }
  return cut || s.length > max ? `[… ${Math.max(0, cut + s.length - max)} characters left out]\n${s.slice(-max)}` : s;
}

// A name for a message: characters that can't be seen, or that change the order of the text, in plain view.
export const visible = (text) => String(text).replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu, (x) => `‹U+${x.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}›`);
