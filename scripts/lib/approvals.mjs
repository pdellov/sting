import { join } from 'node:path';
import { paths } from './project.mjs';
import { readJson, writeJsonAtomic } from './state.mjs';

// `.sting/cache/approvals.json` is written only by Sting's own hooks (record-approval.mjs, and
// run-gate.mjs when it consumes one). guard.mjs rejects agent edits to everything under
// `.sting/cache/`, so approvals can only originate from a human answer or a typed command.
//
// An approval is OPEN from the moment the human approves a story (or a change to it) until the
// gate first runs that story green, at which point it is CONSUMED. While open, the agent may write
// the story, its test and its baselines. After that the story is locked again, so a later
// "make the test pass" edit needs a fresh human approval.

export const ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

// An approval id names one of five things: a story (`tasks-012`), a work item (`fix-20261213-1`), the
// settings that run commands and send tokens (`config`), a work item that may be fixed without the user
// watching (`auto-fix-20261213-1`), or one exact piece of text to publish (`publish-fix-20261213-1-3fa9c01d`,
// where the last part is a hash of that text). Only a story's approval unlocks its test, its baselines
// and the helpers under tests/sting, so the other four kinds must never count as one.
export const CONFIG_APPROVAL = 'config';
export const ITEM_ID_RE = /^(?:fix|feature|reply)-\d{8}-\d+$/;
export const AUTO_ID_RE = /^auto-((?:fix|feature|reply)-\d{8}-\d+)$/;
// The code that binds a publication approval to one exact text. Long enough that nobody can find two different
// texts with the same code (a collision needs about 2^40 tries at 20 hex digits; it took seconds at 8).
export const PUBLISH_HASH_LENGTH = 20;
export const PUBLISH_ID_RE = /^publish-((?:fix|feature|reply)-\d{8}-\d+)-([0-9a-f]{20})$/;
// Story ids are `<area>-<three or more digits>`; prose words typed after /sting:approve are not approval ids.
export const STORY_ID_RE = /^[a-z0-9][a-z0-9-]*-\d{3,}$/;
export const isApprovalId = (id) => {
  const s = String(id);
  return s === CONFIG_APPROVAL || ITEM_ID_RE.test(s) || AUTO_ID_RE.test(s) || PUBLISH_ID_RE.test(s) || STORY_ID_RE.test(s);
};
export const autoApprovalId = (itemId) => `auto-${itemId}`;
export const publishApprovalId = (itemId, hash) => `publish-${itemId}-${hash}`;
export const isStoryApprovalId = (id) => {
  const s = String(id);
  return s !== CONFIG_APPROVAL && !ITEM_ID_RE.test(s) && !AUTO_ID_RE.test(s) && !PUBLISH_ID_RE.test(s);
};

export const approvalsFile = (root) => join(paths(root).cache, 'approvals.json');

export function loadApprovals(root) {
  const data = readJson(approvalsFile(root), null);
  return data && typeof data === 'object' && data.approvals && typeof data.approvals === 'object'
    ? data
    : { version: 1, approvals: {} };
}

/**
 * An approval that nobody used does not stay valid forever: it lapses after this long, so a stale
 * "yes" from last week cannot let a later session rewrite a test or approve a work item. The user is
 * simply asked again.
 */
export const APPROVAL_TTL_MS = 48 * 3_600_000;

export const isOpen = (entry, now = Date.now()) => {
  if (!entry || entry.consumed_at) return false;
  const age = now - Date.parse(entry.approved_at);
  return age >= 0 && age <= APPROVAL_TTL_MS; // a date in the future, or none, is not an approval
};

export function hasOpenApproval(root, id) {
  return isOpen(loadApprovals(root).approvals[String(id).toLowerCase()]);
}

/** True when this WORK ITEM has an open approval (its id has the shape of an item id). A story's approval never counts. */
export function hasOpenItemApproval(root, id) {
  return ITEM_ID_RE.test(String(id).toLowerCase()) && hasOpenApproval(root, id);
}

/** True when this STORY has an open approval; a work item's or `config`'s approval never counts. */
export function hasOpenStoryApproval(root, id) {
  return isStoryApprovalId(String(id).toLowerCase()) && hasOpenApproval(root, id);
}

/** True when some story has an open approval (the user is currently working on a story's tests). */
export function anyOpenApproval(root) {
  return Object.entries(loadApprovals(root).approvals).some(([id, v]) => isStoryApprovalId(id) && isOpen(v));
}

export function openApprovalIds(root) {
  return Object.entries(loadApprovals(root).approvals).filter(([, v]) => isOpen(v)).map(([k]) => k);
}

/** Record (or re-open) approvals. `meta` carries source, session and the question that was answered. */
export function recordApprovals(root, ids, meta = {}) {
  const data = loadApprovals(root);
  const at = new Date().toISOString();
  for (const raw of ids) {
    const id = String(raw).toLowerCase();
    if (!ID_RE.test(id)) continue;
    data.approvals[id] = { id, approved_at: at, consumed_at: null, ...meta };
  }
  writeJsonAtomic(approvalsFile(root), data);
  return data;
}

export function consumeApprovals(root, ids) {
  const data = loadApprovals(root);
  const at = new Date().toISOString();
  let changed = false;
  for (const raw of ids) {
    const entry = data.approvals[String(raw).toLowerCase()];
    if (entry && !entry.consumed_at) {
      entry.consumed_at = at; // also an expired one: it is spent either way
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(approvalsFile(root), data);
  return changed;
}
