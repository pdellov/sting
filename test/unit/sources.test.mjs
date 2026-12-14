import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { frictionQuery, hogqlTimestamp } from '../../scripts/lib/posthog.mjs';
import { cachedRecords, loadSignalCache } from '../../scripts/lib/signals.mjs';
import { enabledSources, fetchSignals, itemsOf, refreshSignals } from '../../scripts/lib/sources.mjs';
import { cleanup, tmpProject } from '../helpers.mjs';
import { defaultData, defaultTools, startMockApp, startMockPosthog } from '../mock-app.mjs';

const servers = [];
const track = (s) => (servers.push(s), s);
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
  cleanup();
});

const configFor = (app, extra = '', yaml = '') => {
  const dir = tmpProject({
    config: `app:\n  url: "${app?.origin ?? 'http://127.0.0.1:1'}"\nsignals:\n  feedback: module\n  mcp_intents: module\n  replay: module\n  source:\n    url: "${app?.url ?? ''}"\n${extra}${yaml}`,
  });
  return { dir, config: loadConfig(dir).config };
};

describe('which sources are on', () => {
  it('follows the config, and --only narrows it', () => {
    const { config } = configFor(null);
    assert.deepEqual(enabledSources(config), ['feedback', 'mcp_intents', 'friction']);
    assert.deepEqual(enabledSources(config, ['feedback']), ['feedback']);
    const ph = loadConfig(tmpProject({ config: 'signals:\n  replay: posthog\n' })).config;
    assert.deepEqual(enabledSources(ph), ['posthog']);
    assert.deepEqual(enabledSources(loadConfig(tmpProject()).config), []);
  });

  it('accepts the usual wrappers around a list', () => {
    assert.deepEqual(itemsOf([1]), [1]);
    assert.deepEqual(itemsOf({ items: [2] }), [2]);
    assert.deepEqual(itemsOf({ results: [3] }), [3]);
    assert.equal(itemsOf({ nope: 1 }), null);
    assert.equal(itemsOf('text'), null);
  });
});

