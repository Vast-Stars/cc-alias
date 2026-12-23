#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { Aliaser, validate } from '../src/alias.js';
import { startProxy } from '../src/proxy.js';
import { buildRules, configFile, loadConfig, loadWords as load, wordsFile as file, writePrivate } from '../src/config.js';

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
  } else if (cmd === 'claude') {
    await run(args);
  } else if (cmd === '--version' || cmd === '-v') {
    console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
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
  cc-alias claude [args...]      start Claude Code through the proxy
words: ${file}
settings: ${configFile}`);
    process.exitCode = cmd ? 1 : 0;
  }
} catch (e) { console.error(`cc-alias: ${e.message}`); process.exitCode = 1; }

async function run(args) {
  const rules = buildRules();
  if (!rules.aliaser.entries.length && !rules.translator) throw new Error('no active rule; run: cc-alias add <word> <alias>, or cc-alias translate on');
  const proxy = await startProxy({ ...rules, upstream: process.env.ANTHROPIC_BASE_URL || undefined });
  const noProxy = [process.env.NO_PROXY ?? process.env.no_proxy, '127.0.0.1'].filter(Boolean).join(',');
  const child = spawn('claude', args, {
    stdio: 'inherit',
    env: { ...process.env, ANTHROPIC_BASE_URL: proxy.url, NO_PROXY: noProxy, no_proxy: noProxy, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  });
  process.on('SIGINT', () => {}); // Claude Code handles Ctrl+C itself
  for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => child.kill(s));
  child.on('error', (e) => { console.error(`cc-alias: cannot start claude (${e.code})`); proxy.close(); process.exitCode = 1; });
  child.on('exit', (code, signal) => {
    const s = proxy.stats;
    console.error(`cc-alias: ${s.messages} model requests, ${s.masked} texts masked, ${s.blocked} blocked`);
    if (!s.messages) console.error('cc-alias: no model request came through the proxy. If you did send a prompt, a settings file may override ANTHROPIC_BASE_URL.');
    for (const w of s.warnings) console.error(`cc-alias: warning: ${w}`);
    proxy.close();
    process.exitCode = code ?? (signal ? 1 : 0);
  });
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
