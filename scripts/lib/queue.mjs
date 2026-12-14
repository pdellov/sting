import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { AUTO_ID_RE, ITEM_ID_RE, PUBLISH_ID_RE, autoApprovalId, consumeApprovals, hasOpenApproval, hasOpenItemApproval, isOpen, loadApprovals, recordApprovals } from './approvals.mjs';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.mjs';
import { paths } from './project.mjs';
import { areaCriticality, scoreOpportunity } from './score.mjs';
import { categoryOf, cachedRecords, cleanText, groupKeyOf, groupSignals, loadSignalCache, opportunityOf, redactPii, severityOf, suggestedTypeOf } from './signals.mjs';
import { areaSlug, loadStories } from './stories.mjs';

// The work queue: `.sting/queue/<id>.md`, one file per piece of work, committed with the code.
//
//   proposed ──approve──▶ approved ──▶ in-progress ──▶ in-pr ──▶ done ──▶ released ──▶ verified
//      │ ╲                   │   ╲ (a fix that grows too big goes back to `proposed` as a feature)
//      │  ╲── postponed      │    └─ done (fixed in the main session, no pull request)
//      │   ╲─ discarded      └── discarded
//      │    ╲ merged / replied                  a signal that did not improve after the release, or came
//      └─────────── reopened ◀───────────────── back after a fix, reopens the item (it needs a new approval)
//
// Only a human moves an item to `approved`: it needs an open approval recorded by the hooks (the user
// answered "Approve" to a question marked `[sting:approve <id>]`, or typed /sting:approve <id>).
// `autonomy: auto` (a fix that may be built without the user watching) needs its own approval, `auto-<id>`.
// `done` means the fix is in the code and its stories are green; `released` that a release including it
// went out; `verified` that the problem measurably went away afterwards.

export const TYPES = ['fix', 'feature', 'reply'];
export const STATUSES = ['proposed', 'approved', 'in-progress', 'in-pr', 'done', 'released', 'verified', 'reopened', 'postponed', 'discarded', 'merged', 'replied'];
export const OPEN_STATUSES = new Set(['proposed', 'approved', 'in-progress', 'in-pr', 'reopened']);
/** Statuses that mean "someone is already dealing with this problem": a new proposal for it would be a duplicate. */
export const TRACKED_STATUSES = new Set([...OPEN_STATUSES, 'postponed']);
/** Statuses that stop a *new proposal* for the same group: tracked, plus fixed-but-not-yet-judged. */
export const DEDUP_STATUSES = new Set([...TRACKED_STATUSES, 'done', 'released']);

const MOVES = {
  proposed: ['approved', 'postponed', 'discarded', 'merged', 'replied'],
  reopened: ['approved', 'postponed', 'discarded', 'merged'],
  postponed: ['approved', 'discarded', 'merged'],
  approved: ['in-progress', 'in-pr', 'done', 'postponed', 'discarded', 'replied'], // in-pr: a night run built it elsewhere (adoptItem)
  'in-progress': ['in-pr', 'done', 'discarded', 'approved'],
  'in-pr': ['done', 'in-progress', 'discarded'],
  done: ['released', 'reopened'],
  released: ['verified', 'reopened'],
  verified: ['reopened'],
  discarded: [],
  merged: [],
  replied: [],
};

export class QueueError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QueueError';
    this.expected = true; // a message for the user, not a crash
  }
}

