import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { walk, SseRestorer } from './messages.js';
import { SseTranslator } from './translate.js';

const asText = (buf, type) => (!buf.length ? '' : /json|text|event-stream/i.test(type ?? '') ? buf.toString('utf8') : `<${buf.length} bytes>`);
const HOP = ['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'expect', 'keep-alive'];

export async function startProxy({ aliaser, translator = null, recorder = null, upstream = 'https://api.anthropic.com', port = 0 }) {
  const base = new URL(upstream);
  const secret = randomBytes(16).toString('hex'); // keeps other local programs from using the proxy
  const stats = { requests: 0, messages: 0, masked: 0, blocked: 0, warnings: new Set() };

  const fail = (res, status, message) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `cc-alias: ${message}` } }));
  };

  if (translator) translator.warn = (w) => stats.warnings.add(w);

  const noted = new Set(); // aliases already warned about
  async function maskBody(buf, type, path) {
    if (!buf.length) return buf;
    if (!/json/i.test(type ?? '')) throw new Error('request body is not JSON, cannot check it');
    const fn = (s) => {
      const hit = aliaser.findAlias(s);
      if (hit && !noted.has(hit.alias.toLowerCase())) {
        noted.add(hit.alias.toLowerCase());
        // The excerpt is masked, so the warning itself never shows a real word.
        const near = aliaser.mask(s.slice(Math.max(0, hit.index - 40), hit.index + hit.alias.length + 40)).replace(/\s+/g, ' ');
        stats.warnings.add(`The alias "${hit.alias}" also occurs as ordinary text in something this machine sent (a file, command output or fetched page): "…${near}…". cc-alias cannot tell it from the placeholder, so it will be shown as your real word. Pick an alias that exists nowhere else.`);
      }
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
    // Debug record of one exchange. Bodies only: headers hold the credentials and are never recorded.
    const rec = recorder && { kind: 'http', method: req.method, path, req: {}, res: { upstream: '', client: '' } };
    const started = Date.now();
    let saved = false;
    const save = (extra) => { if (rec && !saved) { saved = true; recorder.write({ ...rec, ...extra, ms: Date.now() - started }); } };
    let body;
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      if (rec) rec.req.client = asText(raw, req.headers['content-type']);
      body = await maskBody(raw, req.headers['content-type'], path);
      if (aliaser.hasWord(decodeURIComponent(path))) throw new Error('request path holds a real word');
      for (const [k, v] of Object.entries(req.headers)) {
        if (!['authorization', 'x-api-key', 'host'].includes(k) && aliaser.hasWord(String(v))) throw new Error(`header ${k} holds a real word`);
      }
      if (rec) rec.req.upstream = body.toString('utf8');
    } catch (e) {
      stats.blocked++;
      const why = e instanceof SyntaxError ? 'invalid JSON' : e.message;
      save({ blocked: why });
      return fail(res, 400, `request blocked, nothing was sent (${why})`);
    }
    stats.requests++;
    if (/\/v1\/messages(\?|$)/.test(path)) stats.messages++;

    const headers = { ...req.headers, 'accept-encoding': 'identity' };
    for (const h of HOP) if (h !== 'accept-encoding') delete headers[h];
    if (body.length) headers['content-length'] = body.length;
    const up = (base.protocol === 'https:' ? https : http).request(
      new URL(base.origin + base.pathname.replace(/\/$/, '') + path), { method: req.method, headers });
    up.on('error', (e) => { save({ error: `upstream error (${e.code ?? 'unknown'})` }); fail(res, 502, `upstream error (${e.code ?? 'unknown'})`); });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    up.on('response', async (r) => {
      const h = { ...r.headers };
      for (const k of HOP) delete h[k];
      const type = r.headers['content-type'] ?? '';
      if (rec) Object.assign(rec.res, { status: r.statusCode, type });
      try {
        if (r.headers['content-encoding'] && r.headers['content-encoding'] !== 'identity') throw new Error('compressed');
        const write = async (s) => {
          if (!s.length) return;
          if (rec) rec.res.client += s;
          if (!res.write(s)) await new Promise((ok) => { res.once('drain', ok); res.once('close', ok); });
        };
        const read = (s) => { if (rec) rec.res.upstream += s; return s; };
        if (/event-stream/i.test(type)) {
          res.writeHead(r.statusCode, h);
          const dec = new StringDecoder('utf8'), sse = new SseRestorer(aliaser);
          if (!translator) {
            for await (const c of r) await write(sse.push(read(dec.write(c))));
            await write(sse.push(read(dec.end())) + sse.end());
            res.end();
            return save();
          }
          // Translating takes time; pings keep the client from treating the stream as dead.
          const ping = setInterval(() => res.write('event: ping\ndata: {"type":"ping"}\n\n'), 5000);
          try {
            const tr = new SseTranslator(translator);
            for await (const c of r) for await (const f of tr.push(read(dec.write(c)))) await write(sse.push(f));
            await write(sse.push(read(dec.end()) + tr.raw) + sse.end());
          } finally { clearInterval(ping); }
          res.end();
          return save();
        }
        const chunks = [];
        for await (const c of r) chunks.push(c);
        let out = Buffer.concat(chunks);
        if (rec) rec.res.upstream = asText(out, type);
        if (/json/i.test(type) && out.length) {
          let msg = JSON.parse(out.toString('utf8'));
          if (translator) msg = await translator.message(msg);
          out = Buffer.from(JSON.stringify(walk(msg, (s) => aliaser.restore(s))));
        }
        if (rec) rec.res.client = asText(out, type);
        res.writeHead(r.statusCode, h);
        res.end(out);
        save();
      } catch { save({ error: 'could not read the upstream response' }); fail(res, 502, 'could not read the upstream response'); }
    });
    up.end(body);
  });
  await new Promise((ok, no) => server.once('error', no).listen(port, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${server.address().port}/${secret}`, stats, close: () => { server.closeAllConnections(); server.close(); } };
}
