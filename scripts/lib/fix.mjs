import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { ITEM_ID_RE } from './approvals.mjs';
import { loadMap } from './areas.mjs';
import { loadConfig } from './config.mjs';
import { runStories } from './gate.mjs';
import { branchChanges, changedFiles, headSha } from './git.mjs';
import { describeFlaky } from './quarantine.mjs';
import { QueueError, abandonItem, adoptItem, claimItem, discardItem, landItem, loadQueue, prItem, queuedAutoFixes, readItem, reclassifyItem } from './queue.mjs';
import { formatFailures } from './report.mjs';
import { paths } from './project.mjs';
import { relevantChanges, selectStories } from './select.mjs';
import { cleanText, redactPii } from './signals.mjs';
import { appendLog, readJson, writeJsonAtomic } from './state.mjs';
import { loadStories } from './stories.mjs';
import * as wt from './worktree.mjs';

// Autonomous fixes. An approved fix marked `autonomy: auto` is built by a worker (the sting:fix-worker
// agent) in a git worktree of its own, on its own branch, while the person carries on in the main checkout.
// This module is everything the worker is not trusted to do by itself: taking the item, measuring how big
// the change has become, running the gate in the worktree, promoting the story, and opening the pull
// request. Nothing here merges anything.
//
// The state (queue, approvals, gate log, quarantine) stays in the main checkout (see project.mjs `stateRoot`),
// so `root` below is always the main checkout, and the worktree is `join(root, item.worktree)`.