const day = (d) => d.toISOString().slice(0, 10);
const asList = (v) => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)]);
const asNum = (v, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const asStr = (v) => (v == null || v === '' ? null : String(v));
const relPath = (root, file) => relative(root, file).split(sep).join('/');

// ---- reading ------------------------------------------------------------------------------------

export function toItem(fm, file) {
  const d = fm.data ?? {};
  const stem = file.split('/').pop().replace(/\.md$/, '');
  return {
    id: String(d.id ?? stem).toLowerCase(),
    file,
    type: TYPES.includes(String(d.type)) ? String(d.type) : 'fix',
    status: String(d.status ?? 'proposed').toLowerCase(),
    autonomy: String(d.autonomy ?? 'manual'),
    opportunity: asStr(d.opportunity),
    area: asStr(d.area) ?? '',
    title: asStr(d.title) ?? '',
    stories: asList(d.stories).map((s) => s.toLowerCase()),
    signals: asList(d.signals),
    group_keys: asList(d.group_keys),
    users: asNum(d.users),
    count: asNum(d.count),
    severity: asNum(d.severity),
    score: asNum(d.score),
    estimate: d.estimate && typeof d.estimate === 'object' ? d.estimate : null,
    evidence: asList(d.evidence),
    pr: asStr(d.pr),
    signal: d.signal && typeof d.signal === 'object' && !Array.isArray(d.signal) ? d.signal : typeof d.signal === 'string' && d.signal ? { id: d.signal } : null,
    branch: asStr(d.branch),
    worktree: asStr(d.worktree),
    base_branch: asStr(d.base_branch),
    base_sha: asStr(d.base_sha),
    claimed_at: asStr(d.claimed_at),
    approved_at: asStr(d.approved_at),
    release: asStr(d.release),
    released_at: asStr(d.released_at),
    verified_at: asStr(d.verified_at),
    verified_by: asStr(d.verified_by),
    published_at: asStr(d.published_at),
    flaky_test: asStr(d.flaky_test),
    proposal_branch: asStr(d.proposal_branch), // the branch of the night pull request that carries this proposal
    approved_via: asStr(d.approved_via), // `pull-request` when merging that pull request was the approval
    reclassified_reason: asStr(d.reclassified_reason),
    created: asStr(d.created),
    updated: asStr(d.updated),
    postponed_until: asStr(d.postponed_until),
    merged_into: asStr(d.merged_into),
    done_at: asStr(d.done_at),
    problem: fm.error ?? null,
    body: fm.body ?? '',
  };
}

/** Every item under `.sting/queue/`. A file that cannot be read is listed in `problems`, never thrown. */
export function loadQueue(root) {
  const dir = paths(root).queue;
  const items = [];
  const problems = [];
  if (!existsSync(dir)) return { items, problems };
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.md')) continue;
    const full = join(dir, name);
    const rel = relPath(root, full);
    try {
      const item = toItem(parseFrontmatter(readFileSync(full, 'utf8')), rel);
      if (item.problem) problems.push(`${rel}: ${item.problem}`);
      items.push(item);
    } catch (e) {
      problems.push(`${rel}: ${e.message}`);
    }
  }
  return { items, problems };
}

export function readItem(root, id) {
  const wanted = String(id ?? '').toLowerCase();
  const item = loadQueue(root).items.find((i) => i.id === wanted);
  if (!item) throw new QueueError(`no work item with id "${String(id).slice(0, 80)}" in .sting/queue/`);
  return item;
}

// ---- writing ------------------------------------------------------------------------------------

