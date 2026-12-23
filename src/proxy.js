import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { walk, SseRestorer } from './messages.js';
import { SseTranslator } from './translate.js';

const HOP = ['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'expect', 'keep-alive'];

export async function startProxy({ aliaser, translator = null, upstream = 'https://api.anthropic.com', port = 0 }) {
  const base = new URL(upstream);
  const secret = randomBytes(16).toString('hex'); // keeps other local programs from using the proxy
  const stats = { requests: 0, messages: 0, masked: 0, blocked: 0, warnings: new Set() };

  const fail = (res, status, message) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `cc-alias: ${message}` } }));
  };

  if (translator) translator.warn = (w) => stats.warnings.add(w);

  async function maskBody(buf, type, path) {
    if (!buf.length) return buf;
    if (!/json/i.test(type ?? '')) throw new Error('request body is not JSON, cannot check it');
    const fn = (s) => {
      if (aliaser.hasAlias(s)) stats.warnings.add('An alias already occurs in your own text or files; it will be turned into the real word. Pick a rarer alias.');
      const out = aliaser.mask(s);
      if (out !== s) stats.masked++;
      return out;
    };
    const notes = {
      thinking: (s) => { if (aliaser.hasWord(s)) stats.warnings.add('A signed thinking block holds a real word (session started without cc-alias?). Start a new session.'); },
      binary: () => stats.warnings.add('An image or PDF was sent; cc-alias cannot look inside it.'),
    };
    let body = walk(JSON.parse(buf.toString('utf8')), fn, false, notes);
    if (translator && /\/v1\/messages/.test(path)) body = await translator.outbound(body);
    return Buffer.from(JSON.stringify(body));
  }

  const server = http.createServer(async (req, res) => {
    if (!req.url.startsWith(`/${secret}/`)) return fail(res, 403, 'forbidden');
    const path = req.url.slice(secret.length + 1);
    let body;
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = await maskBody(Buffer.concat(chunks), req.headers['content-type'], path);
      if (aliaser.hasWord(decodeURIComponent(path))) throw new Error('request path holds a real word');
      for (const [k, v] of Object.entries(req.headers)) {
        if (!['authorization', 'x-api-key', 'host'].includes(k) && aliaser.hasWord(String(v))) throw new Error(`header ${k} holds a real word`);
      }
    } catch (e) {
      stats.blocked++;
      return fail(res, 400, `request blocked, nothing was sent (${e instanceof SyntaxError ? 'invalid JSON' : e.message})`);
    }
    stats.requests++;
    if (/\/v1\/messages(\?|$)/.test(path)) stats.messages++;

    const headers = { ...req.headers, 'accept-encoding': 'identity' };
    for (const h of HOP) if (h !== 'accept-encoding') delete headers[h];
    if (body.length) headers['content-length'] = body.length;
    const up = (base.protocol === 'https:' ? https : http).request(
      new URL(base.origin + base.pathname.replace(/\/$/, '') + path), { method: req.method, headers });
    up.on('error', (e) => fail(res, 502, `upstream error (${e.code ?? 'unknown'})`));
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    up.on('response', async (r) => {
      const h = { ...r.headers };
      for (const k of HOP) delete h[k];
      const type = r.headers['content-type'] ?? '';
      try {
        if (r.headers['content-encoding'] && r.headers['content-encoding'] !== 'identity') throw new Error('compressed');
        const write = async (s) => { if (s.length && !res.write(s)) await new Promise((ok) => { res.once('drain', ok); res.once('close', ok); }); };
        if (/event-stream/i.test(type)) {
          res.writeHead(r.statusCode, h);
          const dec = new StringDecoder('utf8'), sse = new SseRestorer(aliaser);
          if (!translator) {
            for await (const c of r) await write(sse.push(dec.write(c)));
            await write(sse.push(dec.end()) + sse.end());
            return res.end();
          }
          // Translating takes time; pings keep the client from treating the stream as dead.
          const ping = setInterval(() => res.write('event: ping\ndata: {"type":"ping"}\n\n'), 5000);
          try {
            const tr = new SseTranslator(translator);
            for await (const c of r) for await (const f of tr.push(dec.write(c))) await write(sse.push(f));
            await write(sse.push(dec.end() + tr.raw) + sse.end());
          } finally { clearInterval(ping); }
          return res.end();
        }
        const chunks = [];
        for await (const c of r) chunks.push(c);
        let out = Buffer.concat(chunks);
        if (/json/i.test(type) && out.length) {
          let msg = JSON.parse(out.toString('utf8'));
          if (translator) msg = await translator.message(msg);
          out = Buffer.from(JSON.stringify(walk(msg, (s) => aliaser.restore(s))));
        }
        res.writeHead(r.statusCode, h);
        res.end(out);
      } catch { fail(res, 502, 'could not read the upstream response'); }
    });
    up.end(body);
  });
  await new Promise((ok, no) => server.once('error', no).listen(port, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${server.address().port}/${secret}`, stats, close: () => { server.closeAllConnections(); server.close(); } };
}
