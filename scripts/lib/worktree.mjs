import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { WORKTREE_DIR, realpathLoose } from './project.mjs';
import { QueueError } from './queue.mjs';

// Git and the GitHub CLI, for autonomous fixes: one worktree and one branch per fix, built next to the
// main checkout and never in it. Everything shells out with a timeout, and nothing here ever merges,
// force-pushes, rebases or touches a branch Sting did not create.

const MB = 1024 * 1024;

export function run(cmd, args, { cwd, input, timeout = 60_000, env = process.env } = {}) {
  const r = spawnSync(cmd, args, { cwd, input, encoding: 'utf8', timeout, maxBuffer: 64 * MB, env });
  return { ok: r.status === 0, code: r.status, out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? String(r.error.message) : '') };
}

export const git = (cwd, args, opts = {}) => run('git', args, { cwd, ...opts });

export function currentBranch(root) {
  const r = git(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return r.ok ? r.out.trim() : null;
}

export function revParse(root, ref) {
  const r = git(root, ['rev-parse', '--verify', '-q', ref]);
  return r.ok ? r.out.trim() : null;
}

export function branchExists(root, branch) {
  return git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
}

export function hasRemote(root, name = 'origin') {
  const r = git(root, ['remote']);
  return r.ok && r.out.split('\n').map((s) => s.trim()).includes(name);
}

/** The git directory shared by every worktree of this repository. */
export function commonGitDir(root) {
  const r = git(root, ['rev-parse', '--git-common-dir']);
  return r.ok ? resolve(root, r.out.trim()) : null;
}

export { WORKTREE_DIR };
export const worktreePath = (root, itemId) => join(root, WORKTREE_DIR, `sting-${itemId}`);
export const branchFor = (itemId) => `sting/${itemId}`;

/** Add lines to the repository's local exclude list (`.git/info/exclude`): never a tracked file, never committed. */
function addLocalExcludes(root, lines, comment) {
  const common = commonGitDir(root);
  if (!common) return;
  const file = join(common, 'info', 'exclude');
  try {
    const have = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const known = new Set(have.split('\n').map((l) => l.trim()));
    const missing = lines.filter((l) => !known.has(l));
    if (!missing.length) return;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${have && !have.endsWith('\n') ? '\n' : ''}# ${comment}\n${missing.join('\n')}\n`);
  } catch {
    /* only cosmetic: the worktree still works */
  }
}

/** Keep the worktrees out of `git status`. */
const excludeWorktrees = (root) => addLocalExcludes(root, [`/${WORKTREE_DIR}/`], 'Sting autonomous fixes');

/**
 * Keep the folders a worktree links from the main checkout (`node_modules`, ...) out of its commits: git
 * sees a symlink to a folder as a file, so a `node_modules/` rule in .gitignore does not cover it.
 */
export const ignoreInWorktrees = (root, relPaths) => addLocalExcludes(root, relPaths.map((p) => `/${p}`), 'Sting: folders linked into autonomous-fix worktrees');

/** The worktrees git knows about, with their paths as git prints them (real paths). */
function registeredWorktrees(root) {
  const listed = git(root, ['worktree', 'list', '--porcelain']);
  if (!listed.ok) return [];
  return listed.out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length).trim());
}

/**
 * Forget this worktree's registration when its folder is gone (it was deleted by hand), because git would keep its
 * branch "checked out" there. Only this one: `git worktree prune` forgets every worktree whose folder is missing,
 * including the person's own on a drive that is not plugged in, so it is used only when no other would be touched.
 */
function forgetIfStale(root, path) {
  if (existsSync(path)) return;
  const here = realpathLoose(path);
  const all = registeredWorktrees(root);
  if (!all.some((w) => realpathLoose(w) === here)) return;
  if (git(root, ['worktree', 'remove', '--force', path]).ok) return;
  // Older git cannot remove a worktree whose folder is gone. Then prune, but only if ours is the single one that is missing.
  if (all.filter((w) => !existsSync(w)).length === 1) git(root, ['worktree', 'prune']);
}