const LINK_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
const BLOCK_MARKUP_RE = /^(?:#{1,6}\s*|[-*+]\s+|\d+[.)]\s+|`{3,}|~{3,}|\|\s*)+/;
/**
 * Text that comes from people or from a model reading what people wrote, on its way into a pull request, a commit or a title:
 * one line, emails, numbers and secrets removed, nothing clickable, nobody notified by an @mention, no heading, list or fence.
 */
export const plain = (text, max) =>
  redactPii(cleanText(text, max))
    .replace(/\s+/g, ' ')
    .replace(LINK_RE, '[link]')
    .replace(/@(?=[A-Za-z0-9_-])/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .replace(BLOCK_MARKUP_RE, '')
    .trim();

/** What a worker may never change: the stories, tests, baselines and settings it is judged by, and the shared state. */
const OFF_LIMITS = [
  /^tests\/sting\//,
  /^\.sting\/(?:baselines|stories|queue|cache|releases)\//,
  /^\.sting\/(?:config\.yml|quarantine\.md)$/,
  /^\.sting\/context\/map\.md$/, // which stories the gate runs for which files: a fix must not move itself out of its own checks
  /^\.github\//, // workflows run with the repository's secrets (night mode among them): a fix built unattended never changes what they do
];
/** Changing what the app depends on is not a small fix, and an install inside a worktree could reach into the shared node_modules. */
const DEPENDENCY_FILE = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Gemfile(?:\.lock)?|requirements[^/]*\.txt|poetry\.lock|Pipfile(?:\.lock)?|go\.(?:mod|sum)|Cargo\.(?:toml|lock)|composer\.(?:json|lock))$/;

/** True for a path a fix must never change (see OFF_LIMITS). */
export const isOffLimits = (file) => OFF_LIMITS.some((re) => re.test(file));
/**
 * What a branch changes that a fix must never touch, or null when that cannot be told. A run that ends without `finish`
 * skipped the check made there, so whoever pushes such a branch (a night run does) looks first.
 */
export function offLimitsOnBranch(root, item, branch) {
  if (!SHA_RE.test(String(item.base_sha ?? ''))) return null;
  return branchChanges(root, item.base_sha, branch)?.filter(isOffLimits) ?? null;
}
/** True when every story of the item is already approved: its fix was merged, so there is nothing left to build. */
export const storiesApproved = (item, stories) => item.stories.length > 0 && item.stories.every((id) => stories.find((s) => s.id === id)?.status === 'approved');

const limitsOf = (config) => ({ files: config.autonomy.small_fix_max_files, lines: config.autonomy.small_fix_max_lines });

// What an item file says about its worktree, branch and base commit is written by Sting and trusted, but a file is
// only a file: every value that ends up in a path or a git command is checked, or derived from the id instead.
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const safeBranch = (name) => (typeof name === 'string' && BRANCH_RE.test(name) && !name.includes('..') && !name.endsWith('/') && !name.endsWith('.lock') ? name : null);

/** The item, after checking that its id is one Sting made: the id names a folder and a branch, so it must not be anything else. */
function itemOf(root, id) {
  const item = readItem(root, id);
  if (!ITEM_ID_RE.test(item.id)) throw new QueueError(`"${item.id.slice(0, 60)}" is not a work item id (they look like fix-20261213-1), so no worktree or branch is made for it`);
  return item;
}

/** The commit the fix started from. It decides what counts as changed, so it has to be a commit hash and nothing else. */
function baseOf(item) {
  if (!SHA_RE.test(String(item.base_sha ?? ''))) throw new QueueError(`${item.id} has no usable base commit recorded (found "${String(item.base_sha ?? '').slice(0, 24)}"): abandon it (fix.mjs abandon ${item.id}) and claim it again`);
  return item.base_sha;
}

const treeOf = (root, item) => {
  if (!item.worktree) throw new QueueError(`${item.id} has no worktree: it was not claimed (run: fix.mjs claim ${item.id})`);
  const tree = wt.worktreePath(root, item.id); // where Sting puts it, whatever the file says
  if (!existsSync(join(tree, '.git'))) throw new QueueError(`the worktree of ${item.id} is gone. If its branch ${wt.branchFor(item.id)} still exists, run: fix.mjs claim ${item.id} --resume`);
  return tree;
};

// ---- is a worker alive on it ------------------------------------------------------------------------

/** A worker that has not touched its item for this long is taken for gone (a crash, a closed terminal). */
export const WORKER_STALE_MS = 30 * 60_000;
const workerFile = (root, id) => join(paths(root).cache, 'workers', `${String(id).replace(/[^a-z0-9._-]/gi, '_')}.json`);

/** Every `fix.mjs` call about an item is a sign of life. A new session reads it, so that it resumes a dead worker and leaves a live one (in another terminal, say) alone. */
export function touchWorker(root, id, now = new Date()) {
  try {
    writeJsonAtomic(workerFile(root, id), { at: now.toISOString() });
  } catch {
    /* only a hint: the work goes on without it */
  }
}

export function workerAlive(root, id, now = new Date()) {
  const at = Date.parse(readJson(workerFile(root, id), null)?.at ?? '');
  return !Number.isNaN(at) && now.getTime() - at < WORKER_STALE_MS;
}

// ---- what the person and the session summary see ---------------------------------------------------

/** Queued, running and waiting-for-review fixes, for the session summary and /sting:status. */
export function fixOverview(root) {
  const { items } = loadQueue(root);
  const fixes = items.filter((i) => i.type === 'fix' && i.autonomy === 'auto');
  return {
    queued: queuedAutoFixes(items),
    running: fixes.filter((i) => i.status === 'in-progress'),
    inPr: items.filter((i) => i.status === 'in-pr'),
  };
}

// ---- claim ------------------------------------------------------------------------------------------

/** What a worktree is built from has to be committed: the story, its test, the settings and the test support file. Returns what is not (empty = ready). */
export function uncommittedFor(root, item) {
  const known = loadStories(root).stories;
  const found = item.stories.map((sid) => known.find((s) => s.id === sid)).filter(Boolean);
  const needed = [...new Set([...found.flatMap((s) => [s.file, s.test]), '.sting/config.yml', 'tests/sting/_sting.ts'])];
  return wt.uncommitted(root, needed);
}

/** Untracked folders a worktree needs to run the app, linked from the main checkout: `node_modules` (also one and two folders down, for workspaces) and whatever `autonomy.share` names. */
function shareTargets(root, share) {
  const wanted = new Set();
  for (const entry of share) {
    if (!entry || entry.startsWith('/') || entry.includes('..') || entry === '.git' || entry.startsWith('.git/')) continue;
    wanted.add(entry.replace(/\/+$/, ''));
    if (entry === 'node_modules') {
      const skip = new Set(['.git', 'node_modules', '.claude', '.sting']);
      for (const a of safeDirs(root, skip)) {
        wanted.add(`${a}/node_modules`);
        for (const b of safeDirs(join(root, a), skip)) wanted.add(`${a}/${b}/node_modules`);
      }
    }
  }
  return [...wanted].filter((rel) => existsSync(join(root, rel)));
}
const safeDirs = (dir, skip) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && !skip.has(d.name)).map((d) => d.name);
  } catch {
    return [];
  }
};

