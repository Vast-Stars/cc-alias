import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Aliaser, Restorer } from '../src/alias.js';
import { walk, SseRestorer } from '../src/messages.js';
import { startProxy } from '../src/proxy.js';

const al = new Aliaser({ acme: 'zorvex', acmecloud: 'plindor', ByteFoo: 'NorthWind' });

test('masks inside domains, file names and identifiers, keeping case', () => {
  assert.equal(al.mask('https://api.acme.com/x acme_report.md AcmeClient ACME_KEY acmecloud 用acme做'),
    'https://api.zorvex.com/x zorvex_report.md ZorvexClient ZORVEX_KEY plindor 用zorvex做');
  assert.equal(al.mask('ByteFoo bytefoo BYTEFOO Bytefoo'), 'NorthWind northwind NORTHWIND Northwind');
});

test('every casing round-trips, in any chunking', () => {
  for (const w of ['acme', 'acmecloud', 'ByteFoo']) for (let m = 0; m < 1 << w.length; m++) {
    const s = [...w.toLowerCase()].map((c, i) => (m >> i) & 1 ? c.toUpperCase() : c).join('');
    for (const t of [s, `a${s}q1.${s}${s}İ`]) {
      const x = al.mask(t);
      assert.ok(!al.hasWord(x));
      assert.equal(al.restore(x), t);
      const r = new Restorer(al);
      assert.equal([...x].map((c) => r.push(c)).join('') + r.flush(), t);
    }
  }
});

test('JSON escapes are not read as letters', () => {
  const t = new Aliaser({ secretco: 'north' });
  const r = new Restorer(t, true);
  const src = JSON.stringify({ a: 'x\north \\north north' });
  assert.deepEqual(JSON.parse([...src].map((c) => r.push(c)).join('') + r.flush()), { a: 'x\north \\secretco secretco' });
});

test('rejects unsafe word lists', () => {
  for (const w of [{ acme: 'myacme' }, { ab: 'zorvex' }, { acme: 'zorvex', other: 'zorvexx' }, { acme: 'a b c' }, { acme: 'zorvex', ACME: 'plindor' }])
    assert.throws(() => new Aliaser(w));
});

test('request walk: masks user data, leaves signed and protocol fields', () => {
  const think = { type: 'thinking', thinking: 'acme', signature: 'xacmex' };
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'xacmex' } };
  const out = walk({ model: 'acme-1', system: [{ type: 'text', text: 'cwd /acme' }], tools: [{ name: 'mcp__acme__go', input_schema: { properties: { acme_id: { type: 'string' } } } }],
    messages: [{ role: 'assistant', content: [think, { type: 'tool_use', id: 'toolu_acme', name: 'Bash', input: { type: 'acme', acme: 1 } }] },
      { role: 'user', content: [img, { type: 'tool_result', tool_use_id: 'toolu_acme', content: 'acme' }, { type: 'document', source: { type: 'text', data: 'acme' } }] }] }, (s) => al.mask(s));
  assert.equal(out.model, 'acme-1');
  assert.equal(out.system[0].text, 'cwd /zorvex');
  assert.equal(out.tools[0].name, 'mcp__zorvex__go');
  assert.ok(out.tools[0].input_schema.properties.zorvex_id);
  assert.deepEqual(out.messages[0].content[0], think);
  assert.deepEqual(out.messages[0].content[1], { type: 'tool_use', id: 'toolu_acme', name: 'Bash', input: { type: 'zorvex', zorvex: 1 } });
  assert.deepEqual(out.messages[1].content[0], img);
  assert.equal(out.messages[1].content[1].content, 'zorvex');
  assert.equal(out.messages[1].content[2].source.data, 'zorvex');
});