function writeAtomic(full, text) {
  const tmp = `${full}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, full);
}

/** Merge `patch` into an item's frontmatter (unknown keys stay), optionally append to its body, write atomically. */
export function updateItem(root, id, patch, { append = '' } = {}) {
  const item = readItem(root, id);
  const full = join(root, item.file);
  const fm = parseFrontmatter(readFileSync(full, 'utf8'));
  // Rewriting a file whose header could not be read would throw away what is in it.
  if (fm.error) throw new QueueError(`cannot update ${item.file}: ${fm.error}. Fix the file by hand first.`);
  const data = { ...fm.data, ...patch };
  const body = append ? `${String(fm.body ?? '').replace(/\s+$/, '')}\n\n${append}\n` : fm.body;
  let text;
  try {
    text = stringifyFrontmatter(data, body);
  } catch (e) {
    throw new QueueError(`cannot rewrite ${item.file} (${e.message}); edit it by hand`);
  }
  writeAtomic(full, text);
  return readItem(root, id);
}

/**
 * Next free id `<type>-<YYYYMMDD>-<n>`. The same scheme the gate uses for the items it opens, so the
 * two never collide.
 */
export function nextItemId(root, type, date = new Date(), floor = 1) {
  const dir = paths(root).queue;
  mkdirSync(dir, { recursive: true });
  const prefix = `${type}-${day(date).replaceAll('-', '')}-`;
  let n = Math.max(readdirSync(dir).filter((name) => name.startsWith(prefix)).length + 1, floor);
  while (existsSync(join(dir, `${prefix}${n}.md`))) n += 1;
  return `${prefix}${n}`;
}

/** Create a new item file without ever overwriting one (two sessions may create items at once). */
export function createItemFile(root, type, date, build, { floor = 1 } = {}) {
  const dir = paths(root).queue;
  mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const id = nextItemId(root, type, date, floor);
    const full = join(dir, `${id}.md`);
    try {
      const fd = openSync(full, 'wx');
      closeSync(fd);
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      throw e;
    }
    writeFileSync(full, build(id));
    return { id, file: relPath(root, full) };
  }
  throw new QueueError('could not allocate a work item id; try again');
}

// ---- proposals ----------------------------------------------------------------------------------

const clip = (value, max) => redactPii(cleanText(value, max)).replace(/[<>]/g, '').trim();

/**
 * Check what the agent passed to `queue.mjs propose`. Text is cleaned and redacted here, because it
 * ends up in a committed file and is derived from what end users wrote.
 */
export function validateProposalSpec(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { spec: null, errors: ['the proposal must be a JSON object'] };
  const spec = {
    title: clip(raw.title, 120),
    summary: clip(raw.summary ?? '', 600),
    type: raw.type == null ? null : String(raw.type).toLowerCase(),
    area: raw.area == null ? '' : clip(raw.area, 100),
    groups: asList(raw.groups),
    signals: asList(raw.signals),
    criteria: asList(raw.criteria).map((c) => clip(c, 300)).filter(Boolean).slice(0, 8),
    estimate: null,
  };
  if (spec.title.length < 3) errors.push('title is required (3 to 120 characters)');
  if (spec.type !== null && !TYPES.includes(spec.type)) errors.push(`type must be one of ${TYPES.join(' | ')}`);
  if (!spec.groups.length && !spec.signals.length) errors.push('give "groups" (keys from the digest) and/or "signals" (ids), so the proposal rests on real records');
  if (raw.estimate != null) {
    const { files, lines } = raw.estimate;
    if (Number.isInteger(files) && files >= 0 && Number.isInteger(lines) && lines >= 0) spec.estimate = { files, lines };
    else errors.push('estimate must be {"files": <integer>, "lines": <integer>}');
  }
  return { spec, errors };
}

const unique = (xs) => [...new Set(xs)];

/** Facts about a set of records: computed here from the records themselves, never taken from the agent. */
export function statsFor(records) {
  const userIds = new Set();
  let aggUsers = 0;
  let count = 0;
  let severity = 1;
  let first = null;
  let last = null;
  const categories = new Set();
  for (const r of records) {
    count += r.count;
    if (r.user_id) userIds.add(r.user_id);
    else aggUsers = Math.max(aggUsers, r.users);
    const category = categoryOf(r);
    categories.add(category);
    severity = Math.max(severity, severityOf(category));
    if (!first || r.first_seen < first) first = r.first_seen;
    if (!last || r.last_seen > last) last = r.last_seen;
  }
  return { users: Math.max(userIds.size, aggUsers), count, severity, first_seen: first, last_seen: last, categories: [...categories] };
}

/** Next `<area-slug>-<NNN>` that no story and no queue item uses yet. */
export function nextStoryId(root, area, floor = 1) {
  const slug = areaSlug(area).slice(0, 60);
  const re = new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`);
  const taken = [...loadStories(root).stories.map((s) => s.id), ...loadQueue(root).items.flatMap((i) => i.stories)];
  let max = 0;
  for (const id of taken) {
    const m = re.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${slug}-${String(Math.max(max + 1, floor)).padStart(3, '0')}`;
}

function suggestType(categories) {
  const suggested = categories.map(suggestedTypeOf);
  if (suggested.every((t) => t === 'reply')) return 'reply';
  return suggested.includes('fix') ? 'fix' : 'feature';
}

/**
 * Open a `proposed` work item from real signals in the cache. Users, counts, severity, score and
 * evidence links come from the records; the agent supplies the title, summary and criteria.
 */
/**
 * `night`: the proposal is made by a night run on a machine that does not see what you create on yours in the meantime, so its
 * item numbers start at 100 and its story numbers at 500: the two never get the same id, and merging its pull request never clashes with yours.
 */
export function createProposal({ root, config, spec, allowDuplicate = false, night = false, now = new Date() }) {
  const cache = loadSignalCache(root);
  const open = cachedRecords(cache);
  const byKey = new Map(groupSignals(open).map((g) => [g.key, g]));

  const missingGroups = spec.groups.filter((k) => !byKey.has(k));
  if (missingGroups.length) throw new QueueError(`unknown group key(s): ${missingGroups.map((k) => k.slice(0, 80)).join(', ')}. Run \`signals.mjs digest\` and copy the "key:" lines.`);
  const missingSignals = spec.signals.filter((id) => !cache.records[id]);
  if (missingSignals.length) throw new QueueError(`unknown signal id(s): ${missingSignals.map((k) => k.slice(0, 80)).join(', ')}`);

  const records = new Map();
  for (const key of spec.groups) for (const r of byKey.get(key).signals) records.set(r.id, r);
  for (const id of spec.signals) records.set(id, cache.records[id]);
  const picked = [...records.values()];
  const groupKeys = unique([...spec.groups, ...picked.map(groupKeyOf)]);

  const stats = statsFor(picked);
  // A postponed item whose date has passed, or whose problem has doubled, is up for a decision again (the digest says so):
  // a new proposal then replaces it, instead of being refused for covering the same ground.
  const comeBack = [];
  if (!allowDuplicate) {
    for (const item of loadQueue(root).items) {
      if (!DEDUP_STATUSES.has(item.status)) continue;
      const clash = item.group_keys.find((k) => groupKeys.includes(k));
      if (!clash) continue;
      if (item.status === 'postponed') {
        const due = Boolean(item.postponed_until) && item.postponed_until <= day(now);
        const grew = stats.count >= 2 * Math.max(1, item.count) || stats.users >= 2 * Math.max(1, item.users);
        if (due || grew) {
          comeBack.push({ item, why: due ? `it was postponed until ${item.postponed_until}, which has passed` : `its problem has grown to ${stats.count} reports from ${stats.users} users` });
          continue;
        }
      }
      throw new QueueError(`${item.id} (${item.status}) already covers "${clash}". Merge into it, or pass allow_duplicate if this really is a different problem.`);
    }
  }

  const type = spec.type ?? suggestType(stats.categories);
  if (type !== 'reply' && !spec.criteria.length) throw new QueueError('a fix or feature proposal needs at least one criterion, written as "<what the user does> → <what must happen>"');
  const top = [...picked].sort((a, b) => severityOf(categoryOf(b)) - severityOf(categoryOf(a)) || b.count - a.count)[0];
  const area = spec.area || clip(top.area, 100);
  const { stories } = loadStories(root);
  const score = scoreOpportunity({
    users: stats.users,
    severity: stats.severity,
    criticality: areaCriticality(stories, config, area),
    lastSeen: stats.last_seen,
    weights: config.triage?.weights,
    now,
  });
  const evidence = unique(picked.flatMap((r) => r.evidence)).slice(0, 10).map((e) => clip(e, 300)).filter(Boolean);
  const reserved = type === 'reply' ? [] : [nextStoryId(root, area, night ? 500 : 1)];

  const lines = [];
  lines.push(spec.summary || `${stats.count} report${stats.count === 1 ? '' : 's'} from ${stats.users} user${stats.users === 1 ? '' : 's'} in ${area || 'the app'}.`);
  lines.push('', '## Signals');
  for (const r of picked.slice(0, 30)) lines.push(`- ${r.id} (${categoryOf(r)}, ${clip(r.area, 80)}, last seen ${r.last_seen.slice(0, 10)})`);
  if (picked.length > 30) lines.push(`- …and ${picked.length - 30} more`);
  lines.push('', 'What users wrote stays in `.sting/cache/` and in the app, not in this file.');
  if (type !== 'reply') {
    lines.push('', '## Proposed criteria');
    for (const c of spec.criteria) lines.push(`- ${c}`);
  }
  lines.push('', 'Nothing here is approved. Review it, then approve, postpone, merge into another item or discard.');

  const created = createItemFile(root, type, now, (id) =>
    stringifyFrontmatter(
      {
        id,
        type,
        status: 'proposed',
        autonomy: 'manual',
        opportunity: opportunityOf(categoryOf(top)),
        area,
        title: spec.title,
        stories: reserved,
        signals: picked.map((r) => r.id),
        group_keys: groupKeys,
        users: stats.users,
        count: stats.count,
        severity: stats.severity,
        score,
        estimate: spec.estimate,
        evidence,
        signal: { id: picked[0].id, start_count: stats.count, start_users: stats.users, start_at: day(now) },
        pr: null,
        created: day(now),
        updated: day(now),
      },
      `${lines.join('\n')}\n`,
    ),
    { floor: night ? 100 : 1 },
  );
  for (const { item, why } of comeBack) moveItem(root, item.id, 'merged', { merged_into: created.id }, { now, append: `Brought back as ${created.id} on ${day(now)}: ${why}.` });
  return { ...created, type, score, users: stats.users, count: stats.count, stories: reserved, brought_back: comeBack.map((c) => c.item.id), marker: `[sting:approve ${[created.id, ...reserved].join(' ')}]` };
}

