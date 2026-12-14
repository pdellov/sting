import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { judge, occurrences, originsOf, per100, readWindow, sessionsOf } from '../../scripts/lib/measure.mjs';
import { groupKeyOf, normalizeSignal } from '../../scripts/lib/signals.mjs';
import { cleanup, tmpProject } from '../helpers.mjs';
import { defaultTools, startMockApp, startMockPosthog } from '../mock-app.mjs';

const servers = [];
const track = (s) => (servers.push(s), s);
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
  cleanup();
});

// A release at R. The "before" window is the 14 days up to R, the "after" window runs from R.
const R = '2026-12-10T00:00:00.000Z';
const NOW = new Date('2026-12-20T00:00:00.000Z');
const at = (iso, days) => new Date(Date.parse(iso) + days * 86_400_000).toISOString();
const fb = (id, when, extra = {}) => ({ id, source: 'feedback', area: '/recipes', kind: 'bug', text: `report ${id}`, user_id: `u-${id}`, first_seen: when, last_seen: when, status: 'triage', ...extra });
const GROUP = groupKeyOf(normalizeSignal({ id: 'x', source: 'feedback', area: '/recipes', kind: 'bug' }));
const item = (over = {}) => ({ id: 'fix-20261201-1', signals: ['feedback:b0'], group_keys: [GROUP], ...over });
const env = { STING_T: 'tok' };

function setup(app, modules = 'feedback: module\n') {
  const dir = tmpProject({ config: `signals:\n  ${modules.replace(/\n(?=.)/g, '\n  ')}  source:\n    url: "${app.url}"\n    token_env: STING_T\n` });
  return loadConfig(dir).config;
}

describe('which reads an item depends on', () => {
  it('follows the namespaces of its signal ids; anything unknown or empty cannot be measured', () => {
    assert.deepEqual(originsOf({ signals: ['feedback:a', 'feedback:b'] }), ['feedback_list']);
    assert.deepEqual(originsOf({ signals: ['missing:m1', 'friction:r1', 'posthog:x'] }).sort(), ['friction_list', 'missing_capabilities_list', 'posthog']);
    assert.equal(originsOf({ signals: ['mystery:1'] }), null);
    assert.equal(originsOf({ signals: [] }), null);
  });

  it('reads a session count whichever way the app wrote it', () => {
    assert.equal(sessionsOf(120), 120);
    assert.equal(sessionsOf({ count: 7 }), 7);
    assert.equal(sessionsOf({ sessions: '9' }), 9);
    assert.equal(sessionsOf({ total: 3.9 }), 3);
    for (const bad of [null, undefined, '', 'many', -1, {}, { count: 'x' }, []]) assert.equal(sessionsOf(bad), null, JSON.stringify(bad));
  });
});

