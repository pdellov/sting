import { McpClient, describeError } from './mcp-client.mjs';
import { countPosthogSessions, frictionQuery, hogqlTimestamp, runHogQL } from './posthog.mjs';
import { sessionsOf } from './measure.mjs';
import { validateWireRecord } from './signals.mjs';
import { MODULES, READS, SHARED_TOOLS, credential, itemsOf } from './sources.mjs';

// `signals.mjs check`: does the app's side of the contract (docs/signal-contract.md) work? Every check
// is read-only and objective, so "the module is installed" means something other than "Claude said so".

/** Arguments a tool has to declare for Sting to be able to call it. */
const EXPECTED_ARGS = {
  feedback_get: ['id'],
  feedback_set_status: ['id', 'status'],
  reply_draft: ['feedback_id', 'text'],
  report_missing_capability: ['intent'],
};

const SAMPLE = 25;
const DAY = 86_400_000;

export async function checkConformance({ config, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 10_000, now = new Date() }) {
  const checks = [];
  const add = (module, level, message) => checks.push({ module, level, message });
  const appModules = Object.keys(MODULES).filter((name) => MODULES[name].enabled(config));
  const usePosthog = config.signals.replay === 'posthog';
  const info = { endpoint: null, protocol: null };

  if (!appModules.length && !usePosthog) {
    add('config', 'fail', 'no signal source is switched on in .sting/config.yml (signals.feedback / signals.mcp_intents / signals.replay)');
    return { ok: false, checks, ...info };
  }

  if (appModules.length) await checkApp({ config, env, fetchImpl, timeoutMs, now, appModules, add, info });
  if (usePosthog) await checkPosthog({ config, env, fetchImpl, timeoutMs, now, add });
  return { ok: !checks.some((c) => c.level === 'fail'), checks, ...info };
}

async function checkApp({ config, env, fetchImpl, timeoutMs, now, appModules, add, info }) {
  const { url, token_env: tokenEnv, protocol } = config.signals.source;
  if (!url) return add('connection', 'fail', 'no endpoint: set signals.source.url (or app.url) in .sting/config.yml');
  const token = credential(tokenEnv, env);
  if (token.missing) return add('connection', 'fail', `environment variable ${tokenEnv} is not set (signals.source.token_env)`);

  let client;
  try {
    client = new McpClient({ url, token: token.value, protocol, timeoutMs, fetchImpl });
  } catch (e) {
    return add('connection', 'fail', describeError(e));
  }
  try {
    let tools;
    try {
      tools = await client.listTools();
    } catch (e) {
      return add('connection', 'fail', `${describeError(e)} (${client.endpoint})`);
    }
    info.endpoint = client.endpoint;
    info.protocol = client.mode;
    add('connection', 'ok', `connected to ${client.endpoint} with the ${client.mode} protocol; ${tools.length} tool${tools.length === 1 ? '' : 's'} listed`);

    const byName = new Map(tools.map((t) => [t.name, t]));
    const reserved = new Set([...Object.values(MODULES).flatMap((m) => [...m.required, ...m.recommended]), ...SHARED_TOOLS]);
    const since = new Date(now.getTime() - 30 * DAY).toISOString();

    for (const name of appModules) {
      const mod = MODULES[name];
      const missing = mod.required.filter((t) => !byName.has(t));
      if (missing.length) add(name, 'fail', `missing tool${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`);
      else add(name, 'ok', `tools present: ${mod.required.join(', ')}`);
      const lacking = mod.recommended.filter((t) => !byName.has(t));
      if (lacking.length) add(name, 'warn', `optional tool${lacking.length === 1 ? '' : 's'} not provided: ${lacking.join(', ')}`);

      for (const tool of [...mod.required, ...mod.recommended]) {
        const declared = byName.get(tool)?.inputSchema?.properties;
        const want = EXPECTED_ARGS[tool];
        if (!declared || !want) continue;
        const absent = want.filter((a) => !(a in declared));
        if (absent.length) add(name, 'warn', `${tool} does not declare the argument${absent.length === 1 ? '' : 's'} ${absent.map((a) => `"${a}"`).join(', ')} that Sting passes`);
      }

      for (const read of READS.filter((r) => r.module === name && byName.has(r.tool))) {
        let value;
        try {
          value = await client.callTool(read.tool, read.args({ since }));
        } catch (e) {
          add(name, 'fail', `${read.tool} failed: ${describeError(e)}`);
          continue;
        }
        const items = itemsOf(value);
        if (!items) {
          add(name, 'fail', `${read.tool} returned neither a list nor {"items": [...]}`);
          continue;
        }
        const bad = [];
        for (const raw of items.slice(0, SAMPLE)) {
          const problems = validateWireRecord(raw);
          if (problems.length) bad.push(`record ${JSON.stringify(String(raw?.id ?? '?')).slice(0, 40)}: ${problems.join('; ')}`);
        }
        if (bad.length) {
          for (const line of bad.slice(0, 5)) add(name, 'fail', `${read.tool}: ${line}`);
          if (bad.length > 5) add(name, 'fail', `${read.tool}: …and ${bad.length - 5} more records with problems`);
        } else if (!items.length) add(name, 'ok', `${read.tool} works and returned no records yet (nothing to validate)`);
        else add(name, 'ok', `${read.tool} returned ${items.length} record${items.length === 1 ? '' : 's'}${items.length > SAMPLE ? ` (first ${SAMPLE} checked)` : ''}, all in the shared format`);
      }
    }

    await checkVerification({ client, byName, appModules, now, add });

    if (appModules.includes('mcp_intents')) {
      const others = tools.filter((t) => !reserved.has(t.name));
      const without = others.filter((t) => !(t.inputSchema?.properties && 'context' in t.inputSchema.properties));
      if (!others.length) add('mcp_intents', 'warn', 'the server has no tools besides the Sting ones, so there is nothing to capture intents from yet');
      else if (without.length) add('mcp_intents', 'warn', `${without.length} of ${others.length} other tools have no "context" argument (${without.slice(0, 3).map((t) => t.name).join(', ')}${without.length > 3 ? ', …' : ''}): intents are captured from it`);
      else add('mcp_intents', 'ok', `all ${others.length} other tools accept a "context" argument`);
    }
  } finally {
    await client.close();
  }
}