// ---- moves --------------------------------------------------------------------------------------

const canMove = (item, to) => (MOVES[item.status] ?? []).includes(to);

function cannotMove(item, to) {
  const allowed = MOVES[item.status] ?? [];
  return new QueueError(`${item.id} is ${item.status}; it cannot become ${to}${allowed.length ? ` (it can become: ${allowed.join(', ')})` : ' (it is closed)'}`);
}

export function moveItem(root, id, to, patch = {}, { now = new Date(), append = '' } = {}) {
  const item = readItem(root, id);
  if (!canMove(item, to)) throw cannotMove(item, to);
  return updateItem(root, item.id, { status: to, updated: day(now), ...patch }, { append });
}

/** Proposed, reopened or postponed -> approved. Needs the user's approval, which is used up by this. */
export function approveItem(root, id, { now = new Date() } = {}) {
  const item = readItem(root, id);
  if (!canMove(item, 'approved')) throw cannotMove(item, 'approved');
  if (!hasOpenItemApproval(root, item.id)) {
    throw new QueueError(
      `no open approval from the user for ${item.id}. Ask with AskUserQuestion (question text containing [sting:approve ${(item.status === 'reopened' ? [item.id] : [item.id, ...item.stories]).join(' ')}], options Approve / Postpone / Discard), or ask them to type /sting:approve ${item.id}. Approvals lapse after 48 hours.`,
    );
  }
  const moved = moveItem(root, item.id, 'approved', { approved_at: day(now) }, { now });
  consumeApprovals(root, [item.id]);
  return moved;
}

