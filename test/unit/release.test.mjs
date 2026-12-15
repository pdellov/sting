import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { hasOpenApproval, recordApprovals, PUBLISH_ID_RE } from '../../scripts/lib/approvals.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { stringifyFrontmatter } from '../../scripts/lib/frontmatter.mjs';
import { draftFile, draftPublication, hashDraft, loadDraft, publishItem } from '../../scripts/lib/publish.mjs';
import { addQuarantine } from '../../scripts/lib/quarantine.mjs';
import { QueueError, readItem, settleApprovals } from '../../scripts/lib/queue.mjs';
import { checkReleased, describeCheck, markReleased, runReleaseTest, verifyByHand } from '../../scripts/lib/release.mjs';
import { assertVersion, latestRelease, listReleases, readRelease, writeRelease } from '../../scripts/lib/releases.mjs';
import { GateInfraError } from '../../scripts/lib/runner.mjs';
import { groupKeyOf, loadSignalCache, mergeIntoCache, normalizeSignal, saveSignalCache } from '../../scripts/lib/signals.mjs';
import { readJson } from '../../scripts/lib/state.mjs';
import { cleanup, story, tmpProject, write } from '../helpers.mjs';
import { defaultTools, startMockApp } from '../mock-app.mjs';

const servers = [];
const track = (s) => (servers.push(s), s);
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
  cleanup();
});

// A release at R: the 14 days before it are the "before" window, everything since is "after".
const R = '2026-12-10T00:00:00.000Z';
const NOW = new Date('2026-12-20T00:00:00.000Z');
const JUST_AFTER = new Date('2026-12-10T01:00:00.000Z');
const at = (iso, days) => new Date(Date.parse(iso) + days * 86_400_000).toISOString();
const GROUP = groupKeyOf(normalizeSignal({ id: 'x', source: 'feedback', area: '/recipes', kind: 'bug' }));
const ID = 'fix-20261201-1';
const env = { STING_T: 'tok' };

const fb = (id, when) => ({ id, source: 'feedback', area: '/recipes', kind: 'bug', text: `report ${id}`, user_id: `u-${id}`, first_seen: when, last_seen: when, status: 'triage' });
const reports = (prefix, n, from, step) => Array.from({ length: n }, (_, i) => fb(`${prefix}${i}`, at(R, from + i * step)));
const itemText = (over = {}) =>
  stringifyFrontmatter(
    {
      id: ID, type: 'fix', status: 'done', autonomy: 'manual', opportunity: 'bug', area: '/recipes', title: 'Saving a recipe fails on tablets',
      stories: ['recipes-002'], signals: ['feedback:b0', 'feedback:b1'], group_keys: [GROUP], users: 2, count: 8, severity: 3, score: 70, estimate: null, evidence: [],
      signal: { id: 'feedback:b0', start_count: 8, start_users: 8, start_at: '2026-12-01' }, pr: null, created: '2026-12-01', updated: '2026-12-01', ...over,
    },
    'Saving fails on a narrow screen.\n',
  );

/** A project with a done item that has field signals, an approved story, and a mock app that can say what happened around R. */
async function build({ before = 8, after: afterN = 1, sessions = [{ at: at(R, -5), count: 2000 }, { at: at(R, 5), count: 1000 }], tools = defaultTools(), handlers = {}, item = {}, items = null, extra = '' } = {}) {
  const data = { feedback: [...reports('b', before, -3, -0.5), ...reports('a', afterN, 1, 0.5)], missing: [], intents: [], friction: [], sessions };
  const app = track(await startMockApp({ data, tools, handlers, token: 'tok' }));
  const files = { '.sting/stories/recipes/recipes-002.md': story({ id: 'recipes-002', area: '/recipes' }) };
  for (const [id, over] of items ?? [[ID, item]]) files[`.sting/queue/${id}.md`] = itemText({ id, ...over });
  const dir = tmpProject({ config: `signals:\n  feedback: module\n  source:\n    url: "${app.url}"\n    token_env: STING_T\n${extra}`, files });
  const config = loadConfig(dir).config;
  const cache = loadSignalCache(dir);
  mergeIntoCache(cache, data.feedback.map((f) => normalizeSignal(f, { namespace: 'feedback', now: NOW })), { origin: 'feedback_list' });
  saveSignalCache(dir, cache, NOW);
  return { dir, config, app, data, tools };
}
const common = (p) => ({ root: p.dir, config: p.config, env });
const release = (p, over = {}) => markReleased({ ...common(p), version: '1.4.0', at: R, now: JUST_AFTER, ...over });
const check = (p, over = {}) => checkReleased({ ...common(p), now: NOW, ...over });
const verdictOf = (r, id = ID) => r.results.find((x) => x.item.id === id);