/**
 * What /sting:release-check needs to tell whether a fix worked: the app can say how many sessions it had in a
 * window, and its aggregate lists can be read for a past window. Missing pieces are warnings: without them
 * fixes are verified by the release test only, never by what users did.
 */
async function checkVerification({ client, byName, appModules, now, add }) {
  const lists = READS.filter((r) => r.aggregate && appModules.includes(r.module) && byName.has(r.tool));
  const lacking = lists.filter((r) => {
    const declared = byName.get(r.tool).inputSchema?.properties ?? {};
    return !('since' in declared && 'until' in declared);
  });
  if (lacking.length) add('verification', 'warn', `${lacking.map((r) => r.tool).join(', ')} ${lacking.length === 1 ? 'does' : 'do'} not declare "since" and "until": a fix cannot be judged by what users did without reading a past window`);

  if (!byName.has('sessions_count')) {
    add('verification', 'warn', 'optional tool not provided: sessions_count. Without it Sting cannot turn "how often" into a rate per session, so releases are verified by the release test only');
    return;
  }
  const declared = byName.get('sessions_count').inputSchema?.properties ?? {};
  const absent = ['since', 'until'].filter((a) => !(a in declared));
  if (absent.length) add('verification', 'warn', `sessions_count does not declare the argument${absent.length === 1 ? '' : 's'} ${absent.map((a) => `"${a}"`).join(', ')} that Sting passes`);
  try {
    const n = sessionsOf(await client.callTool('sessions_count', { since: new Date(now.getTime() - 7 * DAY).toISOString(), until: now.toISOString() }));
    if (n === null) add('verification', 'fail', 'sessions_count must return a number, or an object with "count"');
    else add('verification', 'ok', `sessions_count works (${n} session${n === 1 ? '' : 's'} in the last 7 days)`);
  } catch (e) {
    add('verification', 'fail', `sessions_count failed: ${describeError(e)}`);
  }
}

async function checkPosthog({ config, env, fetchImpl, timeoutMs, now, add }) {
  const { host, project_id: projectId, api_key_env: keyEnv } = config.signals.posthog;
  if (!projectId) return add('posthog', 'fail', 'set signals.posthog.project_id in .sting/config.yml');
  const key = credential(keyEnv, env);
  if (!keyEnv || key.missing) return add('posthog', 'fail', `environment variable ${keyEnv || '(none named)'} is not set (signals.posthog.api_key_env)`);
  const base = { host, projectId, apiKey: key.value, timeoutMs, fetchImpl };
  const since = new Date(now.getTime() - 30 * DAY).toISOString();
  try {
    await runHogQL({ ...base, query: frictionQuery(since, 1) });
    add('posthog', 'ok', `the friction query ran on project ${projectId}; the key has Query Read access`);
  } catch (e) {
    return add('posthog', 'fail', describeError(e));
  }
  try {
    const rows = await runHogQL({ ...base, name: 'sting_check', query: `SELECT DISTINCT event FROM events WHERE event LIKE '%dead%' AND timestamp >= toDateTime('${hogqlTimestamp(since)}') LIMIT 5` });
    const found = rows.map((r) => (Array.isArray(r) ? r[0] : r)).filter((v) => typeof v === 'string');
    if (found.includes('$dead_click')) add('posthog', 'ok', 'dead-click events ($dead_click) are being captured');
    else add('posthog', 'warn', `no "$dead_click" events in the last 30 days${found.length ? ` (found: ${found.map((f) => f.slice(0, 40)).join(', ')})` : ''}; dead clicks will be missing from the signals until they are captured`);
  } catch (e) {
    add('posthog', 'warn', `could not look for dead-click events: ${describeError(e)}`);
  }
  try {
    const n = await countPosthogSessions({ ...base, since, until: now.toISOString() });
    add('posthog', 'ok', `the session count query works (${n} session${n === 1 ? '' : 's'} with a page view in the last 30 days)`);
  } catch (e) {
    add('posthog', 'warn', `could not count sessions (${describeError(e)}); without it releases are verified by the release test only`);
  }
}

const MARK = { ok: '✔', warn: '⚠', fail: '✘' };

export function renderConformance(result) {
  const lines = ['# Sting signal check', ''];
  let last = null;
  for (const c of result.checks) {
    if (c.module !== last) {
      if (last !== null) lines.push('');
      lines.push(c.module);
      last = c.module;
    }
    lines.push(`  ${MARK[c.level]} ${c.message}`);
  }
  const fails = result.checks.filter((c) => c.level === 'fail').length;
  const warns = result.checks.filter((c) => c.level === 'warn').length;
  lines.push('', result.ok ? `Result: OK${warns ? ` (${warns} warning${warns === 1 ? '' : 's'})` : ''}` : `Result: ${fails} problem${fails === 1 ? '' : 's'} to fix${warns ? `, ${warns} warning${warns === 1 ? '' : 's'}` : ''}`);
  return `${lines.join('\n')}\n`;
}
