// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Draws public/icon-*.png (home screen icons) like public/icon.svg, but without rounded corners:
// phones cut the shape themselves. No dependencies. Run: node scripts/icons.mjs
import fs from 'node:fs';
import zlib from 'node:zlib';

const BG = [0x16, 0x18, 0x1d];
const FG = [0x7d, 0xd3, 0xa8];
// distance to a rounded rectangle's edge (negative inside), in the units of the 32 × 32 drawing
const edge = (x, y, [l, t, w, h, r]) => {
  const dx = Math.abs(x - l - w / 2) - w / 2 + r;
  const dy = Math.abs(y - t - h / 2) - h / 2 + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
};
const PANELS = [[4, 7, 11, 18, 2], [17, 7, 11, 18, 2]]; // drawn 2 wide, like the svg's strokes

function png(size) {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = ((x + 0.5) * 32) / size;
    const v = ((y + 0.5) * 32) / size;
    const d = Math.min(...PANELS.map((p) => Math.abs(edge(u, v, p)) - 1)); // < 0: on a line
    const a = Math.min(1, Math.max(0, 0.5 - (d * size) / 32));
    for (let c = 0; c < 3; c++) raw[y * (size * 3 + 1) + 1 + x * 3 + c] = Math.round(BG[c] + (FG[c] - BG[c]) * a);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2, 0, 0, 0], 8); // 8 bit, RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
for (const size of [180, 192, 512]) fs.writeFileSync(new URL(`../public/icon-${size}.png`, import.meta.url), png(size));
