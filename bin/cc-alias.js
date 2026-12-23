#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { Aliaser, validate } from '../src/alias.js';
import { startProxy } from '../src/proxy.js';
import { buildRules, configFile, debugDir, loadConfig, loadWords as load, wordsFile as file, writePrivate } from '../src/config.js';
import { latestLog, openRecorder, readLog } from '../src/debug.js';
import { analyze, render } from '../src/report.js';

const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Fictional words for a test that touches none of your own.
const DEMO = { acmefoo: 'zorvex', Nimbuswave: 'Quillmark' };
const save = (w) => { validate(w); writePrivate(file, w); };

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === 'add' && args.length === 2) {
    save({ ...load(), [args[0]]: args[1] });
    console.log(`${args[0]} <-> ${args[1]}`);
  } else if (cmd === 'rm' && args.length === 1) {
    const w = load();
    if (!(args[0] in w)) throw new Error(`"${args[0]}" is not in the list`);
    delete w[args[0]]; save(w);
  } else if (cmd === 'list') {
    for (const [a, b] of Object.entries(load())) console.log(`${a} <-> ${b}`);
  } else if (cmd === 'try' && args.length) {
    const al = new Aliaser(load()), m = al.mask(args.join(' '));
    console.log(`model sees: ${m}\nyou see:    ${al.restore(m)}`);
  } else if (cmd === 'translate') {
    await translate(args);
  } else if (cmd === 'debug') {
    await debug(args);
  } else if (cmd === 'claude') {
    await run(args);
  } else if (cmd === '--version' || cmd === '-v') {
    console.log(version);
  } else {
    console.log(`usage:
  cc-alias add <word> <alias>    the model sees <alias> instead of <word>
  cc-alias rm <word> | list
  cc-alias try <text>            show what the model would see
  cc-alias translate             show the translation settings
  cc-alias translate set baseURL=https://host/v1 model=name [source=Japanese target=Spanish]
  cc-alias translate key         enter the API key (hidden), or set $CC_ALIAS_API_KEY
  cc-alias translate on | off
  cc-alias translate test <text> translate there and back once
  cc-alias debug on | off        record the traffic of every session, in plain text
  cc-alias debug report [log]    render a recorded session as an HTML page
  cc-alias debug test [--demo] [--model name]
                                 run a scripted claude -p session, check its traffic, write the report
  cc-alias claude [args...]      start Claude Code through the proxy
words: ${file}
settings: ${configFile}`);
    process.exitCode = cmd ? 1 : 0;
  }
} catch (e) { console.error(`cc-alias: ${e.message}`); process.exitCode = 1; }

function meta(config, rules) {
  return {
    version,
    words: Object.fromEntries(rules.aliaser.entries.map((e) => [e.a, e.b])),
    translate: rules.translator ? { enabled: true, source: config.translate.source, target: config.translate.target } : { enabled: false },
  };
}

// Starts the proxy and Claude Code behind it. Resolves when Claude Code has exited.
async function launch(rules, args, { recorder = null, capture = false, cwd, timeoutMs } = {}) {
  if (recorder && rules.translator) rules.translator.llm.onCall = (c) => recorder.write({ kind: 'translate', ...c });
  const proxy = await startProxy({ ...rules, recorder, upstream: process.env.ANTHROPIC_BASE_URL || undefined });
  const noProxy = [process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1'].filter(Boolean).join(',');
  const child = spawn('claude', args, {
    cwd,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: { ...process.env, ANTHROPIC_BASE_URL: proxy.url, NO_PROXY: noProxy, no_proxy: noProxy, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  });
  let out = '', err = '';
  if (capture) { child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; }); }
  else process.on('SIGINT', () => {}); // Claude Code handles Ctrl+C itself
  for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => child.kill(s));
  const timer = timeoutMs && setTimeout(() => child.kill('SIGTERM'), timeoutMs);
  return new Promise((resolve, reject) => {
    child.on('error', (e) => { clearTimeout(timer); proxy.close(); reject(new Error(`cannot start claude (${e.code})`)); });
    child.on('close', (code, signal) => { clearTimeout(timer); proxy.close(); resolve({ code: code ?? (signal ? 1 : 0), out, err, stats: proxy.stats }); });
  });
}

