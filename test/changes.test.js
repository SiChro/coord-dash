// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, deferred, response } from './fixtures/page.mjs';

const summary = (path) => ({ path, timeZone: 'UTC', branch: {}, files: [], worktrees: [], commits: [] });
const since = { marked: false, commits: [], files: [], replies: [] };
test('Changes ignores old project summaries and failures, including A to B to A', async () => {
  for (const fail of [false, true]) {
    const p = page('changes');
    p.run("roots = [{ id: 'A' }, { id: 'B' }]");
    const old = deferred();
    const urls = [];
    p.ctx.fetch = (url) => { urls.push(url); return urls.length === 1 ? old.promise : Promise.resolve(response(url.includes('/since?') ? since : summary('new A'))); };
    p.$('root').value = 'A';
    const first = p.run('loadAll()');
    p.$('root').value = 'B';
    await p.run('loadAll()');
    p.$('root').value = 'A';
    await p.run('loadAll()');
    if (fail) old.reject(new Error('old error')); else old.resolve(response(summary('old A')));
    await first;
    assert.equal(p.$('cinfo').textContent, 'new A');
    assert.doesNotMatch(p.$('now-body').textContent, /old error/);
    assert.equal(urls.filter((u) => u.includes('/since?')).length, 2);
  }
});

test('Changes ignores a late since response or failure after switching project', async () => {
  for (const fail of [false, true]) {
    const p = page('changes');
    const old = deferred();
    p.$('root').value = 'A';
    p.ctx.fetch = () => old.promise;
    const first = p.run('loadSince()');
    p.$('root').value = 'B';
    p.ctx.fetch = async () => response(since);
    await p.run('loadSince()');
    const text = p.$('since-body').textContent;
    if (fail) old.reject(new Error('old error')); else old.resolve(response({ ...since, files: ['old.txt'] }));
    await first;
    assert.equal(p.$('since-body').textContent, text);
  }
});
