import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { ITEM_ID_RE } from './approvals.mjs';
import { signalsEnabled } from './config.mjs';
import { isLocalHostname } from './mcp-client.mjs';
import { abandonFix, offLimitsOnBranch, plain, storiesApproved, uncommittedFor } from './fix.mjs';
import { paths } from './project.mjs';
import { QueueError, approveByMerge, loadQueue, queuedAutoFixes, readItem, updateItem } from './queue.mjs';
import { ensureApp } from './runner.mjs';
import { enabledSources } from './sources.mjs';
import { readJson, writeJsonAtomic } from './state.mjs';
import { loadStories } from './stories.mjs';
import * as wt from './worktree.mjs';

// Night mode, the part that runs on the CI machine (the workflow itself is rendered by workflow.mjs). It decides what the
// night should do, opens the pull request with the night's proposals, and keeps what a fix run left behind. Nothing here
// merges, approves or publishes anything: a person merges, and merging the proposals pull request is the approval.

/** Proposals travel on branches named like this, so that they can be told from fixes (`sting/<item id>`). */
export const PROPOSALS_PREFIX = 'sting/proposals-';
const PROPOSAL_BRANCH_RE = /^sting\/proposals-\d{8}-\d{4}(?:-\d+)?$/;

const logFile = (root) => join(paths(root).cache, 'night.json');
const readLog = (root) => readJson(logFile(root), {});
/** What this night did, step by step, for the summary at the end. `reset` starts a new night. */
export const saveLog = (root, patch, { reset = false } = {}) => writeJsonAtomic(logFile(root), { ...(reset ? {} : readLog(root)), ...patch });

/** One fix run's result, added to the night's log. */
export const recordFix = (root, result) => saveLog(root, { fixes: { ...(readLog(root).fixes ?? {}), [result.id]: result } });

// ---- what the night does ------------------------------------------------------------------------------

/**
 * Tonight's plan: whether to run triage, and which approved autonomous fixes to build (the best first, at most
 * `nightly.max_prs`). A fix a run already worked on is left alone, and the way to tell is what is on GitHub, because
 * the queue of a CI run is gone when it ends: a branch of its name on `origin`, a pull request from it in any state, or
 * a story that is already approved (its pull request was merged and the branch deleted).
 */
export function planNight({ root, config, listRemote = wt.remoteBranches, listOpenPrs = wt.openPullRequests, prsFor = wt.pullRequestsFor }) {
  const max = config.nightly.max_prs;
  const plan = { enabled: config.nightly.enabled, max_prs: max, triage: false, triage_note: '', fixes: [], skipped: [] };
  if (!plan.enabled) {
    plan.triage_note = 'night mode is off (nightly.enabled in .sting/config.yml): nothing to do';
    return plan;
  }

  if (!signalsEnabled(config)) plan.triage_note = 'no signal source is switched on, so there is nothing to read';
  else {
    const waiting = (listOpenPrs(root) ?? []).find((p) => p.branch.startsWith(PROPOSALS_PREFIX));
    if (waiting) plan.triage_note = `an earlier proposals pull request is still open (${waiting.url}): merge it or close it first`;
    else plan.triage = true;
  }

  const onOrigin = listRemote(root, 'sting/*');
  const { stories } = loadStories(root);
  for (const item of queuedAutoFixes(loadQueue(root).items)) {
    if (plan.fixes.length >= max) {
      plan.skipped.push({ id: item.id, why: `over tonight's limit of ${max}` });
      continue;
    }
    const branch = wt.branchFor(item.id);
    const why = onOrigin?.has(branch)
      ? 'its branch is already on origin (an earlier run built it)'
      : storiesApproved(item, stories)
        ? 'its story is already approved: the fix was merged'
        : uncommittedFor(root, item).length
          ? 'its story, test or settings are not committed'
          : prsFor(branch, { cwd: root })?.length
            ? 'a pull request from its branch exists already'
            : null;
    if (why) plan.skipped.push({ id: item.id, why });
    else plan.fixes.push({ id: item.id, title: plain(item.title, 100) });
  }
  return plan;
}

// ---- the app, for triage -----------------------------------------------------------------------------