describe('the release file', () => {
  it('accepts a plain release name and nothing that could leave the folder', () => {
    for (const ok of ['1.4.0', 'v2', '2026.12', 'rc-1_beta+7']) assert.equal(assertVersion(ok), ok);
    for (const bad of ['', '../x', 'a/b', '.hidden', 'a b', 'x'.repeat(41), '1..2', null]) assert.throws(() => assertVersion(bad), QueueError, String(bad));
  });

  it('keeps what a person reads in blocks that are replaced one at a time, and merges what scripts read', () => {
    const dir = tmpProject();
    writeRelease(dir, '1.4', { released_at: R, items: [ID] }, { released: '## Released with 1.4 (1)\n- one' });
    writeRelease(dir, '1.4', { tested_at: R, result: 'pass', passed_stories: ['a-001'] }, { report: '# report one' });
    writeRelease(dir, '1.4', {}, { report: '# report two' });
    const r = readRelease(dir, '1.4');
    assert.equal(r.version, '1.4', 'a name that looks like a number stays a string');
    assert.deepEqual([r.data.released_at, r.data.result, r.data.items, r.data.passed_stories], [R, 'pass', [ID], ['a-001']]);
    assert.ok(r.body.includes('# report two') && !r.body.includes('# report one'));
    assert.ok(r.body.includes('## Released with 1.4 (1)'), 'the other block survived');
    assert.equal(r.body.match(/<!-- sting:report -->/g).length, 1);
  });

  it('lists releases most recent first, by when they went out or, failing that, were tested', () => {
    const dir = tmpProject();
    writeRelease(dir, '1.0.0', { released_at: '2026-10-01T00:00:00.000Z' });
    writeRelease(dir, '1.1.0', { tested_at: '2026-11-01T00:00:00.000Z' });
    writeRelease(dir, '1.2.0', { released_at: '2026-12-01T00:00:00.000Z' });
    assert.deepEqual(listReleases(dir).map((r) => r.version), ['1.2.0', '1.1.0', '1.0.0']);
    assert.equal(latestRelease(dir).version, '1.2.0');
    assert.equal(latestRelease(tmpProject()), null);
    assert.equal(readRelease(dir, '9.9.9'), null);
  });

  it('will not rewrite a file whose header it cannot read', () => {
    const dir = tmpProject({ files: { '.sting/releases/1.0.0.md': '---\nversion: [unclosed\n---\nbody\n' } });
    assert.throws(() => writeRelease(dir, '1.0.0', { result: 'pass' }), /cannot update .*1\.0\.0\.md/);
  });
});

