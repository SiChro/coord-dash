// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Web API of accounts: /api/me (everybody, about themselves) and /api/accounts (the main account).
import { MIN_PASSWORD, PRESETS } from './accounts.js';
import { pagesOf } from './gate.js';
import { parseCookies, readJson, send } from './http.js';

// tried(visitor, target, check): limits how often a password may be tried. chosen(): agents and models to choose from.
export function accountRoutes(cfg, { endOther, accounts, people, logins, actions, sameOrigin, tried, chosen }) {
  const view = (me) => ({ ...me.view(), pages: pagesOf(me), minPassword: MIN_PASSWORD, ...(me.owner ? {} : { maxMB: me.maxMB }) });
  // → true if the request was for here
  return async (req, res, url, me) => {
    const p = url.pathname;
    if (!/^\/api\/(me|accounts)(\/|$)/.test(p)) return false;
    const done = (status, body) => { send(res, status, body); return true; };
    if (req.method === 'GET') {
      if (p === '/api/me') return done(200, { ...view(me), ...(me.owner ? {} : { usedMB: Math.round(people.used(me.id) / 1024 / 1024) }) });
      if (p === '/api/accounts' && me.owner) {
        return done(200, { accounts: accounts.list().map((a) => ({ ...a, logins: logins.count(a.id), usedMB: Math.round(people.used(a.id) / 1024 / 1024) })), presets: PRESETS, ...await chosen() });
      }
      return done(404, { error: 'not found' });
    }
    if (req.method !== 'POST') return done(405, { error: 'method not allowed' });
    if (!sameOrigin(req)) return done(403, { error: 'bad origin' });
    const body = await readJson(req);
    try {
      if (p === '/api/me/password') {
        if (me.owner) return done(400, { error: 'The password of the main account is changed on the machine itself: run node setup.js there.' });
        await tried('', `change ${me.id}`, async () => { await accounts.choose(me.id, body.old, body.password); return true; });
        logins.others((parseCookies(req.headers.cookie).cd_session || '').split('.')[1], me.id);
        endOther(me, req);
        actions.write(req, { action: 'password' });
        return done(200, { ok: true });
      }
      if (!me.owner) return done(403, { error: 'Only the main account manages accounts.' }); // the gate has said so before
      if (p === '/api/accounts/create') {
        const r = await accounts.create(body);
        actions.write(req, { action: 'account-create', what: accounts.get(r.id).name });
        return done(200, r);
      }
      const { name } = accounts.get(body.id);
      if (p === '/api/accounts/save') {
        accounts.update(body);
        actions.write(req, { action: body.blocked === true ? 'account-block' : 'account-change', what: name });
        return done(200, { ok: true });
      }
      if (p === '/api/accounts/password') {
        const password = await accounts.reset(body.id);
        actions.write(req, { action: 'account-password', what: name });
        return done(200, { password });
      }
      if (p === '/api/accounts/logout') {
        const ended = logins.others(null, body.id);
        accounts.onChange(body.id);
        actions.write(req, { action: 'account-logout', what: name });
        return done(200, { ended });
      }
      if (p === '/api/accounts/delete') {
        if (body.name !== name) return done(400, { error: 'Write the name of the account to delete it.' });
        accounts.remove(body.id);
        actions.write(req, { action: 'account-delete', what: name });
        return done(200, { ok: true });
      }
      return done(404, { error: 'not found' });
    } catch (e) {
      if (!e.status) throw e;
      return done(e.status, { error: e.message });
    }
  };
}
