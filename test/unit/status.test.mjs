import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { recordApprovals } from '../../scripts/lib/approvals.mjs';
import { appendLog } from '../../scripts/lib/state.mjs';
import { buildStatus, gateSummary, renderStatus } from '../../scripts/lib/status.mjs';
import { cleanup, runScript, story, tmpProject, write } from '../helpers.mjs';

after(cleanup);

const now = new Date('2026-12-13T12:00:00Z');
const at = (daysAgo, hour = 10) => new Date(now.getTime() - daysAgo * 86_400_000 + (hour - 12) * 3_600_000).toISOString();

function project() {
  const dir = tmpProject({
    config: 'gate:\n  critical_flows: [login]\n',
    files: {
      '.sting/context/map.md': '# Map\n\n## /recipes\n- files: src/recipes/**\n\n## /reports\n- files: src/reports/**\n\n## /admin\n- files: src/admin/**\n',
      '.sting/stories/recipes/recipes-001.md': story({ id: 'recipes-001', area: '/recipes', critical: true }),
      '.sting/stories/recipes/recipes-002.md': story({ id: 'recipes-002', area: '/recipes', status: 'awaiting-fix' }),
      '.sting/stories/reports/reports-001.md': story({ id: 'reports-001', area: '/reports' }),
      '.sting/stories/billing/billing-001.md': story({ id: 'billing-001', area: '/billing', status: 'proposed' }),
      'tests/sting/recipes-001.spec.ts': '// test',
    },
  });
  const item = (id, status, extra = '') => write(dir, `.sting/queue/${id}.md`, `---\nid: ${id}\ntype: fix\nstatus: ${status}\nscore: 50\n${extra}---\nx\n`);
  item('fix-20261201-1', 'proposed');
  item('fix-20261201-2', 'approved');
  item('fix-20261201-3', 'done', 'done_at: "2026-12-05T00:00:00.000Z"\n');
  item('fix-20261201-4', 'done', 'done_at: "2026-12-05T00:00:00.000Z"\n');
  item('fix-20261201-5', 'discarded');
  return dir;
}

describe('gateSummary', () => {
  const log = [
    { at: at(3), session: 'A', result: 'red' },
    { at: at(3, 11), session: 'A', result: 'red' },
    { at: at(3, 12), session: 'A', result: 'green' },
    { at: at(2), session: 'B', result: 'red' },
    { at: at(2, 11), session: 'B', result: 'released' },
    { at: at(1), session: 'C', result: 'green' },
    { at: at(1), session: 'C', result: 'skipped' },
    { at: at(1), via: 'cli', result: 'green', stories: ['x'] },
    { at: at(60), session: 'OLD', result: 'red' },
  ];

  it('counts runs in the window, sessions that were blocked and fixed, and the last result', () => {
    const g = gateSummary(log, now);
    assert.deepEqual([g.green, g.red, g.released, g.skipped], [2, 3, 1, 1]);
    assert.equal(g.blocked_then_fixed, 1, 'session A went red and then green; B was released red; the old one is outside the window');
    assert.deepEqual(g.last, { result: 'green', at: at(1) }, 'a run from the command line is not a gate run');
  });

  it('copes with an empty or foreign log', () => {
    assert.deepEqual(gateSummary([], now), { days: 30, green: 0, red: 0, released: 0, skipped: 0, blocked_then_fixed: 0, last: null });
    assert.equal(gateSummary([{ nonsense: true }, { at: 5 }], now).green, 0);
  });
});

