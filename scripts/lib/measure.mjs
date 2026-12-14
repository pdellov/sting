import { McpClient, McpError, describeError } from './mcp-client.mjs';
import { countPosthogSessions, MAX_FRICTION_ROWS, fetchPosthogFriction } from './posthog.mjs';
import { groupKeyOf, normalizeSignal } from './signals.mjs';
import { READS, SHARED_TOOLS, credential, enabledSources, itemsOf } from './sources.mjs';

// Did a fix work? The same measure, taken before and after a release: how often the problem's signal group
// occurred, per 100 sessions. Counting per session keeps a busy week from looking like a regression and a
// quiet one from looking like a cure.
//
// Reads are made for a window of time (`since` inclusive, `until` exclusive), never from the cache: the
// cache holds what is open now, and a window needs what happened then. Nothing here writes to the app.

export const LIMIT = 200;
const FEEDBACK_STATUSES = ['new', 'triage', 'planned', 'resolved']; // a report counts as an occurrence whatever became of it, unless it was discarded

/** Which read a signal id comes from (the id's namespace, see `normalizeSignal`). */
const NAMESPACE_ORIGIN = { feedback: 'feedback_list', missing: 'missing_capabilities_list', intent: 'intents_list', friction: 'friction_list', posthog: 'posthog' };

/** The reads an item's measure depends on; null when it has no signal records to count (a gate failure, a flaky test). */
export function originsOf(item) {
  const origins = new Set();
  for (const id of item.signals ?? []) {
    const origin = NAMESPACE_ORIGIN[String(id).split(':')[0]];
    if (!origin) return null;
    origins.add(origin);
  }
  return origins.size ? [...origins] : null;
}

/** The count out of what a `sessions_count` tool returned: a bare number, or an object with `count`/`sessions`/`total`. */
export function sessionsOf(value) {
  const raw = typeof value === 'number' || typeof value === 'string' ? value : value && typeof value === 'object' ? (value.count ?? value.sessions ?? value.total) : null;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

/**
 * Read every enabled source for the window [since, until).
 * Never throws: a read that cannot be made is in `problems` (keyed like `origins`), so the caller can say
 * exactly which measure is missing. `sessions` is the app's `sessions_count` when it has one, else PostHog's.
 * Result: { since, until, records: [{...signal, origin}], origins: {name: {ok, count}}, problems: {name: message}, sessions, sessions_source, sessions_problem }
 */
export async function readWindow({ config, since, until, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = config.signals.source.timeout * 1000, now = new Date() }) {
  const out = { since, until, records: [], origins: {}, problems: {}, sessions: null, sessions_source: null, sessions_problem: null };
  const sources = enabledSources(config);
  if (!sources.length) {
    out.sessions_problem = 'no signal source is switched on in .sting/config.yml';
    return out;
  }
  const reads = READS.filter((r) => sources.includes(r.module));
  const found = {};
  const jobs = [];
  if (reads.length) jobs.push(readFromApp({ config, reads, since, until, env, fetchImpl, timeoutMs, now, out, found }));
  if (sources.includes('posthog')) jobs.push(readFromPosthog({ config, since, until, env, fetchImpl, timeoutMs, now, out, found }));
  await Promise.all(jobs);

  if (found.app?.sessions != null) Object.assign(out, { sessions: found.app.sessions, sessions_source: 'app' });
  else if (found.posthog?.sessions != null) Object.assign(out, { sessions: found.posthog.sessions, sessions_source: 'posthog' });
  else out.sessions_problem = [found.app?.problem, found.posthog?.problem].filter(Boolean).join('; ') || 'no source can count sessions';
  return out;
}

async function readFromApp({ config, reads, since, until, env, fetchImpl, timeoutMs, now, out, found }) {
  const { url, token_env: tokenEnv, protocol } = config.signals.source;
  const failAll = (message) => {
    for (const r of reads) out.problems[r.tool] = message;
    found.app = { problem: message };
  };
  if (!url) return failAll('no endpoint: set signals.source.url (or app.url) in .sting/config.yml');
  const token = credential(tokenEnv, env);
  if (token.missing) return failAll(`environment variable ${tokenEnv} is not set (signals.source.token_env)`);
  let client;
  try {
    client = new McpClient({ url, token: token.value, protocol, timeoutMs, fetchImpl });
  } catch (e) {
    return failAll(describeError(e));
  }
  try {
    let tools;
    try {
      tools = await client.listTools();
    } catch (e) {
      return failAll(describeError(e));
    }
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const read of reads) {
      const tool = byName.get(read.tool);
      if (!tool) {
        out.problems[read.tool] = `the app does not provide ${read.tool}`;
        continue;
      }
      // An aggregate tool that ignores `since`/`until` would answer with its rolling window and make the
      // before and after identical: refuse to measure rather than measure that.
      const declared = tool.inputSchema?.properties ?? {};
      if (read.aggregate && !('since' in declared && 'until' in declared)) {
        out.problems[read.tool] = `${read.tool} does not declare "since" and "until", so it cannot be read for a past window (docs/signal-contract.md §7)`;
        continue;
      }
      const args = read.aggregate ? { since, until, limit: LIMIT } : { since, status: FEEDBACK_STATUSES, limit: LIMIT };
      try {
        const value = await client.callTool(read.tool, args);
        const items = itemsOf(value);
        if (!items) {
          out.problems[read.tool] = `${read.tool} returned neither a list nor {"items": [...]}`;
          continue;
        }
        if (items.length >= LIMIT) {
          out.problems[read.tool] = `${read.tool} returned ${LIMIT} records, the most it can: the window has more, so a count would be too low`;
          continue;
        }
        let records = items.map((raw) => normalizeSignal(raw, { namespace: read.namespace, defaults: read.defaults, now })).filter(Boolean);
        // `feedback_list` keeps what changed since `since`; only what was written inside the window counts.
        if (!read.aggregate) records = records.filter((r) => r.first_seen >= since && r.first_seen < until);
        out.records.push(...records.map((r) => ({ ...r, origin: read.tool })));
        out.origins[read.tool] = { ok: true, count: records.length };
      } catch (e) {
        out.problems[read.tool] = describeError(e);
        if (e instanceof McpError && ['network', 'timeout', 'auth', 'config'].includes(e.kind)) {
          for (const rest of reads.slice(reads.indexOf(read) + 1)) out.problems[rest.tool] = describeError(e);
          found.app = { problem: describeError(e) };
          return;
        }
      }
    }

    if (!byName.has('sessions_count')) {
      found.app = { problem: `the app does not provide ${SHARED_TOOLS[0]}` };
      return;
    }
    try {
      const n = sessionsOf(await client.callTool('sessions_count', { since, until }));
      found.app = n === null ? { problem: 'sessions_count returned no number' } : { sessions: n };
    } catch (e) {
      found.app = { problem: `sessions_count failed: ${describeError(e)}` };
    }
  } finally {
    await client.close();
  }
}

