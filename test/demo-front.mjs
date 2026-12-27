// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Only for the demo in Docker (test/docker-demo.sh): stands in front of coord-dash and logs in by
// itself, so that nobody has to type a password to look at made-up data. coord-dash itself has no
// such switch.   node demo-front.mjs PORT TARGET_PORT PASSWORD
import http from 'node:http';

const [port, target, password] = process.argv.slice(2);
let cookie = '';
const login = () => new Promise((ok) => {
  const r = http.request({ host: '127.0.0.1', port: target, path: '/api/login', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Coord-Dash': '1' } }, (a) => {
    cookie = a.headers['set-cookie']?.[0].split(';')[0] || '';
    a.resume().on('end', () => ok(!!cookie));
  });
  r.on('error', () => ok(false));
  r.end(JSON.stringify({ password }));
});
while (!await login()) await new Promise((ok) => setTimeout(ok, 300));

http.createServer((req, res) => {
  // other web pages must not get in by giving this computer a name of their own
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) { res.writeHead(403).end(); return; }
  if (req.url === '/api/logout') { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}'); return; }
  if (req.url.split('?')[0] === '/login') { res.writeHead(302, { Location: '/overview' }).end(); return; }
  const up = http.request({ host: '127.0.0.1', port: target, path: req.url, method: req.method, headers: { ...req.headers, cookie } }, (a) => {
    if (a.statusCode === 401) login();
    res.writeHead(a.statusCode, a.headers);
    a.pipe(res);
  });
  up.on('error', () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
  res.on('close', () => up.destroy());
  req.pipe(up);
}).listen(port);
