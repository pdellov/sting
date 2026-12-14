import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.mjs';
import { paths } from './project.mjs';
import { QueueError } from './queue.mjs';

// `.sting/releases/<version>.md`: one file per release. It is two things at once. The report of the last
// release test (stories by area, problems, quarantined tests, known bugs), and the marker that says which
// work items went out with the release and when, which is what /sting:release-check works from.
// Only Sting's scripts write it; the guard refuses an agent's edit. The front matter holds what scripts
// read back (result, story ids, release time, item ids); the body holds what a person reads, in two
// blocks that are replaced independently, so a new test run does not erase what was released.

export const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,39}$/;

export function assertVersion(version) {
  const v = String(version ?? '');
  if (!VERSION_RE.test(v) || v.includes('..')) {
    throw new QueueError(`"${v.slice(0, 40)}" is not a usable release name: use letters, digits and . _ + - (for example 1.4.0), at most 40 characters`);
  }
  return v;
}

export const releaseFile = (root, version) => join(paths(root).releases, `${assertVersion(version)}.md`);

const BLOCKS = {
  report: ['<!-- sting:report -->', '<!-- /sting:report -->'],
  released: ['<!-- sting:released -->', '<!-- /sting:released -->'],
};

function replaceBlock(body, name, content) {
  const [open, close] = BLOCKS[name];
  const block = `${open}\n${String(content).trim()}\n${close}`;
  const from = body.indexOf(open);
  const to = body.indexOf(close);
  if (from !== -1 && to > from) return `${body.slice(0, from)}${block}${body.slice(to + close.length)}`;
  return `${body.trim() ? `${body.trimEnd()}\n\n` : ''}${block}\n`;
}

const asList = (v) => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)]);

/** A release as its file says: `{ version, file, data, body }`, or null when there is no such release. */
export function readRelease(root, version) {
  const file = releaseFile(root, version);
  if (!existsSync(file)) return null;
  const fm = parseFrontmatter(readFileSync(file, 'utf8'));
  return {
    version: String(fm.data.version ?? version),
    file,
    data: {
      ...fm.data,
      items: asList(fm.data.items),
      passed_stories: asList(fm.data.passed_stories),
      failed_stories: asList(fm.data.failed_stories),
      unguarded_stories: asList(fm.data.unguarded_stories),
    },
    body: fm.body ?? '',
    problem: fm.error,
  };
}

/** Every release, the most recent first (by when it went out, else when it was tested). */
export function listReleases(root) {
  const dir = paths(root).releases;
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    const version = name.slice(0, -3);
    if (!VERSION_RE.test(version)) continue;
    const r = readRelease(root, version);
    if (r) out.push(r);
  }
  const when = (r) => String(r.data.released_at ?? r.data.tested_at ?? '');
  return out.sort((a, b) => when(b).localeCompare(when(a)) || b.version.localeCompare(a.version));
}

export const latestRelease = (root) => listReleases(root)[0] ?? null;

/**
 * Create or update a release file: `patch` is merged into the front matter, and each entry of `blocks`
 * (`report`, `released`) replaces that part of the body and nothing else.
 */
export function writeRelease(root, version, patch = {}, blocks = {}) {
  const file = releaseFile(root, version);
  const current = readRelease(root, version);
  if (current?.problem) throw new QueueError(`cannot update ${file}: ${current.problem}. Fix the file by hand first.`);
  const data = { ...(current?.data ?? {}), version: assertVersion(version), ...patch };
  let body = current?.body ?? '';
  for (const [name, content] of Object.entries(blocks)) body = replaceBlock(body, name, content);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, stringifyFrontmatter(data, body));
  renameSync(tmp, file);
  return readRelease(root, version);
}