/** True when the night's signals come from the app itself and its address is a local one: the CI machine has to run the app, as the gate does. */
export function needsLocalApp(config) {
  if (!enabledSources(config).some((name) => name !== 'posthog')) return false;
  try {
    return isLocalHostname(new URL(config.signals.source.url).hostname);
  } catch {
    return false;
  }
}

/**
 * Run `command` (triage, in the workflow) with the app up when it needs one: started with `app.start` and seeded with
 * `app.seed`, the way the gate does, and stopped afterwards. If the app cannot start, the command still runs, because
 * triage says clearly that a source is unreachable and the other sources still count. Returns the command's exit code.
 */
export async function runWithApp({ root, config, command, ensure = ensureApp, log = (m) => process.stderr.write(`${m}\n`) }) {
  let app = null;
  if (needsLocalApp(config)) {
    try {
      app = await ensure({ root, config, isolated: false });
      log(`Sting: the app ${app.started ? 'was started' : 'is already running'} at ${app.url} for the command below.`);
    } catch (e) {
      log(`Sting: the app could not be started, so its signals cannot be read tonight: ${String(e.message).split('\n')[0]}`);
    }
  }
  try {
    return await new Promise((resolve) => {
      const child = spawn(command[0], command.slice(1), { cwd: root, stdio: 'inherit' });
      child.on('error', (e) => {
        log(`Sting: could not run ${command[0]}: ${e.message}`);
        resolve(127);
      });
      child.on('close', (code) => resolve(code ?? 1));
    });
  } finally {
    await app?.stop();
  }
}

// ---- the proposals pull request -------------------------------------------------------------------------

const stamp = (d) => `${d.toISOString().slice(0, 10).replaceAll('-', '')}-${d.toISOString().slice(11, 16).replace(':', '')}`;

/** Item files that are new or changed in the working tree: what triage wrote tonight. */
function changedQueueFiles(root) {
  const prefix = wt.git(root, ['rev-parse', '--show-prefix']).out.trim(); // the project may sit in a folder of a larger repository
  const r = wt.git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.sting/queue']);
  return new Set(r.out.split('\0').filter((l) => l.length > 3).map((l) => l.slice(3)).map((f) => (prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f)));
}

