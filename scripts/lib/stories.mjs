import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { parseFrontmatter, readStatusLoose } from './frontmatter.mjs';
import { paths } from './project.mjs';

/** `/Admin/Users/` and `admin/users` are the same area. */
export const normArea = (a) => String(a ?? '').trim().toLowerCase().replace(/^\/+|\/+$/g, '');

/** `/admin/users` -> `admin-users`: used for the story folder and the story id prefix. */
export const areaSlug = (a) => normArea(a).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'root';

export const STATUSES = ['proposed', 'approved', 'awaiting-fix', 'retired'];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) yield* walk(full);
    else if (name.endsWith('.md')) yield full;
  }
}

export function parseStoryBody(body) {
  let title = '';
  let inCriteria = false;
  const criteria = [];
  for (const line of String(body).split('\n')) {
    const t = line.trim();
    if (/^#{1,6}\s+criteria\s*$/i.test(t)) {
      inCriteria = true;
    } else if (/^#{1,6}\s/.test(t)) {
      inCriteria = false;
    } else if (inCriteria) {
      const m = /^[-*]\s+(.*\S)\s*$/.exec(t);
      if (m) criteria.push(m[1]);
    } else if (!title && t) {
      title = t;
    }
  }
  return { title, criteria };
}

/** Parse one story file's text. Never throws. */
export function parseStory(text, file) {
  const fm = parseFrontmatter(text);
  const d = fm.data;
  const stem = basename(file).replace(/\.md$/, '');
  const id = String(d.id ?? stem).toLowerCase();
  const { title, criteria } = parseStoryBody(fm.body);
  return {
    id,
    file,
    area: d.area == null ? '' : String(d.area),
    origin: d.origin ?? null,
    status: String(d.status ?? readStatusLoose(text) ?? 'proposed').toLowerCase(),
    critical: d.critical === true,
    prodSafe: d.prod_safe === true,
    test: typeof d.test === 'string' && d.test ? d.test : `tests/sting/${id}.spec.ts`,
    patterns: Array.isArray(d.patterns) ? d.patterns.map(String) : [],
    title,
    criteria,
    problem: fm.error,
  };
}

/** Every story under `.sting/stories/`. Unreadable files are skipped and listed in `problems`. */
export function loadStories(root) {
  const dir = paths(root).stories;
  const stories = [];
  const problems = [];
  if (!existsSync(dir)) return { stories, problems };
  for (const full of walk(dir)) {
    const rel = relative(root, full).split(sep).join('/');
    try {
      const story = parseStory(readFileSync(full, 'utf8'), rel);
      if (story.problem) problems.push(`${rel}: ${story.problem}`);
      stories.push(story);
    } catch (e) {
      problems.push(`${rel}: ${e.message}`);
    }
  }
  stories.sort((a, b) => a.id.localeCompare(b.id));
  return { stories, problems };
}

/**
 * A `gate.critical_flows` entry (e.g. `login`) selects stories whose id, id prefix or area matches it.
 */
export function matchesCriticalFlow(story, flows) {
  const area = normArea(story.area);
  return flows.some((raw) => {
    const flow = normArea(raw);
    return flow && (story.id === flow || story.id.startsWith(`${flow}-`) || area === flow);
  });
}

/** `tests/sting/tasks-012.spec.ts` -> `tasks-012`; null for anything that is not a story spec. */
export function storyIdFromTestFile(file) {
  const m = /^([a-z0-9][a-z0-9-]*)\.spec\.[cm]?[jt]sx?$/i.exec(basename(String(file)));
  return m ? m[1].toLowerCase() : null;
}

/**
 * A story's test is the file that carries its id, directly under tests/sting/. The guard and the baselines tell whose a
 * test is by that name, so a story whose `test:` points at another story's file (or outside the folder) is not trusted
 * with anything that writes: an approval of one story must never rewrite what another one is judged by.
 */
export function ownsItsTest(story) {
  const path = String(story.test ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  return /^tests\/sting\/[^/]+$/.test(path) && storyIdFromTestFile(path) === String(story.id).toLowerCase();
}