async function run(args) {
  const config = loadConfig(), rules = buildRules(config);
  if (!rules.aliaser.entries.length && !rules.translator) throw new Error('no active rule; run: cc-alias add <word> <alias>, or cc-alias translate on');
  const recorder = config.debug.enabled || process.env.CC_ALIAS_DEBUG === '1' ? openRecorder(debugDir, 'session', meta(config, rules)) : null;
  if (recorder) console.error(`cc-alias: debug is on, this session is recorded in plain text: ${recorder.file}`);
  const { code, stats: s } = await launch(rules, args, { recorder });
  console.error(`cc-alias: ${s.messages} model requests, ${s.masked} texts masked, ${s.blocked} blocked`);
  if (!s.messages) console.error('cc-alias: no model request came through the proxy. If you did send a prompt, a settings file may override ANTHROPIC_BASE_URL.');
  for (const w of s.warnings) console.error(`cc-alias: warning: ${w}`);
  if (recorder) console.error('cc-alias: to see what was replaced, run: cc-alias debug report');
  process.exitCode = code;
}

async function debug([sub, ...rest]) {
  const c = loadConfig();
  if (sub === 'report') return void report(rest[0] ?? latestLog(debugDir));
  if (sub === 'test') return selftest(rest);
  if (sub === 'on' || sub === 'off') { c.debug.enabled = sub === 'on'; writePrivate(configFile, c); }
  else if (sub) throw new Error(`unknown: debug ${sub}`);
  console.log(`debug: ${c.debug.enabled ? 'on, every cc-alias claude session is recorded in plain text' : 'off'}\nlogs: ${debugDir}`);
}

function report(log) {
  if (!log || !fs.existsSync(log)) throw new Error('no recorded session yet; run: cc-alias debug test, or cc-alias debug on and then cc-alias claude');
  const a = analyze(readLog(log)), html = log.replace(/\.jsonl$/, '') + '.html';
  fs.writeFileSync(html, render(a, path.basename(log)), { mode: 0o600 });
  fs.chmodSync(html, 0o600);
  console.log(`report: ${html}`);
  return a;
}