describe('the release test', () => {
  const stories = {
    '.sting/stories/recipes/recipes-001.md': story({ id: 'recipes-001', area: '/recipes', extra: 'prod_safe: true\n' }),
    '.sting/stories/recipes/recipes-002.md': story({ id: 'recipes-002', area: '/recipes' }),
    '.sting/stories/recipes/recipes-003.md': story({ id: 'recipes-003', area: '/recipes' }),
    '.sting/stories/reports/reports-001.md': story({ id: 'reports-001', area: '/reports', extra: 'prod_safe: true\n' }),
    '.sting/stories/reports/reports-002.md': story({ id: 'reports-002', area: '/reports', status: 'awaiting-fix' }),
    '.sting/stories/reports/reports-003.md': story({ id: 'reports-003', area: '/reports', status: 'proposed' }),
    ...Object.fromEntries(['recipes-001', 'recipes-002', 'recipes-003', 'reports-001'].map((id) => [`tests/sting/${id}.spec.ts`, '// test\n'])),
  };
  const fakeRunner = (outcomes = {}, calls = []) => async (opts) => {
    calls.push(opts);
    return {
      durationMs: 40,
      parsed: {
        errors: [],
        tests: opts.testFiles.flatMap((f) => {
          const id = f.replace(/^tests\/sting\//, '').replace(/\.spec\.ts$/, '');
          return (outcomes[id] ?? [{ title: 'works', status: 'expected' }]).map((t) => ({ file: join(opts.root, f), line: 3, title: t.title, group: [], status: t.status, durationMs: 5, errors: t.errors ?? [], attachments: [] }));
        }),
      },
    };
  };
  const logOf = (dir) => readFileSync(join(dir, '.sting/cache/gate-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  it('runs every approved story, and says in one place what is green, what is not guarded, and what is known to be broken', async () => {
    const dir = tmpProject({ files: stories });
    const config = loadConfig(dir).config;
    addQuarantine(dir, { story: 'recipes-003', title: 'sets aside', since: '2026-12-01', item: 'fix-20261201-9' });
    const calls = [];
    const r = await runReleaseTest({ root: dir, config, version: '1.0.0', runner: fakeRunner({ 'recipes-003': [] }, calls), now: NOW });

    assert.equal(r.result, 'pass');
    assert.deepEqual(calls[0].testFiles.sort(), ['tests/sting/recipes-001.spec.ts', 'tests/sting/recipes-002.spec.ts', 'tests/sting/recipes-003.spec.ts', 'tests/sting/reports-001.spec.ts']);
    assert.match(r.summary, /Release 1\.0\.0: PASS · 4 stories run against the local app/);
    assert.match(r.summary, /1 known bug awaiting a fix · 1 test in quarantine/);
    const rel = readRelease(dir, '1.0.0');
    assert.deepEqual([rel.data.result, rel.data.against, rel.data.stories_run], ['pass', 'local', 4]);
    assert.deepEqual(rel.data.passed_stories.sort(), ['recipes-001', 'recipes-002', 'reports-001']);
    assert.deepEqual([rel.data.failed_stories, rel.data.unguarded_stories], [[], ['recipes-003']]);
    assert.match(rel.body, /### \/recipes\n- ✓ recipes-001/);
    assert.match(rel.body, /- ○ recipes-003 · .* · not guarded: every test is in quarantine/);
    assert.match(rel.body, /## Quarantined tests \(1\), not run\n- recipes-003 › sets aside · since 2026-12-01 · fix-20261201-9/);
    assert.match(rel.body, /## Known bugs \(1\), stories awaiting a fix\n- reports-002/);
    assert.ok(!rel.body.includes('## Problems'));
    assert.ok(logOf(dir).some((e) => e.via === 'cli' && e.result === 'green' && e.release === '1.0.0' && e.stories.includes('recipes-001')), 'recorded like any other run of stories');
  });

  it('groups what failed by kind: console errors, visual differences, failed criteria', async () => {
    const dir = tmpProject({ files: stories });
    const config = loadConfig(dir).config;
    const outcomes = {
      'recipes-001': [{ title: 'opens', status: 'unexpected', errors: ['[sting:console] 1 JavaScript error(s) while this test ran:\n  - console.error: boom'] }],
      'recipes-002': [{ title: 'looks right', status: 'unexpected', errors: ['Error: expect(page).toHaveScreenshot(expected) failed\n\n  12 pixels (ratio 0.01 of all image pixels) are different.'] }],
      'reports-001': [{ title: 'shows the total', status: 'unexpected', errors: ['Error: expect(locator).toHaveText(expected)\n\nExpected: "3"\nReceived: "2"'] }],
    };
    writeRelease(dir, '1.0.0', { released_at: R, items: [ID] }, { released: '## Released with 1.0.0 (1)\n- kept' });
    const r = await runReleaseTest({ root: dir, config, version: '1.0.0', runner: fakeRunner(outcomes), now: NOW });
    assert.equal(r.result, 'fail');
    assert.match(r.summary, /FAIL/);
    const rel = readRelease(dir, '1.0.0');
    assert.deepEqual(rel.data.failed_stories.sort(), ['recipes-001', 'recipes-002', 'reports-001']);
    assert.deepEqual(rel.data.passed_stories, ['recipes-003']);
    for (const heading of ['### Console errors (1)', '### Visual differences (1)', '### Failed criteria (1)']) assert.ok(rel.body.includes(heading), heading);
    assert.match(rel.body, /- recipes-001 › opens\n {2}\[sting:console\] 1 JavaScript error/);
    assert.ok(rel.body.includes('- kept') && rel.data.released_at === R, 'what was released is still there');
    assert.ok(logOf(dir).some((e) => e.result === 'red' && e.stories.includes('recipes-001')));
  });

  it('against production it runs only prod_safe stories, on that URL, with no visual comparison and no flaky counting', async () => {
    const dir = tmpProject({ files: stories });
    const config = loadConfig(dir).config;
    assert.ok(config.gate.checks.includes('visual'));
    const calls = [];
    const flaky = { 'recipes-001': [{ title: 'opens', status: 'flaky' }] };
    const r = await runReleaseTest({ root: dir, config, version: '1.0.1', prodUrl: 'https://app.example.test/', runner: fakeRunner(flaky, calls), now: NOW });
    assert.equal(r.result, 'pass');
    assert.deepEqual(calls[0].testFiles.sort(), ['tests/sting/recipes-001.spec.ts', 'tests/sting/reports-001.spec.ts']);
    assert.equal(calls[0].baseUrl, 'https://app.example.test');
    assert.ok(!calls[0].config.gate.checks.includes('visual'));
    assert.equal(existsSync(join(dir, '.sting/cache/flaky.json')), false, 'a slow network is not the test\'s fault');
    const rel = readRelease(dir, '1.0.1');
    assert.equal(rel.data.against, 'https://app.example.test');
    assert.match(rel.body, /## Not run in production \(2\), not marked prod_safe\n- recipes-002/);
  });

  it('refuses what cannot be a release test, and writes nothing when the run itself could not start', async () => {
    const dir = tmpProject({ files: stories });
    const config = loadConfig(dir).config;
    const run = (over) => runReleaseTest({ root: dir, config, version: '1.0.0', runner: fakeRunner(), now: NOW, ...over });
    await assert.rejects(run({ version: '../1' }), /not a usable release name/);
    await assert.rejects(run({ prodUrl: 'ftp://example.test' }), /http:\/\/ or https:\/\//);
    await assert.rejects(run({ prodUrl: ['https://user', 'pw@example.test'].join(':') }), /leave credentials out/);
    await assert.rejects(run({ prodUrl: 'not a url' }), /is not a URL/);
    await assert.rejects(runReleaseTest({ root: tmpProject(), config, version: '1.0.0', now: NOW }), /no approved stories/);
    const noneSafe = tmpProject({ files: { '.sting/stories/a/a-001.md': story({ id: 'a-001' }), 'tests/sting/a-001.spec.ts': '' } });
    await assert.rejects(runReleaseTest({ root: noneSafe, config, version: '1.0.0', prodUrl: 'https://x.example.test', now: NOW }), /marked prod_safe/);
    await assert.rejects(run({ runner: async () => { throw new GateInfraError('no browser'); } }), /could not run: no browser/);
    assert.equal(existsSync(join(dir, '.sting/releases')), false, 'no report for a run that did not happen');
  });
});

describe('recording a release', () => {
  it('releases what is done, takes the measure before, and writes the marker', async () => {
    const p = await build({ items: [[ID, {}], ['fix-20261201-2', { signals: [], group_keys: [], signal: null, title: 'A failure the gate caught', stories: [] }], ['fix-20261201-3', { status: 'approved' }]] });
    const r = await release(p);
    assert.deepEqual(r.released.map((x) => [x.id, x.measured]), [[ID, true], ['fix-20261201-2', false]]);

    const measured = readItem(p.dir, ID);
    assert.deepEqual([measured.status, measured.release, measured.released_at], ['released', '1.4.0', R]);
    assert.deepEqual([measured.signal.baseline_count, measured.signal.baseline_sessions, measured.signal.baseline_from, measured.signal.baseline_to], [8, 2000, at(R, -14), R]);
    assert.equal(measured.signal.start_count, 8, 'the starting value from the proposal is kept');
    assert.equal(readItem(p.dir, 'fix-20261201-2').signal, null, 'nothing in the field to count');
    assert.equal(readItem(p.dir, 'fix-20261201-3').status, 'approved', 'not done: not part of it');

    const rel = readRelease(p.dir, '1.4.0');
    assert.deepEqual([rel.data.released_at, rel.data.items], [R, [ID, 'fix-20261201-2']]);
    assert.match(rel.body, /before: 8 in 2000 sessions \(0\.4 per 100\)/);
    assert.match(rel.body, /fix-20261201-2 · A failure the gate caught · released · no measure before the release/);
  });

  it('goes no further if the measure cannot be taken, unless told to go without', async () => {
    const p = await build({ tools: defaultTools().filter((t) => t.name !== 'sessions_count') });
    await assert.rejects(release(p), (e) => e instanceof QueueError && /nothing was changed/.test(e.message) && /sessions_count/.test(e.message) && /--no-baseline/.test(e.message));
    assert.equal(readItem(p.dir, ID).status, 'done');
    assert.equal(existsSync(join(p.dir, '.sting/releases')), false);

    const r = await release(p, { baseline: false });
    assert.equal(r.released[0].measured, false);
    assert.equal(readItem(p.dir, ID).status, 'released');
    assert.equal(readItem(p.dir, ID).signal.baseline_count, undefined);
  });

  it('can release some of the done items, and refuses what is not done or does not exist', async () => {
    const p = await build({ items: [[ID, {}], ['fix-20261201-2', {}]] });
    await assert.rejects(release(p, { only: ['fix-20269999-1'] }), /no work item named fix-20269999-1/);
    await release(p, { only: [ID] });
    assert.deepEqual([readItem(p.dir, ID).status, readItem(p.dir, 'fix-20261201-2').status], ['released', 'done']);
    await assert.rejects(release(p, { only: [ID] }), /is not done/);
    await release(p);
    await assert.rejects(release(p), /nothing to release/);
  });

  it('leaves out what was done after the release went out: a fix cannot be in a release that was already out', async () => {
    const p = await build({ items: [[ID, { done_at: at(R, -1) }], ['fix-20261201-2', { done_at: at(R, 2) }], ['fix-20261201-3', {}]] });
    const r = await release(p);
    assert.deepEqual(r.released.map((x) => x.id).sort(), [ID, 'fix-20261201-3'], 'an item with no recorded time is never left out');
    assert.deepEqual(r.skipped, ['fix-20261201-2']);
    assert.equal(readItem(p.dir, 'fix-20261201-2').status, 'done', 'it stays done, for the next release');
  });

  it('refuses to name such an item, and says why, and when nothing else is left', async () => {
    const p = await build({ items: [[ID, { done_at: at(R, 2) }]] });
    await assert.rejects(release(p, { only: [ID] }), /done 2026-12-12 00:00 UTC.*after the release time 2026-12-10 00:00 UTC.*cannot be part of that release/s);
    await assert.rejects(release(p), /nothing to release.*Done later, so not part of this release: fix-20261201-1/s);
    assert.equal(readItem(p.dir, ID).status, 'done');
    assert.equal(existsSync(join(p.dir, '.sting/releases')), false);
    const later = await release(p, { at: at(R, 3), now: NOW });
    assert.deepEqual(later.released.map((x) => x.id), [ID], 'recorded at a time after it was done, it is part of it');
  });

  it('refuses a made-up name, a date in the future and an empty release', async () => {
    const p = await build();
    await assert.rejects(release(p, { version: 'a/b' }), /not a usable release name/);
    await assert.rejects(release(p, { at: 'tomorrow-ish' }), /is not a date/);
    await assert.rejects(release(p, { at: '2027-01-01', now: JUST_AFTER }), /cannot have happened in the future/);
    const empty = tmpProject();
    await assert.rejects(markReleased({ root: empty, config: loadConfig(empty).config, version: '1.0.0' }), /nothing to release/);
  });

  it('a second release adds to the marker of the same name instead of replacing it', async () => {
    const p = await build({ items: [[ID, {}], ['fix-20261201-2', {}]] });
    await release(p, { only: [ID] });
    await release(p, { only: ['fix-20261201-2'], at: at(R, 1), now: NOW });
    const rel = readRelease(p.dir, '1.4.0');
    assert.deepEqual(rel.data.items, [ID, 'fix-20261201-2']);
    assert.equal(rel.data.released_at, R, 'it went out when the first item did');
  });
});

describe('did it work', () => {
  const session = (afterCount) => [{ at: at(R, -5), count: 2000 }, { at: at(R, 5), count: afterCount }];

  it('waits while too few sessions have gone by, and moves nothing', async () => {
    const p = await build({ sessions: session(150) });
    await release(p);
    const r = await check(p, { apply: true });
    const v = verdictOf(r);
    assert.deepEqual([v.verdict, v.by], ['wait', 'signal']);
    assert.match(v.reason, /150 of 200 sessions since the release/);
    assert.equal(readItem(p.dir, ID).status, 'released');
  });

  it('verifies a fix after which the problem is rarer, on the record with both numbers', async () => {
    const p = await build({ before: 8, after: 1, sessions: session(1000) });
    await release(p);
    const dry = await check(p);
    assert.equal(verdictOf(dry).verdict, 'verified');
    assert.equal(readItem(p.dir, ID).status, 'released', 'without --apply nothing moves');
    assert.match(describeCheck(dry), /add --apply to move the items/);

    const r = await check(p, { apply: true });
    assert.match(verdictOf(r).reason, /0\.4 → 0\.1 per 100 sessions \(1 in 1000 sessions/);
    const item = readItem(p.dir, ID);
    assert.deepEqual([item.status, item.verified_by], ['verified', 'signal']);
    assert.deepEqual([item.signal.after_count, item.signal.after_sessions, item.signal.before_per_100, item.signal.after_per_100], [1, 1000, 0.4, 0.1]);
    assert.equal(item.signal.baseline_count, 8, 'the baseline stays next to it');
    assert.match(readRelease(p.dir, '1.4.0').body, new RegExp(`${ID} · .* · verified by signal 2026-12-20`));
    assert.match(describeCheck(r), /→ now verified/);
  });

  it('reopens a fix after which the problem is as frequent as before: manual again, with the numbers in the item', async () => {
    const p = await build({ before: 8, after: 4, sessions: session(1000), item: { autonomy: 'auto' } });
    await release(p);
    const r = await check(p, { apply: true });
    assert.equal(verdictOf(r).verdict, 'reopen');
    const item = readItem(p.dir, ID);
    assert.deepEqual([item.status, item.autonomy], ['reopened', 'manual']);
    assert.match(item.body, /did not hold after release 1\.4\.0: 0\.4 → 0\.4 per 100 sessions/);
    assert.match(readRelease(p.dir, '1.4.0').body, new RegExp(`${ID} · .* · reopened`));
  });

  it('compares per session: a much busier period with the same reports is an improvement', async () => {
    const p = await build({ before: 8, after: 4, sessions: session(4000) });
    await release(p);
    assert.equal(verdictOf(await check(p)).verdict, 'verified');
  });

  it('says it cannot tell, and moves nothing, when the measure after the release cannot be taken', async () => {
    const p = await build({ sessions: session(1000) });
    await release(p);
    p.tools.splice(p.tools.findIndex((t) => t.name === 'sessions_count'), 1); // the app stops being able to count sessions
    const r = await check(p, { apply: true });
    assert.equal(verdictOf(r).verdict, 'unmeasurable');
    assert.match(verdictOf(r).reason, /cannot measure what happened since the release: .*sessions_count/);
    assert.equal(readItem(p.dir, ID).status, 'released', 'not verified on a guess, not reopened on one either');
    assert.match(describeCheck(r), /1 cannot be judged/);
  });

  it('falls back to the release test when the problem did not occur before the release, and says so', async () => {
    const p = await build({ before: 0, after: 0, sessions: session(1000) });
    await release(p);
    let v = verdictOf(await check(p));
    assert.deepEqual([v.verdict, v.by], ['wait', 'gate']);
    assert.match(v.note, /not judged by users: the problem did not occur in the period measured before the release/);
    assert.match(v.reason, /no release test for 1\.4\.0 yet: run \/sting:release-test 1\.4\.0/);

    writeRelease(p.dir, '1.4.0', { tested_at: R, result: 'pass', passed_stories: ['recipes-002'] });
    v = verdictOf(await check(p, { apply: true }));
    assert.deepEqual([v.verdict, v.by], ['verified', 'gate']);
    assert.match(v.reason, /recipes-002 passed in the release test of 1\.4\.0/);
    assert.equal(readItem(p.dir, ID).verified_by, 'gate');
  });

  describe('an item with nothing in the field to count is judged by the release test', () => {
    const gateItem = { signals: [], group_keys: [], signal: null };
    const released = async (over = {}) => {
      const p = await build({ item: { ...gateItem, ...over } });
      await release(p);
      return p;
    };

    it('passes when its story passed, fails the item when the story failed in the release test', async () => {
      const p = await released();
      writeRelease(p.dir, '1.4.0', { tested_at: R, result: 'fail', passed_stories: [], failed_stories: ['recipes-002'] });
      const r = await check(p, { apply: true });
      assert.equal(verdictOf(r).verdict, 'reopen');
      assert.match(verdictOf(r).reason, /recipes-002 failed in the release test of 1\.4\.0/);
      assert.equal(readItem(p.dir, ID).status, 'reopened');
    });

    it('waits when its story was not part of the test, and says where the test ran', async () => {
      const p = await released();
      writeRelease(p.dir, '1.4.0', { tested_at: R, result: 'pass', against: 'https://app.example.test', passed_stories: ['other-001'], failed_stories: [] });
      const v = verdictOf(await check(p));
      assert.equal(v.verdict, 'wait');
      assert.match(v.reason, /recipes-002 did not run in the release test of 1\.4\.0 \(it ran against https:\/\/app\.example\.test: only prod_safe stories run there\)/);
    });

    it('cannot be verified when no approved story guards it', async () => {
      const p = await released({ stories: ['recipes-099'] });
      writeRelease(p.dir, '1.4.0', { tested_at: R, result: 'pass', passed_stories: ['recipes-002'] });
      const v = verdictOf(await check(p));
      assert.equal(v.verdict, 'unverifiable');
      assert.match(describeCheck({ results: [v], applied: false }), /nothing can judge it/);
    });

    it('a flaky-test item waits until its test is out of quarantine', async () => {
      const p = await released({ flaky_test: 'recipes-002::opens' });
      writeRelease(p.dir, '1.4.0', { tested_at: R, result: 'pass', passed_stories: ['recipes-002'] });
      addQuarantine(p.dir, { story: 'recipes-002', title: 'opens', since: '2026-12-01', item: ID });
      assert.match(verdictOf(await check(p)).reason, /still in quarantine/);
      writeFileSyncQuarantine(p.dir);
      assert.equal(verdictOf(await check(p)).verdict, 'verified');
    });
  });

  it('can be asked about one release or one item, and says when nothing matches', async () => {
    const p = await build({ items: [[ID, {}], ['fix-20261201-2', {}]], sessions: session(1000) });
    await release(p, { only: [ID] });
    await release(p, { version: '1.5.0', only: ['fix-20261201-2'], at: at(R, 1), now: NOW });
    assert.deepEqual((await check(p, { selector: '1.5.0' })).results.map((r) => r.item.id), ['fix-20261201-2']);
    assert.deepEqual((await check(p, { selector: ID.toUpperCase() })).results.map((r) => r.item.id), [ID]);
    assert.equal((await check(p)).results.length, 2);
    await assert.rejects(check(p, { selector: '9.9.9' }), /no released work item matches/);
    assert.equal(describeCheck({ results: [], applied: false }), 'No released work item is waiting for verification.');
  });

  it('the user can verify by hand what nothing can judge, with a reason on the record', async () => {
    const p = await build({ item: { signals: [], group_keys: [], signal: null } });
    await release(p);
    assert.throws(() => verifyByHand(p.dir, ID, '   ', { now: NOW }), /say why/);
    const item = verifyByHand(p.dir, ID, 'checked the page after the release', { now: NOW });
    assert.deepEqual([item.status, item.verified_by], ['verified', 'user']);
    assert.match(item.body, /Verified by the user 2026-12-20: checked the page after the release/);
    assert.throws(() => verifyByHand(p.dir, ID, 'again', { now: NOW }), /is verified; only a released item/);
  });
});

function writeFileSyncQuarantine(dir) {
  write(dir, '.sting/quarantine.md', '# Quarantined tests\n');
}

describe('publishing what a fix changed', () => {
  const verified = async (over = {}) => {
    const p = await build({ sessions: [{ at: at(R, -5), count: 2000 }, { at: at(R, 5), count: 1000 }], ...over });
    await release(p);
    await check(p, { apply: true });
    assert.equal(readItem(p.dir, ID).status, 'verified');
    return p;
  };
  const text = 'Saving a recipe now works on tablets.';
  const calls = (p, tool) => p.app.log.filter((l) => l.tool === tool);

  it('drafts the text with a hash of it, and asks for an approval that names exactly that text', async () => {
    const p = await verified();
    const d = draftPublication({ root: p.dir, id: ID, text: `${text} <b>Mail me at anna.rossi@example.com</b>`, notification: 'Your tablet problem is fixed.', now: NOW });
    assert.ok(PUBLISH_ID_RE.test(d.approval_id), d.approval_id);
    assert.equal(d.marker, `[sting:approve ${d.approval_id}]`);
    assert.equal(d.hash, hashDraft(d.draft));
    assert.ok(!/<|@example/.test(d.draft.text), 'markup and personal data are taken out');
    assert.deepEqual(d.draft.feedback_ids.slice(0, 2), ['b0', 'b1'], 'the records that will be marked resolved');
    assert.deepEqual(loadDraft(p.dir, ID).text, d.draft.text);
    assert.equal(calls(p, 'changelog_draft').length, 0, 'nothing reaches the app when drafting');

    const other = draftPublication({ root: p.dir, id: ID, text: 'Something else entirely.', now: NOW });
    assert.notEqual(other.hash, d.hash, 'other words, other approval');
  });

  it('only a verified item that has not been published can be drafted, and the text has to say something', async () => {
    const p = await build();
    assert.throws(() => draftPublication({ root: p.dir, id: ID, text }), /is done; only a verified item is published/);
    const v = await verified();
    assert.throws(() => draftPublication({ root: v.dir, id: ID, text: 'ok' }), /too short/);
  });

  it('sends nothing until the user approved this text, and a changed text needs a new approval', async () => {
    const p = await verified();
    const d = draftPublication({ root: p.dir, id: ID, text, notification: 'Fixed.', now: NOW });
    await assert.rejects(publishItem({ ...common(p), id: ID, now: NOW }), (e) => e instanceof QueueError && e.message.includes(`[sting:approve ${d.approval_id}]`) && /Nothing was published/.test(e.message));
    assert.equal(calls(p, 'changelog_draft').length + calls(p, 'feedback_set_status').length, 0);

    recordApprovals(p.dir, [d.approval_id]);
    draftPublication({ root: p.dir, id: ID, text: `${text} And it is faster.`, now: NOW }); // the text moved on after the approval
    await assert.rejects(publishItem({ ...common(p), id: ID, now: NOW }), /has not approved this text/);
    assert.equal(calls(p, 'changelog_draft').length, 0);
  });

  it('publishes the approved text: changelog and notification marked as approved, the feedback resolved, the item published', async () => {
    const p = await verified();
    const d = draftPublication({ root: p.dir, id: ID, text, notification: 'Fixed for you.', now: NOW });
    recordApprovals(p.dir, [d.approval_id]);
    const r = await publishItem({ ...common(p), id: ID, now: NOW });
    assert.match(r.lines.join('\n'), /Changelog entry sent to the app \(approved: true\), with the notification\./);

    const sent = calls(p, 'changelog_draft')[0].args;
    assert.deepEqual(sent, { text, notification: 'Fixed for you.', feedback_ids: d.draft.feedback_ids, approved: true });
    assert.deepEqual(p.app.data.changelog, [sent]);
    for (const ref of d.draft.feedback_ids) assert.equal(p.app.data.feedback.find((f) => f.id === ref).status, 'resolved', ref);
    assert.equal(loadSignalCache(p.dir).records['feedback:b0'].status, 'resolved');

    const item = readItem(p.dir, ID);
    assert.ok(item.published_at);
    assert.equal(existsSync(draftFile(p.dir, ID)), false, 'the draft is not kept');
    assert.deepEqual(settleApprovals(p.dir), [], 'publishing used the approval up itself: nothing is left to settle');
    assert.equal(hasOpenApproval(p.dir, d.approval_id), false);
    await assert.rejects(publishItem({ ...common(p), id: ID, now: NOW }), /was already published/);
  });

  it('stops half way without repeating what is done: the rest goes out on the next run', async () => {
    let broken = true;
    const handlers = {
      feedback_set_status: ({ id, status }) => {
        if (broken && id === 'b1') throw new Error('database is read-only');
        return { ok: true, id, status };
      },
    };
    const p = await verified({ handlers });
    const d = draftPublication({ root: p.dir, id: ID, text, now: NOW });
    recordApprovals(p.dir, [d.approval_id]);
    await assert.rejects(publishItem({ ...common(p), id: ID, now: NOW }), (e) => /published only part of it/.test(e.message) && /feedback_set_status b1: .*read-only/.test(e.message));
    assert.equal(readItem(p.dir, ID).published_at, null, 'not published until everything went through');
    assert.deepEqual([loadDraft(p.dir, ID).done.changelog, loadDraft(p.dir, ID).done.resolved.includes('b0')], [true, true]);

    broken = false;
    await publishItem({ ...common(p), id: ID, now: NOW });
    assert.equal(calls(p, 'changelog_draft').length, 1, 'the changelog entry was not sent twice');
    assert.equal(calls(p, 'feedback_set_status').filter((c) => c.args.id === 'b0').length, 1);
    assert.ok(readItem(p.dir, ID).published_at);
  });

  it('an app with no changelog tool still gets the statuses, and the person is told to publish the text themselves', async () => {
    const p = await verified({ tools: defaultTools().filter((t) => t.name !== 'changelog_draft') });
    const d = draftPublication({ root: p.dir, id: ID, text, now: NOW });
    recordApprovals(p.dir, [d.approval_id]);
    const r = await publishItem({ ...common(p), id: ID, now: NOW });
    assert.equal(r.unavailable, true);
    assert.match(r.lines.join('\n'), /no changelog_draft tool: nothing was sent for the changelog or the notification\. Publish this text yourself:\n {2}Saving a recipe now works on tablets\./);
    assert.equal(p.app.data.feedback.find((f) => f.id === 'b0').status, 'resolved');
  });

  it('without the feedback module there is no app to publish to, and the draft stays', async () => {
    const p = await verified();
    const d = draftPublication({ root: p.dir, id: ID, text, now: NOW });
    recordApprovals(p.dir, [d.approval_id]);
    const bare = loadConfig(tmpProject()).config;
    await assert.rejects(publishItem({ root: p.dir, config: bare, id: ID, env, now: NOW }), /there is no app to publish to/);
    assert.ok(existsSync(draftFile(p.dir, ID)));
    assert.equal(readJson(draftFile(p.dir, ID), null).text, text);
  });
});