describe('reading a window of time from the app', () => {
  it('keeps the reports first seen inside the window, with the sessions of that window', async () => {
    const data = {
      feedback: [fb('b0', at(R, -3)), fb('b1', at(R, -9)), fb('old', at(R, -20)), fb('a0', at(R, 2)), fb('gone', at(R, -2), { status: 'discarded' })],
      missing: [], intents: [], friction: [],
      sessions: [{ at: at(R, -5), count: 2000 }, { at: at(R, 5), count: 1000 }],
    };
    const app = track(await startMockApp({ data, token: 'tok' }));
    const config = setup(app);

    const before = await readWindow({ config, since: at(R, -14), until: R, env, now: NOW });
    assert.deepEqual(before.problems, {});
    assert.deepEqual(before.records.map((r) => r.ref).sort(), ['b0', 'b1'], 'the old report and the discarded one are left out');
    assert.equal(before.sessions, 2000);
    assert.equal(before.sessions_source, 'app');

    const after = await readWindow({ config, since: R, until: NOW.toISOString(), env, now: NOW });
    assert.deepEqual(after.records.map((r) => r.ref), ['a0']);
    assert.equal(after.sessions, 1000);

    const asked = app.log.filter((l) => l.tool === 'feedback_list').map((l) => l.args);
    assert.deepEqual(asked[0].status, ['new', 'triage', 'planned', 'resolved'], 'a discarded report is never asked for');
    assert.equal(asked[0].since, at(R, -14));
    assert.deepEqual(app.log.filter((l) => l.tool === 'sessions_count').map((l) => l.args), [{ since: at(R, -14), until: R }, { since: R, until: NOW.toISOString() }]);
  });

  it('asks aggregate lists for the window itself, not for "the last days"', async () => {
    const data = {
      feedback: [], intents: [],
      missing: [
        { id: 'm-old', source: 'mcp', area: 'mcp:export', kind: 'missing-capability', text: 'export to pdf', count: 6, users: 3, first_seen: at(R, -8), last_seen: at(R, -2) },
        { id: 'm-new', source: 'mcp', area: 'mcp:export', kind: 'missing-capability', text: 'export to csv', count: 1, users: 1, first_seen: at(R, 3), last_seen: at(R, 4) },
      ],
      friction: [], sessions: 500,
    };
    const app = track(await startMockApp({ data, token: 'tok' }));
    const config = setup(app, 'mcp_intents: module\n');
    const before = await readWindow({ config, since: at(R, -14), until: R, env, now: NOW });
    assert.deepEqual(before.records.map((r) => [r.ref, r.count]), [['m-old', 6]]);
    const call = app.log.find((l) => l.tool === 'missing_capabilities_list');
    assert.deepEqual(Object.keys(call.args).sort(), ['limit', 'since', 'until']);
    assert.equal(call.args.days, undefined);
  });

  it('will not measure with an aggregate list that cannot be read for a past window', async () => {
    const tools = defaultTools().map((t) => (t.name === 'missing_capabilities_list' ? { ...t, inputSchema: { type: 'object', properties: { days: { type: 'integer' } } } } : t));
    const app = track(await startMockApp({ tools, token: 'tok' }));
    const config = setup(app, 'mcp_intents: module\n');
    const w = await readWindow({ config, since: at(R, -14), until: R, env, now: NOW });
    assert.match(w.problems.missing_capabilities_list, /does not declare "since" and "until"/);
    assert.equal(w.origins.missing_capabilities_list, undefined);
    assert.equal(app.log.some((l) => l.tool === 'missing_capabilities_list'), false, 'not even called: its answer would be the rolling window');
    const o = occurrences(item({ signals: ['missing:m1'] }), w);
    assert.equal(o.ok, false);
    assert.match(o.reason, /does not declare/);
  });

  it('does not count a list that came back full: it may have been cut', async () => {
    const feedback = Array.from({ length: 200 }, (_, i) => fb(`f${i}`, at(R, -3)));
    const app = track(await startMockApp({ data: { feedback, missing: [], intents: [], friction: [], sessions: 10 }, token: 'tok' }));
    const w = await readWindow({ config: setup(app), since: at(R, -14), until: R, env, now: NOW });
    assert.match(w.problems.feedback_list, /returned 200 records, the most it can/);
    assert.equal(occurrences(item(), w).ok, false);
  });

  it('says why there are no sessions when the app cannot count them', async () => {
    const tools = defaultTools().filter((t) => t.name !== 'sessions_count');
    const app = track(await startMockApp({ tools, token: 'tok' }));
    const w = await readWindow({ config: setup(app), since: at(R, -14), until: R, env, now: NOW });
    assert.equal(w.sessions, null);
    assert.match(w.sessions_problem, /does not provide sessions_count/);
    const o = occurrences(item(), w);
    assert.equal(o.ok, false);
    assert.match(o.reason, /sessions_count/);
  });

  it('a server that does not answer is reported per read, never thrown', async () => {
    const config = loadConfig(tmpProject({ config: 'signals:\n  feedback: module\n  source:\n    url: "http://127.0.0.1:1/mcp"\n    token_env: STING_T\n' })).config;
    const w = await readWindow({ config, since: at(R, -14), until: R, env, now: NOW, timeoutMs: 500 });
    assert.ok(w.problems.feedback_list);
    assert.equal(w.sessions, null);
    assert.ok(w.sessions_problem);
    const none = await readWindow({ config: loadConfig(tmpProject()).config, since: R, until: R });
    assert.match(none.sessions_problem, /no signal source/);
  });

  it('missing credentials are a problem too, and the token is never put in the message', async () => {
    const app = track(await startMockApp({ token: 'tok' }));
    const w = await readWindow({ config: setup(app), since: at(R, -14), until: R, env: {}, now: NOW });
    assert.match(w.problems.feedback_list, /environment variable STING_T is not set/);
  });
});