// Runs one scripted claude -p session over files that hold the words, then checks the recorded traffic and the files.
async function selftest(rest) {
  const demo = rest.includes('--demo'), model = rest.includes('--model') ? rest[rest.indexOf('--model') + 1] ?? 'haiku' : 'haiku';
  const config = loadConfig(), mine = !demo && config.words.enabled ? load() : {};
  const builtIn = !Object.keys(mine).length, words = builtIn ? DEMO : mine;
  const rules = buildRules({ words: { enabled: true }, translate: demo ? { enabled: false } : config.translate }, words);
  const cap = (s) => s[0].toUpperCase() + s.slice(1).toLowerCase();
  // Every listed word gets its own files and its own checks.
  const list = Object.keys(words).slice(0, 3).map((w) => ({ w, notes: `${w}_notes.txt`, host: `api.${w.toLowerCase()}.com`, client: `${cap(w)}Client.js` }));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-alias-test-')), cwd = path.join(root, `${list[0].w}-workspace`);
  fs.mkdirSync(cwd);
  for (const { w, notes, host } of list) fs.writeFileSync(path.join(cwd, notes), `host=${host}\nowner=${cap(w)}Team\n${w.toUpperCase()}_REGION=eu-west\n`);
  const prompt = [
    'Do these steps in order. Use the tools and do not ask questions.',
    `1. Read ${list.map((x) => x.notes).join(' and ')}.`,
    `2. Use the Write tool to create ${list.map((x) => `${x.client} for ${x.notes}`).join(', and ')}. Each new file has exactly one line: const host = "<the host value from its notes file>";`,
    '3. Run with Bash: ls -1',
    '4. Reply in one or two sentences: name every host you wrote and list the file names you saw.',
  ].join('\n');
  const total = Object.keys(words).length;
  const source = builtIn ? 'the built-in demo words (your own list is not loaded)' : `your word list (${total > list.length ? `the first ${list.length} of ${total} words` : `${total} word${total > 1 ? 's' : ''}`})`;
  console.error(`cc-alias: testing with ${source}${rules.translator ? ' and translation' : ''}: one short claude -p session (model ${model})`);
  const recorder = openRecorder(debugDir, 'test', { ...meta(config, rules), source: builtIn ? 'demo' : 'list' });
  const res = await launch(rules, ['-p', prompt, '--model', model, '--allowedTools', 'Read', 'Write', 'Bash(ls:*)', '--permission-mode', 'acceptEdits', '--no-session-persistence'],
    { recorder, capture: true, cwd, timeoutMs: 180000 });
  const check = (name, ok, detail = '') => recorder.write({ kind: 'check', name, ok: !!ok, detail: String(detail) });
  recorder.write({ kind: 'run', prompt, model, output: res.out.trim(), code: res.code });
  check('claude -p 正常结束', res.code === 0, `退出码 ${res.code}`);
  check('模型请求经过了代理', res.stats.messages > 0, `${res.stats.messages} 个请求，拦截 ${res.stats.blocked} 个`);
  for (const { host, client } of list) {
    const made = path.join(cwd, client), text = fs.existsSync(made) ? fs.readFileSync(made, 'utf8') : null;
    check(`本机生成了以原词命名的文件 ${client}`, text !== null);
    check(`${client} 的内容是原词`, text?.includes(host), (text ?? '').trim().slice(0, 120));
    check(`最终回复里有 ${host}`, res.out.includes(host));
  }
  check('最终回复里没有替身', !rules.aliaser.hasAlias(res.out));
  const traffic = analyze(readLog(recorder.file)).total;
  check('发出时确实做了替换', traffic.maskedOut > 0, `${traffic.maskedOut} 处`);
  check('返回时确实做了还原', traffic.restoredIn > 0, `${traffic.restoredIn} 处`);
  fs.rmSync(root, { recursive: true, force: true });
  const a = report(recorder.file);
  for (const c of a.checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
  if (res.code !== 0) console.error((res.err || res.out).trim().split('\n').slice(-5).join('\n'));
  for (const w of res.stats.warnings) console.error(`cc-alias: warning: ${w}`);
  console.log(a.ok ? 'passed' : 'failed');
  process.exitCode = a.ok ? 0 : 1;
}

async function translate([sub, ...rest]) {
  const c = loadConfig(), t = c.translate;
  if (sub === 'set' && rest.length) {
    for (const kv of rest) {
      const i = kv.indexOf('='), k = kv.slice(0, i), v = kv.slice(i + 1);
      if (!['source', 'target', 'baseURL', 'model', 'apiKeyEnv', 'translateFiles'].includes(k)) throw new Error(`unknown setting "${k}"`);
      t[k] = k === 'translateFiles' ? v === 'true' : v;
    }
  } else if (sub === 'key') {
    const mute = new Writable({ write: (_c, _e, cb) => cb() });
    process.stderr.write('API key: ');
    const rl = readline.createInterface({ input: process.stdin, output: mute, terminal: process.stdin.isTTY });
    t.apiKey = (await rl.question('')).trim();
    rl.close();
    process.stderr.write('\n');
  } else if (sub === 'on' || sub === 'off') {
    t.enabled = sub === 'on';
    if (t.enabled) buildRules(c); // refuses incomplete settings
  } else if (sub === 'test' && rest.length) {
    const { aliaser, translator } = buildRules({ ...c, translate: { ...t, enabled: true } });
    const warnings = new Set();
    translator.warn = (w) => warnings.add(w);
    const out = await translator.outbound({ messages: [{ role: 'user', content: aliaser.mask(rest.join(' ')) }] });
    const seen = out.messages[0].content;
    console.log(`model sees: ${seen}\nback again: ${aliaser.restore(await translator.textIn(seen))}`);
    for (const w of warnings) console.error(`cc-alias: warning: ${w}`);
    return;
  } else if (sub) throw new Error(`unknown: translate ${sub}`);
  if (sub) writePrivate(configFile, c);
  const key = t.apiKey ? 'saved' : process.env[t.apiKeyEnv] ? `from $${t.apiKeyEnv}` : 'not set';
  console.log(`translation: ${t.enabled ? 'on' : 'off'}\n${t.source || '?'} <-> ${t.target || '?'}\nendpoint: ${t.baseURL || '?'}  model: ${t.model || '?'}  API key: ${key}\ntranslate new file text: ${t.translateFiles}`);
}
