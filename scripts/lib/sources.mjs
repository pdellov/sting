import { McpClient, McpError, describeError } from './mcp-client.mjs';
import { fetchPosthogFriction } from './posthog.mjs';
import { loadSignalCache, mergeIntoCache, normalizeSignal, saveSignalCache } from './signals.mjs';

// Where each module's signals come from. The tool names and arguments are the contract in
// docs/signal-contract.md; both the fetcher and the conformance check read this one table.

export const WINDOW_DAYS = 14;
const FIRST_FETCH_DAYS = 30;

export const MODULES = {
  feedback: {
    enabled: (c) => c.signals.feedback === 'module',
    required: ['feedback_list', 'feedback_get', 'feedback_set_status'],
    recommended: ['reply_draft', 'changelog_draft'],
  },
  mcp_intents: {
    enabled: (c) => c.signals.mcp_intents === 'module',
    required: ['intents_list', 'missing_capabilities_list', 'report_missing_capability'],
    recommended: [],
  },
  friction: {
    enabled: (c) => c.signals.replay === 'module',
    required: ['friction_list'],
    recommended: [],
  },
};

/** The list tools Sting reads. `aggregate` ones return rolling-window counts and replace what they returned before. */
export const READS = [
  { module: 'feedback', tool: 'feedback_list', namespace: 'feedback', defaults: { source: 'feedback' }, aggregate: false, args: ({ since }) => ({ since, status: ['new', 'triage'], limit: 200 }) },
  { module: 'mcp_intents', tool: 'missing_capabilities_list', namespace: 'missing', defaults: { source: 'mcp', kind: 'missing-capability' }, aggregate: true, args: () => ({ days: WINDOW_DAYS, limit: 200 }) },
  { module: 'mcp_intents', tool: 'intents_list', namespace: 'intent', defaults: { source: 'mcp', kind: 'intent' }, aggregate: true, args: () => ({ days: WINDOW_DAYS, limit: 200 }) },
  { module: 'friction', tool: 'friction_list', namespace: 'friction', defaults: { source: 'behavior' }, aggregate: true, args: () => ({ days: WINDOW_DAYS, limit: 200 }) },
];

export const SOURCE_NAMES = ['feedback', 'mcp_intents', 'friction', 'posthog'];

/** Tools that belong to the contract without belonging to one module (see docs/signal-contract.md §7). */
export const SHARED_TOOLS = ['sessions_count'];

/** The list of records inside a tool result, whichever of the usual wrappers the app used. */
export function itemsOf(value) {
  if (Array.isArray(value)) return value;
  for (const key of ['items', 'results', 'signals', 'records']) if (Array.isArray(value?.[key])) return value[key];
  return null;
}

export function enabledSources(config, only = null) {
  const out = [];
  for (const name of ['feedback', 'mcp_intents', 'friction']) if (MODULES[name].enabled(config) && (!only || only.includes(name))) out.push(name);
  if (config.signals.replay === 'posthog' && (!only || only.includes('posthog'))) out.push('posthog');
  return out;
}

/**
 * A copy of the config with the named sources switched on, so that `signals.mjs check --enable` can prove
 * a module works before it is switched on for real. `friction` is the app's own tracker and `posthog`
 * is PostHog: both are values of `signals.replay`, so only one of them can be asked for.
 */
export function withSourcesOn(config, names) {
  const copy = structuredClone(config);
  for (const name of names) {
    if (name === 'feedback') copy.signals.feedback = 'module';
    else if (name === 'mcp_intents') copy.signals.mcp_intents = 'module';
    else if (name === 'friction') copy.signals.replay = 'module';
    else if (name === 'posthog') copy.signals.replay = 'posthog';
  }
  return copy;
}

/** Credential from the environment variable the config names. Never read from anywhere else, never logged. */
export function credential(envName, env = process.env) {
  if (!envName) return { value: '', missing: false };
  const value = env[envName];
  return value ? { value, missing: false } : { value: '', missing: true };
}

/**
 * Fetch from every enabled source, in parallel, within one overall time budget. Never throws: a source
 * that fails is reported in `errors` and the others still count.
 * Result: { records: [{...record, origin, aggregate}], origins: {origin: {ok, count, aggregate}}, errors: {origin: message} }
 */