describe('reading a window from PostHog', () => {
  it('bounds the friction query, and counts sessions with a page view when the app cannot', async () => {
    const queries = [];
    const ph = track(await startMockPosthog({
      respond: (q) => {
        queries.push(q);
        if (/count\(DISTINCT properties\.\$session_id\)/.test(q)) return [[640]];
        return [['$rageclick', '/recipes', 6, 3, at(R, -4), at(R, -2)]];
      },
    }));
    const dir = tmpProject({ config: `signals:\n  replay: posthog\n  posthog:\n    host: "${ph.host}"\n    project_id: "1"\n    api_key_env: STING_PH\n` });
    const w = await readWindow({ config: loadConfig(dir).config, since: at(R, -14), until: R, env: { STING_PH: ph.key }, now: NOW });
    assert.deepEqual(w.problems, {});
    assert.deepEqual(w.records.map((r) => [r.id, r.count]), [['posthog:rageclick:/recipes', 6]]);
    assert.equal(w.sessions, 640);
    assert.equal(w.sessions_source, 'posthog');
    assert.ok(queries.every((q) => q.includes("timestamp >= toDateTime('2026-11-26 00:00:00')") && q.includes("timestamp < toDateTime('2026-12-10 00:00:00')")), queries.join('\n'));
    assert.ok(queries.some((q) => q.includes("event = '$pageview'")));
    assert.match(w.records[0].text, /between 2026-11-26 and 2026-12-10/);
  });

  it('says so when PostHog gives as many rows as it was asked for: a page beyond the cut would count as zero', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ['$rageclick', `/page-${i}`, 3, 2, at(R, -4), at(R, -2)]);
    const queries = [];
    const ph = track(await startMockPosthog({ respond: (q) => (queries.push(q), /\$session_id/.test(q) ? [[640]] : rows) }));
    const dir = tmpProject({ config: `signals:\n  replay: posthog\n  posthog:\n    host: "${ph.host}"\n    project_id: "1"\n    api_key_env: STING_PH\n` });
    const w = await readWindow({ config: loadConfig(dir).config, since: at(R, -14), until: R, env: { STING_PH: ph.key }, now: NOW });
    assert.ok(queries.some((q) => /LIMIT 500\b/.test(q)), 'it asks for as many rows as it will ever take');
    assert.match(w.problems.posthog, /returned 500 friction rows, the most that is asked for/);
    assert.deepEqual(w.records, [], 'nothing is counted from a window that may be cut');
    assert.equal(w.origins.posthog, undefined);
    assert.equal(w.sessions, 640, 'the session count is a separate question and is still answered');
  });

  it('is not a problem when PostHog gives fewer rows than the limit', async () => {
    const rows = Array.from({ length: 499 }, (_, i) => ['$rageclick', `/page-${i}`, 3, 2, at(R, -4), at(R, -2)]);
    const ph = track(await startMockPosthog({ respond: (q) => (/\$session_id/.test(q) ? [[640]] : rows) }));
    const dir = tmpProject({ config: `signals:\n  replay: posthog\n  posthog:\n    host: "${ph.host}"\n    project_id: "1"\n    api_key_env: STING_PH\n` });
    const w = await readWindow({ config: loadConfig(dir).config, since: at(R, -14), until: R, env: { STING_PH: ph.key }, now: NOW });
    assert.deepEqual(w.problems, {});
    assert.equal(w.records.length, 499);
  });

  it('a session count that PostHog does not give is reported, and friction still counts', async () => {
    const ph = track(await startMockPosthog({ respond: (q) => (/\$session_id/.test(q) ? [['n/a']] : null) }));
    const dir = tmpProject({ config: `signals:\n  replay: posthog\n  posthog:\n    host: "${ph.host}"\n    project_id: "1"\n    api_key_env: STING_PH\n` });
    const w = await readWindow({ config: loadConfig(dir).config, since: at(R, -14), until: R, env: { STING_PH: ph.key }, now: NOW });
    assert.equal(w.origins.posthog.ok, true);
    assert.equal(w.sessions, null);
    assert.match(w.sessions_problem, /PostHog returned no session count/);
  });
});

