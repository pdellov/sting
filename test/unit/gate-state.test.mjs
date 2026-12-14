// The gate's state machine (attempts, release, context request, skipping), driven with a stub Playwright
// runner so no browser is needed. Real git, real files, real hook state.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { loadApprovals, recordApprovals } from '../../scripts/lib/approvals.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { evaluateStop } from '../../scripts/lib/gate.mjs';
import { headSha } from '../../scripts/lib/git.mjs';
import { GateInfraError } from '../../scripts/lib/runner.mjs';
import { loadSession, saveSession } from '../../scripts/lib/state.mjs';
import { createGateWorkItem } from '../../scripts/lib/workitem.mjs';
import { cleanup, git, story, tmpProject, write } from '../helpers.mjs';

after(cleanup);

const test = (title, status = 'expected', errors = []) => ({ file: 'tasks-001.spec.ts', line: 3, title, group: ['tasks-001 · /tasks'], status, errors, attachments: [] });
const GREEN = [test('Adds one task'), test('Shows the empty state')];
const RED = [test('Adds one task', 'unexpected', ['Error: expect(locator).toHaveCount(expected)\n\nExpected: 1\nReceived: 2']), test('Shows the empty state')];

function project(config = '') {
  const dir = tmpProject({
    repo: true,
    config: `app:\n  url: ""\ngate:\n  max_attempts: 3\n${config}`,
    files: {
      '.sting/context/map.md': '## /tasks\n- files: src/tasks/**\n',
      '.sting/stories/tasks/tasks-001.md': story({ id: 'tasks-001' }),
      'tests/sting/tasks-001.spec.ts': '// stub',
      'src/tasks/form.js': 'export const x = 1;\n',
    },
  });
  const session = loadSession(dir, 's1');
  session.base_sha = headSha(dir);
  saveSession(dir, session);
  return dir;
}

/** A runner whose next result the test chooses. */
function stub(dir) {
  const state = { tests: GREEN, errors: [], throws: null, calls: 0 };
  const runner = async () => {
    state.calls += 1;
    if (state.throws) throw state.throws;
    return { parsed: { tests: state.tests, errors: state.errors }, durationMs: 5 };
  };
  const stop = () => evaluateStop({ root: dir, config: loadConfig(dir).config, sessionId: 's1', runner });
  return { state, stop };
}

const edit = (dir, text = '// change\n') => appendFileSync(join(dir, 'src/tasks/form.js'), text);