/**
 * A branch left over from an earlier run of the same fix is never reused for a fresh start, because the
 * base commit recorded for the new run would not be the one the branch was made from. When it holds commits
 * the new base does not have, it is renamed (kept for the person); when it holds nothing of its own, it is
 * moved to the new base. Returns the new name of the branch that was set aside, or null.
 */
function setAsideBranch(root, branch, baseSha) {
  const own = git(root, ['rev-list', '--count', `${baseSha}..${branch}`]);
  if (own.ok && Number(own.out.trim()) === 0) {
    const moved = git(root, ['branch', '-f', branch, baseSha]);
    if (!moved.ok) throw new QueueError(`the branch ${branch} is left over from an earlier run and could not be moved: ${moved.err.trim().split('\n').pop()}`);
    return null;
  }
  const kept = `${branch}-saved-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  const renamed = git(root, ['branch', '-m', branch, kept]);
  if (!renamed.ok) throw new QueueError(`the branch ${branch} is left over from an earlier run, holds work, and could not be set aside: ${renamed.err.trim().split('\n').pop()}`);
  return kept;
}

/**
 * Create the worktree and branch for a fix, from `baseSha` (what the user had committed when the fix started).
 * Resuming is allowed: the same folder and branch are reused if they are already there and consistent. A fresh
 * start (`fresh`) never reuses an old branch: see setAsideBranch.
 */
export function createWorktree({ root, itemId, baseSha, fresh = false }) {
  const path = worktreePath(root, itemId);
  const branch = branchFor(itemId);
  if (existsSync(join(path, '.git'))) {
    // A fresh start never adopts a folder: it would be at an older commit than the one now recorded as its base.
    if (fresh) throw new QueueError(`${path} is left over from an earlier run of this fix and may still hold its work. Save what you need from it, remove it (git worktree remove --force ${path}), then claim again. The branch ${branch} keeps what was committed.`);
    const onBranch = currentBranch(path);
    if (onBranch !== branch) throw new QueueError(`${path} exists but is on ${onBranch ?? 'a detached HEAD'}, not ${branch}; remove it (git worktree remove) before retrying`);
    return { path, branch, resumed: true, setAside: null };
  }
  if (existsSync(path) && readdirSync(path).length) throw new QueueError(`${path} exists and is not a worktree; move it away before retrying`);
  excludeWorktrees(root);
  mkdirSync(dirname(path), { recursive: true });
  forgetIfStale(root, path);
  const setAside = fresh && branchExists(root, branch) ? setAsideBranch(root, branch, baseSha) : null;
  const args = branchExists(root, branch) ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, baseSha];
  const r = git(root, args);
  if (!r.ok) throw new QueueError(`git could not create the worktree: ${r.err.trim().split('\n').pop()}`);
  return { path, branch, resumed: false, setAside };
}

/** Remove a worktree. The branch stays: it holds the work. */
export function removeWorktree({ root, itemId }) {
  const path = worktreePath(root, itemId);
  const branch = branchFor(itemId);
  let removed = false;
  if (existsSync(path)) {
    removed = git(root, ['worktree', 'remove', '--force', path]).ok;
    if (!removed) throw new QueueError(`git could not remove the worktree ${path}`);
  } else {
    forgetIfStale(root, path);
  }
  return { removed, path, branch };
}

/** Files that differ from `files` in HEAD, or are not tracked at all: what must be committed before a worktree can see them. */
export function uncommitted(root, files) {
  const bad = [];
  for (const f of files) {
    const tracked = git(root, ['ls-files', '--error-unmatch', '--', f]).ok;
    if (!tracked) bad.push(`${f} (not tracked by git)`);
    else if (!git(root, ['diff', '--quiet', 'HEAD', '--', f]).ok) bad.push(`${f} (has uncommitted changes)`);
  }
  return bad;
}

/** Paths that do not count towards a fix's size: Sting's own artefacts, which a fix adds or promotes by design. */
const NOT_THE_FIX = (f) => f.startsWith('.sting/') || f.startsWith('tests/sting/');

/**
 * What a fix changed, relative to its base commit: committed, staged, unstaged and new files together,
 * without Sting's own stories, tests and baselines. Lines are added plus removed; binary files count as one file, no lines.
 */
export function changeSize(tree, baseSha) {
  const files = new Map();
  const diff = git(tree, ['diff', '--numstat', '--no-renames', '-z', baseSha]);
  if (diff.ok) {
    // -z numstat: "<added>\t<removed>\t<path>\0"
    for (const rec of diff.out.split('\0')) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(rec);
      if (m && !NOT_THE_FIX(m[3])) files.set(m[3], (m[1] === '-' ? 0 : Number(m[1])) + (m[2] === '-' ? 0 : Number(m[2])));
    }
  }
  const fresh = git(tree, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (fresh.ok) {
    for (const f of fresh.out.split('\0')) {
      if (!f || NOT_THE_FIX(f) || files.has(f)) continue;
      let lines = 0;
      try {
        const full = join(tree, f);
        const size = statSync(full).size;
        // Too big to read: count it by size (a line is about 40 bytes), so that a huge generated file is never "no lines at all".
        lines = size <= 2 * MB ? readFileSync(full, 'utf8').split('\n').filter((l, i, all) => i < all.length - 1 || l !== '').length : Math.ceil(size / 40);
      } catch {
        /* unreadable or binary: counts as a file only */
      }
      files.set(f, lines);
    }
  }
  return { files: files.size, lines: [...files.values()].reduce((a, b) => a + b, 0), paths: [...files.keys()].sort() };
}

/** Commit everything that changed in the worktree. Returns false when there was nothing to commit. */
export function commitAll(tree, message, { identity = null } = {}) {
  git(tree, ['add', '-A']);
  if (git(tree, ['diff', '--cached', '--quiet']).ok) return false;
  const who = identity ? ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`] : [];
  const r = git(tree, [...who, 'commit', '-q', '-m', message]);
  if (!r.ok) throw new QueueError(`git could not commit in ${tree}: ${(r.err || r.out).trim().split('\n').pop()}. If git does not know who you are, set user.name and user.email.`);
  return true;
}

