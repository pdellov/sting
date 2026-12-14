import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function git(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
}

export function isGitRepo(root) {
  const r = git(root, ['rev-parse', '--is-inside-work-tree']);
  return r.ok && r.out.trim() === 'true';
}

export function headSha(root) {
  const r = git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  return r.ok ? r.out.trim() : null;
}

/**
 * Files changed since `base` (committed, staged, unstaged) plus untracked files, relative to `root`.
 * Returns null when `root` is not a git repository.
 */
export function changedFiles(root, base) {
  if (!isGitRepo(root)) return null;
  const from = base ?? headSha(root) ?? EMPTY_TREE;
  const diff = git(root, ['diff', '--name-only', '--no-renames', '--relative', '-z', from]);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  const names = new Set();
  for (const chunk of [diff.out, untracked.out]) for (const n of chunk.split('\0')) if (n) names.add(n);
  return [...names].sort();
}

/** Files a branch has changed compared with `base` (committed work; no worktree needed), or null when git cannot say. */
export function branchChanges(root, base, branch) {
  const r = git(root, ['diff', '--name-only', '--no-renames', '--relative', '-z', `${base}..${branch}`]);
  return r.ok ? r.out.split('\0').filter(Boolean) : null;
}

/** Cheap fingerprint of the working-tree state of `files`, to skip a gate run when nothing changed. */
export function fingerprint(root, files) {
  const h = createHash('sha1');
  for (const f of [...files].sort()) {
    h.update(f).update('\0');
    try {
      const abs = join(root, f);
      const st = statSync(abs);
      if (st.size <= 2 * 1024 * 1024) h.update(readFileSync(abs));
      else h.update(`${st.size}:${st.mtimeMs}`);
    } catch {
      h.update('<deleted>');
    }
    h.update('\0');
  }
  return h.digest('hex');
}
