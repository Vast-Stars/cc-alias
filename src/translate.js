// Two-way translation rule. An LLM translation cannot be undone by translating back, so everything a tool
// matches exactly (paths, old_string, commands) is restored from recorded pairs; only prose uses the LLM.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { walk } from './messages.js';
import { TranslateError } from './llm.js';

const LANGS = {
  japanese: [['Han', 'Hiragana', 'Katakana'], 'ja 日本語 日语 日文'], chinese: [['Han'], 'zh 中文 汉语 简体中文 繁體中文'],
  korean: [['Hangul'], 'ko 한국어 韩语'], russian: [['Cyrillic'], 'ru русский 俄语'], ukrainian: [['Cyrillic'], 'uk'], bulgarian: [['Cyrillic'], 'bg'],
  arabic: [['Arabic'], 'ar 阿拉伯语'], persian: [['Arabic'], 'fa'], urdu: [['Arabic'], 'ur'], hebrew: [['Hebrew'], 'he'],
  thai: [['Thai'], 'th 泰语'], hindi: [['Devanagari'], 'hi 印地语'], greek: [['Greek'], 'el 希腊语'],
};
export function scriptsOf(name) {
  const n = String(name).trim().toLowerCase();
  if (/chinese|^zh\b/.test(n)) return LANGS.chinese[0]; // Simplified Chinese, zh-CN, ...
  for (const [k, [s, alt]] of Object.entries(LANGS)) if (k === n || alt.split(' ').includes(n)) return s;
  return null;
}

