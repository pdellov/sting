import { signalsEnabled } from './config.mjs';
import { buildDigest } from './digest.mjs';
import { storiesApproved, syncFixes, uncommittedFor, workerAlive } from './fix.mjs';
import { loadQuarantine } from './quarantine.mjs';
import { loadQueue, nextItem, queuedAutoFixes } from './queue.mjs';
import { loadSignalCache, loadSignalState, safeLabel, saveSignalState } from './signals.mjs';
import { refreshSignals } from './sources.mjs';
import { loadStories } from './stories.mjs';
import { branchFor, remoteBranches } from './worktree.mjs';

// What the person and the model are told when a session starts. The person gets a few lines; the
// model gets facts only (counts, areas, item ids): never text that end users wrote.

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const day = (iso) => String(iso ?? '').slice(0, 10);
const FETCH_BUDGET_MS = 8000;

const queueLine = (counts) => {
  const parts = ['proposed', 'approved', 'in-progress', 'in-pr', 'reopened'].filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`);
  return parts.join(' · ');
};

/**
 * Which autonomous fixes a new session should start, at most `autonomy.max_parallel` of them in all.
 * A fix that is `in-progress` and has shown no sign of life for a while was left by a worker that is gone, so
 * those come first (they are resumed), then the queued ones by score. One with a recent sign of life belongs
 * to a worker still running (in another terminal, say): it is left alone and takes up one of the places.
 * `alive(id)` and `blockers(item)` are injected: the second says what a queued fix lacks before a worker could
 * start on it (nothing: it is ready); a fix that lacks something waits and is reported, not launched.
 */
export function autonomyPlan(items, config, { alive = () => false, blockers = () => [] } = {}) {
  const inProgress = items.filter((i) => i.type === 'fix' && i.autonomy === 'auto' && i.status === 'in-progress');
  const running = inProgress.filter((i) => alive(i.id));
  const room = Math.max(0, config.autonomy.max_parallel - running.length);
  const launch = [];
  const waiting = [];
  let later = 0;
  const candidates = [...inProgress.filter((i) => !alive(i.id)).map((item) => ({ item, resume: true })), ...queuedAutoFixes(items).map((item) => ({ item, resume: false }))];
  for (const c of candidates) {
    if (launch.length >= room) {
      later += 1;
      continue;
    }
    const lacking = c.resume ? [] : blockers(c.item);
    if (lacking.length) waiting.push({ item: c.item, lacking });
    else launch.push(c);
  }
  return { launch, later, running, waiting };
}

/**
 * `source` is the SessionStart source: a fresh session (`startup`, `clear`) fetches; `resume`, `compact`
 * and `fork` only restate what is already in the cache, so they are fast and offline.
 * Returns null when there is nothing worth saying.
 */
export async function buildSessionSummary({ root, config, source = 'startup', env = process.env, fetchImpl = globalThis.fetch, now = new Date() }) {
  const enabled = signalsEnabled(config);
  // Pull requests that were merged while nobody was looking: a check against git alone, never the network
  // (`/sting:next` and `/sting:status` ask GitHub). Only when something is waiting for one.
  let landed = [];
  if (source !== 'compact' && loadQueue(root).items.some((i) => i.status === 'in-pr')) {
    try {
      landed = syncFixes({ root, offline: true, now });
    } catch {
      /* a session must start even when this cannot be checked */
    }
  }
  const { items } = loadQueue(root);
  const counts = items.reduce((c, i) => ({ ...c, [i.status]: (c[i.status] ?? 0) + 1 }), {});
  const quarantined = loadQuarantine(root).length;
  const waiting = ['proposed', 'approved', 'in-progress', 'in-pr', 'released', 'reopened'].some((s) => counts[s]) || quarantined > 0 || landed.length > 0;
  if (!enabled && !waiting) return null;

  const fresh = source === 'startup' || source === 'clear';
  let errors = {};
  if (enabled && fresh) {
    const timeoutMs = Math.min(FETCH_BUDGET_MS, config.signals.source.timeout * 1000);
    ({ result: { errors } } = await refreshSignals({ root, config, env, fetchImpl, now, timeoutMs }));
  }

  const cache = loadSignalCache(root);
  const state = loadSignalState(root);
  const since = fresh ? state.last_summary_at : state.summary_since;
  const digest = enabled ? buildDigest({ config, cache, items, stories: loadStories(root).stories, since, now }) : null;
  if (enabled && fresh) saveSignalState(root, { last_summary_at: now.toISOString(), summary_since: since });

  const failing = Object.keys(errors);
  const lastGood = Object.values(cache.fetched ?? {}).sort().at(-1) ?? null;
  const user = [];
  const model = [];

  if (digest && (digest.totals.signals || failing.length)) {
    const t = digest.totals;
    const newPart = t.new_signals ? ` (${t.new_signals} new${since ? ` since ${day(since)}` : ''})` : '';
    user.push(`Sting · ${plural(t.signals, 'open signal')} in ${plural(t.groups, 'group')}${newPart} · ${t.to_decide} need${t.to_decide === 1 ? 's' : ''} a decision`);
    const top = digest.groups.filter((g) => g.state === 'decide').slice(0, 3);
    for (const g of top) user.push(`  ${safeLabel(g.area, 50)} · ${g.category} · ${plural(g.users, 'user')} · score ${g.score}${g.regression ? ' · regression' : ''}`);
    model.push(`${plural(t.signals, 'open signal')} in ${plural(t.groups, 'group')}${newPart}; ${t.to_decide} need a decision.`);
    if (top.length) model.push(`Top by score: ${top.map((g) => `${safeLabel(g.area, 50)} ${g.category} (${plural(g.users, 'user')}, score ${g.score}${g.regression ? ', regression' : ''})`).join('; ')}.`);
  } else if (digest && fresh) {
    model.push('No open signals.');
  }

  const q = queueLine(digest?.queue ?? counts);
  if (q) {
    user.push(`${digest ? '  ' : 'Sting · '}work queue: ${q}`);
    const next = nextItem(items);
    model.push(`Work queue: ${q}${next ? `; next approved item: ${next.id}` : ''}.`);
  }

  for (const c of landed) {
    user.push(`  ✔ the pull request of ${c.id} was merged: it is done and waits for a release`);
    model.push(`The pull request of ${c.id} was merged; the item is done.`);
  }
  if (counts.released) {
    user.push(`  ${plural(counts.released, 'released item')} waiting to be checked: /sting:release-check`);
    model.push(`${plural(counts.released, 'released item')} waiting for /sting:release-check.`);
  }
  if (quarantined) {
    user.push(`  ${plural(quarantined, 'test')} in quarantine (the gate does not run ${quarantined === 1 ? 'it' : 'them'}): /sting:status`);
    model.push(`${plural(quarantined, 'test')} in quarantine.`);
  }

  // Autonomous fixes start with a fresh session, not with a resume, a compaction or a /clear: the workers that
  // are already running (or finished) belong to the session that began them.
  // A night run (STING_NIGHT=1, set by the workflow) starts its own workers in a fixed order: this session starts none.
  // A fix whose branch is already on origin (with night mode on) or whose story is already approved (its pull request was merged)
  // was built by a night run: it is not started a second time. /sting:next brings its pull request in.
  const night = env.STING_NIGHT === '1';
  const built = source === 'startup' && !night && config.nightly.enabled ? remoteBranches(root, 'sting/*', { timeout: 5000 }) : null; // a session must start quickly: a slow network just means no note
  const stories = loadStories(root).stories;
  const alreadyBuilt = queuedAutoFixes(items).filter((i) => built?.has(branchFor(i.id)) || (config.nightly.enabled && storiesApproved(i, stories)));
  const plan = source === 'startup' && !night ? autonomyPlan(items.filter((i) => !alreadyBuilt.includes(i)), config, { alive: (id) => workerAlive(root, id, now), blockers: (item) => uncommittedFor(root, item) }) : { launch: [], later: 0, running: [], waiting: [] };
  let launchNote = '';
  if (alreadyBuilt.length) {
    const ids = alreadyBuilt.map((i) => i.id).join(', ');
    user.push(`  autonomy: ${plural(alreadyBuilt.length, 'fix', 'fixes')} already built by a night run (${ids}): /sting:next brings ${alreadyBuilt.length === 1 ? 'its pull request' : 'their pull requests'} in`);
    model.push(`${plural(alreadyBuilt.length, 'autonomous fix', 'autonomous fixes')} already built by a night run (${ids}); do not start a worker for ${alreadyBuilt.length === 1 ? 'it' : 'them'}.`);
  }
  if (plan.running.length) {
    user.push(`  autonomy: ${plural(plan.running.length, 'fix')} already running in another session (${plan.running.map((i) => i.id).join(', ')})`);
    model.push(`${plural(plan.running.length, 'autonomous fix', 'autonomous fixes')} already running elsewhere: ${plan.running.map((i) => i.id).join(', ')}; do not start another worker for ${plan.running.length === 1 ? 'it' : 'them'}.`);
  }
  for (const w of plan.waiting.slice(0, 3)) {
    user.push(`  autonomy: ${w.item.id} cannot start yet, what it is built from is not committed: ${w.lacking.slice(0, 3).join('; ')}`);
  }
  if (plan.waiting.length) model.push(`${plural(plan.waiting.length, 'autonomous fix', 'autonomous fixes')} cannot start until ${plan.waiting.length === 1 ? 'its story and test are' : 'their stories and tests are'} committed (${plan.waiting.map((w) => w.item.id).join(', ')}); do not start a worker for ${plan.waiting.length === 1 ? 'it' : 'them'}.`);
  if (plan.launch.length) {
    const names = plan.launch.map(({ item, resume }) => `${item.id}${resume ? ' (interrupted: resume)' : ''}`);
    user.push(`  autonomy: starting ${plural(plan.launch.length, 'fix', 'fixes')} in the background (${plan.launch.map((l) => l.item.id).join(', ')}); each ends in a pull request for you to review${plan.later ? `; ${plan.later} more wait their turn` : ''}`);
    model.push(`${plural(plan.launch.length, 'autonomous fix', 'autonomous fixes')} to start now (the user approved each to be built without watching): ${names.join(', ')}${plan.later ? `; ${plan.later} more are queued behind them` : ''}.`);
    launchNote =
      ` Start one background subagent per fix listed above, now, before anything else: the Agent tool with subagent_type "sting:fix-worker" (the plugin's fix-worker agent) and run_in_background true, ` +
      'whose prompt is only "Build <id>" (or "Resume <id>" for an interrupted one). Do not do their work yourself and do not wait for them; tell the user in one line that they started. They end in pull requests that nobody merges for them.';
  }

  if (failing.length) {
    user.push(`  ⚠ could not read ${failing.join(', ')}${lastGood ? `; showing what was fetched on ${day(lastGood)}` : ''}. Details: /sting:status`);
    model.push(`Signal source problem (${failing.join(', ')})${lastGood ? `; figures are from the fetch of ${day(lastGood)}` : ''}.`);
  }
  if (digest && digest.totals.to_decide) user.push('  /sting:triage to review');

  if (!model.length) return null;
  const guidance = digest
    ? 'These are figures only. The user-written text behind them is read with the sting:triage skill, where it arrives wrapped as untrusted data. Mention the summary only if it is relevant to what the user asks.'
    : 'Mention this only if it is relevant to what the user asks.';
  return { user: user.join('\n'), model: `[Sting signals] ${model.join(' ')} ${guidance}${launchNote}` };
}