/**
 * The pull request that carried this proposal (a night run opened it) was merged by a person: that is the approval, and
 * it has the same effect as the user's answer in the chat. The item and its reserved stories are approved, so the story
 * and its failing test can be written next; the story's approval lapses after 48 hours like any other.
 */
export function approveByMerge(root, id, { pr, now = new Date() }) {
  const item = readItem(root, id);
  if (item.status !== 'proposed') throw new QueueError(`${item.id} is ${item.status}; only a proposal is approved by a merge`);
  recordApprovals(root, [item.id, ...item.stories], { via: 'pull-request', pr });
  const moved = moveItem(root, item.id, 'approved', { approved_at: day(now), approved_via: 'pull-request', approved_pr: pr }, { now });
  consumeApprovals(root, [item.id]);
  return moved;
}

/** A pull request that a night run opened for an approved autonomous fix (that run's own copy of the queue is gone): the item takes its place as waiting for review. */
export function adoptItem(root, id, { pr, now = new Date() }) {
  const item = readItem(root, id);
  if (item.status !== 'approved' || item.type !== 'fix' || item.autonomy !== 'auto') throw new QueueError(`${item.id} is not an approved autonomous fix (${item.type}, ${item.status}, ${item.autonomy})`);
  return moveItem(root, item.id, 'in-pr', { pr, pr_opened_at: day(now) }, { now, append: `Built by a run elsewhere (a night run, say): its pull request was found on ${day(now)}.` });
}

/** The reserved stories of an approved item whose story file is not written yet (an item approved by a merge starts like that). */
export function storiesToWrite(root, item) {
  if (item.status !== 'approved' || item.type === 'reply') return [];
  const known = new Set(loadStories(root).stories.map((s) => s.id));
  return item.stories.filter((s) => !known.has(s));
}

export function postponeItem(root, id, until, { now = new Date() } = {}) {
  const date = until ? String(until) : day(new Date(now.getTime() + 14 * 86_400_000));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new QueueError('the date must look like 2026-12-31');
  return moveItem(root, id, 'postponed', { postponed_until: date }, { now });
}

export function discardItem(root, id, reason = '', { now = new Date() } = {}) {
  const why = clip(reason, 200);
  return moveItem(root, id, 'discarded', { discarded_at: day(now), ...(why ? { discarded_reason: why } : {}) }, { now });
}

