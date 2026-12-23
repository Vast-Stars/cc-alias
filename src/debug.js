// Debug log: one JSON line per exchange, in plain text. Only written while debug is switched on.
import fs from 'node:fs';
import path from 'node:path';

export function openRecorder(dir, name, meta) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  const write = (r) => fs.appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...r }) + '\n', { mode: 0o600 });
  write({ meta });
  return { file, write };
}

export function latestLog(dir) {
  if (!fs.existsSync(dir)) return null;
  const logs = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f));
  return logs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? null;
}

export function readLog(file) {
  return fs.readFileSync(file, 'utf8').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
}
