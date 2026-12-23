// Reversible, case-preserving substring replacement for a small fixed word list.
const WORD = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ALIAS = /^[A-Za-z][A-Za-z0-9]*$/;
const lower = (s) => s.toLowerCase();
const cap = (s) => s[0].toUpperCase() + s.slice(1).toLowerCase();

export function validate(words) {
  const pairs = Object.entries(words);
  for (const [a, b] of pairs) {
    if (!WORD.test(a) || a.length < 3) throw new Error(`invalid word "${a}": use 3+ letters, digits, . _ -`);
    if (typeof b !== 'string' || !ALIAS.test(b) || b.length < 4) throw new Error(`invalid alias for "${a}": use 4+ letters/digits, starting with a letter`);
  }
  const as = pairs.map(([a]) => lower(a));
  const bs = pairs.map(([, b]) => lower(b));
  if (new Set(as).size !== as.length) throw new Error('two words differ only by case');
  bs.forEach((b, i) => {
    for (const a of as) if (b.includes(a) || a.includes(b)) throw new Error(`alias "${b}" overlaps a real word`);
    bs.forEach((o, j) => { if (i !== j && o.includes(b)) throw new Error(`alias "${b}" overlaps alias "${o}"`); });
  });
}

// Casings without a natural counterpart (e.g. aCmE) become <alias>q<hex case mask>q, so they stay reversible.
function caseMask(s) {
  let m = 0n;
  for (let i = 0; i < s.length; i++) if (s[i] !== lower(s[i])) m |= 1n << BigInt(i);
  return m.toString(16);
}
function applyMask(a, hex) {
  const m = BigInt('0x' + hex);
  return [...lower(a)].map((c, i) => (m >> BigInt(i)) & 1n ? c.toUpperCase() : c).join('');
}

export class Aliaser {
  constructor(words) {
    validate(words);
    this.entries = Object.entries(words).map(([a, b]) => {
      const fwd = new Map(), rev = new Map();
      for (const [x, y] of [[a, b], [lower(a), lower(b)], [a.toUpperCase(), b.toUpperCase()], [cap(a), cap(b)]]) {
        if (!fwd.has(x) && !rev.has(y)) { fwd.set(x, y); rev.set(y, x); }
      }
      return { a, b, la: lower(a), lb: lower(b), fwd, rev, maxHex: Math.ceil(a.length / 4) };
    });
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sorted = [...this.entries].sort((x, y) => y.a.length - x.a.length);
    this.byWord = new Map(this.entries.map((e) => [e.la, e]));
    this.wordRe = sorted.length ? new RegExp(sorted.map((e) => esc(e.la)).join('|'), 'gi') : null;
    this.aliasRe = sorted.length ? new RegExp(sorted.map((e) => esc(e.lb)).join('|'), 'i') : null;
  }
  hasWord(s) { return !!this.wordRe && s.search(this.wordRe) >= 0; }
  hasAlias(s) { return !!this.aliasRe && this.aliasRe.test(s); }
  findAlias(s) { const m = this.aliasRe?.exec(s); return m ? { alias: m[0], index: m.index } : null; }

  mask(s) {
    if (!this.wordRe) return s;
    const out = s.replace(this.wordRe, (m) => {
      const e = this.byWord.get(lower(m));
      return e.fwd.get(m) ?? `${lower(e.b)}q${caseMask(m)}q`;
    });
    if (out !== s && this.hasWord(out)) throw new Error('a word is still present after replacement');
    return out;
  }
  restore(s) { const r = new Restorer(this); return r.push(s) + r.flush(); }
}

// Streaming restore: holds back only a tail that may still become an alias.
// json=true means the text is raw JSON source, so escapes such as \n are never read as letters.
export class Restorer {
  constructor(aliaser, json = false) { this.al = aliaser; this.json = json; this.buf = ''; }
  push(s) { this.buf += s; return this.#run(false); }
  flush() { return this.#run(true); }
  #run(final) {
    const s = this.buf, ls = lower(s);
    // Characters whose lowercase has another length would shift indexes; compare slices instead then.
    const at = ls.length === s.length ? (i, n) => ls.slice(i, i + n) : (i, n) => lower(s.slice(i, i + n));
    let out = '', i = 0;
    scan: while (i < s.length) {
      if (this.json && s[i] === '\\') {
        const n = s[i + 1] === 'u' ? 6 : 2;
        if (i + n > s.length && !final) break;
        out += s.slice(i, i + n); i += n; continue;
      }
      for (const e of this.al.entries) {
        const n = e.lb.length, got = at(i, n);
        if (got === e.lb) {
          const rest = s.slice(i + n, i + n + e.maxHex + 2);
          const m = /^q([0-9a-f]+)q/.exec(rest);
          if (m) { out += applyMask(e.a, m[1]); i += n + m[0].length; continue scan; }
          if (!final && i + n + rest.length === s.length && rest.length < e.maxHex + 2 && /^(q[0-9a-f]*)?$/.test(rest)) break scan;
          out += e.rev.get(s.slice(i, i + n)) ?? e.a; i += n; continue scan;
        }
        if (!final && i + n > s.length && e.lb.startsWith(got)) break scan;
      }
      out += s[i++];
    }
    this.buf = s.slice(i);
    return out;
  }
}