describe('gate state machine', () => {
  it('blocks twice, then lets Claude close on the third red with a work item (max_attempts 3)', async () => {
    const dir = project();
    const g = stub(dir);
    g.state.tests = RED;
    edit(dir);
    const one = await g.stop();
    const two = await g.stop();
    const three = await g.stop();
    assert.equal(one.action, 'block');
    assert.match(one.stderr, /attempt 1 of 3/);
    assert.equal(two.action, 'block');
    assert.match(two.stderr, /attempt 2 of 3/);
    assert.equal(three.action, 'allow');
    assert.match(three.systemMessage, /still RED after 3 attempts/);
    assert.equal(readdirSync(join(dir, '.sting/queue')).length, 1);
  });

  it('honours a different max_attempts', async () => {
    const dir = project('  max_attempts: 1\n');
    const g = stub(dir);
    g.state.tests = RED;
    edit(dir);
    assert.equal((await g.stop()).action, 'allow', 'with 1 attempt the first red already releases');
    const dir2 = project('  max_attempts: 2\n');
    const g2 = stub(dir2);
    g2.state.tests = RED;
    edit(dir2);
    assert.equal((await g2.stop()).action, 'block');
    assert.equal((await g2.stop()).action, 'allow');
  });

  it('a green run in between resets the counter', async () => {
    const dir = project();
    const g = stub(dir);
    edit(dir);
    g.state.tests = RED;
    assert.equal((await g.stop()).action, 'block');
    g.state.tests = GREEN;
    edit(dir);
    assert.equal((await g.stop()).action, 'block-json', 'green: asks for the context update');
    g.state.tests = RED;
    edit(dir);
    assert.match((await g.stop()).stderr, /attempt 1 of 3/, 'the loop starts again from 1');
  });

  it('does not re-run when nothing changed since the last green, or since it released', async () => {
    const dir = project();
    const g = stub(dir);
    edit(dir);
    await g.stop();
    const calls = g.state.calls;
    assert.deepEqual(await g.stop(), { action: 'allow' });
    assert.equal(g.state.calls, calls, 'no second Playwright run');

    const dir2 = project();
    const g2 = stub(dir2);
    g2.state.tests = RED;
    edit(dir2);
    await g2.stop();
    await g2.stop();
    await g2.stop();
    const calls2 = g2.state.calls;
    assert.deepEqual(await g2.stop(), { action: 'allow' }, 'already reported');
    assert.equal(g2.state.calls, calls2);
  });

  it('asks for the context update once per session, not on every green', async () => {
    const dir = project();
    const g = stub(dir);
    edit(dir);
    const first = await g.stop();
    assert.equal(first.action, 'block-json');
    assert.match(first.reason, /decisions\.md/);
    edit(dir);
    const second = await g.stop();
    assert.equal(second.action, 'allow');
    assert.match(second.systemMessage, /green/);
  });

  it('a change that only touches docs does not run the gate at all', async () => {
    const dir = project();
    const g = stub(dir);
    appendFileSync(join(dir, 'README.md'), 'notes\n');
    assert.deepEqual(await g.stop(), { action: 'allow' });
    assert.equal(g.state.calls, 0);
  });

  it('counts a gate that cannot run as red and says why', async () => {
    const dir = project();
    const g = stub(dir);
    g.state.throws = new GateInfraError('Playwright is not installed in this project');
    edit(dir);
    const r = await g.stop();
    assert.equal(r.action, 'block');
    assert.match(r.stderr, /could not run properly/);
    assert.match(r.stderr, /Playwright is not installed/);
  });

  it('turns report-level errors (a test file that does not compile) into red', async () => {
    const dir = project();
    const g = stub(dir);
    g.state.tests = [];
    g.state.errors = ['SyntaxError: Unexpected token'];
    edit(dir);
    const r = await g.stop();
    assert.equal(r.action, 'block');
    assert.match(r.stderr, /SyntaxError/);
  });

  it('an approved story with no test file is red, with the way out', async () => {
    const dir = project();
    const g = stub(dir);
    git(dir, 'rm', '-q', '-f', 'tests/sting/tasks-001.spec.ts');
    edit(dir);
    const r = await g.stop();
    assert.equal(r.action, 'block');
    assert.match(r.stderr, /tests\/sting\/tasks-001\.spec\.ts does not exist/);
    assert.match(r.stderr, /sting:story-to-test/);
    assert.equal(g.state.calls, 0);
  });

  it('a story with no tests in its file is red too', async () => {
    const dir = project();
    const g = stub(dir);
    g.state.tests = [];
    edit(dir);
    assert.match((await g.stop()).stderr, /no tests ran/);
  });

  it('consumes the approval of stories that went green, and only those', async () => {
    const dir = project();
    write(dir, '.sting/stories/billing/billing-001.md', story({ id: 'billing-001', area: '/billing', critical: true }));
    write(dir, 'tests/sting/billing-001.spec.ts', '// stub');
    recordApprovals(dir, ['tasks-001', 'billing-001', 'unrelated-9']);
    const g = stub(dir);
    g.state.tests = [...GREEN, { ...test('Bills'), file: 'billing-001.spec.ts', status: 'unexpected', errors: ['boom'] }];
    edit(dir);
    await g.stop();
    const a = loadApprovals(dir).approvals;
    assert.ok(a['tasks-001'].consumed_at ?? false, 'the green story is locked again') ;
    assert.equal(a['billing-001'].consumed_at, null, 'the red story stays open so the agent can finish it');
    assert.equal(a['unrelated-9'].consumed_at, null);
  });

  it('is silent outside a git repository, with one warning', async () => {
    const dir = tmpProject({ config: 'app:\n  url: ""\n', files: { '.sting/stories/t/t-1.md': story({ id: 't-1' }), 'tests/sting/t-1.spec.ts': '//' } });
    const g = stub(dir);
    const first = await g.stop();
    assert.match(first.systemMessage, /not a git repository/);
    assert.deepEqual(await g.stop(), { action: 'allow' });
  });

  it('writes a log line per run for the later status command', async () => {
    const dir = project();
    const g = stub(dir);
    edit(dir);
    await g.stop();
    const lines = readFileSync(join(dir, '.sting/cache/gate-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(lines.at(-1).result, 'green');
    assert.deepEqual(lines.at(-1).stories, ['tasks-001']);
    assert.ok(existsSync(join(dir, '.sting/cache/sessions/s1.json')));
  });
});

describe('work items', () => {
  const failure = { storyId: 'tasks-001', area: '/tasks', kind: 'story', title: 'Adds one task', message: 'Expected: 1\nReceived: 2', trace: '.sting/cache/x/trace.zip' };

  it('are only ever proposed, and carry the evidence', () => {
    const dir = project();
    const item = createGateWorkItem({ root: dir, sessionId: 'abcdef123456', attempts: 3, failures: [failure], date: new Date('2026-12-13T10:00:00Z') });
    assert.equal(item.id, 'fix-20261213-1');
    const text = readFileSync(join(dir, item.file), 'utf8');
    assert.match(text, /^status: proposed$/m);
    assert.match(text, /^type: fix$/m);
    assert.match(text, /^autonomy: manual$/m);
    assert.match(text, /trace: \.sting\/cache\/x\/trace\.zip/);
    assert.match(text, /abcdef12/);
  });

  it('are not duplicated for the same stories: the open one is updated', () => {
    const dir = project();
    const a = createGateWorkItem({ root: dir, sessionId: 's1', attempts: 3, failures: [failure], date: new Date('2026-12-13T10:00:00Z') });
    const b = createGateWorkItem({ root: dir, sessionId: 's2', attempts: 3, failures: [failure], date: new Date('2026-12-14T10:00:00Z') });
    assert.equal(b.reused, true);
    assert.equal(b.id, a.id);
    assert.equal(readdirSync(join(dir, '.sting/queue')).length, 1);
    assert.match(readFileSync(join(dir, a.file), 'utf8'), /failed again/);
    const c = createGateWorkItem({ root: dir, sessionId: 's3', attempts: 3, failures: [{ ...failure, storyId: 'other-1' }], date: new Date('2026-12-13T12:00:00Z') });
    assert.equal(c.reused, false, 'a different set of stories gets its own item');
    assert.equal(c.id, 'fix-20261213-2');
  });
});