function linkShared({ root, tree, config }) {
  const linked = [];
  for (const rel of shareTargets(root, config.autonomy.share)) {
    const from = join(root, rel);
    const to = join(tree, rel);
    try {
      lstatSync(to);
      continue; // the branch has its own (it is tracked)
    } catch {
      /* not there: link it */
    }
    mkdirSync(dirname(to), { recursive: true });
    symlinkSync(from, to, 'dir');
    linked.push(rel);
  }
  wt.ignoreInWorktrees(root, linked);
  return linked;
}

/**
 * A worker takes an approved autonomous fix. Everything that must be true is checked here, so that a
 * worker that starts from a wrong state fails at once and says why:
 *  - it is approved, a fix, and `autonomy: auto` (approved by the user);
 *  - its story and test exist and are committed (the worktree is a checkout of HEAD: it only sees what is committed);
 *  - the estimate does not already say "this is a feature";
 *  - fewer than `autonomy.max_parallel` fixes are already running.
 * Returns `{ outcome: 'claimed', ... }` or `{ outcome: 'reclassified', reason }`.
 */
export function claimFix({ root, id, resume = false, now = new Date() }) {
  const { config } = loadConfig(root);
  let item = itemOf(root, id);

  if (item.status === 'in-progress' && item.autonomy === 'auto') {
    if (!resume) throw new QueueError(`${item.id} is already in progress (a worker has it). To pick it up again after a crash: fix.mjs claim ${item.id} --resume`);
    // The folder may be gone (a cleaned-up checkout); the branch is what holds the work.
    const made = wt.createWorktree({ root, itemId: item.id, baseSha: baseOf(item) });
    const linked = linkShared({ root, tree: made.path, config });
    return { outcome: 'claimed', resumed: true, item, tree: made.path, branch: made.branch, linked, limits: limitsOf(config), stories: storiesOfItem(made.path, item) };
  }
  if (item.status !== 'approved') throw new QueueError(`${item.id} is ${item.status}; only an approved item can be claimed`);
  if (item.type !== 'fix' || item.autonomy !== 'auto') throw new QueueError(`${item.id} is not an autonomous fix (type ${item.type}, autonomy ${item.autonomy}). The user has to approve building it on its own first (queue.mjs autonomy).`);

  const running = loadQueue(root).items.filter((i) => i.status === 'in-progress' && i.autonomy === 'auto').length;
  if (running >= config.autonomy.max_parallel) throw new QueueError(`${running} autonomous fixes are already running (autonomy.max_parallel is ${config.autonomy.max_parallel}); ${item.id} waits for the next session or for one of them to finish`);

  // A run elsewhere (a night run) may have built it already: its branch is on origin, and a second build would only fail at the push.
  if (wt.remoteBranchExists(root, wt.branchFor(item.id)) === true) {
    throw new QueueError(`${wt.branchFor(item.id)} already exists on origin: a run elsewhere (a night run, say) worked on ${item.id} already. fix.mjs sync brings its pull request in; to let Sting try again, delete that branch first.`);
  }

  const est = item.estimate;
  if (est && (est.files > config.autonomy.small_fix_max_files || est.lines > config.autonomy.small_fix_max_lines)) {
    const reason = `the estimate (${est.files} files, ${est.lines} lines) is above what counts as a small fix (${config.autonomy.small_fix_max_files} files, ${config.autonomy.small_fix_max_lines} lines)`;
    item = reclassifyItem(root, item.id, reason, { now });
    appendLog(root, 'sting.log', { hook: 'fix', event: 'reclassified', item: item.id, why: 'estimate' });
    return { outcome: 'reclassified', reason, item };
  }

  const stories = item.stories.map((sid) => loadStories(root).stories.find((s) => s.id === sid));
  const missing = item.stories.filter((_, i) => !stories[i]);
  if (!item.stories.length || missing.length) throw new QueueError(`${item.id} needs its story first (${missing.join(', ') || 'none is listed'}): triage creates it as awaiting-fix, along with the failing test`);
  const wrongStatus = stories.filter((s) => !['awaiting-fix', 'approved'].includes(s.status));
  if (wrongStatus.length) throw new QueueError(`story ${wrongStatus[0].id} is ${wrongStatus[0].status}; a fix is built for an awaiting-fix (or approved) story`);

  const notCommitted = uncommittedFor(root, item);
  if (notCommitted.length) {
    throw new QueueError(`a worktree is a checkout of what is committed, and these are not: ${notCommitted.join('; ')}. Sting never commits for you: commit them (or ask the user to), then claim again.`);
  }

  const baseSha = headSha(root);
  if (!baseSha) throw new QueueError('this repository has no commit yet');
  const baseBranch = wt.currentBranch(root);
  const made = wt.createWorktree({ root, itemId: item.id, baseSha, fresh: true });
  const linked = linkShared({ root, tree: made.path, config });
  const rel = relative(root, made.path).split('\\').join('/');
  item = claimItem(root, item.id, { branch: made.branch, worktree: rel, baseBranch: safeBranch(baseBranch), baseSha, now });
  appendLog(root, 'sting.log', { hook: 'fix', event: 'claimed', item: item.id, branch: made.branch, base: baseSha.slice(0, 10) });
  return { outcome: 'claimed', resumed: false, item, tree: made.path, branch: made.branch, linked, setAside: made.setAside, limits: limitsOf(config), stories: storiesOfItem(made.path, item) };
}