/** Take an item in the main session. An autonomous one belongs to a worker (it is claimed with fix.mjs), and a claim without one leaves it unable to resume. */
export function startItem(root, id, { now = new Date() } = {}) {
  const item = readItem(root, id);
  if (item.autonomy === 'auto') throw new QueueError(`${item.id} is autonomous: a worker builds it (fix.mjs claim ${item.id}). To do it here instead, first run: queue.mjs autonomy ${item.id} manual`);
  return moveItem(root, item.id, 'in-progress', { started_at: day(now) }, { now });
}

export function replyItem(root, id, { now = new Date() } = {}) {
  const item = readItem(root, id);
  if (item.type !== 'reply') throw new QueueError(`${item.id} is a ${item.type} item; only reply items are closed by replying`);
  return moveItem(root, id, 'replied', { replied_at: day(now) }, { now });
}

/**
 * A fix that came back, did not hold, or did not improve what it was meant to: it returns to the queue
 * with a note on why, and needs a fresh approval like any proposal.
 */
export function reopenItem(root, id, { now = new Date(), note = '' } = {}) {
  const why = clip(note, 400);
  // A reopened item is no longer verified, and nothing about it has been published yet in the sense that matters: the next fix is
  // new news. What release it was in and the numbers measured stay on the record; the next release replaces them (see releaseItem).
  return moveItem(root, id, 'reopened', { reopened_at: day(now), autonomy: 'manual', verified_at: undefined, verified_by: undefined, published_at: undefined }, { now, append: why ? `Reopened ${day(now)}: ${why}` : '' });
}

// ---- autonomy and workers ------------------------------------------------------------------------

/**
 * `auto`: a worker may build the fix in its own worktree and open a pull request without the user
 * watching. Only a fix, and only with the user's approval of exactly that (`auto-<id>`). `manual` is always allowed.
 */
export function setAutonomy(root, id, mode, { now = new Date() } = {}) {
  if (!['auto', 'manual'].includes(mode)) throw new QueueError('autonomy must be "auto" or "manual"');
  const item = readItem(root, id);
  if (mode === 'manual') return updateItem(root, item.id, { autonomy: 'manual', updated: day(now) });
  if (item.type !== 'fix') throw new QueueError(`${item.id} is a ${item.type} item: only a fix can be built without the user watching`);
  if (!['proposed', 'approved', 'reopened'].includes(item.status)) throw new QueueError(`${item.id} is ${item.status}: autonomy is chosen while an item waits for approval or work`);
  const marker = autoApprovalId(item.id);
  if (!hasOpenApproval(root, marker)) {
    throw new QueueError(
      `no open approval from the user for building ${item.id} on its own. Ask with AskUserQuestion: question text saying that Sting will build the fix in a separate worktree, push a branch and open a pull request (never merging it), and containing [sting:approve ${marker}], options Approve / Keep manual. Or ask them to type /sting:approve ${marker}. Approvals lapse after 48 hours.`,
    );
  }
  const updated = updateItem(root, item.id, { autonomy: 'auto', updated: day(now), autonomy_approved_at: day(now) });
  consumeApprovals(root, [marker]);
  return updated;
}

/** A worker takes an approved autonomous fix: it becomes in-progress and records where the work happens. */
export function claimItem(root, id, { branch, worktree, baseBranch = null, baseSha, now = new Date() }) {
  const item = readItem(root, id);
  if (item.status !== 'approved') throw new QueueError(`${item.id} is ${item.status}; only an approved item can be claimed`);
  if (item.type !== 'fix' || item.autonomy !== 'auto') throw new QueueError(`${item.id} is not an autonomous fix (type ${item.type}, autonomy ${item.autonomy})`);
  return moveItem(root, item.id, 'in-progress', { started_at: day(now), claimed_at: now.toISOString(), branch, worktree, base_branch: baseBranch, base_sha: baseSha }, { now });
}

/** The worker's branch is ready for a person: in-pr, with the pull request link when there is one. */
export const prItem = (root, id, { pr = null, now = new Date() } = {}) => moveItem(root, id, 'in-pr', { pr, pr_opened_at: day(now) }, { now });

/** The worker gave up, or its work was dropped: the item goes back to approved, and not autonomous, so the person decides what next. */
export function abandonItem(root, id, reason = '', { now = new Date() } = {}) {
  const why = clip(reason, 300);
  return moveItem(root, id, 'approved', { autonomy: 'manual', worktree: undefined, claimed_at: undefined, branch: undefined }, { now, append: `The autonomous run stopped on ${day(now)}${why ? `: ${why}` : ''}. It is back to approved and manual.` });
}

