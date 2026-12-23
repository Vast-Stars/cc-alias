import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Aliaser } from '../src/alias.js';
import { startProxy } from '../src/proxy.js';
import { openRecorder, readLog } from '../src/debug.js';
import { analyze, render } from '../src/report.js';

const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const block = (index, content_block, type, field, s) => ev({ type: 'content_block_start', index, content_block }) +
  s.match(/[^]{1,4}/g).map((x) => ev({ type: 'content_block_delta', index, delta: { type, [field]: x } })).join('') + ev({ type: 'content_block_stop', index });
const reply = block(0, { type: 'thinking', thinking: '' }, 'thinking_delta', 'thinking', 'about zorvex') +
  block(1, { type: 'text', text: '' }, 'text_delta', 'text', 'See api.zorvex.com <b>') +
  block(2, { type: 'tool_use', id: 't', name: 'Bash', input: {} }, 'input_json_delta', 'partial_json', JSON.stringify({ command: 'cat zorvex_a.md' }));

// One good request and one blocked request through a recording proxy.
async function record() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-alias-'));
  const up = http.createServer(async (q, r) => { for await (const _ of q); r.writeHead(200, { 'content-type': 'text/event-stream' }); r.end(reply); });
  await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
  const words = { acme: 'zorvex' };
  const recorder = openRecorder(path.join(dir, 'debug'), 'session', { version: 't', words, translate: { enabled: false } });
  const p = await startProxy({ aliaser: new Aliaser(words), recorder, upstream: `http://127.0.0.1:${up.address().port}` });
  const post = (body) => fetch(`${p.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer topsecret' }, body });
  try {
    await (await post(JSON.stringify({ model: 'm', system: 'cwd /acme', messages: [{ role: 'user', content: [{ type: 'text', text: 'open Acme_a.md <script>alert(1)</script>' }] }] }))).text();
    await (await post('{bad acme')).text();
  } finally { p.close(); up.closeAllConnections(); up.close(); }
  return { dir, file: recorder.file, records: readLog(recorder.file) };
}

test('the recorder keeps both sides of an exchange, and no credentials', async () => {
  const { dir, file, records } = await record();
  const [meta, ok, blocked] = records;
  assert.equal(meta.meta.words.acme, 'zorvex');
  assert.match(ok.req.client, /Acme_a\.md/);
  assert.ok(!/acme/i.test(ok.req.upstream) && /Zorvex_a\.md/.test(ok.req.upstream));
  assert.equal(ok.res.status, 200);
  assert.ok(ok.res.upstream.length && ok.res.client.length);
  assert.deepEqual([blocked.blocked, blocked.req.client, blocked.req.upstream], ['invalid JSON', '{bad acme', undefined]);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('topsecret'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  fs.rmSync(dir, { recursive: true });
});

test('analysis passes a clean log and catches a leak or an alias left behind', async () => {
  const { dir, records } = await record();
  const a = analyze(records);
  assert.deepEqual(a.total, { requests: 1, maskedOut: 2, leaks: 0, skipped: 0, sourceLeft: 0, restoredIn: 2, residual: 0, thinkingAlias: 1, blocked: 1 });
  assert.ok(a.ok);
  assert.deepEqual(a.exchanges[0].blocks.map((b) => [b.type, b.machine === b.model]), [['thinking', true], ['text', false], ['tool_use', false]]);
  const leak = structuredClone(records);
  leak[1].req.upstream = leak[1].req.client;
  assert.deepEqual([analyze(leak).ok, analyze(leak).total.leaks], [false, 2]);
  const left = structuredClone(records);
  left[1].res.client = left[1].res.upstream;
  assert.deepEqual([analyze(left).ok, analyze(left).total.residual], [false, 2]);
  const failed = [...records, { kind: 'check', name: 'x', ok: false }];
  assert.equal(analyze(failed).ok, false);
  fs.rmSync(dir, { recursive: true });
});

test('the page escapes everything and marks both sides', async () => {
  const { dir, records } = await record();
  const html = render(analyze([...records, { kind: 'run', prompt: 'read <i>acme</i>', output: 'done' }]), 'x.jsonl');
  assert.ok(!/<script|<i>/.test(html));
  assert.match(html, /&lt;script&gt;alert\(1\)/);
  assert.match(html, /open <mark class="real">Acme<\/mark>_a\.md/);
  assert.match(html, /open <mark class="alias">Zorvex<\/mark>_a\.md/);
  assert.match(html, /api\.<mark class="real">acme<\/mark>\.com &lt;b&gt;/);
  assert.match(html, /cat <mark class="alias">zorvex<\/mark>_a\.md/);
  assert.match(html, /read &lt;i&gt;<mark class="real">acme<\/mark>/);
  assert.ok(!/https?:\/\//.test(html)); // nothing is loaded from the network
  assert.match(html, /① 替换<\/b><i class="line right">[^]*② 模型处理[^]*<i class="line left"><\/i><b>③ 还原/);
  assert.equal(html.split('② 模型处理').length, 2); // only where a request has both directions
  assert.ok(!html.includes('这次自检用的是'));
  const demo = analyze([{ meta: { ...records[0].meta, source: 'demo' } }, ...records.slice(1)]);
  assert.match(render(demo), /这次自检用的是内置的虚构词/);
  fs.rmSync(dir, { recursive: true });
});

test('debug switch and report command', async () => {
  const { dir, file } = await record();
  const env = { ...process.env, CC_ALIAS_CONFIG: path.join(dir, 'words.json') };
  const run = (...a) => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/cc-alias.js', import.meta.url)), ...a], { env, encoding: 'utf8' });
  assert.match(run('debug').stdout, /^debug: off/);
  assert.match(run('debug', 'on').stdout, /^debug: on/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).debug.enabled, true);
  assert.match(run('debug', 'off').stdout, /^debug: off/);
  const html = file.replace(/\.jsonl$/, '.html');
  assert.equal(run('debug', 'report').stdout.trim(), `report: ${html}`);
  assert.equal(fs.statSync(html).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(html, 'utf8'), /cc-alias 流量报告/);
  assert.equal(run('debug', 'nope').status, 1);
  fs.rmSync(dir, { recursive: true });
});