function storiesOfItem(tree, item) {
  const { stories } = loadStories(tree);
  return item.stories.map((sid) => stories.find((s) => s.id === sid)).filter(Boolean);
}

// ---- size, off-limits changes ---------------------------------------------------------------------------

/** How big the change is, against the limits. `reasons` is empty when it is still a small fix. */
export function scopeOf({ root, id }) {
  const { config } = loadConfig(root);
  const item = itemOf(root, id);
  const tree = treeOf(root, item);
  const limits = limitsOf(config);
  const size = wt.changeSize(tree, baseOf(item));
  const reasons = [];
  if (size.files > limits.files) reasons.push(`${size.files} files changed (a small fix is at most ${limits.files})`);
  if (size.lines > limits.lines) reasons.push(`${size.lines} lines changed (a small fix is at most ${limits.lines})`);
  const deps = size.paths.filter((p) => DEPENDENCY_FILE.test(p));
  if (deps.length) reasons.push(`it changes what the app depends on (${deps.join(', ')})`);
  return { ...size, limits, within: reasons.length === 0, reasons };
}

/** Changed paths a worker may not touch: the tests and stories that judge it, the settings, the shared state. */
export function offLimitsChanges({ root, id }) {
  const item = itemOf(root, id);
  const tree = treeOf(root, item);
  return (changedFiles(tree, baseOf(item)) ?? []).filter(isOffLimits);
}

