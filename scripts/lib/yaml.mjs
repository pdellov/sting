// Minimal YAML subset reader. Sting has no runtime dependencies, so this covers exactly what
// `.sting/config.yml` and story frontmatter need.
//
// Supported: nested maps, scalars, quoted strings, inline lists `[a, b]`, block lists of
// scalars, `#` comments.
// Not supported (throws YamlError): tabs as indentation, multi-line scalars (`|`, `>`),
// inline maps `{a: 1}`, maps inside lists, anchors.
// Types: true/false, null/~, plain numbers. Everything else, including dates and yes/no,
// stays a string.

export class YamlError extends Error {
  constructor(message, line) {
    super(line ? `line ${line}: ${message}` : message);
    this.name = 'YamlError';
    this.line = line ?? null;
  }
}

const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const KEY_RE = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s#:][^:#]*?))\s*:(?:\s+(.*)|\s*)$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ESCAPES = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', 0: '\0' };

function convertPlain(text) {
  const t = text.trim();
  if (t === '' || t === '~' || /^(?:null|Null|NULL)$/.test(t)) return null;
  if (/^(?:true|True|TRUE)$/.test(t)) return true;
  if (/^(?:false|False|FALSE)$/.test(t)) return false;
  if (NUMBER_RE.test(t)) return Number(t);
  return t;
}

function cutComment(s) {
  const at = s.search(/(^|\s)#/);
  return at === -1 ? s : s.slice(0, at);
}

function readQuoted(text, start, line) {
  const quote = text[start];
  let out = '';
  let i = start + 1;
  while (i < text.length) {
    const c = text[i];
    if (quote === '"' && c === '\\') {
      const next = text[i + 1];
      out += next !== undefined && Object.hasOwn(ESCAPES, next) ? ESCAPES[next] : (next ?? '');
      i += 2;
      continue;
    }
    if (quote === "'" && c === "'" && text[i + 1] === "'") {
      out += "'";
      i += 2;
      continue;
    }
    if (c === quote) return { value: out, end: i + 1 };
    out += c;
    i += 1;
  }
  throw new YamlError('unterminated quoted string', line);
}

function readFlowList(text, start, line) {
  const out = [];
  let i = start + 1;
  for (;;) {
    while (text[i] === ' ' || text[i] === '\t') i += 1;
    if (i >= text.length) throw new YamlError('unterminated [ list', line);
    const c = text[i];
    if (c === ']') return { value: out, end: i + 1 };
    if (c === ',') {
      i += 1;
    } else if (c === '"' || c === "'") {
      const r = readQuoted(text, i, line);
      out.push(r.value);
      i = r.end;
    } else if (c === '[') {
      const r = readFlowList(text, i, line);
      out.push(r.value);
      i = r.end;
    } else {
      let j = i;
      while (j < text.length && text[j] !== ',' && text[j] !== ']') j += 1;
      out.push(convertPlain(text.slice(i, j)));
      i = j;
    }
  }
}

function assertOnlyComment(tail, line) {
  const t = tail.trim();
  if (t && !t.startsWith('#')) throw new YamlError(`unexpected text after value: ${t}`, line);
}

function readValue(raw, line) {
  const t = raw.trim();
  if (t === '') return null;
  const c = t[0];
  if (c === '"' || c === "'") {
    const r = readQuoted(t, 0, line);
    assertOnlyComment(t.slice(r.end), line);
    return r.value;
  }
  if (c === '[') {
    const r = readFlowList(t, 0, line);
    assertOnlyComment(t.slice(r.end), line);
    return r.value;
  }
  if (c === '{') throw new YamlError('inline maps are not supported', line);
  if (c === '|' || c === '>') throw new YamlError('multi-line scalars are not supported', line);
  return convertPlain(cutComment(t));
}

const isListItem = (text) => text === '-' || text.startsWith('- ');

function parseList(lines, start, indent) {
  const out = [];
  let i = start;
  while (i < lines.length && lines[i].indent === indent && isListItem(lines[i].text)) {
    const rest = lines[i].text.slice(1).trim();
    const c = rest[0];
    if (rest === '') out.push(null);
    else if (c === '"' || c === "'" || c === '[') out.push(readValue(rest, lines[i].no));
    else out.push(convertPlain(cutComment(rest))); // never split "key: value" inside a list item
    i += 1;
  }
  if (i < lines.length && lines[i].indent > indent) {
    throw new YamlError('nested structures inside lists are not supported', lines[i].no);
  }
  return [out, i];
}

function parseMap(lines, start, indent) {
  const obj = {};
  let i = start;
  while (i < lines.length) {
    const ln = lines[i];
    if (ln.indent < indent) break;
    if (ln.indent > indent) throw new YamlError('unexpected indentation', ln.no);
    if (isListItem(ln.text)) throw new YamlError('list item where a key was expected', ln.no);
    const m = KEY_RE.exec(ln.text);
    if (!m) throw new YamlError(`cannot read "${ln.text}" (expected "key: value")`, ln.no);
    const key = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2].replace(/''/g, "'") : m[3].trim();
    const rest = (m[4] ?? '').trim();
    i += 1;
    let value;
    if (rest === '' || rest.startsWith('#')) {
      const next = lines[i];
      if (next && next.indent > indent) [value, i] = parseNode(lines, i, next.indent);
      else if (next && next.indent === indent && isListItem(next.text)) [value, i] = parseList(lines, i, indent);
      else value = null;
    } else {
      value = readValue(rest, ln.no);
    }
    if (!UNSAFE_KEYS.has(key)) obj[key] = value;
  }
  return [obj, i];
}

function parseNode(lines, start, indent) {
  return isListItem(lines[start].text) ? parseList(lines, start, indent) : parseMap(lines, start, indent);
}

export function parseYaml(text) {
  const lines = [];
  String(text)
    .replace(/^﻿/, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .forEach((raw, idx) => {
      if (/^\s*(#.*)?$/.test(raw)) return;
      if (/^ *\t/.test(raw)) throw new YamlError('tabs are not allowed for indentation', idx + 1);
      const indent = raw.match(/^ */)[0].length;
      lines.push({ indent, text: raw.slice(indent).trimEnd(), no: idx + 1 });
    });
  if (!lines.length) return {};
  const [value, next] = parseNode(lines, 0, lines[0].indent);
  if (next < lines.length) throw new YamlError('unexpected indentation', lines[next].no);
  return value;
}