describe('buildStatus and renderStatus', () => {
  it('reports coverage per area, critical flows, the queue and what is pending', () => {
    const dir = project();
    recordApprovals(dir, ['recipes-002']);
    appendLog(dir, 'gate-log.jsonl', { session: 'A', result: 'red' });
    appendLog(dir, 'gate-log.jsonl', { session: 'A', result: 'green' });
    const s = buildStatus({ root: dir, config: loadConfig(dir).config });
    const area = (name) => s.areas.find((a) => a.area === name);
    assert.deepEqual([area('/recipes').approved, area('/recipes').awaiting_fix, area('/recipes').with_test, area('/recipes').critical], [1, 1, 1, true]);
    assert.deepEqual([area('/reports').approved, area('/reports').with_test], [1, 0]);
    assert.equal(area('/admin').approved, 0);
    assert.equal(area('/billing').mapped, false);
    assert.deepEqual(s.flows, [{ flow: 'login', stories: 0, approved: 0 }]);
    assert.deepEqual(s.stories, { approved: 2, awaiting_fix: 1, proposed: 1 });
    assert.equal(s.queue.counts.done, 2);
    assert.equal(s.gate.blocked_then_fixed, 1, 'session A went red and then green');
    assert.deepEqual(s.approvals.map((a) => a.id), ['recipes-002']);
    assert.equal(s.signals.enabled, false);

    const text = renderStatus(s);
    assert.match(text, /^# Sting status/);
    assert.match(text, /2 of 4 areas have an approved story · 2 approved, 1 awaiting a fix, 1 proposed\./);
    assert.match(text, /- \/recipes: 1 approved, 1 awaiting fix \(critical\)/);
    assert.match(text, /- \/reports: 1 approved \(1 test file missing\)/);
    assert.match(text, /- \/admin: NO STORIES/);
    assert.match(text, /- \/billing: 0 approved, 1 proposed \(not in map\.md\)|- \/billing: 1 proposed \(not in map\.md\)/);
    assert.match(text, /- login: NO APPROVED STORY/);
    assert.match(text, /1 proposed · 1 approved · 2 done · 1 discarded/);
    assert.match(text, /Open approvals: recipes-002 \(until /);
    assert.match(text, /No signal source is switched on/);
    assert.match(text, /Not available yet: scheduled and night runs/);
  });

  it('shows signal health when sources are on, including a source that fails', () => {
    const dir = project();
    write(dir, '.sting/config.yml', 'signals:\n  feedback: module\n');
    write(dir, '.sting/cache/signals/records.json', JSON.stringify({ version: 1, records: {}, fetched: { feedback_list: at(0) }, errors: { friction_list: { message: 'cannot reach http://x/mcp', at: at(0) } } }));
    const text = renderStatus(buildStatus({ root: dir, config: loadConfig(dir).config, now }));
    assert.match(text, /0 open signals in 0 groups/);
    assert.match(text, /Last fetch: feedback_list 2026-12-13/);
    assert.match(text, /PROBLEM friction_list: cannot reach/);
  });

  it('flags groups that came back clearly bigger after their item was verified', () => {
    const dir = project();
    write(dir, '.sting/config.yml', 'signals:\n  feedback: module\n');
    write(dir, '.sting/queue/fix-20261201-3.md', '---\nid: fix-20261201-3\ntype: fix\nstatus: verified\nverified_at: "2026-12-05T00:00:00.000Z"\nusers: 1\ncount: 1\ngroup_keys: ["recipes|feedback-bug|bug"]\n---\nx\n');
    const rec = (id, user) => ({ id: `feedback:${id}`, ref: id, source: 'feedback', area: '/recipes', kind: 'bug', text: 'again', user_id: user, role: null, evidence: [], count: 1, users: 1, first_seen: at(1), last_seen: at(1), status: 'new' });
    write(dir, '.sting/cache/signals/records.json', JSON.stringify({ version: 1, records: { 'feedback:x': rec('x', 'u1'), 'feedback:y': rec('y', 'u2') }, fetched: {}, errors: {} }));
    const s = buildStatus({ root: dir, config: loadConfig(dir).config, now });
    assert.equal(s.queue.regressions, 1);
    assert.match(renderStatus(s), /1 problem came back after being verified as fixed/);
  });
});

describe('autonomy, quarantine and releases in the report', () => {
  it('says what is queued, running and waiting for review, and the limits that keep a fix small', () => {
    const dir = project();
    const item = (id, status, extra = '') => write(dir, `.sting/queue/${id}.md`, `---\nid: ${id}\ntype: fix\nstatus: ${status}\nautonomy: auto\nscore: 50\n${extra}---\nx\n`);
    item('fix-20261202-1', 'approved');
    item('fix-20261202-2', 'in-progress');
    item('fix-20261202-3', 'in-pr', 'pr: "https://github.example/o/r/pull/9"\n');
    item('fix-20261202-4', 'in-pr');
    const s = buildStatus({ root: dir, config: loadConfig(dir).config, now });
    assert.deepEqual([s.autonomy.queued, s.autonomy.running], [['fix-20261202-1'], ['fix-20261202-2']]);
    assert.deepEqual(s.autonomy.in_pr.map((p) => p.id), ['fix-20261202-3', 'fix-20261202-4']);
    const text = renderStatus(s);
    assert.match(text, /## Autonomous fixes\nQueued, built at the start of the next session: fix-20261202-1\./);
    assert.match(text, /In progress .*: fix-20261202-2\./);
    assert.match(text, /Waiting for your review: fix-20261202-3 · https:\/\/github\.example\/o\/r\/pull\/9/);
    assert.match(text, /fix-20261202-4 · branch only \(no pull request could be opened\)/);
    assert.match(text, /A fix stays small at up to 5 files and 200 lines; at most 2 run at once\. Nothing is ever merged for you\./);
    assert.match(text, /2 in-pr/);
  });

  it('says plainly when nothing runs on its own', () => {
    assert.match(renderStatus(buildStatus({ root: project(), config: loadConfig(project()).config, now })), /None queued or running\. A fix runs on its own only when you allow it/);
  });

  it('lists the tests set aside and the ones that are flipping', () => {
    const dir = project();
    write(dir, '.sting/quarantine.md', '# Quarantined tests\n\n- recipes-001 | "Saving works" | 2026-12-01 | fix-20261201-9\n');
    write(dir, '.sting/cache/flaky.json', JSON.stringify({ version: 1, tests: { 'reports-001::Totals add up': { story: 'reports-001', title: 'Totals add up', at: [at(3), at(1)] } } }));
    const s = buildStatus({ root: dir, config: loadConfig(dir).config, now });
    assert.deepEqual(s.quarantine.entries.map((e) => [e.story, e.title]), [['recipes-001', 'Saving works']]);
    const text = renderStatus(s);
    assert.match(text, /## Quarantine\n1 test set aside: the gate does not run it, so it guards nothing until fixed\.\n- recipes-001 › Saving works · since 2026-12-01 · fix-20261201-9/);
    assert.match(text, /Flipped but not set aside yet \(3 flips in 30 days sets one aside\): reports-001 › Totals add up \(2\)\./);
    assert.match(renderStatus(buildStatus({ root: project(), config: loadConfig(project()).config, now })), /No test is set aside\./);
  });

  it('follows the latest release, what is done but not out, and what waits to be checked', () => {
    const dir = project();
    write(dir, '.sting/queue/fix-20261201-6.md', '---\nid: fix-20261201-6\ntype: fix\nstatus: released\nrelease: 1.4.0\nreleased_at: "2026-12-10T00:00:00.000Z"\n---\nx\n');
    write(dir, '.sting/queue/fix-20261201-7.md', '---\nid: fix-20261201-7\ntype: fix\nstatus: verified\n---\nx\n');
    write(dir, '.sting/releases/1.3.0.md', '---\nversion: 1.3.0\nreleased_at: "2026-11-01T00:00:00.000Z"\n---\n');
    write(dir, '.sting/releases/1.4.0.md', '---\nversion: 1.4.0\ntested_at: "2026-12-09T00:00:00.000Z"\nresult: pass\nagainst: local\nreleased_at: "2026-12-10T00:00:00.000Z"\n---\n');
    const s = buildStatus({ root: dir, config: loadConfig(dir).config, now });
    assert.equal(s.releases.latest.version, '1.4.0');
    const text = renderStatus(s);
    assert.match(text, /## Releases\nLatest: 1\.4\.0 · tested PASS 2026-12-09 · released 2026-12-10\./);
    assert.match(text, /2 items done and not in a release yet · 1 item released and waiting to be checked \(200 sessions after release are needed to judge by what users did\) · 1 verified\./);
    assert.match(text, /- fix-20261201-6 · 1\.4\.0 · released 2026-12-10/);
    assert.match(renderStatus(buildStatus({ root: project(), config: loadConfig(project()).config, now })), /No release recorded yet\./);
  });
});

describe('status.mjs', () => {
  it('prints the report, as text or JSON, and rejects stray arguments', async () => {
    const dir = project();
    const text = await runScript(dir, 'status.mjs');
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^# Sting status/);
    const json = await runScript(dir, 'status.mjs', ['--json']);
    assert.equal(json.json.stories.approved, 2);
    assert.equal((await runScript(dir, 'status.mjs', ['whatever'])).code, 2);
  });
});
