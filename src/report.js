// Turns a debug log into one self-contained HTML page (no scripts, no network).
// Everything taken from the log is escaped: model output and tool results are untrusted text.
import { walk } from './messages.js';
import { scriptsOf } from './translate.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const count = (s, re) => (re && s ? (s.match(re) ?? []).length : 0);
const parse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
const isMessages = (p) => /\/v1\/messages(\?|$)/.test(p ?? '');
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}… （共 ${s.length} 字）` : s);

function matchers(meta) {
  const pairs = Object.entries(meta.words ?? {});
  const any = (list, tail = '') => (list.length ? `(?:${[...list].sort((a, b) => b.length - a.length).map(reEsc).join('|')})${tail}` : null);
  const word = any(pairs.map(([a]) => a)), alias = any(pairs.map(([, b]) => b), '(?:q[0-9a-f]+q)?');
  const scripts = meta.translate?.enabled ? scriptsOf(meta.translate.source) : null;
  const source = scripts ? `[${scripts.map((s) => `\\p{sc=${s}}`).join('')}]+` : null;
  const re = (src) => (src ? new RegExp(src, 'giu') : null);
  return { word: re(word), alias: re(alias), source: re(source), machine: re([word, source].filter(Boolean).join('|')) };
}

// Counts matches in the parts of a JSON body that the proxy rewrites: not model names, ids, signed or binary data.
function countIn(text, re) {
  if (!re || !text) return 0;
  const body = parse(text);
  if (body === undefined) return count(text, re);
  let n = 0;
  walk(body, (s) => { n += count(s, re); return s; });
  return n;
}

const label = (role, type, tool) => ({
  'user/text': '用户消息',
  'system/text': '系统消息',
  'user/tool_result': `工具结果${tool ? ` · ${tool}` : ''}`,
  'assistant/text': '助手回复（历史）',
  'assistant/tool_use': `工具调用（历史）${tool ? ` · ${tool}` : ''}`,
}[`${role}/${type}`] ?? `${role} · ${type}`);

// Every string value of a request body, in order, with a note on where it sits.
function leaves(body) {
  const tools = new Map(), out = [];
  for (const m of body?.messages ?? []) if (Array.isArray(m?.content)) for (const c of m.content) if (c?.type === 'tool_use') tools.set(c.id, c.name);
  const visit = (v, where) => {
    if (typeof v === 'string') out.push({ where, s: v });
    else if (Array.isArray(v)) for (const x of v) visit(x, where);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) visit(x, where);
  };
  for (const [k, v] of Object.entries(body ?? {})) {
    if (k !== 'messages' || !Array.isArray(v)) { visit(v, { system: '系统提示', tools: '工具定义' }[k] ?? k); continue; }
    for (const m of v) {
      if (!Array.isArray(m?.content)) { visit(m?.content, label(m?.role, 'text')); continue; }
      for (const b of m.content) visit(b, label(m.role, b?.type, tools.get(b?.tool_use_id) ?? b?.name));
    }
  }
  return out;
}

// The two bodies have the same shape, so the n-th string of one is the n-th string of the other.
function requestChanges(client, upstream) {
  const a = parse(client), b = parse(upstream);
  if (a === undefined || b === undefined) return null;
  const x = leaves(a), y = leaves(b);
  if (x.length !== y.length) return null;
  return x.flatMap((l, i) => (l.s === y[i].s ? [] : [{ where: l.where, before: l.s, after: y[i].s }]));
}

// Content blocks of a reply, from an event stream or a plain JSON message.
function blocksOf(text, type) {
  if (!text) return null;
  const pretty = (json) => { const v = parse(json || '{}'); return v === undefined ? json : JSON.stringify(v, null, 2); };
  if (/event-stream/i.test(type ?? '')) {
    const blocks = [];
    for (const frame of text.split(/\r?\n\r?\n/)) {
      const ev = parse(frame.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n'));
      if (!ev) continue;
      const b = blocks[ev.index], d = ev.delta;
      if (ev.type === 'content_block_start') blocks[ev.index] = { type: ev.content_block?.type, name: ev.content_block?.name, text: ev.content_block?.text ?? ev.content_block?.thinking ?? '', json: '' };
      else if (ev.type === 'content_block_delta' && b && d) { b.text += d.text ?? d.thinking ?? ''; b.json += d.partial_json ?? ''; }
      else if (ev.type === 'error') blocks.push({ type: 'error', text: ev.error?.message ?? '', json: '' });
    }
    return blocks.filter(Boolean).map((b) => ({ type: b.type, name: b.name, text: /tool_use$/.test(b.type) ? pretty(b.json) : b.text }));
  }
  const msg = parse(text);
  if (Array.isArray(msg?.content)) return msg.content.map((b) => ({ type: b.type, name: b.name, text: /tool_use$/.test(b.type) ? JSON.stringify(b.input ?? {}, null, 2) : b.text ?? b.thinking ?? '' }));
  if (msg?.error) return [{ type: 'error', text: msg.error.message ?? '' }];
  return null;
}

export function analyze(records) {
  const meta = records.find((r) => r.meta)?.meta ?? {};
  const re = matchers(meta);
  const total = { requests: 0, maskedOut: 0, leaks: 0, skipped: 0, sourceLeft: 0, restoredIn: 0, residual: 0, thinkingAlias: 0, blocked: 0 };
  const seen = new Set(), exchanges = [];
  for (const r of records) {
    if (r.kind !== 'http') continue;
    const ex = { t: r.t, method: r.method, path: r.path, ms: r.ms, status: r.res?.status, blocked: r.blocked, error: r.error,
      model: parse(r.req?.client)?.model, changes: [], repeated: 0, blocks: [], out: 0, leaks: 0, back: 0, residual: 0, aligned: true };
    exchanges.push(ex);
    if (r.blocked) { total.blocked++; continue; }
    if (isMessages(r.path)) total.requests++;
    if (typeof r.req?.upstream === 'string' && r.req.upstream) {
      ex.out = countIn(r.req.client, re.word);
      ex.leaks = countIn(r.req.upstream, re.word);
      total.skipped += Math.max(0, count(r.req.upstream, re.word) - ex.leaks);
      total.sourceLeft += countIn(r.req.upstream, re.source);
      const changes = requestChanges(r.req.client, r.req.upstream);
      ex.aligned = changes !== null;
      for (const c of changes ?? []) {
        const key = `${c.where}\n${c.before}\n${c.after}`;
        if (seen.has(key)) ex.repeated++; else { seen.add(key); ex.changes.push(c); }
      }
    }
    const up = blocksOf(r.res?.upstream, r.res?.type), cl = blocksOf(r.res?.client, r.res?.type);
    for (const [i, u] of (up ?? []).entries()) {
      const c = cl?.[i] ?? { text: '' }, signed = /thinking/.test(u.type ?? '');
      const b = { type: u.type, name: c.name ?? u.name, model: u.text, machine: c.text, signed,
        restored: signed ? 0 : count(u.text, re.alias) + count(u.name, re.alias), residual: count(c.text, re.alias) + count(c.name, re.alias) };
      ex.blocks.push(b);
      ex.back += b.restored;
      if (signed) total.thinkingAlias += b.residual; else ex.residual += b.residual;
    }
    total.maskedOut += ex.out; total.leaks += ex.leaks; total.restoredIn += ex.back; total.residual += ex.residual;
  }
  const checks = records.filter((r) => r.kind === 'check').map(({ name, ok, detail }) => ({ name, ok, detail }));
  if (re.word) {
    checks.push({ name: '发往模型的请求里没有词表原词', ok: total.leaks === 0, detail: `${total.leaks} 处` });
    checks.push({ name: '返回本机的内容里没有残留替身', ok: total.residual === 0, detail: `${total.residual} 处` });
  }
  if (re.source) checks.push({ name: '发往模型的请求里没有源语言文字', ok: total.sourceLeft === 0, detail: `${total.sourceLeft} 处` });
  return { meta, re, total, exchanges, checks, ok: checks.every((c) => c.ok),
    run: records.find((r) => r.kind === 'run'), translate: records.filter((r) => r.kind === 'translate'), started: records[0]?.t };
}

function mark(s, re, cls) {
  if (!re) return esc(s);
  let out = '', at = 0;
  for (const m of s.matchAll(re)) {
    out += `${esc(s.slice(at, m.index))}<mark class="${cls}">${esc(m[0])}</mark>`;
    at = m.index + m[0].length;
  }
  return out + esc(s.slice(at));
}

// The lines that differ, each cut to a window around the first difference.
function linePairs(before, after, max = 4, width = 240) {
  const a = before.split('\n'), b = after.split('\n');
  const pairs = a.length === b.length ? a.flatMap((l, i) => (l === b[i] ? [] : [[l, b[i]]])) : [[before, after]];
  const cut = ([x, y]) => {
    let p = 0;
    while (p < x.length && p < y.length && x[p] === y[p]) p++;
    const from = Math.max(0, p - 60);
    return [x, y].map((s) => (from ? '…' : '') + s.slice(from, from + width) + (s.length > from + width ? '…' : ''));
  };
  return { shown: pairs.slice(0, max).map(cut), more: Math.max(0, pairs.length - max) };
}

const CSS = `
:root{--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--line:#e7e5e4;--card:#fff;--real:#fde68a;--alias:#bfdbfe;--ok:#15803d;--bad:#b91c1c;--okbg:#f0fdf4;--badbg:#fef2f2;--flow:#7c3aed}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--line:#44403c;--card:#292524;--real:#854d0e;--alias:#1e40af;--ok:#4ade80;--bad:#f87171;--okbg:#14291c;--badbg:#3b1515;--flow:#a78bfa}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:36px 0 12px}h3{font-size:13px;margin:18px 0 6px;color:var(--muted);font-weight:600}
p{margin:6px 0}.muted,.where,.cols{color:var(--muted);font-size:13px}
.verdict{padding:14px 18px;border-radius:10px;border:1px solid;font-weight:600;margin:20px 0}
.ok.verdict{color:var(--ok);background:var(--okbg)}.bad.verdict{color:var(--bad);background:var(--badbg)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.card b{display:block;font-size:22px;font-variant-numeric:tabular-nums}.card span{color:var(--muted);font-size:13px}
.card.ok b{color:var(--ok)}.card.bad b{color:var(--bad)}
table{border-collapse:collapse}td,th{text-align:left;padding:4px 18px 4px 0;border-bottom:1px solid var(--line);font-size:14px;vertical-align:top}
ul.checks{list-style:none;padding:0;margin:0}.checks li{padding:6px 0;border-bottom:1px solid var(--line);display:flex;gap:10px;align-items:baseline}
.tag{font-size:12px;font-weight:600;padding:0 8px;border-radius:999px;border:1px solid;white-space:nowrap}.tag.ok{color:var(--ok)}.tag.bad{color:var(--bad)}
details{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:10px 0;padding:0 14px}
summary{cursor:pointer;padding:10px 0;font-size:14px}details[open]{padding-bottom:14px}
.pair,.cols{display:grid;grid-template-columns:1fr 1fr;gap:8px}.item{margin:8px 0}.where{margin-bottom:3px}
pre,code{font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
pre{margin:0 0 4px;padding:8px 10px;background:var(--bg);border:1px solid var(--line);border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere}
mark{border-radius:3px;padding:0 2px;color:inherit}mark.real{background:var(--real)}mark.alias{background:var(--alias)}
.flow{display:flex;align-items:center;gap:8px;min-width:0}.flow b{color:var(--flow);font-weight:600;white-space:nowrap}
.line{flex:1;min-width:24px;height:2px;background:var(--flow);position:relative}
.line.right{margin-right:4px}.line.left{margin-left:8px}
.line.right::after,.line.left::before,.vline::after{content:"";position:absolute;border:5px solid transparent}
.line.right::after{top:-4px;right:-8px;border-left:9px solid var(--flow);border-right:0}
.line.left::before{top:-4px;left:-8px;border-right:9px solid var(--flow);border-left:0}
.down{margin:10px 0 0}.vline{flex:none;width:2px;height:30px;background:var(--flow);position:relative;margin:0 4px 8px 6px}
.vline::after{left:-4px;bottom:-8px;border-top:9px solid var(--flow);border-bottom:0}
@media (max-width:700px){.pair,.cols{grid-template-columns:1fr}.line,.down{display:none}}`;

export function render(a, logName = '') {
  const { meta, re, total } = a;
  const machine = (s) => mark(s, re.machine, 'real'), model = (s) => mark(s, re.alias, 'alias');
  const pair = (l, r) => `<div class="pair"><pre>${machine(l)}</pre><pre>${model(r)}</pre></div>`;
  const tag = (ok) => `<span class="tag ${ok ? 'ok' : 'bad'}">${ok ? '通过' : '未通过'}</span>`;
  const card = (name, value, ok) => `<div class="card${ok === undefined ? '' : ok ? ' ok' : ' bad'}"><b>${esc(value)}</b><span>${esc(name)}</span></div>`;
  // The order things happen in: 1 out to the model, 2 the model works, 3 back to this machine.
  const outVerb = [re.word ? '替换' : null, re.source ? '翻译' : null].filter(Boolean).join('并') || '发出';
  const flowOut = `<div class="cols"><span class="flow"><span>本机发出的</span><b>① ${outVerb}</b><i class="line right"></i></span><span>模型收到的</span></div>`;
  const flowDown = '<div class="cols down"><span></span><span class="flow"><i class="vline"></i><b>② 模型处理</b></span></div>';
  const flowBack = '<div class="cols"><span class="flow"><span>本机收到的</span><i class="line left"></i><b>③ 还原</b></span><span>模型写的</span></div>';
  const blockName = (b) => ({ text: '正文', tool_use: `工具调用 · ${b.name ?? ''}`, server_tool_use: `服务端工具 · ${b.name ?? ''}`, error: '错误' }[b.type] ?? b.type ?? '内容');

  const cards = [card('模型请求', total.requests), card('发出时替换', `${total.maskedOut} 处`), card('请求里残留的原词', `${total.leaks} 处`, total.leaks === 0),
    card('返回时还原', `${total.restoredIn} 处`), card('返回后残留的替身', `${total.residual} 处`, total.residual === 0), card('被拦截的请求', total.blocked)];
  if (re.source) cards.push(card('请求里残留的源语言文字', `${total.sourceLeft} 处`, total.sourceLeft === 0), card('翻译接口调用', `${a.translate.length} 次`));

  const exchange = (ex, i) => {
    const bits = [ex.model, ex.blocked ? '已拦截' : ex.status, ex.ms === undefined ? null : `${ex.ms} ms`, ex.out ? `发出替换 ${ex.out} 处` : null, ex.back ? `返回还原 ${ex.back} 处` : null];
    const bad = ex.leaks || ex.residual ? ` ${tag(false)}` : '';
    let body = '';
    if (ex.blocked) body += `<p>请求被拦截，没有发出：${esc(ex.blocked)}</p>`;
    if (ex.error) body += `<p>出错：${esc(ex.error)}</p>`;
    if (!ex.aligned) body += '<p class="muted">无法逐项对比这个请求的内容。</p>';
    if (ex.changes.length) {
      body += `<h3>发出：本机 → 模型</h3>${flowOut}`;
      for (const c of ex.changes.slice(0, 40)) {
        const { shown, more } = linePairs(c.before, c.after);
        body += `<div class="item"><div class="where">${esc(c.where)}</div>${shown.map(([l, r]) => pair(l, r)).join('')}${more ? `<div class="muted">这一段还有 ${more} 行不同</div>` : ''}</div>`;
      }
      if (ex.changes.length > 40) body += `<p class="muted">还有 ${ex.changes.length - 40} 段没有显示。</p>`;
    }
    if (ex.repeated) body += `<p class="muted">另有 ${ex.repeated} 段是之前的请求里出现过的历史内容，替换结果相同（每次请求都会重发整段对话）。</p>`;
    if (ex.blocks.length) {
      body += `${ex.changes.length ? flowDown : ''}<h3>返回：模型 → 本机</h3>${flowBack}`;
      for (const b of ex.blocks) {
        if (b.signed) body += `<div class="item"><div class="where">thinking · 带签名，原样返回${b.residual ? `（含替身 ${b.residual} 处）` : ''}</div>${b.model ? `<pre>${model(clip(b.model, 300))}</pre>` : ''}</div>`;
        else if (b.model === b.machine) body += `<div class="item"><div class="where">${esc(blockName(b))} · 没有替身，原样返回</div><pre>${esc(clip(b.model, 400))}</pre></div>`;
        else body += `<div class="item"><div class="where">${esc(blockName(b))} · 还原 ${b.restored} 处${b.residual ? ` · 残留 ${b.residual} 处` : ''}</div>${pair(clip(b.machine, 1500), clip(b.model, 1500))}</div>`;
      }
    }
    if (!body) body = '<p class="muted">没有需要替换或还原的内容。</p>';
    const open = ex.changes.length || ex.blocks.some((b) => b.model !== b.machine) || ex.blocked ? ' open' : '';
    return `<details${open}><summary><b>#${i + 1}</b> <code>${esc(ex.method)} ${esc(ex.path)}</code> <span class="muted">${bits.filter((x) => x !== null && x !== undefined).map(esc).join(' · ')}</span>${bad}</summary>${body}</details>`;
  };

  const words = Object.entries(meta.words ?? {});
  const tr = meta.translate?.enabled ? `开启，${meta.translate.source} → ${meta.translate.target}` : '关闭';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>cc-alias 流量报告</title><style>${CSS}</style></head><body><main>
<h1>cc-alias 流量报告</h1>
<p class="muted">${esc(logName)} · ${esc(a.started ? new Date(a.started).toLocaleString('zh-CN', { hour12: false }) : '')} · cc-alias ${esc(meta.version ?? '')}</p>
<p class="muted">本页是明文，包含原词和替身的对应关系，请勿公开分享。<mark class="real">原词</mark> 只应出现在本机一侧，<mark class="alias">替身</mark> 只应出现在模型一侧。</p>
<div class="verdict ${a.ok ? 'ok' : 'bad'}">${a.ok ? '通过：没有发现泄漏或未还原的内容' : '发现问题：请看下面未通过的检查'}</div>
<div class="cards">${cards.join('')}</div>
${total.skipped ? `<p class="muted">另有 ${total.skipped} 处原词出现在按设计不处理的位置（模型名、ID、协议字段名、签名、thinking、图片）。</p>` : ''}
${total.thinkingAlias ? `<p class="muted">thinking 里有 ${total.thinkingAlias} 处替身。thinking 带签名，不能改，所以原样返回。</p>` : ''}
<h2>检查项</h2>
<ul class="checks">${a.checks.map((c) => `<li>${tag(c.ok)}<span>${esc(c.name)}</span><span class="muted">${esc(c.detail ?? '')}</span></li>`).join('')}</ul>
<h2>规则</h2>
${meta.source ? `<p class="muted">这次自检用的是${meta.source === 'demo' ? '内置的虚构词，没有加载你的词表' : '你自己的词表'}。</p>` : ''}
${words.length ? `<table><tr><th>本机（原词）</th><th>模型（替身）</th></tr>${words.map(([w, b]) => `<tr><td><mark class="real">${esc(w)}</mark></td><td><mark class="alias">${esc(b)}</mark></td></tr>`).join('')}</table>` : '<p class="muted">没有词表规则。</p>'}
<p class="muted">LLM 翻译：${esc(tr)}</p>
${a.run ? `<h2>测试会话</h2>
<div class="item"><div class="where">发给 claude -p 的指令${a.run.model ? `（模型 ${esc(a.run.model)}）` : ''}</div><pre>${machine(a.run.prompt ?? '')}</pre></div>
<div class="item"><div class="where">终端里看到的最终回复</div><pre>${machine(a.run.output ?? '')}</pre></div>` : ''}
<h2>请求明细</h2>
${a.exchanges.map(exchange).join('\n') || '<p class="muted">没有记录到请求。</p>'}
${a.translate.length ? `<h2>翻译接口</h2><details><summary>共调用 ${a.translate.length} 次</summary><table><tr><th>方向</th><th>条数</th><th>耗时</th><th>第一条原文</th><th>第一条结果</th></tr>${a.translate.map((t) => `<tr><td>${esc(t.from)} → ${esc(t.to)}</td><td>${t.items?.length ?? 0}</td><td>${esc(t.ms)} ms</td><td>${esc(clip(String(t.items?.[0] ?? ''), 120))}</td><td>${esc(t.error ? `出错：${t.error}` : clip(String(t.result?.[0] ?? ''), 120))}</td></tr>`).join('')}</table></details>` : ''}
</main></body></html>
`;
}