const criteriaOf = (body) => {
  const part = String(body ?? '').split(/^## Proposed criteria\s*$/m)[1] ?? '';
  return part.split(/^## /m)[0].split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
};

/** The pull request's title and body: facts Sting holds, never what users wrote. */
export function buildProposalsPr({ items, now = new Date() }) {
  const many = items.length === 1 ? 'proposal' : 'proposals';
  const L = [
    `Sting's night run read the signals from the app and proposes ${items.length} work ${items.length === 1 ? 'item' : 'items'}. Nothing in here is built yet.`,
    '',
    '## What merging does',
    '- **Merging this pull request approves every proposal in it.** Each becomes an approved work item. A fix is not built without you watching until you allow that for it, in `/sting:triage`.',
    '- Closing it approves nothing. To leave one proposal out, delete its file from this branch before you merge.',
    '- Sting opened this and never merges.',
    '',
    '## Proposals',
  ];
  for (const i of items) {
    const est = i.estimate ? ` · estimate ${i.estimate.files} files, ${i.estimate.lines} lines` : '';
    L.push('', `### \`${i.id}\` · ${i.type} · ${plain(i.title, 100)}`, `Area ${plain(i.area, 80) || '-'} · score ${i.score} · ${i.users} user${i.users === 1 ? '' : 's'} · ${i.count} report${i.count === 1 ? '' : 's'}${est}`);
    for (const c of criteriaOf(i.body)) L.push(`- ${plain(c, 300)}`);
  }
  return { title: `Sting: ${items.length} ${many} (${now.toISOString().slice(0, 10)})`, body: `${L.join('\n')}\n` };
}

/**
 * Put the proposals triage wrote tonight on a branch of their own and open a pull request for them, then come back to
 * the branch the run started on. Only the proposal files are committed. `open` is injectable for tests.
 */
export function proposeNight({ root, now = new Date(), open = wt.openPullRequest }) {
  const base = wt.currentBranch(root);
  if (!base) throw new QueueError('the checkout is not on a branch, so there is nothing to open a pull request against');
  const changed = changedQueueFiles(root);
  const items = loadQueue(root).items.filter((i) => changed.has(i.file) && i.status === 'proposed' && !i.proposal_branch && ITEM_ID_RE.test(i.id));
  if (!items.length) return { outcome: 'none' };

  const branch = `${PROPOSALS_PREFIX}${stamp(now)}`;
  for (const i of items) updateItem(root, i.id, { proposal_branch: branch });
  const undo = () => items.forEach((i) => updateItem(root, i.id, { proposal_branch: undefined }));
  const fail = (what, r) => {
    wt.git(root, ['checkout', '-q', base]);
    undo();
    throw new QueueError(`could not ${what}: ${(r.err || r.out).trim().split('\n').pop()}`);
  };
  const files = items.map((i) => i.file);
  let r = wt.git(root, ['checkout', '-q', '-b', branch]);
  if (!r.ok) return fail(`create the branch ${branch}`, r);
  wt.git(root, ['add', '--', ...files]);
  r = wt.git(root, ['commit', '-q', '-m', `Sting: proposed ${items.length === 1 ? 'item' : 'items'}\n\nSting-Proposals: ${branch}`]);
  if (!r.ok) return fail('commit the proposals (if git does not know who you are, set user.name and user.email)', r);
  const pull = buildProposalsPr({ items, now });
  const opened = open({ tree: root, branch, base, title: pull.title, body: pull.body });
  wt.git(root, ['checkout', '-q', base]); // the proposals stay on their branch, whether or not a pull request could be opened
  return { outcome: opened.url ? 'opened' : 'branch-only', branch, url: opened.url ?? null, why: opened.why ?? null, ids: items.map((i) => i.id) };
}

/**
 * Merging the proposals pull request is the user's approval of what is in it. Look at each proposal that names a night
 * branch: when GitHub says that pull request was merged by a person (not a bot) and the item's file was part of it, the
 * item is approved, together with the story id reserved for it, so that its story and failing test can be written.
 */
export function syncProposals({ root, now = new Date(), prsFor = wt.pullRequestsFor }) {
  const byBranch = new Map();
  for (const i of loadQueue(root).items) {
    if (i.status !== 'proposed' || !PROPOSAL_BRANCH_RE.test(i.proposal_branch ?? '') || !ITEM_ID_RE.test(i.id)) continue;
    byBranch.set(i.proposal_branch, [...(byBranch.get(i.proposal_branch) ?? []), i]);
  }
  const changes = [];
  const prefix = byBranch.size ? wt.git(root, ['rev-parse', '--show-prefix']).out.trim() : ''; // GitHub lists paths from the repository root; the project may sit in a folder of it
  for (const [branch, group] of byBranch) {
    const merged = prsFor(branch, { cwd: root })?.find((p) => p.state === 'merged');
    if (!merged) continue;
    if (!merged.mergedBy || merged.mergedBy.bot) {
      changes.push({ id: group.map((i) => i.id).join(', '), to: 'proposed', note: 'its pull request was merged by a bot, or by nobody GitHub names: a person has to merge it, or approve in /sting:triage' });
      continue;
    }
    for (const item of group) {
      if (!merged.files.includes(`${prefix}${item.file}`)) continue;
      approveByMerge(root, item.id, { pr: merged.url, now });
      changes.push({ id: item.id, to: 'approved', note: `the pull request was merged by ${plain(merged.mergedBy.login, 40)}: its story and failing test are still to be written (/sting:triage)` });
    }
  }
  return changes;
}

// ---- after a fix run ------------------------------------------------------------------------------------

/**
 * A worker's run on the CI machine is over. A fix that is still in progress is stopped (its unfinished work is saved as a
 * commit), and any work left on the fix's branch without a pull request is pushed, because the machine and its copy of
 * the queue disappear when the job ends: the branch on `origin` is what is left, and what the next night looks at.
 */
/**
 * Push what a run left behind. If it changes what a fix must never touch (see OFF_LIMITS), none of it is pushed: only the
 * commit the fix started from, as an empty branch, so that the next night does not build the same fix again.
 */
function pushLeftovers(root, item, branch) {
  const forbidden = offLimitsOnBranch(root, item, branch);
  if (forbidden === null) return { ok: false, why: 'it could not be told what the branch changes, so nothing was pushed' };
  if (!forbidden.length) return wt.pushBranch(root, branch);
  const marked = wt.pushBranch(root, branch, { from: item.base_sha }).ok;
  return { ok: false, why: `it changes files a fix must never touch (${forbidden.slice(0, 3).join(', ')}), so none of its work was pushed${marked ? `; the empty branch ${branch} marks the fix as tried: delete that branch to let a night build it again` : ''}` };
}

/** The reason in the latest "The autonomous run stopped…" note of an item (see abandonItem), or ''. */
const lastStopNote = (body) => [...body.matchAll(/The autonomous run stopped on \S+?(?:: (.*?))?\. It is back to approved and manual\./gs)].at(-1)?.[1] ?? '';

export function afterRun({ root, id, now = new Date() }) {
  const first = readItem(root, id);
  const branch = wt.branchFor(first.id);
  if (first.status === 'in-progress') abandonFix({ root, id: first.id, reason: 'the night run ended before the fix was finished', now });
  const item = readItem(root, id);
  const result = { id: item.id };
  if (item.status === 'in-pr') Object.assign(result, { outcome: 'pull-request', pr: item.pr });
  else if (first.status === 'in-progress') Object.assign(result, { outcome: 'abandoned', reason: 'the night run ended before the fix was finished' });
  else if (item.type === 'feature' && item.reclassified_reason) Object.assign(result, { outcome: 'handed-back', reason: plain(item.reclassified_reason, 300) });
  else if (item.status === 'approved' && wt.branchExists(root, branch)) Object.assign(result, { outcome: 'abandoned', reason: plain(lastStopNote(item.body), 300) }); // the worker gave it up by itself
  else result.outcome = item.status === 'approved' ? 'not-started' : item.status;
  const noPullRequest = result.outcome === 'pull-request' && !item.pr; // the branch was pushed first, but say so again if that failed
  if ((['abandoned', 'handed-back'].includes(result.outcome) || noPullRequest) && wt.branchExists(root, branch)) {
    const pushed = pushLeftovers(root, item, branch);
    result.pushed = pushed.ok ? branch : null;
    if (!pushed.ok) result.push_failed = pushed.why;
  }
  return result;
}

// ---- the summary ----------------------------------------------------------------------------------------

/** Markdown for the job's summary page: what the night planned and what came of it. */
export function nightSummary(root) {
  const log = readLog(root);
  const L = ['## Sting night run', ''];
  if (!log.plan) return `${L.join('\n')}No plan was made.\n`;
  if (!log.plan.enabled) return `${L.join('\n')}${log.plan.triage_note}.\n`;
  L.push('**Proposals**', '');
  const p = log.proposals;
  if (p?.outcome === 'opened') L.push(`- Opened ${p.url} with ${p.ids.length} proposal${p.ids.length === 1 ? '' : 's'}: merge it to approve them, close it to approve nothing.`);
  else if (p?.outcome === 'branch-only') L.push(`- The proposals are on branch ${p.branch}, but no pull request was opened: ${p.why}`);
  else if (p?.outcome === 'none') L.push('- Triage proposed nothing new.');
  else L.push(`- Not run${log.plan.triage_note ? `: ${log.plan.triage_note}` : ''}.`);
  L.push('', `**Fixes** (at most ${log.plan.max_prs} pull requests a night)`, '');
  const results = Object.values(log.fixes ?? {});
  if (!results.length && !log.plan.skipped.length) L.push('- No approved autonomous fix was waiting.');
  for (const r of results) {
    const detail = r.outcome === 'pull-request' ? (r.pr ?? 'branch only') : r.outcome === 'handed-back' ? `handed back as a feature: ${r.reason}` : r.outcome === 'abandoned' && r.reason ? `abandoned: ${r.reason}` : r.outcome;
    L.push(`- \`${r.id}\`: ${detail}${r.pushed ? ` (its work is on branch ${r.pushed})` : ''}${r.push_failed ? ` (could not push its branch: ${r.push_failed})` : ''}`);
  }
  for (const s of log.plan.skipped) L.push(`- \`${s.id}\`: left alone, ${s.why}`);
  return `${L.join('\n')}\n`;
}
