import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bulletFields, splitSections } from './markdown.mjs';
import { paths } from './project.mjs';
import { normArea } from './stories.mjs';

const escapeRe = (s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');

/** Glob -> RegExp. `*` and `?` stay inside a path segment, `**` crosses them. A plain directory matches everything under it. */
export function globToRegExp(glob) {
  let g = String(glob).trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  if (!/[*?]/.test(g)) return new RegExp(`^${escapeRe(g)}(?:/.*)?$`);
  let re = '';
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i += 1;
        if (g[i + 1] === '/') {
          i += 1;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += escapeRe(c);
    }
  }
  return new RegExp(`^${re}$`);
}

const splitList = (s) => String(s ?? '').split(',').map((x) => x.trim().replace(/^`|`$/g, '')).filter(Boolean);

/**
 * `.sting/context/map.md`: one `## <area>` section per area with `- files:` (comma-separated globs),
 * and optional `- name:` and `- keywords:`.
 */
export function loadMap(root) {
  const file = join(paths(root).context, 'map.md');
  if (!existsSync(file)) return [];
  const { sections } = splitSections(readFileSync(file, 'utf8'));
  return sections.map((s) => {
    const f = bulletFields(s.body);
    const files = splitList(f.files);
    return {
      area: s.heading,
      key: normArea(s.heading),
      name: f.name ?? '',
      files,
      keywords: splitList(f.keywords),
      matchers: files.map(globToRegExp),
    };
  });
}

/** Areas that own at least one of `files`. */
export function areasForFiles(map, files) {
  const hit = new Set();
  for (const entry of map) {
    if (files.some((f) => entry.matchers.some((re) => re.test(f)))) hit.add(entry.area);
  }
  return hit;
}

/** Files that no area in the map claims. */
export function unmappedFiles(map, files) {
  return files.filter((f) => !map.some((entry) => entry.matchers.some((re) => re.test(f))));
}

const wordRe = (term) => new RegExp(`(^|[^a-z0-9])${escapeRe(term.toLowerCase())}([^a-z0-9]|$)`);

/** Areas a prompt talks about, most-mentioned first: by route, name, keyword or an explicit file path. */
export function areasForPrompt(map, prompt) {
  const text = String(prompt ?? '').toLowerCase();
  const scored = [];
  for (const entry of map) {
    let score = 0;
    const terms = [entry.key, entry.name, ...entry.keywords].filter((t) => t && t.length >= 3);
    for (const term of terms) if (wordRe(term).test(text)) score += 2;
    for (const f of entry.files) {
      if (/[*?]/.test(f)) continue;
      const base = f.split('/').pop();
      if (text.includes(f.toLowerCase()) || (base.length >= 5 && base.includes('.') && text.includes(base.toLowerCase()))) score += 3;
    }
    if (score) scored.push({ area: entry.area, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((s) => s.area);
}