export function writeFileIn(tree, rel, text) {
  const full = join(tree, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

// ---- GitHub --------------------------------------------------------------------------------------

export const ghAvailable = () => run('gh', ['--version'], { timeout: 5000 }).ok;

/**
 * Push the branch and open a pull request. Returns `{ url }`, or `{ url: null, why }` when there is no
 * remote, no `gh`, or the push or the request failed: the branch is left in place and the person is told.
 */
export function openPullRequest({ tree, branch, base, title, body }) {
  if (!hasRemote(tree)) return { url: null, why: 'this repository has no `origin` remote, so the branch was left local' };
  const pushed = git(tree, ['push', '-u', 'origin', branch], { timeout: 120_000 });
  if (!pushed.ok) return { url: null, why: `the push failed (${pushed.err.trim().split('\n').pop()}); the branch is local` };
  if (!ghAvailable()) return { url: null, why: 'the branch was pushed, but the GitHub CLI (`gh`) is not installed, so no pull request was opened' };
  const args = ['pr', 'create', '--head', branch, '--title', title, '--body', body];
  if (base) args.push('--base', base);
  const pr = run('gh', args, { cwd: tree, timeout: 60_000 });
  if (!pr.ok) return { url: null, why: `the branch was pushed, but \`gh pr create\` failed (${(pr.err || pr.out).trim().split('\n').pop()})` };
  const url = /https?:\/\/\S+/.exec(pr.out)?.[0] ?? null;
  return url ? { url } : { url: null, why: 'the branch was pushed and `gh` ran, but it printed no link' };
}

/** `merged`, `closed` or `open` for a pull request link; null when it cannot be told (no gh, no network). */
export function pullRequestState(url, { cwd } = {}) {
  if (!url || !ghAvailable()) return null;
  const r = run('gh', ['pr', 'view', url, '--json', 'state'], { cwd, timeout: 15_000 });
  if (!r.ok) return null;
  try {
    const state = String(JSON.parse(r.out).state ?? '').toLowerCase();
    return ['merged', 'closed', 'open'].includes(state) ? state : null;
  } catch {
    return null;
  }
}

/** The branches `origin` holds that match a pattern such as `sting/*` (one network call); null when that cannot be told (no remote, no network). */
export function remoteBranches(root, pattern, { timeout = 15_000 } = {}) {
  if (!hasRemote(root)) return null;
  const r = git(root, ['ls-remote', '--heads', 'origin', pattern], { timeout });
  if (!r.ok) return null;
  return new Set(r.out.split('\n').map((line) => line.split('\t')[1]?.replace(/^refs\/heads\//, '')).filter(Boolean));
}

/** True or false when `origin` has the branch or not; null when that cannot be told. */
export const remoteBranchExists = (root, branch) => remoteBranches(root, branch)?.has(branch) ?? null;

/** The open pull requests of the repository, as `{ url, branch }`; null when that cannot be told (no gh, no network). */
export function openPullRequests(cwd) {
  if (!ghAvailable()) return null;
  const r = run('gh', ['pr', 'list', '--state', 'open', '--limit', '100', '--json', 'url,headRefName,isCrossRepository'], { cwd, timeout: 20_000 });
  if (!r.ok) return null;
  try {
    return JSON.parse(r.out).filter((p) => p.isCrossRepository !== true).map((p) => ({ url: String(p.url), branch: String(p.headRefName) }));
  } catch {
    return null;
  }
}

/**
 * The pull requests whose head is `branch`, in any state, newest first: `{ url, created, state, mergedBy, files }`, where `mergedBy` is
 * `{ login, bot }` and `files` the paths the request changed. null when that cannot be told (no gh, no network).
 */
export function pullRequestsFor(branch, { cwd } = {}) {
  if (!ghAvailable()) return null;
  const r = run('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '5', '--json', 'url,state,createdAt,mergedBy,files,isCrossRepository'], { cwd, timeout: 20_000 });
  if (!r.ok) return null;
  try {
    return JSON.parse(r.out).filter((p) => p.isCrossRepository !== true).map((p) => {
      const login = String(p.mergedBy?.login ?? '');
      return {
        url: String(p.url ?? ''),
        created: String(p.createdAt ?? '').slice(0, 10),
        state: String(p.state ?? '').toLowerCase(),
        mergedBy: p.mergedBy ? { login, bot: p.mergedBy.is_bot === true || /\[bot\]$/i.test(login) } : null,
        files: (p.files ?? []).map((f) => String(f.path)),
      };
    });
  } catch {
    return null;
  }
}

/** Push a branch to `origin` (never forced); `from` is what to push as that branch (a commit or another branch), the branch itself by default. Returns `{ ok, why }`. */
export function pushBranch(root, branch, { from = branch } = {}) {
  if (!hasRemote(root)) return { ok: false, why: 'this repository has no `origin` remote' };
  const r = git(root, from === branch ? ['push', '-u', 'origin', branch] : ['push', 'origin', `${from}:refs/heads/${branch}`], { timeout: 120_000 });
  return r.ok ? { ok: true } : { ok: false, why: r.err.trim().split('\n').pop() };
}

/** True when the branch tip is already contained in `base` (a plain or fast-forward merge; squash merges need the PR state). */
export const branchMerged = (root, branch, base) => Boolean(base) && branchExists(root, branch) && git(root, ['merge-base', '--is-ancestor', branch, base]).ok;
