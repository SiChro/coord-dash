// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// The name of a chat until somebody gives it a better one: the first words of its first message,
// without what was put in from the "+" menu (the end of a terminal).
export function firstWords(text, max) {
  const line = (s) => s.replace(/\s+/g, ' ').trim();
  return [...(line(text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/^\s*Terminal of \S+:/gm, ' ')) || line(text))].slice(0, max).join('');
}
