import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { anyOpenApproval, autoApprovalId, CONFIG_APPROVAL, hasOpenApproval, hasOpenItemApproval, hasOpenStoryApproval, ID_RE, ITEM_ID_RE } from './approvals.mjs';
import { fieldCandidates, parseFrontmatter } from './frontmatter.mjs';
import { locate, realpathLoose } from './project.mjs';
import { ownsItsTest, storyIdFromTestFile } from './stories.mjs';
import { parseYaml } from './yaml.mjs';

const ALLOW = { allow: true };
const deny = (reason) => ({ deny: reason });

export const needsApproval = (action, rel, id) =>
  `Sting guard: ${action} \`${rel}\` needs the user's approval of story \`${id}\`, and there is no open approval for it. Do not work around this. ` +
  `If the story really changes, show the user the new criteria and ask for confirmation with AskUserQuestion: a question whose text contains \`[sting:approve ${id}]\`, ` +
  `options \`Approve\` / \`Change\` / \`Reject\` (or, for several stories at once, \`[sting:approve ${id} <other ids>]\` with \`Approve all\` / \`Choose one by one\` / \`Change\` / \`Reject all\`: see the write-stories skill); or ask them to type \`/sting:approve ${id}\`. If a test is failing, fix the application code instead of the test.`;

const needsItemApproval = (action, rel, id) =>
  `Sting guard: ${action} \`${rel}\` needs the user's approval of work item \`${id}\`, and there is no open approval for it. Do not work around this. ` +
  `Show the user the proposal and ask with AskUserQuestion: one question per item, its text containing \`[sting:approve ${id}]\`, ` +
  `options \`Approve\` / \`Postpone\` / \`Discard\`; or ask them to type \`/sting:approve ${id}\`. Then run \`queue.mjs approve ${id}\` instead of editing the file. Approvals lapse after 48 hours.`;

const needsAutoApproval = (rel, id) =>
  `Sting guard: making work item \`${id}\` autonomous (\`autonomy: auto\` in \`${rel}\`) lets a worker build it, push a branch and open a pull request without the user watching, and there is no open approval for that. Do not work around this. ` +
  `Ask with AskUserQuestion: one question saying exactly that, its text containing \`[sting:approve ${autoApprovalId(id)}]\`, options \`Approve\` / \`Keep manual\`; or ask them to type \`/sting:approve ${autoApprovalId(id)}\`. Then run \`queue.mjs autonomy ${id} auto\` instead of editing the file.`;

export const NESTED = (rel) =>
  `Sting guard: \`${rel}\` is inside a \`.sting\` folder that is not the project's own. Sting reads approvals, settings and the work queue only from \`.sting/\` at the root of the project, and a second one would be a place to forge them. Do not create one.`;

const FOREIGN_TEST = (rel, moved, id) =>
  `Sting guard: story \`${id}\` cannot point its test at \`${moved}\`. A story's test is \`tests/sting/${id}.spec.ts\`, the file that carries its id: the guard and the baselines tell whose a test is by that name, so approving ${id} must not reach another story's test. Keep \`test:\` as it is.`;

const DUPLICATE_KEY = (rel, key) =>
  `Sting guard: this edit would leave \`${key}:\` written more than once in the header of \`${rel}\`. Sting's readers take the last one while a quick look takes the first, which is how a change of ${key} could be hidden. Write it once.`;

const SCRIPT_ONLY_STATUS = (rel, id, to) =>
  `Sting guard: moving work item \`${id}\` to \`${to}\` is done by Sting's own scripts (queue.mjs, fix.mjs, release.mjs), which check what has to be true first; a hand edit of \`${rel}\` would skip those checks. Run the script instead.`;

const SCRIPT_FIELDS = (rel, changed) =>
  `Sting guard: \`${rel}\` has fields that Sting's scripts write and later rely on (${changed.join(', ')}): a worker's branch and base commit decide what gets pushed, and the release record decides what a release says. The agent may change the title, the area and the text below the header, not those.`;

export const SCRIPTED = (rel, what, script) =>
  `Sting guard: \`${rel}\` (${what}) is written by Sting's own script (${script}), not by hand: a hand edit would skip the checks the script makes before it changes what the gate runs or what a release says.`;

