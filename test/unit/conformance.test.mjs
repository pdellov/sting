import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { checkConformance, renderConformance } from '../../scripts/lib/conformance.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { withSourcesOn } from '../../scripts/lib/sources.mjs';
import { cleanup, tmpProject } from '../helpers.mjs';
import { defaultData, defaultTools, startMockApp, startMockPosthog } from '../mock-app.mjs';

const servers = [];
const track = (s) => (servers.push(s), s);
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
  cleanup();
});

const ALL = 'signals:\n  feedback: module\n  mcp_intents: module\n  replay: module\n';
const config = (app, yaml = ALL, extra = '') => loadConfig(tmpProject({ config: `${yaml}  source:\n    url: "${app.url}"\n${extra}` })).config;
const levels = (r, level, module) => r.checks.filter((c) => c.level === level && (!module || c.module === module)).map((c) => c.message);

describe('checkConformance: the app side', () => {
  it('passes for an app that follows the contract', async () => {
    const app = track(await startMockApp());
    const r = await checkConformance({ config: config(app) });
    assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => c.level !== 'ok')));
    assert.equal(r.protocol, 'legacy');
    assert.match(levels(r, 'ok', 'connection')[0], /connected to http:\/\/127\.0\.0\.1:\d+\/mcp with the legacy protocol; 11 tools listed/);
    assert.ok(levels(r, 'ok', 'feedback').some((m) => /feedback_list returned 4 records, all in the shared format/.test(m)));
    assert.ok(levels(r, 'ok', 'mcp_intents').some((m) => /all 1 other tools accept a "context" argument/.test(m)));
    assert.deepEqual(levels(r, 'fail'), []);
  });

  it('works with a modern-protocol server too', async () => {
    const app = track(await startMockApp({ mode: 'modern' }));
    const r = await checkConformance({ config: config(app) });
    assert.equal(r.ok, true);
    assert.equal(r.protocol, 'modern');
  });

  it('names the tools that are missing and the arguments that are not declared', async () => {
    const tools = defaultTools()
      .filter((t) => !['feedback_set_status', 'report_missing_capability', 'reply_draft'].includes(t.name))
      .map((t) => (t.name === 'feedback_get' ? { ...t, inputSchema: { type: 'object', properties: { key: { type: 'string' } } } } : t));
    const app = track(await startMockApp({ tools }));
    const r = await checkConformance({ config: config(app) });
    assert.equal(r.ok, false);
    assert.ok(levels(r, 'fail', 'feedback').includes('missing tool: feedback_set_status'));
    assert.ok(levels(r, 'fail', 'mcp_intents').includes('missing tool: report_missing_capability'));
    assert.ok(levels(r, 'warn', 'feedback').some((m) => /optional tool not provided: reply_draft/.test(m)));
    assert.ok(levels(r, 'warn', 'feedback').some((m) => /feedback_get does not declare the argument "id"/.test(m)));
  });

  it('points at the exact record and field that break the format', async () => {
    const data = defaultData();
    data.feedback.push({ id: 'broken_1', source: 'feedback', kind: 'bug', text: 'no area, no dates', status: 'new', count: 0 });
    const app = track(await startMockApp({ data }));
    const r = await checkConformance({ config: config(app) });
    assert.equal(r.ok, false);
    const msg = levels(r, 'fail', 'feedback').join('\n');
    assert.match(msg, /feedback_list: record "broken_1": area must be a string.*first_seen.*last_seen.*count must be a positive integer/);
  });

  it('a list tool that fails, or answers with the wrong shape, fails the check', async () => {
    const app = track(await startMockApp({ handlers: { friction_list: () => { throw new Error('db down'); }, intents_list: () => 'oops' } }));
    const r = await checkConformance({ config: config(app) });
    assert.ok(levels(r, 'fail', 'friction').some((m) => /friction_list failed: db down/.test(m)));
    assert.ok(levels(r, 'fail', 'mcp_intents').some((m) => /intents_list returned neither a list/.test(m)));
  });

  it('warns, without failing, when tools lack the context argument intents are captured from', async () => {
    const app = track(await startMockApp({ tools: defaultTools({ contextArg: false }) }));
    const r = await checkConformance({ config: config(app) });
    assert.equal(r.ok, true);
    assert.ok(levels(r, 'warn', 'mcp_intents').some((m) => /1 of 1 other tools have no "context" argument \(list_projects\)/.test(m)));
  });

  it('empty modules are fine and say so', async () => {
    const app = track(await startMockApp({ data: { feedback: [], missing: [], intents: [], friction: [] } }));
    const r = await checkConformance({ config: config(app) });
    assert.equal(r.ok, true);
    assert.ok(levels(r, 'ok', 'feedback').some((m) => /returned no records yet/.test(m)));
  });

  it('reports a server that is down, a wrong token and a missing environment variable', async () => {
    const app = await startMockApp({ token: 'sekrit' });
    const url = app.url;
    const wrong = await checkConformance({ config: config(app, ALL, '    token_env: STING_T\n'), env: { STING_T: 'nope' } });
    assert.match(levels(wrong, 'fail', 'connection')[0], /rejected the credentials/);
    const unset = await checkConformance({ config: config(app, ALL, '    token_env: STING_T\n'), env: {} });
    assert.match(levels(unset, 'fail', 'connection')[0], /environment variable STING_T is not set/);
    const good = await checkConformance({ config: config(app, ALL, '    token_env: STING_T\n'), env: { STING_T: 'sekrit' } });
    assert.equal(good.ok, true);
    assert.ok(!JSON.stringify([wrong, unset, good]).includes('sekrit'));
    await app.close();
    const down = await checkConformance({ config: loadConfig(tmpProject({ config: `${ALL}  source:\n    url: "${url}"\n` })).config, timeoutMs: 1500 });
    assert.match(levels(down, 'fail', 'connection')[0], /cannot reach/);
  });

  it('fails when nothing is switched on', async () => {
    const r = await checkConformance({ config: loadConfig(tmpProject()).config });
    assert.equal(r.ok, false);
    assert.match(levels(r, 'fail', 'config')[0], /no signal source is switched on/);
  });
});

