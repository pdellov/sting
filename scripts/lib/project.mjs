import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Walk up from `start` to the nearest directory holding `.sting/config.yml`. */
function walkUp(start) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, '.sting', 'config.yml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The project Sting is set up in, or null when `.sting/config.yml` does not exist (Sting is
 * installed but `/sting:init` has not run here: every hook then stays silent).
 */
export function findProjectRoot(payload = {}) {
  for (const start of [process.env.CLAUDE_PROJECT_DIR, payload.cwd, process.cwd()]) {
    if (!start) continue;
    const found = walkUp(start);
    if (found) return found;
  }
  return null;
}

/**
 * Where the project's shared state lives. Normally that is `root` itself. In a linked git worktree (the
 * checkout an autonomous fix is built in) it is the main checkout instead, so that the work queue, the
 * approvals, the gate log and the quarantine are one thing however many checkouts exist, and so that
 * a change made while working in a worktree is never mistaken for a change to the shared state.
 * Reads two small files and never spawns anything, because every hook calls it.
 */
export function stateRoot(root) {
  const here = resolve(root);
  try {
    const dotGit = join(here, '.git');
    if (!statSync(dotGit).isFile()) return here;
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
    if (!gitdir) return here;
    // <main>/.git/worktrees/<name>/commondir holds a path back to <main>/.git; submodules have no such file.
    const commonFile = join(resolve(here, gitdir), 'commondir');
    if (!existsSync(commonFile)) return here;
    const common = resolve(dirname(commonFile), readFileSync(commonFile, 'utf8').trim());
    const main = basename(common) === '.git' ? dirname(common) : null;
    return main && existsSync(join(main, '.sting')) ? main : here;
  } catch {
    return here;
  }
}

/** True when `root` is a linked worktree whose shared state is kept in another checkout. */
export const isLinkedWorktree = (root) => stateRoot(root) !== resolve(root);

/**
 * Locations under `root`. `cache`, `queue`, `quarantine` and `releases` are shared state (see stateRoot);
 * everything else belongs to the checkout `root` points at.
 */
export function paths(root) {
  const sting = join(root, '.sting');
  const shared = join(stateRoot(root), '.sting');
  return {
    sting,
    config: join(sting, 'config.yml'),
    stories: join(sting, 'stories'),
    context: join(sting, 'context'),
    baselines: join(sting, 'baselines'),
    tests: join(root, 'tests', 'sting'),
    state: stateRoot(root),
    queue: join(shared, 'queue'),
    cache: join(shared, 'cache'),
    quarantine: join(shared, 'quarantine.md'),
    releases: join(shared, 'releases'),
  };
}

/** realpath of the longest existing prefix, so symlinks (e.g. /var vs /private/var) cannot hide a path. */
export function realpathLoose(p) {
  const tail = [];
  let cur = resolve(p);
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Path of `file` relative to `root`, with forward slashes, or null when it is outside the project.
 * Relative inputs are resolved against `baseDir` (the session's cwd).
 */
export function relFromRoot(root, file, baseDir = root) {
  if (typeof file !== 'string' || !file) return null;
  const abs = isAbsolute(file) ? file : resolve(baseDir, file);
  const rel = relative(realpathLoose(root), realpathLoose(abs));
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

/** Where Sting builds the worktrees of autonomous fixes, inside the project (Claude Code keeps its own worktrees there too). */
export const WORKTREE_DIR = '.claude/worktrees';

/** The linked worktrees of the repository `root` belongs to (not the main checkout). Runs git, so call it only when needed. */
export function linkedWorktrees(root) {
  const main = stateRoot(root);
  if (!existsSync(join(main, '.git', 'worktrees'))) return []; // no linked worktree exists: nothing to ask git
  const r = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: main, encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0) return [];
  return r.stdout
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length).trim())
    .filter((p) => realpathLoose(p) !== realpathLoose(main)); // git prints real paths, and a temp folder is a symlink on macOS
}

/**
 * Which checkout a file belongs to, and its path inside that checkout: the project (or the main checkout
 * when `root` is a worktree), or one of the repository's linked worktrees. Without this, a file in a
 * fix's worktree would look like a file outside the project, and the guard would let anything through.
 * Returns `{ tree, rel }`, or null when the file is outside every checkout.
 */
export function locate(root, file, baseDir = root) {
  const trees = [root];
  if (resolve(stateRoot(root)) !== resolve(root)) trees.push(stateRoot(root));
  const inWorktreeDir = (rel) => rel === WORKTREE_DIR || rel.startsWith(`${WORKTREE_DIR}/`);
  // A test folder below the project's own is where a linked worktree sitting inside the project would keep its tests:
  // judge the file by that checkout, or the same test would be guarded in one place and free in the other.
  const nestedTests = (rel) => /\/tests\/sting\//i.test(`/${rel}`) && !/^tests\/sting\//i.test(rel);
  for (const tree of trees) {
    const rel = relFromRoot(tree, file, baseDir);
    if (rel && !inWorktreeDir(rel)) {
      if (nestedTests(rel)) {
        for (const linked of linkedWorktrees(root)) {
          const inner = relFromRoot(linked, file, baseDir);
          if (inner) return { tree: linked, rel: inner };
        }
      }
      return { tree, rel };
    }
  }
  for (const tree of linkedWorktrees(root)) {
    const rel = relFromRoot(tree, file, baseDir);
    if (rel) return { tree, rel };
  }
  for (const tree of trees) {
    const rel = relFromRoot(tree, file, baseDir);
    if (rel) return { tree, rel };
  }
  return null;
}
