// Applies the aliaser to Anthropic Messages API bodies and event streams.
import { Restorer } from './alias.js';

// Protocol fields and opaque values that must stay byte-identical.
const SKIP = new Set(['type', 'role', 'id', 'tool_use_id', 'model', 'media_type', 'signature', 'encrypted_content', 'encrypted_index', 'encrypted_stdout']);
// Below these keys everything is user data, object keys included.
const FREE = new Set(['input', 'input_schema', 'schema', 'metadata']);

export function walk(v, fn, free = false, notes = null) {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return v.map((x) => walk(x, fn, free, notes));
  if (!v || typeof v !== 'object') return v;
  if (!free) {
    if (v.type === 'thinking' || v.type === 'redacted_thinking') { notes?.thinking?.(v.thinking ?? ''); return v; } // signed
    if (v.type === 'base64') { notes?.binary?.(); return v; }
  }
  const serverTool = !free && typeof v.type === 'string' && (v.type === 'server_tool_use' || /_\d{8}$/.test(v.type));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => {
    if (!free && ((SKIP.has(k) && typeof x === 'string') || (serverTool && k === 'name'))) return [k, x];
    return [free ? fn(k) : k, walk(x, fn, free || FREE.has(k), notes)];
  }));
}

export class SseRestorer {
  constructor(aliaser) { this.al = aliaser; this.raw = ''; this.blocks = new Map(); }

  push(text) {
    this.raw += text;
    let out = '', m;
    while ((m = /\r?\n\r?\n/.exec(this.raw))) {
      const frame = this.raw.slice(0, m.index);
      this.raw = this.raw.slice(m.index + m[0].length);
      out += this.#frame(frame);
    }
    return out;
  }
  end() { const r = this.raw; this.raw = ''; return r ? this.#frame(r) : ''; }

  #emit(ev) { return `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`; }

  #frame(frame) {
    const data = frame.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data) return frame + '\n\n';
    let ev;
    try { ev = JSON.parse(data); } catch { return frame + '\n\n'; }
    const d = ev.delta;
    if (ev.type === 'content_block_delta' && d) {
      const field = d.type === 'text_delta' ? 'text' : d.type === 'input_json_delta' ? 'partial_json' : null;
      if (field) {
        let b = this.blocks.get(ev.index);
        if (!b) this.blocks.set(ev.index, (b = { r: new Restorer(this.al, field === 'partial_json'), type: d.type, field }));
        const s = b.r.push(d[field]);
        return s || !d[field] ? this.#emit({ ...ev, delta: { ...d, [field]: s } }) : '';
      }
      if (d.type === 'thinking_delta' || d.type === 'signature_delta') return frame + '\n\n';
    }
    if (ev.type === 'content_block_stop') {
      const b = this.blocks.get(ev.index);
      this.blocks.delete(ev.index);
      const tail = b?.r.flush();
      return (tail ? this.#emit({ type: 'content_block_delta', index: ev.index, delta: { type: b.type, [b.field]: tail } }) : '') + frame + '\n\n';
    }
    return this.#emit(walk(ev, (s) => this.al.restore(s)));
  }
}