async function readFromPosthog({ config, since, until, env, fetchImpl, timeoutMs, now, out, found }) {
  const origin = 'posthog';
  const { host, project_id: projectId, api_key_env: keyEnv } = config.signals.posthog;
  if (!projectId) {
    out.problems[origin] = 'set signals.posthog.project_id in .sting/config.yml';
    return;
  }
  const key = credential(keyEnv, env);
  if (!keyEnv || key.missing) {
    out.problems[origin] = `environment variable ${keyEnv || '(none named)'} is not set (signals.posthog.api_key_env)`;
    return;
  }
  const base = { host, projectId, apiKey: key.value, since, until, timeoutMs, fetchImpl };
  try {
    const records = await fetchPosthogFriction({ ...base, now, limit: MAX_FRICTION_ROWS });
    if (records.truncated) {
      // Pages beyond the cut would count as zero, and "it went away" is the one thing a measure must not say by mistake.
      out.problems[origin] = `PostHog returned ${MAX_FRICTION_ROWS} friction rows, the most that is asked for: the window has more, so a count could be too low`;
    } else {
      out.records.push(...records.map((r) => ({ ...r, origin })));
      out.origins[origin] = { ok: true, count: records.length };
    }
  } catch (e) {
    out.problems[origin] = describeError(e);
  }
  try {
    found.posthog = { sessions: await countPosthogSessions(base) };
  } catch (e) {
    found.posthog = { problem: `PostHog session count failed: ${describeError(e)}` };
  }
}

/**
 * How often the item's problem occurred in a window that `readWindow` read: the `count` of its signal
 * groups, and the sessions to divide by. `{ ok: false, reason }` when any part of the measure is missing.
 */
export function occurrences(item, window) {
  const origins = originsOf(item);
  if (!origins) return { ok: false, reason: 'the item has no signal records to count' };
  if (!(item.group_keys ?? []).length) return { ok: false, reason: 'the item names no signal group' };
  const unread = origins.filter((o) => window.problems[o] || !window.origins[o]);
  if (unread.length) return { ok: false, reason: unread.map((o) => window.problems[o] ?? `${o} was not read`).join('; ') };
  if (window.sessions === null) return { ok: false, reason: window.sessions_problem ?? 'no session count for the window' };
  const keys = new Set(item.group_keys);
  const count = window.records.filter((r) => origins.includes(r.origin) && keys.has(groupKeyOf(r))).reduce((n, r) => n + r.count, 0);
  return { ok: true, count, sessions: window.sessions };
}

export const per100 = (count, sessions) => (sessions > 0 ? (count / sessions) * 100 : null);
const fmt = (n) => String(Number(n.toFixed(2)));

/**
 * The verdict for one item, from what was counted before the release (`baseline`) and since (`after`).
 *   wait         not enough sessions yet to say anything
 *   no-baseline  nothing was counted before (no sessions, or the problem did not occur): the field cannot judge it
 *   verified     the rate fell by at least `minImprovement`
 *   reopen       it did not
 */
export function judge({ baseline, after, minSessions, minImprovement }) {
  if (!(baseline?.sessions > 0)) return { verdict: 'no-baseline', reason: 'no sessions were counted before the release' };
  if (!(baseline.count > 0)) return { verdict: 'no-baseline', reason: 'the problem did not occur in the period measured before the release' };
  if (after.sessions < minSessions) return { verdict: 'wait', reason: `${after.sessions} of ${minSessions} sessions since the release` };
  const before = per100(baseline.count, baseline.sessions);
  const now = per100(after.count, after.sessions);
  const needed = before * (1 - minImprovement);
  const improved = now <= needed + 1e-9; // not a cure because of how a fraction rounds
  return {
    verdict: improved ? 'verified' : 'reopen',
    before_per_100: before,
    after_per_100: now,
    reason: `${fmt(before)} → ${fmt(now)} per 100 sessions (${after.count} in ${after.sessions} sessions; it had to fall to ${fmt(needed)} or less, a drop of ${Math.round(minImprovement * 100)}%)`,
  };
}