/**
 * A fix that outgrew "small" is a feature: it goes back to proposed (a larger piece of work is a new
 * decision for the user), no longer autonomous, with the reason written in the item.
 */
export function reclassifyItem(root, id, reason, { now = new Date() } = {}) {
  const item = readItem(root, id);
  if (item.type !== 'fix') throw new QueueError(`${item.id} is a ${item.type} item; only a fix is reclassified`);
  if (!['approved', 'in-progress'].includes(item.status)) throw new QueueError(`${item.id} is ${item.status}; only an approved or in-progress fix is reclassified`);
  const why = clip(reason, 400);
  if (!why) throw new QueueError('say why: a reclassification without a reason is not allowed');
  return updateItem(
    root,
    item.id,
    { type: 'feature', status: 'proposed', autonomy: 'manual', reclassified_from: 'fix', reclassified_at: day(now), reclassified_reason: why, updated: day(now), worktree: undefined, claimed_at: undefined, approved_at: undefined, autonomy_approved_at: undefined },
    { append: `Reclassified as a feature on ${day(now)}: ${why}. It was approved as a small fix, so it needs a new decision.` },
  );
}

/** A pull request was merged: the fix is in the code. It was approved by the person who merged it, and was green when it was opened. */
export const landItem = (root, id, { now = new Date() } = {}) => moveItem(root, id, 'done', { done_at: now.toISOString(), landed_by: 'pull-request' }, { now });

/** A release that includes this item went out. `signal` carries the measure taken just before it. */
export function releaseItem(root, id, { at, signal = null, version = null, now = new Date() }) {
  const item = readItem(root, id);
  // The measure of an earlier release (before and after) says nothing about this one: a release without a new measure must not inherit it.
  const kept = Object.fromEntries(Object.entries(item.signal ?? {}).filter(([k]) => !/^(?:baseline|after)_/.test(k)));
  const merged = { ...kept, ...(signal ?? {}) };
  return moveItem(root, item.id, 'released', { released_at: at, ...(version ? { release: version } : {}), ...(Object.keys(merged).length ? { signal: merged } : {}) }, { now });
}

/** The problem went away (or there was nothing to measure and the gate vouches for it). */
export function verifyItem(root, id, { by, signal = null, now = new Date() }) {
  const item = readItem(root, id);
  return moveItem(root, item.id, 'verified', { verified_at: now.toISOString(), verified_by: by, ...(signal ? { signal: { ...(item.signal ?? {}), ...signal } } : {}) }, { now });
}

export function publishedItem(root, id, { now = new Date() } = {}) {
  const item = readItem(root, id);
  if (item.status !== 'verified') throw new QueueError(`${item.id} is ${item.status}; only a verified item is published`);
  return updateItem(root, item.id, { published_at: now.toISOString(), updated: day(now) });
}

/** The last gate result recorded for a story: `green`, `red`, or null when it never ran. */
export function lastGateResult(root, storyId) {
  const log = readGateLog(root);
  for (let i = log.length - 1; i >= 0; i -= 1) {
    const entry = log[i];
    if (Array.isArray(entry.stories) && entry.stories.includes(storyId) && ['green', 'red', 'released'].includes(entry.result)) {
      return entry.result === 'green' ? 'green' : 'red';
    }
  }
  return null;
}

/**
 * Done means: every story the item names exists, is approved, and its last recorded gate run is green.
 * (`run-gate.mjs --stories <id>` records its runs too.)
 */
export function doneItem(root, id, { now = new Date() } = {}) {
  const item = readItem(root, id);
  if (item.type !== 'reply') {
    const { stories } = loadStories(root);
    const problems = [];
    for (const sid of item.stories) {
      const story = stories.find((s) => s.id === sid);
      if (!story) problems.push(`story ${sid} does not exist`);
      else if (story.status !== 'approved') problems.push(`story ${sid} is ${story.status}, not approved`);
      else if (lastGateResult(root, sid) !== 'green') problems.push(`story ${sid} has no green gate run on record (run: node "\${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" --stories ${sid})`);
    }
    if (problems.length) throw new QueueError(`${item.id} is not done yet: ${problems.join('; ')}`);
  }
  return moveItem(root, item.id, 'done', { done_at: now.toISOString() }, { now });
}