const frame = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const collect = (sse) => {
  const got = {};
  for (const f of sse.split('\n\n').filter(Boolean)) {
    const e = JSON.parse(f.split('data: ')[1]);
    if (e.delta) got[e.index] = (got[e.index] ?? '') + (e.delta.text ?? e.delta.partial_json ?? e.delta.thinking);
    if (e.content_block?.name) got.name = e.content_block.name;
  }
  return got;
};
function sampleStream(n) {
  const cut = (s) => s.match(new RegExp(`[^]{1,${n}}`, 'g'));
  const block = (index, content_block, type, field, s) => frame({ type: 'content_block_start', index, content_block }) +
    cut(s).map((x) => frame({ type: 'content_block_delta', index, delta: { type, [field]: x } })).join('') + frame({ type: 'content_block_stop', index });
  return block(0, { type: 'thinking', thinking: '' }, 'thinking_delta', 'thinking', 'zorvex') +
    block(1, { type: 'text', text: '' }, 'text_delta', 'text', '看 api.zorvex.com 和 Zorvex') +
    block(2, { type: 'tool_use', id: 't', name: 'mcp__zorvex__go', input: {} }, 'input_json_delta', 'partial_json', JSON.stringify({ command: 'cat "zorvex_a.md"\n curl api.zorvex.com' }));
}
const check = (got) => {
  assert.equal(got[0], 'zorvex');
  assert.equal(got[1], '看 api.acme.com 和 Acme');
  assert.deepEqual(JSON.parse(got[2]), { command: 'cat "acme_a.md"\n curl api.acme.com' });
  assert.equal(got.name, 'mcp__acme__go');
};

test('stream restore for every delta size and network split', () => {
  for (let n = 1; n < 12; n++) for (const net of [1, 7, 64, 1e6]) {
    const s = sampleStream(n), r = new SseRestorer(al);
    let out = '';
    for (let i = 0; i < s.length; i += net) out += r.push(s.slice(i, i + net));
    check(collect(out + r.end()));
  }
});

test('proxy end to end; bad requests are never forwarded', async () => {
  const seen = [];
  const up = http.createServer(async (q, r) => {
    let b = ''; for await (const c of q) b += c;
    seen.push({ url: q.url, body: b, auth: q.headers.authorization });
    r.writeHead(200, { 'content-type': 'text/event-stream' });
    const buf = Buffer.from(sampleStream(3)); // split inside multi-byte characters
    for (let i = 0; i < buf.length; i += 101) r.write(buf.subarray(i, i + 101));
    r.end();
  });
  await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
  const p = await startProxy({ aliaser: al, upstream: `http://127.0.0.1:${up.address().port}/base` });
  try {
    const post = (url, body, type = 'application/json') => fetch(url, { method: 'POST', headers: { 'content-type': type, authorization: 'Bearer k' }, body });
    const r = await post(`${p.url}/v1/messages?beta=true`, JSON.stringify({ messages: [{ role: 'user', content: 'ping acme.com' }] }));
    check(collect(await r.text()));
    assert.equal(seen[0].url, '/base/v1/messages?beta=true');
    assert.equal(seen[0].auth, 'Bearer k');
    assert.match(seen[0].body, /ping zorvex\.com/);
    assert.equal(p.stats.warnings.size, 0);
    await (await post(`${p.url}/v1/messages`, JSON.stringify({ messages: [{ role: 'user', content: 'acme docs mention [Zorvex](/x/Zorvex) twice' }] }))).text();
    await (await post(`${p.url}/v1/messages`, JSON.stringify({ messages: [{ role: 'user', content: 'zorvex again' }] }))).text();
    assert.equal(p.stats.warnings.size, 1); // once per alias, and the excerpt shows no real word
    assert.match([...p.stats.warnings][0], /^The alias "Zorvex" also occurs .*"…zorvex docs mention \[Zorvex\]/);
    assert.equal((await post(`${p.url}/v1/messages`, '{bad acme')).status, 400);
    assert.equal((await post(`${p.url}/v1/files`, 'acme', 'text/plain')).status, 400);
    assert.equal((await post(new URL('/v1/messages', p.url), '{}')).status, 403);
    const h = await fetch(`${p.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-team': 'acme' }, body: '{}' });
    assert.equal(h.status, 400);
    assert.equal(seen.length, 3);
  } finally { p.close(); up.closeAllConnections(); up.close(); }
});