describe('fetching from the app', () => {
  it('reads every module, namespaces ids, and marks aggregates', async () => {
    const app = track(await startMockApp());
    const { config } = configFor(app);
    const r = await fetchSignals({ config });
    assert.deepEqual(r.errors, {});
    assert.deepEqual(Object.keys(r.origins).sort(), ['feedback_list', 'friction_list', 'intents_list', 'missing_capabilities_list']);
    const ids = r.records.map((x) => x.id);
    assert.ok(ids.includes('feedback:fb_1') && ids.includes('missing:m1') && ids.includes('intent:i1') && ids.includes('friction:r1'));
    assert.equal(r.records.find((x) => x.id === 'feedback:fb_1').aggregate, false);
    assert.equal(r.records.find((x) => x.id === 'friction:r1').aggregate, true);
    const asked = app.log.find((l) => l.tool === 'feedback_list');
    assert.deepEqual(asked.args.status, ['new', 'triage']);
    assert.ok(asked.args.since && asked.args.limit);
    assert.equal(app.log.find((l) => l.tool === 'friction_list').args.days, 14);
  });

  it('with no token_env it sends no credentials; with one it needs the variable', async () => {
    const app = track(await startMockApp({ token: 'tok123' }));
    const open = configFor(app);
    const r1 = await fetchSignals({ config: open.config });
    assert.ok(Object.values(r1.errors).every((m) => /rejected the credentials/.test(m)));
    assert.equal(r1.records.length, 0);
    const afterOpen = app.log.length;
    assert.ok(afterOpen > 0 && app.log.every((l) => l.headers.authorization === undefined && l.authorized === false), 'no token configured: nothing is sent');

    const named = configFor(app, '    token_env: STING_TEST_TOKEN\n');
    const r2 = await fetchSignals({ config: named.config, env: {} });
    assert.ok(Object.values(r2.errors).every((m) => /STING_TEST_TOKEN is not set/.test(m)));
    assert.equal(app.log.length, afterOpen, 'a named but unset variable means no request at all, not an unauthenticated one');

    const r3 = await fetchSignals({ config: named.config, env: { STING_TEST_TOKEN: 'tok123' } });
    assert.deepEqual(r3.errors, {});
    assert.ok(r3.records.length >= 5);
    assert.ok(app.log.slice(afterOpen).every((l) => l.authorized));
    assert.ok(!JSON.stringify(r1).includes('tok123') && !JSON.stringify(r2).includes('tok123') && !JSON.stringify(r3).includes('tok123'), 'the token is never echoed');
  });

  it('a missing tool fails only its own read', async () => {
    const tools = defaultTools().filter((t) => t.name !== 'friction_list');
    const app = track(await startMockApp({ tools }));
    const r = await fetchSignals({ config: configFor(app).config });
    assert.match(r.errors.friction_list, /Unknown tool/);
    assert.ok(r.origins.feedback_list.ok && r.origins.intents_list.ok);
  });

  it('a server that is down fails fast, with every source reported', async () => {
    const app = await startMockApp();
    const { config } = configFor(app);
    await app.close();
    const started = Date.now();
    const r = await fetchSignals({ config, timeoutMs: 1500 });
    assert.ok(Date.now() - started < 2500);
    assert.deepEqual(Object.keys(r.errors).sort(), ['feedback_list', 'friction_list', 'intents_list', 'missing_capabilities_list']);
    assert.ok(Object.values(r.errors).every((m) => /cannot reach/.test(m)));
  });

  it('a slow server is cut off at the budget', async () => {
    const app = track(await startMockApp({ delayMs: 600 }));
    const started = Date.now();
    const r = await fetchSignals({ config: configFor(app).config, timeoutMs: 200 });
    assert.ok(Date.now() - started < 1500);
    assert.ok(Object.values(r.errors).every((m) => /timed out/.test(m)));
  });

  it('records that cannot be used are counted as dropped, not fatal', async () => {
    const data = defaultData();
    data.feedback.push({ nonsense: true }, { source: 'feedback', text: 'no id' });
    const app = track(await startMockApp({ data }));
    const r = await fetchSignals({ config: configFor(app).config });
    assert.equal(r.origins.feedback_list.dropped, 2);
  });

  it('a result that is not a list is reported', async () => {
    const app = track(await startMockApp({ handlers: { friction_list: () => 'oops' } }));
    const r = await fetchSignals({ config: configFor(app).config });
    assert.match(r.errors.friction_list, /neither a list/);
  });
});