/** Fold `id` into another open item of the same type: the target takes its signals, groups and evidence. */
export function mergeItem(root, id, intoId, { now = new Date() } = {}) {
  const src = readItem(root, id);
  const dst = readItem(root, intoId);
  if (src.id === dst.id) throw new QueueError('an item cannot be merged into itself');
  if (src.type !== dst.type) throw new QueueError(`${src.id} is a ${src.type} item and ${dst.id} a ${dst.type} item; only the same type can be merged`);
  if (!TRACKED_STATUSES.has(dst.status)) throw new QueueError(`${dst.id} is ${dst.status}: merge into an item that is still open`);
  if (!canMove(src, 'merged')) throw new QueueError(`${src.id} is ${src.status} and cannot be merged`);

  const cache = loadSignalCache(root);
  const signals = unique([...dst.signals, ...src.signals]);
  const known = signals.map((s) => cache.records[s]).filter(Boolean);
  const stats = known.length === signals.length && known.length ? statsFor(known) : null;
  const patch = {
    signals,
    group_keys: unique([...dst.group_keys, ...src.group_keys]),
    evidence: unique([...dst.evidence, ...src.evidence]).slice(0, 15),
    users: stats ? stats.users : Math.max(dst.users, src.users),
    count: stats ? stats.count : dst.count + src.count,
    severity: Math.max(dst.severity, src.severity),
    score: Math.max(dst.score, src.score),
    updated: day(now),
  };
  updateItem(root, dst.id, patch, { append: `Merged ${src.id} on ${day(now)}.` });
  moveItem(root, src.id, 'merged', { merged_into: dst.id }, { now });
  return readItem(root, dst.id);
}

// ---- ranking ------------------------------------------------------------------------------------

/** Highest score first; older first among equals. */
export const rankItems = (items) => [...items].sort((a, b) => b.score - a.score || String(a.created ?? '').localeCompare(String(b.created ?? '')) || a.id.localeCompare(b.id));

/**
 * The approved item to work on next in this session. An autonomous fix is left to a worker (it is
 * started at the beginning of a session), so it comes up here only when nothing else is approved.
 */
export function nextItem(items) {
  const approved = rankItems(items.filter((i) => i.status === 'approved'));
  return approved.find((i) => i.autonomy !== 'auto') ?? null;
}

/** Approved autonomous fixes no worker has taken yet, best first. */
export const queuedAutoFixes = (items) => rankItems(items.filter((i) => i.status === 'approved' && i.type === 'fix' && i.autonomy === 'auto' && ITEM_ID_RE.test(i.id)));

export function queueCounts(items) {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const i of items) counts[i.status] = (counts[i.status] ?? 0) + 1;
  return counts;
}

// ---- approvals bookkeeping ----------------------------------------------------------------------

/**
 * A work item's approval is a one-time permission to set `approved`. Whichever way the status got
 * there (the CLI or a direct edit), once it has moved past the state that needed the approval, the
 * approval is spent. Story approvals are left alone: the gate consumes those. The `config` approval
 * lasts one turn: the Stop that follows spends it.
 */
export function settleApprovals(root) {
  const open = Object.values(loadApprovals(root).approvals).filter((a) => isOpen(a));
  if (!open.length) return [];
  const items = new Map(loadQueue(root).items.map((i) => [i.id, i]));
  const spent = open.map((a) => a.id).filter((id) => {
    const item = items.get(id);
    // `config` is the permission to change the settings that run commands and send tokens: one turn only.
    if (id === 'config') return true;
    // `auto-<id>` is the permission to make an item autonomous: once it is, or the item is past needing it, it is spent.
    const auto = AUTO_ID_RE.exec(id);
    if (auto) {
      const target = items.get(auto[1]);
      return !target || target.autonomy === 'auto' || !['proposed', 'approved', 'reopened'].includes(target.status);
    }
    // `publish-<id>-<hash>` is spent by the publication itself; it is also spent once the item is no longer verified.
    const publish = PUBLISH_ID_RE.exec(id);
    if (publish) return !items.get(publish[1]) || items.get(publish[1]).status !== 'verified' || Boolean(items.get(publish[1]).published_at);
    return item && !['proposed', 'reopened', 'postponed'].includes(item.status);
  });
  if (spent.length) consumeApprovals(root, spent);
  return spent;
}

/** Every parsable line of `.sting/cache/gate-log.jsonl`, oldest first. */
export function readGateLog(root) {
  const file = join(paths(root).cache, 'gate-log.jsonl');
  if (!existsSync(file)) return [];
  const entries = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      /* a damaged line is skipped */
    }
  }
  return entries;
}