/**
 * What is in a worktree is saved as a commit on the fix's own branch before the folder goes away, so that stopping
 * a run never throws work away. If the commit cannot be made (git does not know who you are, say), the folder stays.
 */
function keepPartialWork(root, itemId, why) {
  const tree = wt.worktreePath(root, itemId);
  if (!existsSync(join(tree, '.git'))) return { ok: true, committed: false };
  try {
    return { ok: true, committed: wt.commitAll(tree, `WIP: unfinished work on ${itemId} (${why})\n\nSting-Item: ${itemId}`) };
  } catch (e) {
    return { ok: false, committed: false, error: e.message };
  }
}

/** Remove the worktree after its work was kept; says in a few words what happened, for the person reading the result. */
function leaveWorktree(root, itemId, kept) {
  if (!kept.ok) return ` (the unfinished work could not be saved as a commit: ${kept.error} The worktree was left at ${wt.worktreePath(root, itemId)} so that nothing is lost)`;
  try {
    wt.removeWorktree({ root, itemId });
    return '';
  } catch (e) {
    return ` (the worktree could not be removed: ${e.message})`;
  }
}

/** What the branch holds, as a sentence. */
export const describeKept = (kept, branch) =>
  !kept.ok ? '' : kept.committed ? `The branch ${branch} keeps the unfinished work, saved as a commit.` : `Nothing had been changed, so the branch ${branch} holds no work of its own.`;

/** Give the item back as a feature: the unfinished work is kept on its branch, the worktree is removed, the reason is written down. */
export function reclassifyFix({ root, id, reason, now = new Date() }) {
  itemOf(root, id);
  // The item is moved first: a request that is refused (not a fix, no reason) must not leave a commit behind.
  const item = reclassifyItem(root, id, reason, { now });
  const kept = keepPartialWork(root, item.id, 'handed back as a feature');
  const note = leaveWorktree(root, item.id, kept);
  appendLog(root, 'sting.log', { hook: 'fix', event: 'reclassified', item: item.id });
  return { item, note, kept, branch: wt.branchFor(item.id) };
}

// ---- the gate, in the worktree ---------------------------------------------------------------------

/**
 * The same gate as at the end of a session, run in the fix's worktree: the stories of the areas the
 * change touches, the critical ones, and always the item's own story (it is still `awaiting-fix`, which
 * the normal selection skips). The app is started inside the worktree on a port of its own.
 */
export async function gateFix({ root, id, runner, now = new Date() }) {
  const item = itemOf(root, id);
  const tree = treeOf(root, item);
  const { config } = loadConfig(tree);
  const changed = changedFiles(tree, baseOf(item)) ?? [];
  const relevant = relevantChanges(changed);
  const { stories } = loadStories(tree);
  const sel = selectStories({ stories, map: loadMap(tree), relevant, config });
  const own = stories.filter((s) => item.stories.includes(s.id));
  const selected = [...new Map([...sel.selected, ...own].map((s) => [s.id, s])).values()];
  const result = await runStories({ root: tree, config, selected, runner, now });
  const failed = [...new Set(result.failures.map((f) => f.storyId))];
  if (failed.length) appendLog(root, 'gate-log.jsonl', { via: 'cli', result: 'red', stories: failed, item: item.id, worktree: true });
  if (result.passed.length && !result.infra) appendLog(root, 'gate-log.jsonl', { via: 'cli', result: 'green', stories: result.passed, item: item.id, worktree: true });
  const red = result.failures.length > 0 || Boolean(result.infra);
  const ownGreen = own.every((s) => result.passed.includes(s.id));
  return { ...result, selected, red, ok: !red && ownGreen, ownGreen, own: own.map((s) => s.id) };
}

