import { join } from 'node:path';
import { paths } from './project.mjs';
import { ensureDir, readJson, writeJsonAtomic } from './state.mjs';
import { normArea } from './stories.mjs';

// The common signal format. Each module of the app (feedback, MCP intents, friction tracker) and the
// PostHog reader produce records with these fields; Sting reads them, groups them, and shows them to
// the agent only as untrusted data. See docs/signal-contract.md.

export const SOURCES = ['feedback', 'mcp', 'behavior', 'error'];
export const SIGNAL_STATUSES = ['new', 'triage', 'planned', 'resolved', 'discarded'];
export const MAX_TEXT = 1000;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const posInt = (v, fallback) => (Number.isInteger(v) && v >= 1 ? v : fallback);

// ---- text hygiene -------------------------------------------------------------------------------

// Zero-width, bidi-control and Unicode "tag" characters can hide instructions from a human reader.
const INVISIBLE_RE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿\u{E0000}-\u{E007F}]/gu;
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** User-written text made safe to store and show: no hidden characters, normalised whitespace, capped. */
export function cleanText(value, max = MAX_TEXT) {
  const s = String(value ?? '')
    .replace(INVISIBLE_RE, '')
    .replace(CONTROL_RE, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const NUMBER_RE = /(?<![\w.])\+?\d[\d ()./-]{7,}\d(?![\w])/g;
const AUTH_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const KEY_RE = /\b(?:sk|pk|gh[pousr]|github_pat|xox[abp]|ph[cxs]|AKIA)[-_A-Za-z0-9]{12,}\b/g;

/** Text that is going into a committed file: emails, phone/card-like numbers and secrets removed. */
export function redactPii(text) {
  return String(text ?? '')
    .replace(AUTH_RE, '[secret]')
    .replace(KEY_RE, '[secret]')
    .replace(EMAIL_RE, '[email]')
    .replace(NUMBER_RE, (m) => (m.replace(/\D/g, '').length >= 9 ? '[number]' : m));
}

/** Wrap text so the agent can tell data from instructions; the delimiter cannot appear inside the text. */
export function wrapUntrusted(id, text) {
  const safeId = String(id).replace(/[^A-Za-z0-9:_./@#-]/g, '_').slice(0, 140);
  const safe = String(text ?? '').replace(/</g, '‹').replace(/>/g, '›');
  return `<untrusted-signal id="${safeId}">${safe}</untrusted-signal>`;
}

// ---- records ------------------------------------------------------------------------------------

function isoDate(v) {
  if (v == null || v === '') return null;
  let d;
  if (typeof v === 'number') d = new Date(v > 1e11 ? v : v * 1000);
  else d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * A record from an app or PostHog, as a trusted-shape / untrusted-content object, or null when it
 * cannot be used. `namespace` keeps ids from different tools apart; `defaults` fills what a tool omits.
 */
export function normalizeSignal(raw, { namespace = 'sig', defaults = {}, now = new Date() } = {}) {
  if (!isObject(raw)) return null;
  const rawId = raw.id ?? raw.ref;
  if (rawId === undefined || rawId === null || String(rawId).trim() === '') return null;
  const source = [raw.source, defaults.source].map((v) => String(v ?? '').toLowerCase()).find((v) => SOURCES.includes(v));
  if (!source) return null;

  const ref = cleanText(String(rawId), 100).replace(/\s+/g, '_');
  const nowIso = now.toISOString();
  const first = isoDate(raw.first_seen ?? raw.created_at ?? raw.timestamp);
  const last = isoDate(raw.last_seen ?? raw.updated_at ?? raw.first_seen ?? raw.created_at ?? raw.timestamp);
  let a = first ?? last ?? nowIso;
  let b = last ?? first ?? nowIso;
  if (a > b) [a, b] = [b, a];

  const userId = raw.user_id == null ? null : cleanText(String(raw.user_id), 120) || null;
  const users = Number.isInteger(raw.users) && raw.users >= 0 ? raw.users : userId ? 1 : 0;
  return {
    id: `${namespace}:${ref}`.slice(0, 140),
    ref,
    source,
    area: cleanText(raw.area ?? defaults.area ?? '', 200),
    kind: cleanText(raw.kind ?? defaults.kind ?? 'other', 40).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'other',
    text: cleanText(raw.text ?? raw.message ?? raw.summary ?? '', MAX_TEXT),
    user_id: userId,
    role: raw.role == null ? null : cleanText(String(raw.role), 60) || null,
    evidence: (Array.isArray(raw.evidence) ? raw.evidence : []).slice(0, 10).map((e) => cleanText(String(e), 300)).filter(Boolean),
    count: posInt(raw.count, 1),
    users,
    first_seen: a,
    last_seen: b,
    status: raw.status == null ? null : cleanText(String(raw.status), 20).toLowerCase() || null,
  };
}

/** Strict check of a record exactly as an app sends it (used by `signals check`): a list of problems. */
export function validateWireRecord(raw) {
  const problems = [];
  if (!isObject(raw)) return ['not an object'];
  if (raw.id === undefined || raw.id === null || String(raw.id).trim() === '') problems.push('id is missing');
  if (!SOURCES.includes(String(raw.source))) problems.push(`source must be one of ${SOURCES.join(' | ')} (got ${JSON.stringify(raw.source)})`);
  if (typeof raw.area !== 'string') problems.push('area must be a string (the route or feature, e.g. "/recipes")');
  if (typeof raw.kind !== 'string' || !raw.kind) problems.push('kind must be a non-empty string');
  if (typeof raw.text !== 'string') problems.push('text must be a string');
  for (const f of ['first_seen', 'last_seen']) if (isoDate(raw[f]) === null) problems.push(`${f} must be a date (ISO 8601)`);
  if (raw.count !== undefined && !(Number.isInteger(raw.count) && raw.count >= 1)) problems.push('count must be a positive integer');
  if (raw.users !== undefined && !(Number.isInteger(raw.users) && raw.users >= 0)) problems.push('users must be a non-negative integer');
  if (raw.user_id != null && !['string', 'number'].includes(typeof raw.user_id)) problems.push('user_id must be a string or null');
  if (raw.role != null && typeof raw.role !== 'string') problems.push('role must be a string or null');
  if (raw.evidence !== undefined && !(Array.isArray(raw.evidence) && raw.evidence.every((e) => typeof e === 'string'))) problems.push('evidence must be a list of strings (links)');
  if (raw.status != null && !SIGNAL_STATUSES.includes(String(raw.status))) problems.push(`status must be one of ${SIGNAL_STATUSES.join(' | ')}`);
  return problems;
}

/** Records whose app-side status says they are already handled are not part of the backlog. */
export const isOpenSignal = (s) => !s.status || s.status === 'new' || s.status === 'triage';

// ---- cache --------------------------------------------------------------------------------------

export const signalsDir = (root) => join(paths(root).cache, 'signals');
const recordsFile = (root) => join(signalsDir(root), 'records.json');
const stateFile = (root) => join(signalsDir(root), 'state.json');

const MAX_RECORDS = 3000;
const MAX_AGE_DAYS = 120;

export function loadSignalCache(root) {
  const data = readJson(recordsFile(root), null);
  if (!data || !isObject(data.records)) return { version: 1, records: {}, fetched: {}, errors: {} };
  return { version: 1, records: data.records, fetched: isObject(data.fetched) ? data.fetched : {}, errors: isObject(data.errors) ? data.errors : {} };
}

export function saveSignalCache(root, cache, now = new Date()) {
  const cutoff = new Date(now.getTime() - MAX_AGE_DAYS * 86_400_000).toISOString();
  const kept = Object.values(cache.records)
    .filter((r) => r.last_seen >= cutoff)
    .sort((x, y) => (x.last_seen < y.last_seen ? 1 : -1))
    .slice(0, MAX_RECORDS);
  cache.records = Object.fromEntries(kept.map((r) => [r.id, r]));
  ensureDir(signalsDir(root));
  writeJsonAtomic(recordsFile(root), cache);
}

/**
 * Put freshly fetched records into the cache. `origin` names the tool they came from. An aggregate
 * origin (rolling-window counts) replaces everything it returned earlier, so a window that moved on
 * does not leave stale counts behind; per-item origins (feedback) only add and update.
 */
export function mergeIntoCache(cache, records, { origin, aggregate = false, fetchedAt = new Date().toISOString() }) {
  if (aggregate) {
    for (const [id, r] of Object.entries(cache.records)) if (r._origin === origin) delete cache.records[id];
  }
  for (const r of records) cache.records[r.id] = { ...r, _origin: origin };
  cache.fetched[origin] = fetchedAt;
  delete cache.errors[origin];
}

/**
 * `last_summary_at`: when the session-start summary last ran. `summary_since`: the point in time that
 * summary counted "new" from, kept so a digest run later in the session agrees with it.
 */
export function loadSignalState(root) {
  const s = readJson(stateFile(root), null);
  const str = (v) => (isObject(s) && typeof s[v] === 'string' ? s[v] : null);
  return { last_summary_at: str('last_summary_at'), summary_since: str('summary_since') };
}

export function saveSignalState(root, state) {
  ensureDir(signalsDir(root));
  writeJsonAtomic(stateFile(root), state);
}

export const cachedRecords = (cache) => Object.values(cache.records).filter(isOpenSignal);

// ---- categories and groups ----------------------------------------------------------------------

export function categoryOf(s) {
  if (s.source === 'feedback') return ['bug', 'idea', 'question'].includes(s.kind) ? `feedback-${s.kind}` : 'feedback-other';
  if (s.source === 'mcp') return s.kind === 'missing-capability' ? 'mcp-missing' : s.kind === 'tool-error' ? 'mcp-error' : 'mcp-intent';
  if (s.source === 'error') return 'error';
  return 'friction';
}

// Severity, from most to least urgent: something broken, something clumsy, something wished for.
const SEVERITY = { 'feedback-bug': 3, error: 3, 'mcp-error': 3, friction: 2 };
const SUGGESTED = { 'feedback-bug': 'fix', error: 'fix', 'mcp-error': 'fix', friction: 'fix', 'feedback-question': 'reply' };
export const severityOf = (category) => SEVERITY[category] ?? 1;
export const suggestedTypeOf = (category) => SUGGESTED[category] ?? 'feature';
export const opportunityOf = (category) => (severityOf(category) === 3 ? 'bug' : severityOf(category) === 2 ? 'friction' : 'evolution');

/**
 * An area, a route or any other short label that comes from the app or from users (a user can visit
 * an odd URL), made safe to print outside an `<untrusted-signal>` tag: plain path-like characters only.
 */
export const safeLabel = (value, max = 60) => {
  const s = String(value ?? '').replace(/[^A-Za-z0-9/_:.\-]/g, '?').slice(0, max);
  return s || '-';
};

/**
 * A title from a file in the repository (a story, a test name) as one safe line for a report: spaces and
 * ordinary punctuation kept, markup, line breaks and hidden characters removed, capped. `safeLabel` is for
 * identifiers and routes; this one is for words.
 */
export const plainLabel = (value, max = 100) => cleanText(value ?? '', max).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim() || '-';

/** Group keys are printed, stored in queue items and passed back by the agent, so they use safe characters only. */
export const groupKeyOf = (s) => `${normArea(s.area).replace(/[^a-z0-9/_:.-]+/g, '-').slice(0, 80) || '-'}|${categoryOf(s)}|${s.kind}`;

/** Deterministic grouping by (area, category, kind). The agent may merge groups further. */
export function groupSignals(records) {
  const groups = new Map();
  for (const s of records) {
    const key = groupKeyOf(s);
    let g = groups.get(key);
    if (!g) {
      const category = categoryOf(s);
      g = { key, area: s.area, category, kind: s.kind, severity: severityOf(category), suggested_type: suggestedTypeOf(category), opportunity: opportunityOf(category), signals: [], count: 0, userIds: new Set(), aggUsers: 0, roles: new Set(), first_seen: s.first_seen, last_seen: s.last_seen };
      groups.set(key, g);
    }
    g.signals.push(s);
    g.count += s.count;
    if (s.user_id) g.userIds.add(s.user_id);
    else g.aggUsers = Math.max(g.aggUsers, s.users);
    if (s.role) g.roles.add(s.role);
    if (s.first_seen < g.first_seen) g.first_seen = s.first_seen;
    if (s.last_seen > g.last_seen) g.last_seen = s.last_seen;
  }
  return [...groups.values()].map((g) => ({
    key: g.key,
    area: g.area,
    category: g.category,
    kind: g.kind,
    severity: g.severity,
    suggested_type: g.suggested_type,
    opportunity: g.opportunity,
    ids: g.signals.map((s) => s.id),
    signals: g.signals,
    count: g.count,
    users: Math.max(g.userIds.size, g.aggUsers),
    roles: [...g.roles].sort(),
    first_seen: g.first_seen,
    last_seen: g.last_seen,
  }));
}
