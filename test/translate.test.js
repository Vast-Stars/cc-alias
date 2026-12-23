import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Aliaser } from '../src/alias.js';
import { LlmTranslator } from '../src/llm.js';
import { Translator, SseTranslator } from '../src/translate.js';
import { DEFAULTS } from '../src/config.js';
import { startProxy } from '../src/proxy.js';
import { analyze, render } from '../src/report.js';

const DICT = { '設計': 'diseño', '資料': 'documentos', '設計資料': 'documentos de diseño', '新しい': 'nuevo', 'フォルダ': 'carpeta', '設計の説明': 'descripción del diseño', 'の設計': 'diseño de', '更新': 'actualizar',
  'エラーが発生しました': 'Se produjo un error', '⟦0⟧を読んで': 'Lee ⟦0⟧', '新しい説明': 'nueva descripción', '完了しました': 'Terminado', 'デザイン': 'diseño', '⟦0⟧を更新しました。': 'He actualizado ⟦0⟧.' };
const BACK = Object.fromEntries(Object.entries(DICT).map(([a, b]) => [b, a]));
const fake = () => ({ calls: [], async translate(items, from, _to, ok) {
  this.calls.push({ from, items });
  return items.map((x, i) => { const r = from === 'Japanese' ? DICT[x] ?? `es${[...x].map((c) => c.codePointAt(0).toString(36)).join('')}${(x.match(/⟦\d+⟧/g) ?? []).join('')}` : BACK[x] ?? x; return ok(r, i) ? r : null; });
} });
const make = (o = {}) => new Translator({ source: 'Japanese', target: 'Spanish', llm: fake(), words: new Aliaser({}), ...o });
const turn = (name, result, input = {}) => ({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'u1', name, input }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: result }] }] });
const JA = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]/u;

test('mixed paths: only Japanese parts change, and they come back exactly', async () => {
  const tr = make();
  for (const p of ['/Users/me/設計資料/api_v2.md', '/Users/me/src/設計_v2/README.md', '~/新しい フォルダ/設計.md', 'src/第3章.md', 'src/プロジェクト'.normalize('NFD') + '/a.ts', 'a/デザイン/設計/b.md']) {
    const out = (await tr.outbound(turn('Read', 'x', { file_path: p }))).messages[0].content[0].input.file_path;
    assert.ok(!JA.test(out), out);
    assert.equal(tr.restoreNames(out), p);
    assert.equal(tr.restoreNames(`cat "${out}" && ls ${out}`), `cat "${p}" && ls ${p}`);
    if (p.startsWith('/Users')) assert.match(out, /^\/Users\/me\/.*\.md$/);
  }
});

test('names in a listing match the same names in paths and prose', async () => {
  const tr = make();
  const ls = (await tr.outbound(turn('Bash', 'README.md\n設計\n設計資料.md', { command: 'cd x && ls' }))).messages[1].content[0].content.split('\n');
  assert.equal(ls[0], 'README.md');
  assert.equal((await tr.toolIn('a', 'Bash', { command: `cd ${ls[1]} && cat ../${ls[2]}` })).command, 'cd 設計 && cat ../設計資料.md');
  const said = (await tr.outbound({ messages: [{ role: 'user', content: '設計資料.mdを読んで' }] })).messages[0].content;
  assert.equal(said, `Lee ${ls[2]}`);
});

test('two source words with one translation stay distinct', async () => {
  const tr = make();
  const out = (await tr.outbound(turn('Read', '設計\nデザイン'))).messages[1].content[0].content;
  assert.equal(new Set(out.split('\n')).size, 2);
  assert.equal(tr.restoreKnown(out), '設計\nデザイン');
});

test('Edit: old_string is the exact file text, new_string keeps untouched lines and code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-alias-')), file = path.join(dir, '設計.js');
  const src = '// APIの設計\nconst a = "設計"; // 設計の説明\nthrow new Error("エラーが発生しました");\n';
  fs.writeFileSync(file, src);
  const tr = make();
  const numbered = src.trimEnd().split('\n').map((l, i) => `${i + 1}\t${l}`).join('\n');
  const o = await tr.outbound(turn('Read', numbered, { file_path: file }));
  const seen = o.messages[1].content[0].content.split('\n').map((l) => l.replace(/^\d+\t/, ''));
  assert.ok(!JA.test(seen.join('')));
  const r = await tr.toolIn('e', 'Edit', { file_path: o.messages[0].content[0].input.file_path,
    old_string: seen.join('\n'), new_string: [seen[0], 'const b = foo(1); // nueva descripción', seen[2]].join('\n') });
  assert.equal(r.file_path, file);
  assert.equal(r.old_string, src.trimEnd());
  assert.equal(r.new_string, '// APIの設計\nconst b = foo(1); // 新しい説明\nthrow new Error("エラーが発生しました");');
  const part = await tr.toolIn('f', 'Edit', { file_path: file, old_string: seen[1].slice(6), new_string: 'x' });
  assert.equal(part.old_string, 'a = "設計"; // 設計の説明');
  fs.rmSync(dir, { recursive: true });
});