export function describeGate(g) {
  const lines = [];
  if (g.infra) lines.push(`The gate could not run properly:\n${g.infra}`);
  if (g.failures.length) lines.push(formatFailures(g.failures));
  if (!g.red && !g.ownGreen) lines.push(`The story of this fix (${g.own.join(', ')}) did not go green: ${g.unguarded.length ? 'all its tests are in quarantine' : 'it did not run'}.`);
  if (g.ok) lines.push(`Green: ${g.ranCount} test${g.ranCount === 1 ? '' : 's'} in ${g.selected.length} stor${g.selected.length === 1 ? 'y' : 'ies'} (${(g.durationMs / 1000).toFixed(1)}s).`);
  lines.push(...describeFlaky(g.flaky));
  return lines.join('\n\n');
}

// ---- finishing -------------------------------------------------------------------------------------

/** Mark each of the item's stories `approved` in the worktree. Merging the pull request is the person's approval of that. */
function promoteStories(tree, stories) {
  const promoted = [];
  for (const story of stories) {
    if (story.status !== 'awaiting-fix') continue;
    const file = join(tree, story.file);
    const text = readFileSync(file, 'utf8');
    // `status: awaiting-fix`, with or without quotes or a trailing comment (the story template carries one)
    const next = text.replace(/^(status\s*:\s*)["']?awaiting-fix["']?([ \t]*(?:#[^\n]*)?)$/m, '$1approved$2');
    if (next === text) throw new QueueError(`could not find "status: awaiting-fix" in ${story.file}`);
    writeFileSync(file, next);
    promoted.push(story.id);
  }
  return promoted;
}

/** The pull request's title and body: written from facts Sting holds, never from what users wrote. */
export function buildPullRequest({ item, stories, scope, gate, promoted, summary = '', reviewNotes = '' }) {
  const title = `Fix: ${plain(item.title, 100)}`;
  const lines = [];
  if (summary) lines.push(plain(summary, 600), '');
  lines.push(
    `Autonomous fix for work item \`${item.id}\`${item.area ? ` (${plain(item.area, 80)})` : ''}. ${item.users ? `${item.users} user${item.users === 1 ? '' : 's'}` : 'People'} reported it${item.count ? `, ${item.count} report${item.count === 1 ? '' : 's'} in all` : ''}; the reports themselves are not copied here.`,
    '',
  );
  for (const s of stories) {
    lines.push(`## Story \`${s.id}\``);
    for (const c of s.criteria) lines.push(`- ${plain(c, 300)}`);
    lines.push('');
  }
  lines.push('## What changed', `${scope.files} file${scope.files === 1 ? '' : 's'}, ${scope.lines} line${scope.lines === 1 ? '' : 's'} (limits for an unattended fix: ${scope.limits.files} files, ${scope.limits.lines} lines).`, ...scope.paths.slice(0, 25).map((p) => `- \`${p}\``));
  if (scope.paths.length > 25) lines.push(`- …and ${scope.paths.length - 25} more`);
  lines.push('', '## Checked', `Sting's gate ran in this branch's own worktree: ${gate.ranCount} test${gate.ranCount === 1 ? '' : 's'} in ${gate.selected.length} stor${gate.selected.length === 1 ? 'y' : 'ies'}, all green.`);
  if (reviewNotes) lines.push('', '## Review notes', plain(reviewNotes, 800));
  lines.push('', '## For the reviewer');
  if (promoted.length) lines.push(`- Merging this pull request approves ${promoted.map((p) => `\`${p}\``).join(', ')} (it was awaiting a fix) and brings it into the gate.`);
  lines.push('- The story has no visual baseline yet. Add one after merging (the `sting:story-to-test` skill).', '- Sting opened this and never merges.');
  return { title, body: `${lines.join('\n')}\n` };
}

/**
 * The worker says it is done. Sting checks instead of believing it:
 *  1. something changed, and nothing off limits (tests, stories, baselines, settings, shared state);
 *  2. the change is still small (files, lines, no dependency change); otherwise the item is reclassified as a feature;
 *  3. the gate, run here, is green, including the item's own story.
 * Then it commits, promotes the story in a second commit, opens the pull request (or leaves the branch) and
 * moves the item to in-pr. `open` is injectable for tests.
 */
export async function finishFix({ root, id, summary = '', reviewNotes = '', runner, open = wt.openPullRequest, now = new Date() }) {
  let item = itemOf(root, id);
  if (item.status !== 'in-progress') throw new QueueError(`${item.id} is ${item.status}; only an in-progress item can be finished`);
  // Only a fix a worker claimed is finished here: this is what pushes a branch and opens a pull request.
  if (item.type !== 'fix' || item.autonomy !== 'auto' || !item.claimed_at) {
    throw new QueueError(`${item.id} is not an autonomous fix that was claimed (type ${item.type}, autonomy ${item.autonomy}): only those are finished with fix.mjs. A fix built in the main session is finished with queue.mjs done.`);
  }
  const tree = treeOf(root, item);
  const base = baseOf(item);

  const off = offLimitsChanges({ root, id });
  if (off.length) {
    return { outcome: 'refused', why: `these paths are off limits for a fix (they are what it is judged by, or shared state): ${off.join(', ')}. Restore them (git checkout ${base.slice(0, 10)} -- <path>) and finish again.` };
  }
  const scope = scopeOf({ root, id });
  if (!scope.paths.length) return { outcome: 'refused', why: 'nothing changed in the worktree: there is no fix to open a pull request for' };
  if (!scope.within) {
    const reason = scope.reasons.join('; ');
    const { note } = reclassifyFix({ root, id, reason, now });
    return { outcome: 'reclassified', reason: `${reason}${note}`, scope };
  }

  const gate = await gateFix({ root, id, runner, now });
  if (!gate.ok) return { outcome: 'red', gate, text: describeGate(gate) };

  const stories = storiesOfItem(tree, item);
  const label = plain(item.title, 100);
  wt.commitAll(tree, `Fix: ${label}\n\nSting-Item: ${item.id}`);
  const promoted = promoteStories(tree, stories);
  if (promoted.length) wt.commitAll(tree, `Approve story ${promoted.join(', ')} (merging approves it)\n\nSting-Item: ${item.id}`);

  const pull = buildPullRequest({ item, stories, scope, gate, promoted, summary, reviewNotes });
  const branch = wt.branchFor(item.id);
  const opened = open({ tree, branch, base: safeBranch(item.base_branch), title: pull.title, body: pull.body });
  item = prItem(root, item.id, { pr: opened.url, now });
  appendLog(root, 'sting.log', { hook: 'fix', event: 'finished', item: item.id, pr: opened.url ?? null });
  return { outcome: 'in-pr', item, pr: opened.url, why: opened.why ?? null, branch, scope, gate, promoted, pull };
}

/** Stop an autonomous run: the unfinished work is kept on its branch, the worktree is removed, and the item goes back to approved, manual. */
export function abandonFix({ root, id, reason = '', now = new Date() }) {
  itemOf(root, id);
  const item = abandonItem(root, id, reason, { now }); // first: a request that is refused must not leave a commit behind
  const kept = keepPartialWork(root, item.id, 'stopped');
  const note = leaveWorktree(root, item.id, kept);
  appendLog(root, 'sting.log', { hook: 'fix', event: 'abandoned', item: item.id });
  return { item, note, kept, branch: wt.branchFor(item.id) };
}

// ---- pull requests that were merged or closed -------------------------------------------------------

/**
 * Look at every item waiting in a pull request: a merged one lands (done), a closed one is discarded.
 * `offline` only asks git (a plain merge shows up there; a squash merge needs the GitHub CLI).
 */
export function syncFixes({ root, offline = false, now = new Date(), prState = wt.pullRequestState, prsFor = wt.pullRequestsFor }) {
  const changes = [];
  // A fix that a night run built has its pull request on GitHub but not in this checkout's queue: take it in, and let the loop below settle it.
  if (!offline) {
    for (const item of loadQueue(root).items.filter((i) => i.status === 'approved' && i.type === 'fix' && i.autonomy === 'auto' && ITEM_ID_RE.test(i.id))) {
      // Only a request opened after the item was approved: an older one with the same branch name belongs to an earlier round of this item.
      const found = prsFor(wt.branchFor(item.id), { cwd: root })?.find((p) => /^https:\/\/\S+$/.test(p.url) && (!item.approved_at || !p.created || p.created >= item.approved_at));
      if (!found) continue;
      adoptItem(root, item.id, { pr: found.url, now });
      changes.push({ id: item.id, to: 'in-pr' });
    }
  }
  for (const item of loadQueue(root).items.filter((i) => i.status === 'in-pr')) {
    if (!ITEM_ID_RE.test(item.id)) continue;
    const link = /^https:\/\/\S+$/.test(item.pr ?? '') ? item.pr : null;
    const base = safeBranch(item.base_branch);
    let state = !offline && link ? prState(link, { cwd: root }) : null;
    if (!state && base && wt.branchMerged(root, wt.branchFor(item.id), base)) state = 'merged';
    if (state === 'merged') {
      landItem(root, item.id, { now });
      changes.push({ id: item.id, to: 'done' });
    } else if (state === 'closed') {
      discardItem(root, item.id, 'the pull request was closed without merging', { now });
      changes.push({ id: item.id, to: 'discarded' });
    } else {
      continue;
    }
    try {
      wt.removeWorktree({ root, itemId: item.id });
    } catch {
      /* leave it: the person can remove it */
    }
  }
  return changes;
}

// ---- review brief ----------------------------------------------------------------------------------

/**
 * What a reviewer needs to judge a fix against what the project says: the item, its stories' criteria, the
 * pitfalls of the area, the size, and the diff. Capped, so it fits a prompt.
 */
export function reviewBrief({ root, id, maxChars = 40_000 }) {
  const item = itemOf(root, id);
  const tree = treeOf(root, item);
  const scope = scopeOf({ root, id });
  const stories = storiesOfItem(tree, item);
  const L = [`# Review brief for ${item.id}: ${plain(item.title, 120)}`, '', `Worktree: ${tree}`];
  L.push(`Area: ${plain(item.area, 80) || '-'} · size: ${scope.files} files, ${scope.lines} lines (limits ${scope.limits.files} / ${scope.limits.lines})${scope.within ? '' : ` · OVER THE LIMITS: ${scope.reasons.join('; ')}`}`, '');
  for (const s of stories) {
    L.push(`## Story ${s.id} (${s.status})`, ...s.criteria.map((c) => `- ${plain(c, 300)}`), '');
  }
  const pit = join(tree, '.sting', 'context', 'pitfalls.md');
  if (existsSync(pit)) L.push('## Pitfalls recorded for this project', readFileSync(pit, 'utf8').trim().slice(0, 6000), '');
  const diff = wt.git(tree, ['diff', '--no-color', '--no-renames', baseOf(item), '--', '.', ':(exclude).sting', ':(exclude)tests/sting'], { timeout: 30_000 });
  const fresh = (wt.git(tree, ['ls-files', '--others', '--exclude-standard']).out || '').split('\n').filter((f) => f && !f.startsWith('.sting/') && !f.startsWith('tests/sting/'));
  L.push('## Diff (without Sting\'s own files)', '```diff', diff.out.trim() || '(no tracked changes)', '```');
  if (fresh.length) L.push('', `New untracked files: ${fresh.slice(0, 30).join(', ')}`);
  const text = L.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…(cut at ${maxChars} characters)\n` : `${text}\n`;
}
