/**
 * Every key-value pair in a TOML document with a string or plain value, by its
 * full key path (table, dotted key, inline tables). Read token by token, so text
 * inside a string, one spanning lines included, is never taken for a key or a
 * table. Enough of TOML to read a config, not a validator: a line it can't read
 * is skipped.
 */
export function tomlPairs(text: string): [string[], string][] {
  return readToml(text).pairs;
}

/** tomlPairs, and the tables the document's headers name. Array items are pairs under their index. */
export function readToml(text: string) {
  // Offsets let the installer change just the Board keys, preserving comments and formatting.
  const values = new Map<string, { start: number; end: number }>();
  const headers = new Map<string, number>();
  let malformed = false;
  const out: [string[], string][] = [];
  const at = (re: RegExp, i: number) => {
    re.lastIndex = i;
    return re.exec(text);
  };
  const SPACE = /(?:\s|#[^\n]*)*/y;
  const KEY = /[ \t]*(?:"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'|([A-Za-z0-9_-]+))[ \t]*/y;
  const STRING = /"""((?:[^\\]|\\[\s\S])*?)"""(?!")|'''([\s\S]*?)'''(?!')|"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'/y;
  const BARE = /[^\s,\]}#]*/y;
  const skip = (i: number) => i + at(SPACE, i)![0].length;
  const keyPath = (i: number): [string[], number] | null => {
    const path: string[] = [];
    for (;;) {
      const m = at(KEY, i);
      if (!m) return null;
      path.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] ?? m[3]));
      i += m[0].length;
      if (text[i] !== '.') return [path, i];
      i++;
    }
  };
  // The value at i, recorded under `path` (an array's items under their index); returns where it ends.
  const value = (i: number, path: string[]): number => {
    const end = parseValue(i, path);
    values.set(JSON.stringify(path), { start: i, end });
    if (end <= i || end > text.length) malformed = true;
    return end;
  };
  const parseValue = (i: number, path: string[]): number => {
    const s = at(STRING, i);
    if (s) {
      const basic = s[1] ?? s[3];
      out.push([path, basic !== undefined ? basic.replace(/\\(.)/g, '$1') : (s[2] ?? s[4])]);
      return i + s[0].length;
    }
    const open = text[i];
    if (open === '{' || open === '[') {
      const close = open === '{' ? '}' : ']';
      let item = 0;
      i = skip(i + 1);
      while (i < text.length && text[i] !== close) {
        let next: number;
        if (open === '{') {
          const k = keyPath(i);
          if (!k || text[k[1]] !== '=') {
            malformed = true;
            return text.length;
          }
          next = value(skip(k[1] + 1), [...path, ...k[0]]);
        } else next = value(i, [...path, String(item++)]);
        if (next === i) return text.length;
        i = skip(next);
        if (text[i] === ',') i = skip(i + 1);
      }
      return i + 1;
    }
    if (open === '"' || open === "'") malformed = true;
    const bare = at(BARE, i)![0];
    out.push([path, bare]);
    return i + bare.length;
  };
  let table: string[] = [];
  for (let i = skip(0); i < text.length; i = skip(i)) {
    const header = text.startsWith('[[', i) ? 2 : text[i] === '[' ? 1 : 0;
    const k = keyPath(i + header);
    if (k && header && text.startsWith(']'.repeat(header), k[1])) {
      table = k[0];
      i = k[1] + header;
      const newline = text.indexOf('\n', i);
      headers.set(JSON.stringify(table), newline < 0 ? text.length : newline + 1);
    } else if (k && !header && text[k[1]] === '=') {
      i = value(skip(k[1] + 1), [...table, ...k[0]]);
    } else {
      malformed = true;
      const eol = text.indexOf('\n', i);
      if (eol < 0) break;
      i = eol + 1;
    }
  }
  return { pairs: out, values, headers, malformed };
}

/** Replace a value or insert it into its nearest table (including dotted and inline tables).
 * The installer passes simple, bare key names and already serialized values. */
export function setTomlValue(text: string, path: string[], literal: string): string {
  const { values, headers, malformed } = readToml(text);
  if (malformed) throw new Error('Cannot safely edit this TOML');
  const span = values.get(JSON.stringify(path));
  if (span) return text.slice(0, span.start) + literal + text.slice(span.end);

  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  for (let n = path.length - 1; n >= 0; n--) {
    const parent = JSON.stringify(path.slice(0, n));
    const pair = path.slice(n).join('.') + ' = ' + literal;
    const inline = values.get(parent);
    if (inline) {
      if (text[inline.start] !== '{') throw new Error('Expected a TOML table');
      const i = inline.start + 1;
      const comma = text.slice(i, inline.end - 1).trim() ? ', ' : '';
      return text.slice(0, i) + pair + comma + text.slice(i);
    }
    const i = n === 0 ? (text.startsWith('\uFEFF') ? 1 : 0) : headers.get(parent);
    if (i !== undefined) {
      const before = text.slice(0, i);
      return before + (n && !before.endsWith('\n') ? nl : '') + pair + nl + text.slice(i);
    }
  }
  throw new Error('Missing TOML root');
}