test('history is sent back exactly as the model wrote it; nothing is translated twice', async () => {
  const tr = make();
  const input = { file_path: 'a.md', content: 'nueva descripción' };
  const restored = await tr.toolIn('u1', 'Write', input);
  assert.equal(restored.content, '新しい説明');
  const text = await tr.textIn('Terminado');
  await tr.blockIn('Terminado', text);
  const n = tr.llm.calls.length;
  const out = await tr.outbound({ messages: [{ role: 'assistant', content: [{ type: 'text', text }, { type: 'tool_use', id: 'u1', name: 'Write', input: { ...restored, extra: true } }] }] });
  assert.deepEqual(out.messages[0].content, [{ type: 'text', text: 'Terminado' }, { type: 'tool_use', id: 'u1', name: 'Write', input: { ...input, extra: true } }]);
  assert.equal(tr.llm.calls.length, n);
});

test('commands never reach the LLM; signed blocks stay untouched', async () => {
  const tr = make();
  assert.equal((await tr.toolIn('b', 'Bash', { command: 'rm nuevo && echo "Terminado"' })).command, 'rm nuevo && echo "Terminado"');
  assert.equal(tr.llm.calls.length, 0);
  const t = { type: 'thinking', thinking: '設計', signature: 's' };
  assert.deepEqual((await tr.outbound({ messages: [{ role: 'assistant', content: [t] }] })).messages[0].content[0], t);
});

test('memory survives a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-alias-')), memoryFile = path.join(dir, 'm.jsonl');
  const body = turn('Bash', '設計\n更新', { command: 'ls 設計資料/' });
  const a = await make({ memoryFile }).outbound(body);
  const tr = make({ memoryFile });
  assert.deepEqual(await tr.outbound(body), a);
  assert.equal(tr.llm.calls.length, 0);
  assert.equal(fs.statSync(memoryFile).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true });
});

test('slashes in prose are not paths; parallel requests share translations', async () => {
  const tr = make();
  const body = { messages: [{ role: 'user', content: '資料/設計/更新' }] };
  const [a, b] = await Promise.all([tr.outbound(body), tr.outbound(body)]);
  assert.deepEqual(a, b);
  assert.equal(tr.mem.name.size, 0);
  assert.equal(tr.llm.calls.length, 1);
});

test('good translations are kept when another one fails', async () => {
  const tr = make(), real = tr.llm.translate.bind(tr.llm);
  tr.llm.translate = async (...a) => (await real(...a)).map((r, i) => (a[0][i] === '更新' ? null : r));
  await assert.rejects(tr.outbound(turn('Read', '設計\n更新')));
  assert.equal(tr.mem.run.get('設計'), 'diseño');
});

test('cat and Read show the same text for the same file', async () => {
  const tr = make(), f = '// 設計の説明\nx = 1\n設計';
  const a = (await tr.outbound(turn('Read', f))).messages[1].content[0].content;
  assert.equal((await tr.outbound(turn('Bash', f, { command: 'cat a.js' }))).messages[1].content[0].content, a);
  assert.match((await tr.outbound(turn('Bash', f, { command: 'ls && cat a.js' }))).messages[1].content[0].content, /^\/\/ descripción del diseño\n/);
});

test('default pair: Simplified Chinese to American English', async () => {
  const { source, target, enabled } = DEFAULTS.translate;
  assert.deepEqual([source, target, enabled], ['Simplified Chinese', 'American English', false]);
  const dict = { '设计资料': 'design documents', '读取⟦0⟧': 'Read ⟦0⟧' };
  const tr = make({ source, target, llm: { translate: async (items) => items.map((x) => dict[x] ?? null) } });
  const out = (await tr.outbound({ messages: [{ role: 'user', content: '读取/Users/me/设计资料/api_v2.md' }] })).messages[0].content;
  assert.match(out, /^Read \/Users\/me\/design_documents_[a-z]{5}\/api_v2\.md$/);
  assert.equal(tr.restoreNames(out), 'Read /Users/me/设计资料/api_v2.md');
});

test('source language must have its own script', () => {
  assert.throws(() => make({ source: 'English' }), /not supported/);
  assert.throws(() => make({ target: '' }), /target/);
  make({ source: 'zh', target: 'English' });
});