export async function fetchSignals({ config, cache = null, only = null, timeoutMs = config.signals.source.timeout * 1000, env = process.env, fetchImpl = globalThis.fetch, now = new Date() }) {
  const result = { records: [], origins: {}, errors: {}, skipped: [] };
  const sources = enabledSources(config, only);
  if (!sources.length) return result;

  const jobs = [];
  const mcpReads = READS.filter((r) => sources.includes(r.module));
  if (mcpReads.length) jobs.push(fetchFromApp({ config, cache, reads: mcpReads, timeoutMs, env, fetchImpl, now, result }));
  if (sources.includes('posthog')) jobs.push(fetchFromPosthog({ config, timeoutMs, env, fetchImpl, now, result }));
  await Promise.all(jobs);
  return result;
}

async function fetchFromApp({ config, cache, reads, timeoutMs, env, fetchImpl, now, result }) {
  const { url, token_env: tokenEnv, protocol } = config.signals.source;
  const fail = (read, message) => {
    result.errors[read.tool] = message;
  };
  if (!url) {
    for (const r of reads) fail(r, 'no endpoint: set signals.source.url (or app.url) in .sting/config.yml');
    return;
  }
  const token = credential(tokenEnv, env);
  if (token.missing) {
    for (const r of reads) fail(r, `environment variable ${tokenEnv} is not set (signals.source.token_env)`);
    return;
  }
  let client;
  try {
    client = new McpClient({ url, token: token.value, protocol, timeoutMs, fetchImpl });
  } catch (e) {
    for (const r of reads) fail(r, describeError(e));
    return;
  }
  const lastFeedback = cache?.fetched?.feedback_list;
  const since = lastFeedback
    ? new Date(new Date(lastFeedback).getTime() - 3_600_000).toISOString()
    : new Date(now.getTime() - FIRST_FETCH_DAYS * 86_400_000).toISOString();
  try {
    for (const read of reads) {
      try {
        const value = await client.callTool(read.tool, read.args({ since }));
        const items = itemsOf(value);
        if (!items) {
          fail(read, `${read.tool} returned neither a list nor {"items": [...]}`);
          continue;
        }
        const records = items.map((raw) => normalizeSignal(raw, { namespace: read.namespace, defaults: read.defaults, now })).filter(Boolean);
        result.records.push(...records.map((r) => ({ ...r, origin: read.tool, aggregate: read.aggregate })));
        result.origins[read.tool] = { ok: true, count: records.length, aggregate: read.aggregate, dropped: items.length - records.length };
      } catch (e) {
        fail(read, describeError(e));
        // An unreachable or unauthorised server fails every remaining read the same way: stop early.
        if (e instanceof McpError && ['network', 'timeout', 'auth', 'config'].includes(e.kind)) {
          for (const rest of reads.slice(reads.indexOf(read) + 1)) fail(rest, describeError(e));
          break;
        }
      }
    }
  } finally {
    await client.close();
  }
}

async function fetchFromPosthog({ config, timeoutMs, env, fetchImpl, now, result }) {
  const origin = 'posthog';
  const { host, project_id: projectId, api_key_env: keyEnv } = config.signals.posthog;
  if (!projectId) {
    result.errors[origin] = 'set signals.posthog.project_id in .sting/config.yml';
    return;
  }
  const key = credential(keyEnv, env);
  if (!keyEnv || key.missing) {
    result.errors[origin] = `environment variable ${keyEnv || '(none named)'} is not set (signals.posthog.api_key_env)`;
    return;
  }
  try {
    const records = await fetchPosthogFriction({ host, projectId, apiKey: key.value, days: WINDOW_DAYS, now, timeoutMs, fetchImpl });
    result.records.push(...records.map((r) => ({ ...r, origin, aggregate: true })));
    result.origins[origin] = { ok: true, count: records.length, aggregate: true, dropped: 0 };
  } catch (e) {
    result.errors[origin] = describeError(e);
  }
}

/** Fetch, merge into `.sting/cache/signals/`, save. Returns the cache and what happened. */
export async function refreshSignals({ root, config, only = null, timeoutMs, env, fetchImpl, now = new Date() }) {
  const cache = loadSignalCache(root);
  const result = await fetchSignals({ config, cache, only, timeoutMs, env, fetchImpl, now });
  const at = now.toISOString();
  for (const [origin, info] of Object.entries(result.origins)) {
    const records = result.records.filter((r) => r.origin === origin).map(({ origin: _o, aggregate: _a, ...rest }) => rest);
    mergeIntoCache(cache, records, { origin, aggregate: info.aggregate, fetchedAt: at });
  }
  for (const [origin, message] of Object.entries(result.errors)) cache.errors[origin] = { message, at };
  if (Object.keys(result.origins).length || Object.keys(result.errors).length) saveSignalCache(root, cache, now);
  return { cache, result };
}
