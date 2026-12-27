// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Pretend language model servers for the tests: Ollama's API and llama.cpp's on one port.
// `state` says how they behave; `state.asked` keeps every chat request they got.
import http from 'node:http';

export async function fakeLlm(over = {}) {
  const state = {
    asked: [], keys: [], closed: 0, delay: 0, loading: 0, tooLongOver: Infinity, broken: false,
    models: [{ name: 'small:4b', size: 3e9, digest: 'd1' }], // Ollama
    experts: {}, // name → number of experts, for /api/show
    remote: {}, // name → remote_host, for /api/show
    llama: [{ id: '/models/Big-Experts-Q4-00001-of-00002.gguf', meta: { size: 20e9 } }],
    ctx: 16384,
    plan: { words: [], from: '', to: '', agent: '' },
    answer: () => ['The answer ', '[1].'],
    ...over,
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const body = raw ? JSON.parse(raw) : null;
      const json = (status, o) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      state.keys.push(req.headers.authorization);
      if (state.key && !url.pathname.startsWith('/api/') && req.headers.authorization !== `Bearer ${state.key}`) return json(401, { error: { message: 'Invalid API Key', type: 'authentication_error' } });
      if (state.limit && url.pathname === '/v1/chat/completions') return json(500, { error: { message: 'model limit reached, try again later', type: 'server_error' } });
      if (state.redirect) { res.writeHead(307, { Location: state.redirect }); res.end(); return; }
      // like the real llama-server: while it loads, it refuses everything
      if (!url.pathname.startsWith('/api/') && state.loading-- > 0) return json(503, { error: { message: 'Loading model', type: 'unavailable_error' } });
      if (url.pathname === '/api/tags') return json(200, { models: state.models });
      if (url.pathname === '/api/show') return json(200, state.vague ? {} : { remote_host: state.remote[body.model], model_info: { 'general.architecture': 'x', 'x.expert_count': state.experts[body.model] ?? 0 } });
      if (url.pathname === '/v1/models') return json(200, { object: 'list', data: state.llama });
      if (url.pathname === '/props' && state.slowProps) await new Promise((ok) => setTimeout(ok, state.slowProps));
      if (url.pathname === '/props') return json(200, { default_generation_settings: { n_ctx: state.ctx } });
      const llama = url.pathname === '/v1/chat/completions';
      if (!llama && url.pathname !== '/api/chat') return json(404, { error: 'not found' });
      state.asked.push({ llama, ...body });
      const size = JSON.stringify(body.messages).length;
      if (size > state.tooLongOver) return llama ? json(400, { error: { message: 'the request exceeds the available context size', type: 'exceed_context_size_error' } }) : json(400, { error: 'input length exceeds the context length' });
      res.on('close', () => { if (!res.writableFinished) state.closed++; });
      res.writeHead(200, { 'Content-Type': llama ? 'text/event-stream' : 'application/x-ndjson' });
      const piece = (text) => (llama ? `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n` : `${JSON.stringify({ message: { content: text }, done: false, ...(state.streamCloud && !body.format ? { remote_host: 'https://ollama.com' } : {}) })}\n`);
      const schema = body.format || body.response_format;
      const plan = typeof state.plan === 'function' ? state.plan(body) : state.plan;
      const parts = schema ? [typeof plan === 'string' ? plan : JSON.stringify(plan)] : state.answer(body);
      for (const p of parts) {
        if (state.delay && !schema) await new Promise((ok) => setTimeout(ok, state.delay));
        if (res.destroyed) return;
        const b = Buffer.from(piece(p)); // cut in the middle, also of a letter of two bytes
        res.write(b.subarray(0, b.length >> 1));
        await new Promise((ok) => setImmediate(ok));
        res.write(b.subarray(b.length >> 1));
      }
      if (state.broken && !schema) { res.destroy(); return; }
      const why = !schema && state.cut ? 'length' : 'stop';
      res.end(llama ? `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: why }] })}\n\ndata: [DONE]\n\n` : `${JSON.stringify({ message: { content: '' }, done: true, done_reason: why })}\n`);
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