const listen = (h) => new Promise((ok) => { const s = http.createServer(h); s.listen(0, '127.0.0.1', () => ok([s, `http://127.0.0.1:${s.address().port}`])); });
const readAll = async (q) => { let b = ''; for await (const c of q) b += c; return b; };

test('end to end with both rules, over HTTP; a failing service blocks the request', async () => {
  let down = false; const asked = [], sent = [];
  const [llm, llmURL] = await listen(async (q, r) => {
    const b = JSON.parse(await readAll(q)); asked.push({ auth: q.headers.authorization, model: b.model, text: b.messages[1].content });
    if (down) { r.writeHead(500); return r.end(); }
    const { items } = JSON.parse(b.messages[1].content);
    const back = /from Spanish/.test(b.messages[0].content);
    r.end(JSON.stringify({ choices: [{ message: { content: '```json\n' + JSON.stringify({ items: items.map((x) => (back ? BACK : DICT)[x] ?? x.replace(/\p{sc=Han}|\p{sc=Hiragana}|\p{sc=Katakana}/gu, 'x')) }) + '\n```' } }] }));
  });
  const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const [up, upURL] = await listen(async (q, r) => {
    const body = JSON.parse(await readAll(q)); sent.push(body);
    const name = body.messages[0].content[1].text.replace('Lee ', '');
    r.writeHead(200, { 'content-type': 'text/event-stream' });
    const block = (index, cb, type, f, s) => ev({ type: 'content_block_start', index, content_block: cb }) + s.match(/[^]{1,3}/g).map((x) => ev({ type: 'content_block_delta', index, delta: { type, [f]: x } })).join('') + ev({ type: 'content_block_stop', index });
    const all = Buffer.from(block(0, { type: 'text', text: '' }, 'text_delta', 'text', `Terminado\n\nHe actualizado \`${name}\`.`) +
      block(1, { type: 'tool_use', id: 't9', name: 'Bash', input: {} }, 'input_json_delta', 'partial_json', JSON.stringify({ command: `cat ${name} | grep zorvex` })) + ev({ type: 'message_stop' }));
    for (let i = 0; i < all.length; i += 97) r.write(all.subarray(i, i + 97));
    r.end();
  });
  const aliaser = new Aliaser({ acme: 'zorvex' });
  const translator = new Translator({ source: 'Japanese', target: 'Spanish', words: aliaser, llm: new LlmTranslator({ baseURL: `${llmURL}/v1/`, model: 'm', apiKey: 'k' }) });
  const recs = [{ meta: { words: { acme: 'zorvex' }, translate: { enabled: true, source: 'Japanese', target: 'Spanish' } } }];
  translator.llm.onCall = (c) => recs.push({ kind: 'translate', ...c });
  const p = await startProxy({ aliaser, translator, recorder: { write: (r) => recs.push(r) }, upstream: upURL });
  const post = (text) => fetch(`${p.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'c', messages: [{ role: 'user', content: [{ type: 'text', text: 'acmeの設計' }, { type: 'text', text }] }] }) });
  try {
    const out = await (await post('acme_設計.mdを読んで')).text();
    const got = ['', ''];
    for (const f of out.split('\n\n').filter(Boolean)) { const e = JSON.parse(f.split('data: ')[1]); if (e.delta) got[e.index] += e.delta.text ?? e.delta.partial_json; }
    assert.equal(got[0], '完了しました\n\n`acme_設計.md`を更新しました。');
    assert.deepEqual(JSON.parse(got[1]), { command: 'cat acme_設計.md | grep acme' });
    assert.ok(!JA.test(JSON.stringify(sent)) && !/acme/i.test(JSON.stringify(sent)));
    assert.ok(!/acme/i.test(JSON.stringify(asked)));
    assert.deepEqual([asked[0].auth, asked[0].model], ['Bearer k', 'm']);
    const a = analyze(recs);
    assert.deepEqual([a.ok, a.total.leaks, a.total.sourceLeft, a.total.residual, a.total.requests], [true, 0, 0, 0, 1]);
    assert.ok(a.translate.length >= 2 && a.total.restoredIn > 0);
    assert.match(render(a), /翻译接口/);
    assert.ok(!JSON.stringify(recs).includes('Bearer'));
    down = true;
    const r = await post('更新');
    assert.equal(r.status, 400);
    assert.match((await r.json()).error.message, /HTTP 500/);
    assert.equal(sent.length, 1);
    assert.match(recs.at(-1).blocked, /HTTP 500/);
    assert.equal(analyze(recs).total.blocked, 1);
  } finally { p.close(); for (const s of [llm, up]) { s.closeAllConnections(); s.close(); } }
});
