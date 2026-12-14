import { McpError, checkEndpoint } from './mcp-client.mjs';
import { normalizeSignal } from './signals.mjs';

// Navigation friction from PostHog, read over its HTTP query API (HogQL) with a personal API key that
// has the "Query Read" permission. The key lives in an environment variable named in the config.
//
// Event names: `$rageclick` and `$exception` are the standard ones. PostHog's own pages do not state
// the web name of the dead-click event; `$dead_click` is the name its SDKs use, and it is the one thing
// here to confirm against a live project.

const FRICTION_EVENTS = {
  $rageclick: { source: 'behavior', kind: 'rageclick', label: 'rage clicks' },
  $dead_click: { source: 'behavior', kind: 'deadclick', label: 'dead clicks' },
  $exception: { source: 'error', kind: 'js-error', label: 'JavaScript exceptions' },
};

/** `2026-12-13T10:20:30.123Z` -> `2026-12-13 10:20:30` (UTC), the only shape ever put into the query. */
export function hogqlTimestamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new McpError('invalid date for the PostHog query', { kind: 'config' });
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** `AND timestamp < …` for a window that ends before now; empty for one that runs up to now. */
const untilClause = (untilIso) => (untilIso ? ` AND timestamp < toDateTime('${hogqlTimestamp(untilIso)}')` : '');

/** The most (event, page) rows the friction query asks for, whatever the caller wants. */
export const MAX_FRICTION_ROWS = 500;
const rowLimit = (limit) => Math.max(1, Math.min(MAX_FRICTION_ROWS, Math.trunc(limit) || 100));

export function frictionQuery(sinceIso, limit = 100, untilIso = null) {
  const events = Object.keys(FRICTION_EVENTS).map((e) => `'${e}'`).join(', ');
  const n = rowLimit(limit);
  return (
    'SELECT event, properties.$pathname AS path, count() AS n, count(DISTINCT distinct_id) AS users, ' +
    'min(timestamp) AS first_seen, max(timestamp) AS last_seen ' +
    `FROM events WHERE event IN (${events}) AND timestamp >= toDateTime('${hogqlTimestamp(sinceIso)}')${untilClause(untilIso)} ` +
    `GROUP BY event, path ORDER BY n DESC LIMIT ${n}`
  );
}

/**
 * How many sessions the product had in a window: the denominator that turns "12 rage clicks" into a rate
 * that can be compared before and after a release. A session is one with at least one page view.
 */
export function sessionsQuery(sinceIso, untilIso) {
  return (
    'SELECT count(DISTINCT properties.$session_id) AS sessions FROM events ' +
    `WHERE event = '$pageview' AND timestamp >= toDateTime('${hogqlTimestamp(sinceIso)}')${untilClause(untilIso)}`
  );
}

export async function runHogQL({ host, projectId, apiKey, query, name = 'sting_friction', timeoutMs = 4000, fetchImpl = globalThis.fetch }) {
  const base = checkEndpoint(host, true);
  const url = new URL(`/api/projects/${encodeURIComponent(projectId)}/query/`, base);
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query }, name }),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new McpError(`timed out talking to ${base.origin}`, { kind: 'timeout' });
    throw new McpError(`cannot reach ${base.origin}${e?.cause?.code ? ` (${e.cause.code})` : ''}`, { kind: 'network' });
  }
  if (res.status === 401 || res.status === 403) throw new McpError(`PostHog rejected the API key (HTTP ${res.status}); it needs the "Query Read" permission`, { kind: 'auth', status: res.status });
  if (res.status === 429) throw new McpError('PostHog rate limit reached (HTTP 429); try again later', { kind: 'http', status: 429 });
  if (!res.ok) throw new McpError(`PostHog answered HTTP ${res.status}`, { kind: 'http', status: res.status });
  let json;
  try {
    json = await res.json();
  } catch {
    throw new McpError('PostHog did not answer with JSON', { kind: 'protocol' });
  }
  if (!Array.isArray(json?.results)) throw new McpError('PostHog answered without "results"', { kind: 'protocol' });
  return json.results;
}

/**
 * Friction aggregated by (event, page) over a rolling window, as shared-format records. `columns` is
 * not documented for HogQL responses, so rows are read by position, in the order the query selects.
 */
export async function fetchPosthogFriction({ host, projectId, apiKey, days = 14, since: from = null, until = null, now = new Date(), timeoutMs, fetchImpl, limit = 100 }) {
  const since = from ?? new Date(now.getTime() - days * 86_400_000).toISOString();
  const n = rowLimit(limit);
  const rows = await runHogQL({ host, projectId, apiKey, query: frictionQuery(since, n, until), timeoutMs, fetchImpl });
  const span = from ? `between ${since.slice(0, 10)} and ${(until ?? now.toISOString()).slice(0, 10)}` : `in the last ${days} days`;
  const records = [];
  let unreadable = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 6) {
      unreadable += 1;
      continue;
    }
    const [event, path, n, users, firstSeen, lastSeen] = row;
    const info = FRICTION_EVENTS[event];
    if (!info) continue;
    const area = typeof path === 'string' && path ? path : '(unknown page)';
    const count = Number(n);
    const rec = normalizeSignal(
      {
        id: `${info.kind}:${area}`,
        source: info.source,
        area,
        kind: info.kind,
        text: `${count} ${info.label} on ${area} ${span}`,
        count: Number.isFinite(count) && count >= 1 ? Math.trunc(count) : 1,
        users: Number.isFinite(Number(users)) ? Math.max(0, Math.trunc(Number(users))) : 0,
        first_seen: firstSeen,
        last_seen: lastSeen,
      },
      { namespace: 'posthog', now },
    );
    if (rec) records.push(rec);
  }
  // Rows in a shape nobody documented must show up as a problem, not as "no friction".
  if (rows.length && unreadable === rows.length) {
    throw new McpError('PostHog returned rows Sting cannot read (expected one array per row, in the order the query selects); the response format may have changed', { kind: 'protocol' });
  }
  // A full answer may have been cut: whoever counts occurrences must know, or a page beyond the cut counts as zero.
  records.truncated = rows.length >= n;
  return records;
}

/** The number of sessions in a window, or a problem (`McpError`) when PostHog answers something unexpected. */
export async function countPosthogSessions({ host, projectId, apiKey, since, until, timeoutMs, fetchImpl }) {
  const rows = await runHogQL({ host, projectId, apiKey, name: 'sting_sessions', query: sessionsQuery(since, until), timeoutMs, fetchImpl });
  const cell = Array.isArray(rows?.[0]) ? rows[0][0] : rows?.[0];
  const n = Number(cell);
  if (!Number.isFinite(n) || n < 0) throw new McpError('PostHog returned no session count (expected one row with one number)', { kind: 'protocol' });
  return Math.trunc(n);
}
