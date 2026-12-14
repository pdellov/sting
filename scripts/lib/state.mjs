import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { paths } from './project.mjs';

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write via a temp file + rename so a hook killed mid-write never leaves half a JSON file. */
export function writeJsonAtomic(file, value) {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

const safeName = (s) => {
  const str = String(s ?? 'no-session');
  return /^[A-Za-z0-9_-]{1,80}$/.test(str) ? str : createHash('sha1').update(str).digest('hex').slice(0, 20);
};

export const sessionFile = (root, sid) => join(paths(root).cache, 'sessions', `${safeName(sid)}.json`);

const freshSession = (sid) => ({
  session_id: sid ?? null,
  base_sha: null,
  started_at: null,
  gate: { attempts: 0, last_green_fp: null, released_fp: null, context_asked: false, warned_no_git: false },
});

/** Per-session state: the git base for "what this session touched" and the gate's attempt counter. */
export function loadSession(root, sid) {
  const stored = readJson(sessionFile(root, sid), null);
  const base = freshSession(sid);
  if (!stored) return base;
  return { ...base, ...stored, gate: { ...base.gate, ...(stored.gate ?? {}) } };
}

export function saveSession(root, session) {
  writeJsonAtomic(sessionFile(root, session.session_id), session);
}

/** Delete session files older than `days`; they are cache, not history. */
export function pruneSessions(root, days = 14) {
  const dir = join(paths(root).cache, 'sessions');
  if (!existsSync(dir)) return;
  const cutoff = Date.now() - days * 86_400_000;
  for (const name of readdirSync(dir)) {
    try {
      const file = join(dir, name);
      if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
    } catch {
      /* best effort */
    }
  }
}

/** Append one JSON line to `.sting/cache/<name>`; rotate at ~256 KB. Never throws. */
export function appendLog(root, name, entry) {
  try {
    const file = join(ensureDir(paths(root).cache), name);
    if (existsSync(file) && statSync(file).size > 256 * 1024) renameSync(file, `${file}.1`);
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  } catch {
    /* logging must never break a hook */
  }
}