describe('counting occurrences', () => {
  const window = (over = {}) => ({
    records: [
      { origin: 'feedback_list', source: 'feedback', area: '/recipes', kind: 'bug', count: 1 },
      { origin: 'feedback_list', source: 'feedback', area: '/recipes', kind: 'bug', count: 1 },
      { origin: 'feedback_list', source: 'feedback', area: '/reports', kind: 'bug', count: 1 },
      { origin: 'friction_list', source: 'behavior', area: '/recipes', kind: 'rageclick', count: 12 },
    ],
    origins: { feedback_list: { ok: true }, friction_list: { ok: true } },
    problems: {},
    sessions: 400,
    ...over,
  });

  it('adds up the groups the item names, from the origins it came from', () => {
    assert.deepEqual(occurrences(item(), window()), { ok: true, count: 2, sessions: 400 });
    const both = item({ signals: ['feedback:b0', 'friction:r1'], group_keys: [GROUP, groupKeyOf({ source: 'behavior', area: '/recipes', kind: 'rageclick' })] });
    assert.equal(occurrences(both, window()).count, 14);
    assert.equal(occurrences(item({ signals: ['friction:r1'] }), window()).count, 0, 'the same group key from another origin is not its measure');
  });

  it('says what is missing instead of guessing', () => {
    assert.match(occurrences(item({ signals: [] }), window()).reason, /no signal records/);
    assert.match(occurrences(item({ group_keys: [] }), window()).reason, /names no signal group/);
    assert.match(occurrences(item(), window({ origins: {}, problems: { feedback_list: 'boom' } })).reason, /boom/);
    assert.match(occurrences(item(), window({ sessions: null, sessions_problem: 'no tool' })).reason, /no tool/);
  });
});

describe('the verdict', () => {
  const opts = { minSessions: 200, minImprovement: 0.3 };
  const base = { count: 10, sessions: 1000 }; // 1 per 100

  it('waits until enough sessions have gone by', () => {
    const j = judge({ baseline: base, after: { count: 0, sessions: 199 }, ...opts });
    assert.equal(j.verdict, 'wait');
    assert.match(j.reason, /199 of 200 sessions/);
  });

  it('verifies a fall of at least the required share, and reopens anything less', () => {
    const better = judge({ baseline: base, after: { count: 3, sessions: 1000 }, ...opts });
    assert.equal(better.verdict, 'verified');
    assert.deepEqual([better.before_per_100, better.after_per_100], [1, 0.3]);
    assert.match(better.reason, /1 → 0\.3 per 100 sessions/);
    assert.equal(judge({ baseline: base, after: { count: 7, sessions: 1000 }, ...opts }).verdict, 'verified', 'exactly 30% is enough');
    assert.equal(judge({ baseline: base, after: { count: 8, sessions: 1000 }, ...opts }).verdict, 'reopen');
    assert.equal(judge({ baseline: base, after: { count: 30, sessions: 1000 }, ...opts }).verdict, 'reopen', 'worse');
  });

  it('compares rates, so a busier week does not look like a regression', () => {
    assert.equal(judge({ baseline: base, after: { count: 20, sessions: 5000 }, ...opts }).verdict, 'verified', '0.4 per 100 against 1');
    assert.equal(judge({ baseline: base, after: { count: 2, sessions: 250 }, ...opts }).verdict, 'reopen', '0.8 per 100: fewer in total, a higher rate than needed');
  });

  it('has nothing to compare when nothing was counted before', () => {
    assert.equal(judge({ baseline: { count: 0, sessions: 1000 }, after: { count: 0, sessions: 999 }, ...opts }).verdict, 'no-baseline');
    assert.equal(judge({ baseline: { count: 5, sessions: 0 }, after: { count: 0, sessions: 999 }, ...opts }).verdict, 'no-baseline');
    assert.equal(judge({ baseline: null, after: { count: 0, sessions: 999 }, ...opts }).verdict, 'no-baseline');
    assert.equal(per100(1, 0), null);
  });
});