const PATH_KEYS = new Set(['file_path', 'path', 'notebook_path', 'cwd', 'directory', 'glob']);
const CONTENT_KEYS = { Write: ['content'], Edit: ['new_string'], MultiEdit: ['new_string'], NotebookEdit: ['new_source'] };
const TEXT_TOOLS = new Set(['AskUserQuestion', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'ExitPlanMode']);
const TEXT_KEYS = new Set(['question', 'header', 'label', 'description', 'content', 'activeForm', 'subject', 'plan']);
const LISTING = new Set(['Glob', 'LS']);
// Other commands may print file text, which has to look the same as in a Read result.
const LIST_COMMAND = /(?:^|[|;&(]\s*)(?:ls|find|fd|tree|du|git\s+(?:status|ls-files)|(?:rg|grep)\s+(?:\S+\s+)*?-\w*l)\b/;
const DOC = /(^|\/)[^./]+$|\.(md|mdx|txt|rst|adoc|org)$/i;
// "读取/Users/me/a.md": an absolute path starts here, the text before it is not a folder.
const ROOT = /^\/(Users|home|root|tmp|private|var|etc|opt|usr|bin|dev|mnt|Volumes|Library|Applications|System)(\/|$)/;
const CODES = 'bcdfghjklmnpqrstvwxz';
const LEN = 5;
const code = (s, salt) => [...createHash('sha256').update(`${salt}:${s}`).digest().subarray(0, LEN)].map((b) => CODES[b % 20]).join('');
const risky = (s) => (s.match(/["'`\\${}<>%\n]/g) ?? []).sort().join('');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Recorded pairs. The file keeps resumed sessions restorable and the prompt cache stable.
export class Memory {
  constructor(file, pair) {
    Object.assign(this, { file, pair, run: new Map(), rev: new Map(), line: new Map(), block: new Map(), tool: new Map(), name: new Map(), byCode: new Map() });
    if (file && fs.existsSync(file)) for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
      try { const r = JSON.parse(l); if (r.p === pair) this.#apply(r.k, r.s, r.t); } catch { /* cut-off last line */ }
    }
  }
  #apply(k, s, t) {
    this[k].set(s, t);
    if (k === 'run') this.rev.set(t, s);
    if (k === 'name') this.byCode.set(t.slice(-LEN), { s, t });
  }
  add(k, s, t) {
    if (isDeepStrictEqual(this[k].get(s), t)) return;
    this.#apply(k, s, t);
    if (this.file) fs.appendFileSync(this.file, JSON.stringify({ p: this.pair, k, s, t }) + '\n', { mode: 0o600 });
  }
}

export class Translator {
  // words: the word rule. The LLM and this memory only ever see text it has already masked.
  constructor({ source, target, llm, words, memoryFile = null, translateFiles = true, warn = () => {} }) {
    const scripts = scriptsOf(source);
    if (!scripts) throw new Error(`source language "${source}" is not supported: it must have its own script (${Object.keys(LANGS).join(', ')})`);
    if (!target || String(target).toLowerCase() === String(source).toLowerCase()) throw new Error('set a target language different from the source');
    Object.assign(this, { source, target, llm, words, translateFiles, warn });
    this.mem = new Memory(memoryFile, `${source}>${target}`);
    const L = scripts.map((s) => `\\p{scx=${s}}`).join('');
    const inner = `${L}\\u3000-\\u303F\\uFF01-\\uFF5E0-9`;
    this.runRe = new RegExp(`[${L}](?:[${inner}]| (?=[${inner}]))*`, 'gu');
    this.letter = new RegExp(`[${scripts.map((s) => `\\p{sc=${s}}`).join('')}]`, 'u');
    this.sameScript = (scriptsOf(target) ?? []).some((s) => scripts.includes(s));
    this.lineRev = new Map();
    this.queue = Promise.resolve();
    this.token = new RegExp(`[${L}\\w./~\\\\-]`, 'u');
  }

  // ---------- model-bound: source -> target ----------

  async outbound(body) {
    const tools = new Map();
    for (const m of body.messages ?? []) if (Array.isArray(m.content)) for (const c of m.content) if (c?.type === 'tool_use') tools.set(c.id, c);
    const need = { run: new Set(), line: new Set() };
    this.#body(body, tools, need); // dry run collects what is unknown
    // One at a time: parallel requests share most text and must agree on its translation.
    const turn = this.queue.then(() => this.#learn(need));
    this.queue = turn.catch(() => {});
    await turn;
    return this.#body(body, tools, null);
  }

  async #learn(need) {
    const jobs = ['run', 'line'].map(async (kind) => {
      const items = [...need[kind]].filter((s) => !this.mem[kind].has(s));
      if (!items.length) return;
      const ok = (r, i) => (this.sameScript || !this.letter.test(r)) && marks(r) === marks(items[i]);
      const res = await this.llm.translate(items, this.source, this.target, ok,
        `Also translate text in any other language that uses the same script as ${this.source}; nothing in that script may remain.`);
      res.forEach((t, i) => t !== null && (kind === 'run' ? this.#addRun(items[i], t) : this.mem.add('line', items[i], this.words.mask(t.replace(/\s*\n\s*/g, ' ')))));
      if (res.includes(null)) throw new TranslateError('the model could not translate part of the text');
    });
    await Promise.all(jobs);
  }

  #addRun(s, t) {
    if (this.mem.run.has(s)) return;
    t = this.words.mask(t.replace(/["`\\]/g, '').replace(/\s+/g, ' ').trim()) || 'x';
    for (let n = 0; this.mem.rev.has(t); n++) t = `${t}_${code(s, n)}`; // two source texts never share one translation
    this.mem.add('run', s, t);
  }

  #alias(s) {
    const known = this.mem.name.get(s);
    if (known) return known;
    const slug = this.mem.run.get(s).normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').toLowerCase().slice(0, 40).replace(/_+$/, '') || 'x';
    let n = 0, c = code(s, n);
    while (this.mem.byCode.has(c) || this.words.hasWord(`${slug}_${c}`)) c = code(s, ++n);
    this.mem.add('name', s, `${slug}_${c}`);
    return `${slug}_${c}`;
  }

  #isName(t, i, j, mode) {
    if (mode === 'path') return true;
    if (j - i > 40 || /[。、！？，：；（）「」]/.test(t.slice(i, j))) return false;
    const before = t.slice(Math.max(0, i - 2), i), after = t.slice(j, j + 12);
    let a = i, b = j; // "増/減" is prose; a path also has ASCII parts or a leading / or ~
    while (a > 0 && i - a < 300 && this.token.test(t[a - 1])) a--;
    while (b < t.length && b - j < 300 && this.token.test(t[b])) b++;
    if (mode !== 'listing' && !/^[/~.]|[A-Za-z0-9_]/.test(t.slice(a, b))) return false;
    if (/[/\\_~]$/.test(before) && !/(\/\/|\\[nrt])$/.test(before)) return true;
    if (ROOT.test(t.slice(j, j + 20))) return false;
    if (/\w-$/.test(before) || /^([/\\_]|-\w)/.test(after)) return true;
    if (/^\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/.test(after)) return true;
    return mode === 'listing' && /^($|\n|\r)/.test(after) && /(^|\s)$/.test(before) &&
      !/(\/\/|\/\*|#|--|<!--|\*)\s*$/.test(t.slice(Math.max(0, i - 8), i)); // "ls && cat file" also prints comments
  }

  // Splits text into pieces; a piece with `out` replaces source[s, e).
  #pieces(t, mode, need) {
    const out = [];
    let at = 0;
    for (const m of t.matchAll(this.runRe)) {
      const src = m[0].trimEnd();
      if (!this.letter.test(src)) continue;
      const i = m.index, j = i + src.length;
      let parts = [];
      if (this.#isName(t, i, j, mode)) {
        for (const w of src.matchAll(/[^ ]+/g)) if (this.letter.test(w[0])) {
          let name = w[0], off = 0; // "この設計.md": prefer a file name already seen in a listing
          if (mode === 'text' && !this.mem.name.has(name)) {
            for (let k = 1; k < name.length; k++) if (this.mem.name.has(name.slice(k))) { off = k; break; }
            if (off) { parts.push([i + w.index, i + w.index + off, 'run']); name = name.slice(off); }
          }
          parts.push([i + w.index + off, i + w.index + w[0].length, 'name']);
        }
      } else parts = [[i, j, 'run']];
      for (const [s, e, kind] of parts) {
        const S = t.slice(s, e);
        if (!this.letter.test(S)) continue;
        const T = this.mem.run.get(S);
        if (T === undefined) { need?.run.add(S); continue; }
        let r = kind === 'name' ? (need ? S : this.#alias(S)) : T;
        if (kind === 'run') {
          if (/[A-Za-z0-9]$/.test(t.slice(at, s) || t.slice(0, s)) && /^[\p{L}\p{N}]/u.test(r)) r = ' ' + r;
          if (/^[A-Za-z0-9]/.test(t.slice(e, e + 1)) && /[\p{L}\p{N}]$/u.test(r)) r += ' ';
        }
        if (s > at) out.push({ s: at, e: s, text: t.slice(at, s) });
        out.push({ s, e, text: r, swapped: true });
        at = e;
      }
    }
    if (at < t.length) out.push({ s: at, e: t.length, text: t.slice(at) });
    return out;
  }

  #exact(t, mode, need) {
    if (!this.letter.test(t)) return t;
    const r = this.#pieces(t, mode, need).map((p) => p.text).join('');
    if (!need && mode !== 'path') {
      const a = t.split('\n'), b = r.split('\n');
      if (a.length === b.length) a.forEach((l, i) => { if (l !== b[i]) this.lineRev.set(bare(b[i]), bare(l)); });
    }
    return r;
  }

  // Prose: whole lines are translated, with names and inline code cut out first.
  #prose(t, need) {
    if (!this.letter.test(t)) return t;
    let fence = false;
    return t.split('\n').map((line) => {
      if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return this.#exact(line, 'read', need); }
      if (!this.letter.test(line)) return line;
      if (fence) return this.#exact(line, 'read', need);
      const kept = [];
      const keep = (s) => `\u27e6${kept.push(s) - 1}\u27e7`;
      let l = line.replace(/`[^`]+`|https?:\/\/[!-~]+/g, (m) => keep(this.#exact(m, 'text', need)));
      const names = [];
      for (const m of l.matchAll(this.runRe)) {
        const src = m[0].trimEnd();
        if (this.letter.test(src) && this.#isName(l, m.index, m.index + src.length, 'text')) names.push([m.index, src]);
      }
      for (const [i, src] of names.reverse()) {
        let off = 0;
        if (!this.mem.name.has(src)) for (let k = 1; k < src.length; k++) if (this.mem.name.has(src.slice(k))) { off = k; break; }
        // Take the whole path token, so the LLM cannot touch its other parts either.
        let a = i + off, b = i + src.length;
        if (!off) while (a > 0 && /[A-Za-z0-9_./~\\-]/.test(l[a - 1])) a--;
        while (b < l.length && /[A-Za-z0-9_/\\.-]/.test(l[b])) b++;
        l = l.slice(0, a) + keep(this.#exact(l.slice(a, b), 'path', need)) + l.slice(b);
      }
      const put = (s) => { for (let k = kept.length - 1; k >= 0; k--) s = s.replace(`\u27e6${k}\u27e7`, () => kept[k]); return s; };
      if (!this.letter.test(l)) return put(l);
      const [, lead, core, tail] = /^(\s*)([^]*?)(\s*)$/.exec(l);
      const T = this.mem.line.get(core);
      if (T === undefined) { need?.line.add(core); return line; }
      return lead + put(T) + tail;
    }).join('\n');
  }

  #resultMode(use) { return LISTING.has(use?.name) || (use?.name === 'Bash' && LIST_COMMAND.test(use.input?.command)) ? 'listing' : 'read'; }

  #input(v, known, key, need) {
    if (known && isDeepStrictEqual(v, known.restored)) return known.orig;
    if (typeof v === 'string') return this.#exact(v, PATH_KEYS.has(key) ? 'path' : 'read', need);
    if (Array.isArray(v)) return v.map((x, i) => this.#input(x, pick(known, i), key, need));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.#input(x, pick(known, k), k, need)]));
    return v;
  }

  #body(body, tools, need) {
    const content = (role, c) => {
      const text = (s) => (role === 'assistant' && this.mem.block.get(s.trim())) || this.#prose(s, need);
      if (typeof c === 'string') return text(c);
      if (!Array.isArray(c)) return c;
      return c.map((b) => {
        if (b?.type === 'text') return { ...b, text: text(b.text) };
        if (b?.type === 'tool_use') return { ...b, input: this.#input(b.input, this.mem.tool.get(b.id), '', need) };
        if (b?.type === 'tool_result') {
          const mode = this.#resultMode(tools.get(b.tool_use_id));
          return walk(b, (s) => this.#exact(s, mode, need));
        }
        return walk(b, (s) => this.#prose(s, need));
      });
    };
    const out = {};
    for (const [k, v] of Object.entries(body)) {
      if (k === 'messages' && Array.isArray(v)) out[k] = v.map((m) => ({ ...m, content: content(m.role, m.content) }));
      else if (k === 'system') out[k] = content('system', v);
      else if (k === 'model') out[k] = v;
      else out[k] = walk({ [k]: v }, (s) => this.#exact(s, 'read', need))[k];
    }
    return out;
  }

  // ---------- machine-bound: target -> source ----------

  restoreNames(t) {
    if (!this.mem.byCode.size) return t;
    let out = '', at = 0;
    for (let i = t.indexOf('_'); i >= 0; i = t.indexOf('_', i + 1)) {
      const hit = this.mem.byCode.get(t.slice(i + 1, i + 1 + LEN));
      const s = hit ? i + 1 + LEN - hit.t.length : -1;
      if (!hit || s < at || t.slice(s, i + 1 + LEN) !== hit.t) continue;
      out += t.slice(at, s) + hit.s;
      at = i + 1 + LEN; i = at - 1;
    }
    return out + t.slice(at);
  }

  // Names, plus translations seen before. strict skips single plain words, which may be ordinary words in a command.
  restoreKnown(t, strict = false) {
    t = this.restoreNames(t);
    const hits = [...this.mem.rev.keys()].filter((T) => t.includes(T) && !(strict && /^[A-Za-z0-9_-]+$/.test(T))).sort((a, b) => b.length - a.length);
    if (!hits.length) return t;
    return t.replace(new RegExp(`(?<![\\p{L}\\p{N}_])(?:${hits.map(esc).join('|')})(?![\\p{L}\\p{N}_])`, 'gu'), (m) => this.mem.rev.get(m));
  }

  // Finds the exact source text the model quoted, by rendering the file on disk the way the model saw it.
  #quoted(old, file) {
    let src;
    try {
      const real = this.words.restore(file);
      if (fs.statSync(real).size > 5e6) return null;
      src = this.words.mask(fs.readFileSync(real, 'utf8'));
    } catch { return null; }
    if (src.includes(old)) return old;
    for (const mode of ['read', 'listing']) {
      const pieces = this.#pieces(src, mode, null);
      const at = pieces.map((p) => p.text).join('').indexOf(old);
      if (at < 0) continue;
      const map = (x, end) => {
        let pos = 0;
        for (const p of pieces) {
          const n = p.text.length;
          if (!p.swapped && x >= pos && x <= pos + n) return p.s + x - pos;
          if (p.swapped && x === (end ? pos + n : pos)) return end ? p.e : p.s;
          pos += n;
        }
        return null; // starts or ends inside a translated piece
      };
      const s = map(at, false), e = map(at + old.length, true);
      if (s !== null && e !== null) return src.slice(s, e);
    }
    return null;
  }

  async #toSource(items) {
    if (!items.length) return [];
    try {
      const res = await this.llm.translate(items, this.target, this.source, (r, i) => marks(r) === marks(items[i]));
      if (res.includes(null)) this.warn('Part of a reply could not be translated and was left as it was.');
      return res.map((r) => (r === null ? null : this.words.mask(r)));
    } catch (e) {
      this.warn(`A reply was left untranslated: ${e.message}.`);
      return items.map(() => null);
    }
  }

  async textIn(t, state = { fence: false }) {
    const lines = t.split('\n'), jobs = [];
    const done = lines.map((line, n) => {
      if (/^\s*(```|~~~)/.test(line)) { state.fence = !state.fence; return line; }
      if (state.fence) return this.restoreKnown(line, true);
      const kept = [];
      const keep = (s) => `\u27e6${kept.push(s) - 1}\u27e7`;
      const l = line.replace(/`[^`]+`|https?:\/\/[^\s)]+|[^\s"'()[\],;:]*[/_][^\s"'()[\],;:]*/g, (m) => keep(this.restoreKnown(m, true)));
      const [, lead, core, tail] = /^(\s*)([^]*?)(\s*)$/.exec(l);
      const put = (s) => { for (let k = kept.length - 1; k >= 0; k--) s = s.replace(`\u27e6${k}\u27e7`, () => kept[k]); return s; };
      if (/\p{L}{2,}/u.test(core.replace(/\u27e6\d+\u27e7/g, ''))) jobs.push({ n, core, make: (r) => lead + put(r) + tail });
      return put(l);
    });
    const res = await this.#toSource(jobs.map((j) => j.core));
    res.forEach((r, i) => { if (r !== null) done[jobs[i].n] = jobs[i].make(r.replace(/\s*\n\s*/g, ' ')); });
    return done.join('\n');
  }

  // New file text. In code only comments and sentence-like strings reach the LLM, never the code itself.
  async contentIn(t, file, sameLines = new Map()) {
    const doc = DOC.test(file), jobs = [];
    const lines = t.split('\n').map((line) => {
      const same = sameLines.get(line) ?? this.lineRev.get(line);
      if (same !== undefined) return [same];
      const l = this.restoreNames(line);
      if (doc) return [l.match(/^\s*/)[0], { q: l.trim() }];
      const parts = [];
      let at = 0;
      for (const m of l.matchAll(/(?<=(?:^|\s)(?:\/\/+|#+|--|\/\*+|<!--|\*)\s+)\S.*?(?=\s*(?:\*\/|-->)?$)|(?<=")(?:[^"\\]|\\.)+(?=")|(?<=')(?:[^'\\]|\\.)+(?=')/gu)) {
        if (m.index < at || !(/\p{L}{2,}/u.test(m[0]) && (/ /.test(m[0]) || /[^\x00-\x7f]/.test(m[0]) || this.mem.rev.has(m[0]) || /\s$/.test(l.slice(0, m.index))))) continue;
        parts.push(l.slice(at, m.index), { q: m[0] });
        at = m.index + m[0].length;
      }
      return [...parts, l.slice(at)];
    });
    for (const parts of lines) parts.forEach((p, i) => {
      if (typeof p === 'string') return;
      const known = this.mem.rev.get(p.q);
      if (known !== undefined) parts[i] = known;
      else if (!this.translateFiles || !/\p{L}{2,}/u.test(p.q)) parts[i] = this.restoreKnown(p.q, true);
      else jobs.push({ parts, i, q: p.q });
    });
    const uniq = [...new Set(jobs.map((j) => j.q))], res = await this.#toSource(uniq);
    const got = new Map(uniq.map((q, i) => [q, res[i]]));
    for (const j of jobs) {
      const r = got.get(j.q);
      j.parts[j.i] = r !== null && (doc ? !/\n/.test(r) : risky(r) === risky(j.q)) ? r : this.restoreKnown(j.q, true);
    }
    return lines.map((p) => p.join('')).join('\n');
  }

  async toolIn(id, name, input) {
    const file = this.restoreNames(String(input?.file_path ?? input?.notebook_path ?? ''));
    const visit = async (v, key) => {
      if (Array.isArray(v)) { const r = []; for (const x of v) r.push(await visit(x, key)); return r; }
      if (v && typeof v === 'object') {
        const r = {};
        let same;
        if (typeof v.old_string === 'string') {
          r.old_string = this.#quoted(v.old_string, file) ?? v.old_string.split('\n').map((l) => this.lineRev.get(l) ?? this.restoreKnown(l)).join('\n');
          const a = v.old_string.split('\n'), b = r.old_string.split('\n');
          if (a.length === b.length) same = new Map(a.map((l, i) => [l, b[i]]));
        }
        for (const [k, x] of Object.entries(v)) {
          if (k === 'old_string' && 'old_string' in r) continue;
          r[k] = typeof x === 'string' && CONTENT_KEYS[name]?.includes(k) ? await this.contentIn(x, file, same) : await visit(x, k);
        }
        return Object.fromEntries(Object.keys(v).map((k) => [k, r[k]]));
      }
      if (typeof v !== 'string') return v;
      if (PATH_KEYS.has(key)) return this.restoreNames(v);
      if (TEXT_TOOLS.has(name) && TEXT_KEYS.has(key)) return this.textIn(v);
      return this.restoreKnown(v, key !== 'pattern');
    };
    const restored = await visit(input, '');
    if (!isDeepStrictEqual(restored, input)) this.mem.add('tool', id, { orig: input, restored });
    return restored;
  }

  async blockIn(orig, restored) { if (orig.trim() && orig !== restored) this.mem.add('block', restored.trim(), orig.trim()); }

  async message(msg) { // non-streamed reply
    if (!Array.isArray(msg?.content)) return msg;
    const content = [];
    for (const b of msg.content) {
      if (b.type === 'text') {
        const text = isData(b.text) ? this.restoreKnown(b.text, true) : await this.textIn(b.text);
        await this.blockIn(b.text, text);
        content.push({ ...b, text });
      } else content.push(b.type === 'tool_use' ? { ...b, input: await this.toolIn(b.id, b.name, b.input) } : b);
    }
    return { ...msg, content };
  }
}

const isData = (s) => /^\s*[{[]/.test(s);
const marks = (s) => (s.match(/\u27e6\d+\u27e7/g) ?? []).sort().join('');
const bare = (l) => l.replace(/^\s*\d+(?:\u2192|\t)/, '');
const pick = (known, k) => (known && known.orig?.[k] !== undefined && known.restored?.[k] !== undefined ? { orig: known.orig[k], restored: known.restored[k] } : null);

// Rewrites an event stream: text is released paragraph by paragraph, tool input once it is complete.
export class SseTranslator {
  constructor(tr) { this.tr = tr; this.raw = ''; this.blocks = new Map(); }

  async *push(chunk) {
    this.raw += chunk;
    for (let m; (m = /\r?\n\r?\n/.exec(this.raw));) {
      const f = this.raw.slice(0, m.index);
      this.raw = this.raw.slice(m.index + m[0].length);
      yield* this.#frame(f);
    }
  }

  async *#frame(frame) {
    const keep = frame + '\n\n';
    let ev;
    try { ev = JSON.parse(/^data:(.*)$/m.exec(frame)[1]); } catch { yield keep; return; }
    const b = this.blocks.get(ev.index);
    const emit = (delta) => `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: ev.index, delta })}\n\n`;
    if (ev.type === 'content_block_start' && ['text', 'tool_use'].includes(ev.content_block?.type)) {
      this.blocks.set(ev.index, { ...ev.content_block, buf: ev.content_block.text ?? '', orig: '', out: '', state: { fence: false } });
      yield ev.content_block.text ? `event: ${ev.type}\ndata: ${JSON.stringify({ ...ev, content_block: { ...ev.content_block, text: '' } })}\n\n` : keep;
    } else if (b && ev.delta?.type === 'text_delta') {
      b.buf += ev.delta.text;
      const cut = b.buf.lastIndexOf('\n\n');
      if (cut < 0) return;
      const part = b.buf.slice(0, cut + 2);
      b.buf = b.buf.slice(cut + 2);
      yield emit({ type: 'text_delta', text: await this.#text(b, part) });
    } else if (b && ev.delta?.type === 'input_json_delta') b.buf += ev.delta.partial_json;
    else if (b && ev.type === 'content_block_stop') {
      this.blocks.delete(ev.index);
      if (b.type === 'text') {
        if (b.buf) yield emit({ type: 'text_delta', text: await this.#text(b, b.buf) });
        await this.tr.blockIn(b.orig, b.out);
      } else if (b.buf) {
        let input;
        try { input = JSON.parse(b.buf); } catch { /* cut off by max_tokens */ }
        yield emit({ type: 'input_json_delta', partial_json: input === undefined ? this.tr.restoreNames(b.buf) : JSON.stringify(await this.tr.toolIn(b.id, b.name, input)) });
      }
      yield keep;
    } else yield keep;
  }

  async #text(b, t) {
    b.data ??= isData(t);
    const r = b.data ? this.tr.restoreKnown(t, true) : await this.tr.textIn(t, b.state);
    b.orig += t; b.out += r;
    return r;
  }
}