describe('fetching from PostHog', () => {
  const phConfig = (ph, yaml = '') => loadConfig(tmpProject({ config: `signals:\n  replay: posthog\n  posthog:\n    host: "${ph.host}"\n    project_id: 42\n    api_key_env: STING_PH_KEY\n${yaml}` })).config;

  it('turns aggregated rows into friction records, reading columns by position', async () => {
    const ph = track(await startMockPosthog());
    const r = await fetchSignals({ config: phConfig(ph), env: { STING_PH_KEY: ph.key } });
    assert.deepEqual(r.errors, {});
    const byId = Object.fromEntries(r.records.map((x) => [x.id, x]));
    assert.equal(byId['posthog:rageclick:/recipes'].count, 12);
    assert.equal(byId['posthog:rageclick:/recipes'].users, 5);
    assert.equal(byId['posthog:rageclick:/recipes'].source, 'behavior');
    assert.equal(byId['posthog:deadclick:/recipes'].kind, 'deadclick');
    assert.equal(byId['posthog:js-error:/reports'].source, 'error');
    const sent = ph.log[0];
    assert.equal(sent.url, '/api/projects/42/query/');
    assert.equal(sent.auth, `Bearer ${ph.key}`);
    assert.equal(sent.body.query.kind, 'HogQLQuery');
    assert.match(sent.body.query.query, /\$rageclick.*\$dead_click.*\$exception/s);
    assert.match(sent.body.query.query, /timestamp >= toDateTime\('\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}'\)/);
  });

  it('explains a missing project id, a missing key and a rejected key', async () => {
    const ph = track(await startMockPosthog());
    const noProject = loadConfig(tmpProject({ config: `signals:\n  replay: posthog\n  posthog:\n    host: "${ph.host}"\n` })).config;
    assert.match((await fetchSignals({ config: noProject })).errors.posthog, /project_id/);
    assert.match((await fetchSignals({ config: phConfig(ph), env: {} })).errors.posthog, /STING_PH_KEY is not set/);
    assert.match((await fetchSignals({ config: phConfig(ph), env: { STING_PH_KEY: 'wrong' } })).errors.posthog, /rejected the API key.*Query Read/);
  });

  it('skips rows it does not understand', async () => {
    const ph = track(await startMockPosthog({ rows: [['$rageclick', '/a', 2, 1, '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'], ['$other', '/a', 1, 1, 'x', 'y'], 'junk', ['short']] }));
    const r = await fetchSignals({ config: phConfig(ph), env: { STING_PH_KEY: ph.key } });
    assert.deepEqual(r.records.map((x) => x.id), ['posthog:rageclick:/a']);
  });

  it('says so when every row is in a shape it cannot read, instead of showing no friction', async () => {
    const asObjects = [{ event: '$rageclick', path: '/a', n: 2 }, { event: '$exception', path: '/b', n: 1 }];
    const ph = track(await startMockPosthog({ rows: asObjects }));
    const r = await fetchSignals({ config: phConfig(ph), env: { STING_PH_KEY: ph.key } });
    assert.match(r.errors.posthog, /rows Sting cannot read/);
    const empty = track(await startMockPosthog({ rows: [] }));
    assert.deepEqual((await fetchSignals({ config: phConfig(empty), env: { STING_PH_KEY: empty.key } })).errors, {}, 'an empty result is simply no friction');
  });

  it('builds a query from a validated timestamp only', () => {
    assert.equal(hogqlTimestamp('2026-12-13T10:20:30.123Z'), '2026-12-13 10:20:30');
    assert.throws(() => hogqlTimestamp("x'); DROP TABLE events; --"), /invalid date/);
    assert.match(frictionQuery('2026-12-01T00:00:00Z', 9999), /LIMIT 500$/);
  });
});

describe('refreshSignals: fetch, merge, save', () => {
  it('stores records in the cache, replaces aggregates, keeps feedback, and notes errors', async () => {
    const app = track(await startMockApp());
    const { dir, config } = configFor(app);
    await refreshSignals({ root: dir, config });
    let cache = loadSignalCache(dir);
    assert.ok(cache.records['feedback:fb_1'] && cache.records['friction:r1']);
    assert.ok(cache.fetched.feedback_list && cache.fetched.friction_list);
    assert.equal(cachedRecords(cache).some((r) => r.id === 'feedback:fb_4'), false, 'resolved in the app: not part of the backlog');

    // the window moves on: friction r1 disappears from the app, a new one appears
    app.data.friction.splice(0, 1, { id: 'r2', source: 'behavior', area: '/reports', kind: 'deadclick', text: 'x', count: 2, users: 1, first_seen: new Date().toISOString(), last_seen: new Date().toISOString() });
    await refreshSignals({ root: dir, config });
    cache = loadSignalCache(dir);
    assert.ok(!cache.records['friction:r1'] && cache.records['friction:r2']);
    assert.ok(cache.records['feedback:fb_1'], 'feedback is per item and stays');

    // second fetch uses a since cursor close to the last fetch
    const lastAsk = app.log.filter((l) => l.tool === 'feedback_list').at(-1).args.since;
    assert.ok(Date.now() - new Date(lastAsk).getTime() < 3 * 3_600_000);

    // an outage keeps the cache and records the error
    await app.close();
    servers.splice(servers.indexOf(app), 1);
    await refreshSignals({ root: dir, config, timeoutMs: 800 });
    cache = loadSignalCache(dir);
    assert.ok(cache.records['feedback:fb_1'], 'the cache survives an outage');
    assert.match(cache.errors.feedback_list.message, /cannot reach/);
  });
});
