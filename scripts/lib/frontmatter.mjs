import { parseYaml } from './yaml.mjs';

/** Split a markdown file into YAML frontmatter and body. Never throws. */
export function parseFrontmatter(text) {
  const src = String(text).replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const lines = src.split('\n');
  if (lines[0].trimEnd() !== '---') return { data: {}, body: src, hasFrontmatter: false, error: null };
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trimEnd() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: {}, body: src, hasFrontmatter: false, error: 'frontmatter is not closed' };
  const body = lines.slice(end + 1).join('\n');
  try {
    return { data: parseYaml(lines.slice(1, end).join('\n')) ?? {}, body, hasFrontmatter: true, error: null };
  } catch (e) {
    return { data: {}, body, hasFrontmatter: true, error: e.message };
  }
}

const stripBom = (text) => String(text).replace(/^﻿/, '').replace(/\r\n/g, '\n');

/** The lines between the first two `---` lines. A header that is never closed counts up to the end: the guard must not miss anything. */
function headerLines(text) {
  const lines = stripBom(text).split('\n');
  if (lines[0]?.trimEnd() !== '---') return null;
  const out = [];
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trimEnd() === '---') break;
    out.push(lines[i]);
  }
  return out;
}

/** `approved`, `"approved"`, `[approved]`, `approved # note` -> the words a reader could take as the value. */
function wordsOf(raw) {
  const clean = String(raw).replace(/(^|\s)#.*$/, '').trim();
  const pieces = clean.startsWith('[') ? clean.replace(/^\[|\]$/g, '').split(',') : [clean];
  return pieces.map((p) => /^["']?([A-Za-z][A-Za-z0-9._-]*)/.exec(p.trim())?.[1]?.toLowerCase()).filter(Boolean);
}

/**
 * Every value a reader of the header could take for a top-level `key`, and whether the key is written more
 * than once. The guard reads files two ways at once: the real parser (what the rest of Sting sees: the last
 * duplicate wins, keys may be quoted, a byte order mark is ignored, the whole header may be indented, a value
 * may be a list) and a plain scan of the lines (which also finds what a broken header hides). It treats
 * anything either of them finds as a value, so the two can never disagree in a way that hides a change.
 */
export function fieldCandidates(text, key) {
  const values = new Set();
  const lines = headerLines(text);
  if (!lines) return { values, duplicate: false };
  const content = lines.filter((l) => l.trim() && !l.trim().startsWith('#'));
  const top = content.length ? Math.min(...content.map((l) => l.match(/^ */)[0].length)) : 0;
  const re = new RegExp(`^( *)["']?${key}["']?\\s*:(.*)$`);
  let atTop = 0;
  lines.forEach((line, i) => {
    const m = re.exec(line);
    if (!m) return;
    if (m[1].length === top) atTop += 1;
    const inline = wordsOf(m[2]);
    if (inline.length || m[2].replace(/(^|\s)#.*$/, '').trim()) inline.forEach((w) => values.add(w));
    else {
      for (const next of lines.slice(i + 1)) {
        const item = /^( *)-\s+(.*)$/.exec(next);
        if (!item || item[1].length <= m[1].length) break;
        wordsOf(item[2]).forEach((w) => values.add(w));
      }
    }
  });
  const parsed = parseFrontmatter(text).data?.[key];
  for (const v of Array.isArray(parsed) ? parsed : [parsed]) if (v !== undefined && v !== null) String(v).trim().toLowerCase().split(/[\s,]+/).filter(Boolean).forEach((w) => values.add(w));
  return { values, duplicate: atTop > 1 };
}

/** The first `status:` of a header, lowercased, or null. Kept for readers that only need one answer; the guard uses fieldCandidates. */
export function readStatusLoose(text) {
  return readFieldLoose(text, 'status');
}

/** Like readStatusLoose, for any plain top-level `key: value` line of the header (the value is returned lowercased, without quotes). */
export function readFieldLoose(text, key) {
  const lines = headerLines(text);
  if (!lines) return null;
  const re = new RegExp(`^["']?${key}["']?\\s*:\\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)`);
  for (const line of lines) {
    const m = re.exec(line);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

// ---- writing -------------------------------------------------------------------------------------
// The inverse of parseFrontmatter, restricted to what yaml.mjs can read back: scalars, lists of
// scalars and nested maps. Strings that a plain scalar could not carry are written as JSON strings,
// which are valid double-quoted YAML (control characters are blanked first because yaml.mjs does not
// read \uXXXX escapes).

const PLAIN_RE = /^[A-Za-z0-9_./@][A-Za-z0-9 _./@()-]*$/;
const RESERVED_RE = /^(?:null|~|true|false|yes|no|on|off)$/i;
const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const KEY_OK_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function yamlScalar(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  const s = String(value);
  if (PLAIN_RE.test(s) && !/\s$/.test(s) && !RESERVED_RE.test(s) && !NUMBER_RE.test(s)) return s;
  return JSON.stringify(s.replace(CONTROL_RE, ' ').replace(LONE_SURROGATE_RE, '�'));
}

const inlineSafe = (s) => typeof s === 'string' && /^[A-Za-z0-9_./@:-]+$/.test(s) && !RESERVED_RE.test(s) && !NUMBER_RE.test(s);

function emit(lines, obj, indent) {
  const pad = ' '.repeat(indent);
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (!KEY_OK_RE.test(key)) throw new Error(`frontmatter key not writable: ${key}`);
    if (Array.isArray(value)) {
      if (value.some((v) => isPlainObject(v) || Array.isArray(v))) throw new Error(`frontmatter list of non-scalars: ${key}`);
      if (!value.length) lines.push(`${pad}${key}: []`);
      else if (value.length <= 6 && value.every(inlineSafe) && value.join(', ').length <= 70) lines.push(`${pad}${key}: [${value.join(', ')}]`);
      else {
        lines.push(`${pad}${key}:`);
        for (const item of value) lines.push(`${pad}  - ${yamlScalar(item)}`);
      }
    } else if (isPlainObject(value)) {
      const entries = Object.entries(value).filter(([, v]) => v !== undefined);
      if (!entries.length) lines.push(`${pad}${key}: null`);
      else {
        lines.push(`${pad}${key}:`);
        emit(lines, value, indent + 2);
      }
    } else {
      lines.push(`${pad}${key}: ${yamlScalar(value)}`);
    }
  }
}

/** `---` frontmatter + body, readable again by parseFrontmatter. */
export function stringifyFrontmatter(data, body = '') {
  const lines = ['---'];
  emit(lines, data, 0);
  lines.push('---');
  const text = String(body).replace(/^\n+/, '');
  return `${lines.join('\n')}\n${text}${text && !text.endsWith('\n') ? '\n' : ''}`;
}