describe('checkConformance: PostHog', () => {
  const phConfig = (ph) => loadConfig(tmpProject({ config: `signals:\n  replay: posthog\n  posthog:\n    host: "${ph.host}"\n    project_id: 7\n    api_key_env: STING_PH\n` })).config;

  it('checks the key, the friction query, and that dead clicks are captured', async () => {
    const ph = track(await startMockPosthog());
    const r = await checkConformance({ config: phConfig(ph), env: { STING_PH: ph.key } });
    assert.equal(r.ok, true);
    assert.ok(levels(r, 'ok', 'posthog').some((m) => /Query Read access/.test(m)));
    assert.ok(levels(r, 'ok', 'posthog').some((m) => /\$dead_click/.test(m)));
    assert.ok(ph.log.every((l) => /^\/api\/projects\/7\/query\/$/.test(l.url)));
  });

  it('warns when no dead-click events exist, and fails on a bad key', async () => {
    const ph = track(await startMockPosthog({ rows: [['$rageclick', '/a', 1, 1, '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z']] }));
    const warn = await checkConformance({ config: phConfig(ph), env: { STING_PH: ph.key } });
    assert.equal(warn.ok, true);
    assert.ok(levels(warn, 'warn', 'posthog').some((m) => /no "\$dead_click" events/.test(m)));
    const bad = await checkConformance({ config: phConfig(ph), env: { STING_PH: 'wrong' } });
    assert.equal(bad.ok, false);
    assert.match(levels(bad, 'fail', 'posthog')[0], /rejected the API key/);
  });
});

describe('renderConformance', () => {
  it('prints one section per module with a verdict', async () => {
    const app = track(await startMockApp({ tools: defaultTools().filter((t) => t.name !== 'friction_list') }));
    const text = renderConformance(await checkConformance({ config: config(app) }));
    assert.match(text, /^# Sting signal check\n\nconnection\n {2}✔ connected/);
    assert.match(text, /\nfriction\n {2}✘ missing tool: friction_list/);
    assert.match(text, /Result: 1 problem to fix\n$/);
  });
});

describe('withSourcesOn', () => {
  it('switches the named sources on in a copy and leaves the config alone', () => {
    const c = loadConfig(tmpProject({ config: 'signals:\n  feedback: none\n' })).config;
    const on = withSourcesOn(c, ['feedback', 'friction']);
    assert.deepEqual([on.signals.feedback, on.signals.replay, on.signals.mcp_intents], ['module', 'module', 'none']);
    assert.deepEqual([c.signals.feedback, c.signals.replay], ['none', 'none'], 'the original is not changed');
    assert.equal(withSourcesOn(c, ['posthog']).signals.replay, 'posthog');
    assert.equal(withSourcesOn(c, ['mcp_intents']).signals.mcp_intents, 'module');
    assert.deepEqual(withSourcesOn(c, []).signals, c.signals, 'nothing asked, nothing switched on');
  });
});
