import { areasForFiles, unmappedFiles } from './areas.mjs';
import { matchesCriticalFlow, normArea, storyIdFromTestFile } from './stories.mjs';

// Changes that cannot break the running app and so do not warrant a gate run on their own.
const IGNORED_PREFIXES = ['.sting/cache/', '.sting/context/', '.sting/queue/', '.sting/releases/', '.claude/', '.github/', '.vscode/', '.idea/', 'docs/'];
const IGNORED_FILE_RE = new RegExp(
  [
    String.raw`(^|/)(\.gitignore|\.editorconfig|\.nvmrc|LICENSE[^/]*)$`,
    String.raw`(^|/)(\.prettierrc[^/]*|\.eslintrc[^/]*|eslint\.config\.[^/]+)$`,
    String.raw`\.(md|mdx|txt)$`,
  ].join('|'),
  'i',
);
// The app's own unit tests do not change what the browser sees (Sting's story tests do).
const UNIT_TEST_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;

export function isIgnorableChange(file) {
  // Sting's own tests and stories are the gate's input: changing one selects that story.
  if (file.startsWith('tests/sting/') || file.startsWith('.sting/stories/')) return false;
  return IGNORED_PREFIXES.some((p) => file.startsWith(p)) || IGNORED_FILE_RE.test(file) || UNIT_TEST_RE.test(file);
}

export const relevantChanges = (files) => files.filter((f) => !isIgnorableChange(f));

/**
 * Which approved stories the gate runs for a session that changed `relevant` files:
 *  - the stories of every area the change touches (files -> areas via map.md, plus the areas of changed story/test files),
 *  - every story flagged `critical: true`, and every one that `gate.critical_flows` names, whatever the change.
 * Stories that are `awaiting-fix`, `proposed` or `retired` never run: a known unfixed bug must not
 * block every session.
 *
 * Changed source files that no area in map.md claims (global CSS, layouts, shared libraries, new
 * folders) cannot be tied to an area, and they are the changes most likely to break many pages at
 * once. `gate.unmapped` says what to do about them: `critical` (the default) adds nothing to the critical
 * stories and critical flows that run anyway, and the gate says so; `all` selects every approved story;
 * `ignore` adds nothing and says nothing.
 */
export function selectStories({ stories, map, relevant, config }) {
  const eligible = stories.filter((s) => s.status === 'approved');
  const changedStoryIds = new Set();
  for (const f of relevant) {
    const asTest = storyIdFromTestFile(f);
    if (asTest && f.startsWith('tests/sting/')) changedStoryIds.add(asTest);
    for (const s of stories) if (s.file === f || s.test === f) changedStoryIds.add(s.id);
  }
  const touched = areasForFiles(map, relevant);
  const touchedKeys = new Set([...touched].map(normArea));
  for (const s of stories) if (changedStoryIds.has(s.id) && s.area) touchedKeys.add(normArea(s.area));

  const sourceFiles = relevant.filter((f) => !f.startsWith('.sting/') && !f.startsWith('tests/sting/'));
  const unmapped = unmappedFiles(map, sourceFiles);
  const policy = config.gate.unmapped ?? 'critical';
  const fellBackToAll = unmapped.length > 0 && policy === 'all';
  const onlyCritical = unmapped.length > 0 && policy === 'critical';

  const why = new Map();
  const selected = [];
  for (const s of eligible) {
    let reason = null;
    if (s.critical) reason = 'critical';
    else if (matchesCriticalFlow(s, config.gate.critical_flows)) reason = 'critical flow';
    else if (changedStoryIds.has(s.id)) reason = 'changed';
    else if (touchedKeys.has(normArea(s.area))) reason = `area ${s.area}`;
    else if (fellBackToAll) reason = 'changed files outside map.md';
    if (reason) {
      selected.push(s);
      why.set(s.id, reason);
    }
  }
  return { selected, why, touchedAreas: [...touched], unmapped, fellBackToAll, onlyCritical };
}