const needsConfigApproval = (rel, changed) =>
  `Sting guard: \`${rel}\` is changing ${changed.join(', ')}. Those settings decide what Sting runs, how strict the gate is, and where it sends tokens, so they are the user's to change, and there is no open approval for it. Do not work around this. ` +
  `Tell the user exactly what you want to set (and, for a token, only the NAME of its environment variable), then ask with AskUserQuestion: one question, its text containing \`[sting:approve config]\`, options \`Approve\` / \`Change\` / \`Reject\`; or ask them to type \`/sting:approve config\`. The approval covers one turn.`;

// The parts of the config that run commands (app.start, app.seed), open the app (app.url), set how strict
// the gate is (gate), decide where a credential is sent (signals.source, signals.posthog), what may be built
// without the user watching (autonomy), whether anything runs while they are away (nightly), or when a release
// counts as having worked (verification).
const PROTECTED_CONFIG = [
  ['app', 'start'], ['app', 'seed'], ['app', 'url'], ['gate'],
  ['signals', 'source', 'url'], ['signals', 'source', 'token_env'],
  ['signals', 'posthog'],
  ['autonomy'], ['nightly'], ['verification'],
];

const canonical = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x)) ?? 'undefined';
const dig = (obj, path) => path.reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
const parseLoose = (text) => {
  try {
    const v = parseYaml(text ?? '');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};

/** Dotted names of the protected settings that differ between two versions of the config text. */
export function protectedConfigChanges(beforeText, afterText) {
  const a = parseLoose(beforeText);
  const b = parseLoose(afterText);
  return PROTECTED_CONFIG.filter((path) => canonical(dig(a, path)) !== canonical(dig(b, path))).map((path) => path.join('.'));
}

// Statuses a work item only reaches through Sting's scripts, which check what has to be true first. `approved`
// is the user's go-ahead itself and needs an open approval; the ones after it are what an agent could jump to
// in order to skip it, so by hand they are never allowed, whatever is approved.
const SCRIPT_ONLY = new Set(['in-progress', 'in-pr', 'done', 'released', 'verified']);
// The only header fields of a work item that may be edited by hand (`status` and `autonomy` have rules of their own).
const HAND_EDITABLE = new Set(['title', 'area', 'status', 'autonomy']);
// What the gate selects stories by and judges them with: changing one of these weakens the gate as surely as a status does.
const STORY_GATE_FIELDS = ['id', 'area', 'critical', 'prod_safe', 'test'];

const valuesOf = (view) => (view && view.values.size ? view.values : new Set(['proposed'])); // no status line means proposed
const keyOf = (set) => [...set].sort().join('|');
export const CACHE = (rel) =>
  `Sting guard: \`${rel}\` is managed by Sting's hooks (approvals, gate state, reports) and is not writable by the agent.`;

export const SUPPORT = (rel) =>
  `Sting guard: \`${rel}\` is the Sting support file behind the console and visual checks. The agent cannot edit it; the user can, or /sting:init reinstalls it.`;

// The Edit tool matches `old_string` even when the file has typographic quotes where the text has plain ones
// (and the other way round), so the guard has to as well: an edit that "does not match" here but applies there
// would be waved through as a change of nothing.
const plainQuotes = (t) => t.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');

function applyEdit(content, edit) {
  const { old_string: from, new_string: to, replace_all: all } = edit ?? {};
  if (typeof from !== 'string' || typeof to !== 'string') return content;
  if (content.includes(from)) return all ? content.split(from).join(to) : content.replace(from, () => to);
  const flat = plainQuotes(content);
  const flatFrom = plainQuotes(from);
  if (!flatFrom || !flat.includes(flatFrom)) return content;
  return all ? flat.split(flatFrom).join(plainQuotes(to)) : flat.replace(flatFrom, () => plainQuotes(to));
}

/** The text of the file after the tool call, or null when it cannot be known. */
function simulate(toolName, toolInput, existing) {
  if (toolName === 'Write') return typeof toolInput.content === 'string' ? toolInput.content : null;
  if (existing == null) return null; // Edit/MultiEdit of a file that does not exist: the tool itself will fail
  if (toolName === 'Edit') return applyEdit(existing, toolInput);
  if (toolName === 'MultiEdit' && Array.isArray(toolInput.edits)) return toolInput.edits.reduce(applyEdit, existing);
  return null;
}

export function baselineOwner(lowerRel) {
  const first = lowerRel.slice('.sting/baselines/'.length).split('/')[0];
  return storyIdFromTestFile(first) ?? (ID_RE.test(first) ? first : null);
}

/**
 * Decide whether an Edit/Write/MultiEdit/NotebookEdit may go ahead.
 *   .sting/cache/**               never (hook-managed state, including approvals.json)
 *   tests/sting/_sting.ts         never (the console/visual support file)
 *   tests/sting/<id>.spec.*       needs an open approval for <id>
 *   tests/sting/<other>           needs any open approval (helpers written while implementing a story)
 *   .sting/baselines/<id>.../*    needs an open approval for <id>
 *   .sting/stories/**\/*.md        a status change, or a new file whose status is not `proposed`, needs an open approval
 *   .sting/config.yml             changing app.start/seed/url, gate.*, signals.source.url/token_env, signals.posthog.*, autonomy.*, nightly.* or verification.* needs an open approval of `config` (one turn)
 *   .sting/queue/*.md             reaching `approved` (or later) from `proposed`, `postponed`, `reopened`, or from nothing, needs an open approval;
 *                                 `autonomy: auto` needs an open approval of `auto-<id>`
 *   .sting/quarantine.md, .sting/releases/**   never (written by Sting's scripts)
 *
 * The same rules apply to a file inside a linked worktree (where autonomous fixes are built), judged by
 * its path in that worktree and by the approvals of the main checkout.
 */
export function decide({ root, baseDir, toolName, toolInput }) {
  const target = toolInput?.file_path ?? toolInput?.notebook_path;
  const located = locate(root, target, baseDir);
  if (!located) return ALLOW;
  const { rel } = located;
  const lower = rel.toLowerCase();

  // A `.sting` folder anywhere but at the root of a checkout is not Sting's: nothing reads it, so nothing may be forged in it.
  if (/(^|\/)\.sting(\/|$)/.test(lower) && !/^\.sting(\/|$)/.test(lower)) return deny(NESTED(rel));

  if (lower === '.sting/cache' || lower.startsWith('.sting/cache/')) return deny(CACHE(rel));
  if (lower === '.sting/quarantine.md') return deny(SCRIPTED(rel, 'the list of tests set aside', 'quarantine.mjs and the gate'));
  if (lower === '.sting/releases' || lower.startsWith('.sting/releases/')) return deny(SCRIPTED(rel, 'a release report', 'release.mjs'));

  if (lower.startsWith('.sting/baselines/')) {
    const id = baselineOwner(lower);
    if (id ? hasOpenStoryApproval(root, id) : anyOpenApproval(root)) return ALLOW;
    return deny(needsApproval('changing the baseline', rel, id ?? '<story-id>'));
  }

  if (lower.startsWith('tests/sting/')) {
    const name = basename(lower);
    if (/^_sting\.[cm]?[jt]sx?$/.test(name)) return deny(SUPPORT(rel));
    const id = storyIdFromTestFile(name);
    if (id) return hasOpenStoryApproval(root, id) ? ALLOW : deny(needsApproval('changing the test', rel, id));
    return anyOpenApproval(root) ? ALLOW : deny(needsApproval('changing the test helper', rel, '<story-id>'));
  }

  if (lower.startsWith('.sting/stories/') && lower.endsWith('.md')) {
    const abs = isAbsolute(target) ? target : resolve(baseDir ?? root, target);
    const real = realpathLoose(abs);
    const existing = existsSync(real) ? readFileSync(real, 'utf8') : null;
    const next = simulate(toolName, toolInput ?? {}, existing);
    if (next == null) return ALLOW;
    const id = basename(lower).replace(/\.md$/, '');
    const beforeView = existing == null ? null : fieldCandidates(existing, 'status');
    const afterView = fieldCandidates(next, 'status');
    if (afterView.duplicate && !beforeView?.duplicate) return deny(DUPLICATE_KEY(rel, 'status'));
    const before = existing == null ? null : keyOf(valuesOf(beforeView));
    const after = keyOf(valuesOf(afterView));
    let gateFields = [];
    if (existing != null) {
      const was = parseFrontmatter(existing);
      const now = parseFrontmatter(next);
      if (was.hasFrontmatter && !was.error) gateFields = STORY_GATE_FIELDS.filter((k) => canonical(was.data[k]) !== canonical(now.data[k]));
    }
    // Even with this story's approval, its test cannot be moved onto another story's file (or out of tests/sting/):
    // that would let one approval rewrite what a different story is judged by.
    if (gateFields.includes('test')) {
      const moved = parseFrontmatter(next).data?.test;
      if (typeof moved === 'string' && moved && !ownsItsTest({ id, test: moved })) return deny(FOREIGN_TEST(rel, moved, id));
    }
    const creatingProposal = existing == null && after === 'proposed';
    if (creatingProposal || (before === after && !gateFields.length)) return ALLOW;
    if (hasOpenStoryApproval(root, id)) return ALLOW;
    const action = existing == null ? `saving as \`${after}\` the new story file` : before !== after ? `changing the status (${before} → ${after}) of` : `changing ${gateFields.join(', ')} in`;
    return deny(needsApproval(action, rel, id));
  }

  if (lower === '.sting/config.yml') {
    const abs = isAbsolute(target) ? target : resolve(baseDir ?? root, target);
    const real = realpathLoose(abs);
    if (!existsSync(real)) return ALLOW; // /sting:init creating it
    const existing = readFileSync(real, 'utf8');
    const next = simulate(toolName, toolInput ?? {}, existing);
    if (next == null) return ALLOW;
    const changed = protectedConfigChanges(existing, next);
    if (!changed.length || hasOpenApproval(root, CONFIG_APPROVAL)) return ALLOW;
    return deny(needsConfigApproval(rel, changed));
  }

  if (lower.startsWith('.sting/queue/') && lower.endsWith('.md')) {
    const abs = isAbsolute(target) ? target : resolve(baseDir ?? root, target);
    const real = realpathLoose(abs);
    const existing = existsSync(real) ? readFileSync(real, 'utf8') : null;
    const next = simulate(toolName, toolInput ?? {}, existing);
    if (next == null) return ALLOW;
    const id = basename(lower).replace(/\.md$/, '');
    const statusBefore = existing == null ? null : fieldCandidates(existing, 'status');
    const statusAfter = fieldCandidates(next, 'status');
    const autoBefore = existing == null ? null : fieldCandidates(existing, 'autonomy');
    const autoAfter = fieldCandidates(next, 'autonomy');
    if (statusAfter.duplicate && !statusBefore?.duplicate) return deny(DUPLICATE_KEY(rel, 'status'));
    if (autoAfter.duplicate && !autoBefore?.duplicate) return deny(DUPLICATE_KEY(rel, 'autonomy'));

    // What the edit adds to the status a reader could see. Reaching `approved` needs the user's approval of this item;
    // reaching anything after it is for the scripts alone; stepping back (reopened, postponed, ...) is free.
    const had = existing == null ? new Set() : valuesOf(statusBefore);
    for (const to of [...valuesOf(statusAfter)].filter((v) => !had.has(v))) {
      if (SCRIPT_ONLY.has(to)) return deny(SCRIPT_ONLY_STATUS(rel, id, to));
      if (to === 'approved' && !hasOpenItemApproval(root, id)) {
        const from = existing == null ? null : keyOf(had);
        return deny(needsItemApproval(existing == null ? `saving as \`approved\` the new work item` : `moving the work item from ${from} to approved in`, rel, id));
      }
    }
    const wasAuto = Boolean(autoBefore?.values.has('auto'));
    if (autoAfter.values.has('auto') && !wasAuto && !(ITEM_ID_RE.test(id) && hasOpenApproval(root, autoApprovalId(id)))) return deny(needsAutoApproval(rel, id));

    // The fields scripts write and later trust (branch, base commit, release record, ...): not by hand.
    if (existing != null) {
      const was = parseFrontmatter(existing);
      const now = parseFrontmatter(next);
      if (was.hasFrontmatter && !was.error) {
        if (!now.hasFrontmatter || now.error) return deny(SCRIPT_FIELDS(rel, ['the header itself']));
        const keys = new Set([...Object.keys(was.data), ...Object.keys(now.data)]);
        const changed = [...keys].filter((k) => !HAND_EDITABLE.has(k) && canonical(was.data[k]) !== canonical(now.data[k])).sort();
        if (changed.length) return deny(SCRIPT_FIELDS(rel, changed));
      }
    }
    return ALLOW;
  }

  return ALLOW;
}
