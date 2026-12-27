// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Dates and times in the configured time zone (the server may run in UTC).

const formats = new Map();
function fmt(tz) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    formats.set(tz, f);
  }
  return f;
}

// { date: 'YYYY-MM-DD', time: 'HH:MM' } of `when` in time zone `tz`.
export function zoned(when, tz) {
  const p = Object.fromEntries(fmt(tz).formatToParts(when).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Whole days from date a to date b ('YYYY-MM-DD'), b - a.
export function daysBetween(a, b) {
  const t = (s) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((t(b) - t(a)) / 86400e3);
}

// The day `n` days after date d (before it, if n is negative).
export const addDays = (d, n) => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)) + n)).toISOString().slice(0, 10);

// The moment (ms) when clocks in time zone tz show `date` `time`. A time skipped when summer
// time begins: an hour later; one that comes twice: the first.
export function instantOf(date, time, tz) {
  const wall = Date.parse(`${date}T${time}:00Z`);
  const offset = (ms) => { const z = zoned(new Date(ms), tz); return Date.parse(`${z.date}T${z.time}:00Z`) - Math.floor(ms / 60e3) * 60e3; };
  const a = wall - offset(wall - 86400e3); // with the offset before a change, if there is one that day
  const b = wall - offset(wall + 86400e3);
  for (const t of [Math.min(a, b), Math.max(a, b)]) if (t + offset(t) === wall) return t;
  return Math.max(a, b);
}
