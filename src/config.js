import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Aliaser } from './alias.js';
import { LlmTranslator } from './llm.js';
import { Translator } from './translate.js';

export const wordsFile = process.env.CC_ALIAS_CONFIG ?? path.join(os.homedir(), '.config', 'cc-alias', 'words.json');
const dir = path.dirname(wordsFile);
export const configFile = path.join(dir, 'config.json');
export const memoryFile = path.join(dir, 'memory.jsonl');
export const debugDir = path.join(dir, 'debug');

export const DEFAULTS = {
  words: { enabled: true },
  translate: { enabled: false, source: 'Simplified Chinese', target: 'American English', baseURL: '', model: '', apiKey: '', apiKeyEnv: 'CC_ALIAS_API_KEY', translateFiles: true },
  debug: { enabled: false },
};
const read = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {});
export function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
export const loadWords = () => read(wordsFile);
export function loadConfig() {
  const c = read(configFile);
  return { words: { ...DEFAULTS.words, ...c.words }, translate: { ...DEFAULTS.translate, ...c.translate }, debug: { ...DEFAULTS.debug, ...c.debug } };
}

// Rules run in a fixed order on the way out (words, then translate) and in reverse on the way back,
// so the translation service never sees a real word from the word list.
export function buildRules(config = loadConfig(), words = loadWords()) {
  const aliaser = new Aliaser(config.words.enabled ? words : {});
  const rules = { aliaser, translator: null };
  const t = config.translate;
  if (t.enabled) {
    const missing = ['source', 'target', 'baseURL', 'model'].filter((k) => !t[k]);
    if (missing.length) throw new Error(`translation is on but not set: ${missing.join(', ')}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const llm = new LlmTranslator({ baseURL: t.baseURL, model: t.model, apiKey: t.apiKey || process.env[t.apiKeyEnv] });
    rules.translator = new Translator({ source: t.source, target: t.target, translateFiles: t.translateFiles, llm, words: aliaser, memoryFile });
  }
  return rules;
}
