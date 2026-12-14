import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { loadApprovals } from '../../scripts/lib/approvals.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { abandonFix, claimFix, syncFixes } from '../../scripts/lib/fix.mjs';
import { protectedConfigChanges } from '../../scripts/lib/guard-rules.mjs';
import { afterRun, buildProposalsPr, needsLocalApp, nightSummary, planNight, proposeNight, runWithApp, saveLog, syncProposals } from '../../scripts/lib/night.mjs';
import { QueueError, readItem, storiesToWrite } from '../../scripts/lib/queue.mjs';
import { remoteBranches } from '../../scripts/lib/worktree.mjs';
import { renderWorkflow, writeWorkflow } from '../../scripts/lib/workflow.mjs';
import { cleanup, git, runScript, story, tmpProject, write } from '../helpers.mjs';

// Night mode without a network: real git (with a bare repository standing in for GitHub), and a stand-in for `gh`.
after(cleanup);

const NOW = new Date('2026-12-14T01:17:00Z');
const CONFIG = 'language: en\nsignals:\n  feedback: module\nnightly:\n  enabled: true\n  max_prs: 2\n';
const STORY = '.sting/stories/recipes/recipes-001.md';

const itemText = (id, o = {}) => {
  const fields = { id, type: 'fix', status: 'approved', autonomy: 'auto', title: `"Fix ${id}"`, area: '/recipes', stories: '[recipes-001]', score: 50, users: 2, count: 3, created: '2026-12-13', ...o };
  const head = Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join('\n');
  return `---\n${head}\n---\nWhat is wrong.\n\n## Proposed criteria\n- Saving on a narrow screen → the recipe is stored\n`;
};

/** A project that is a git repository with a bare `origin`, one story and its test committed, and the given queue items. */
function project({ config = CONFIG, items = {}, storyStatus = 'awaiting-fix', commit = true } = {}) {
  const dir = tmpProject({
    config,
    files: {
      [STORY]: story({ id: 'recipes-001', area: '/recipes', status: storyStatus }),
      'tests/sting/recipes-001.spec.ts': '// test\n',
      'tests/sting/_sting.ts': '// support\n',
      'src/save.js': 'export const save = () => 1;\n',
      'package.json': '{"name":"app"}\n',
    },
  });
  for (const [id, o] of Object.entries(items)) write(dir, `.sting/queue/${id}.md`, itemText(id, o));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  const origin = mkdtempSync(join(tmpdir(), 'sting-origin-'));
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  git(dir, 'remote', 'add', 'origin', origin);
  if (commit) {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
    git(dir, 'push', '-q', '-u', 'origin', 'main');
  }
  return { dir, origin };
}

const plan = (dir, { remote = new Set(), open = [], prs = [] } = {}) =>
  planNight({ root: dir, config: loadConfig(dir).config, listRemote: () => remote, listOpenPrs: () => open, prsFor: () => prs });

describe('night: what tonight does', () => {
  it('does nothing while night mode is off', () => {
    const { dir } = project({ config: 'language: en\nsignals:\n  feedback: module\n', items: { 'fix-20261213-1': {} } });
    const p = plan(dir);
    assert.equal(p.enabled, false);
    assert.equal(p.triage, false);
    assert.deepEqual(p.fixes, []);
  });

  it('runs triage when a source is on, builds the best fixes first and stops at nightly.max_prs', () => {
    const { dir } = project({ items: { 'fix-20261213-1': { score: 10 }, 'fix-20261213-2': { score: 90 }, 'fix-20261213-3': { score: 50 } } });
    const p = plan(dir);
    assert.equal(p.triage, true);
    assert.deepEqual(p.fixes.map((f) => f.id), ['fix-20261213-2', 'fix-20261213-3']);
    assert.deepEqual(p.skipped, [{ id: 'fix-20261213-1', why: "over tonight's limit of 2" }]);
  });

  it('does not ask for triage when no source is on, or while an earlier proposals pull request is still open', () => {
    const off = project({ config: 'language: en\nnightly:\n  enabled: true\n' });
    assert.equal(plan(off.dir).triage, false);
    assert.match(plan(off.dir).triage_note, /no signal source/);
    const { dir } = project();
    const p = plan(dir, { open: [{ url: 'https://github.example/o/r/pull/3', branch: 'sting/proposals-20261213-0117' }, { url: 'https://github.example/o/r/pull/4', branch: 'feature/x' }] });
    assert.equal(p.triage, false);
    assert.match(p.triage_note, /pull\/3/);
  });

  it('leaves alone a fix that was already built: its branch is on origin, a pull request exists, its story is merged, or it is not committed', () => {
    const items = { 'fix-20261213-1': {}, 'fix-20261213-2': {} };
    const a = project({ items });
    assert.match(plan(a.dir, { remote: new Set(['sting/fix-20261213-1']) }).skipped.find((s) => s.id === 'fix-20261213-1').why, /already on origin/);
    assert.deepEqual(plan(a.dir, { remote: new Set(['sting/fix-20261213-1']) }).fixes.map((f) => f.id), ['fix-20261213-2']);
    assert.match(plan(a.dir, { prs: [{ url: 'https://github.example/o/r/pull/9', state: 'merged' }] }).skipped[0].why, /pull request/);
    const merged = project({ items, storyStatus: 'approved' });
    assert.match(plan(merged.dir).skipped[0].why, /story is already approved/);
    const dirty = project({ items });
    write(dirty.dir, STORY, story({ id: 'recipes-001', area: '/recipes', status: 'awaiting-fix', criteria: ['changed → not committed'] }));
    assert.match(plan(dirty.dir).skipped[0].why, /not committed/);
    assert.deepEqual(plan(dirty.dir).fixes, []);
  });
});

describe('night: the proposals pull request', () => {
  const proposal = (dir, id, o = {}) => write(dir, `.sting/queue/${id}.md`, itemText(id, { status: 'proposed', autonomy: 'manual', ...o }));

  it('puts only tonight\'s proposals on a branch of their own, opens the pull request and returns to the branch it started on', () => {
    const { dir } = project();
    proposal(dir, 'fix-20261214-1', { title: '"Cannot save <b>x</b> (anna@example.com)"' });
    write(dir, 'src/unrelated.js', 'export const x = 1;\n');
    const calls = [];
    const r = proposeNight({ root: dir, now: NOW, open: (o) => { calls.push(o); return { url: 'https://github.example/o/r/pull/12' }; } });
    assert.equal(r.outcome, 'opened');
    assert.equal(r.branch, 'sting/proposals-20261214-0117');
    assert.equal(git(dir, 'branch', '--show-current').stdout.trim(), 'main');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].base, 'main');
    assert.equal(git(dir, 'show', '--name-only', '--format=', r.branch).stdout.trim(), '.sting/queue/fix-20261214-1.md');
    assert.match(git(dir, 'show', `${r.branch}:.sting/queue/fix-20261214-1.md`).stdout, /proposal_branch: sting\/proposals-20261214-0117/);
    assert.ok(existsSync(join(dir, 'src/unrelated.js')), 'what else was in the working tree is left where it was');
    assert.match(calls[0].body, /Merging this pull request approves every proposal in it/);
    assert.doesNotMatch(calls[0].title + calls[0].body, /<b>|anna@example\.com/);
  });

  it('says so when no pull request could be opened, and keeps the proposals on their branch', () => {
    const { dir } = project();
    proposal(dir, 'fix-20261214-1');
    const r = proposeNight({ root: dir, now: NOW, open: () => ({ url: null, why: 'GitHub Actions is not permitted to create pull requests' }) });
    assert.equal(r.outcome, 'branch-only');
    assert.match(r.why, /not permitted/);
    assert.equal(git(dir, 'branch', '--list', r.branch).stdout.includes(r.branch), true);
    assert.equal(git(dir, 'branch', '--show-current').stdout.trim(), 'main');
  });

  it('proposes nothing when triage wrote nothing new: a proposal that was already committed (from a session, or from an earlier night) is not put in again', () => {
    for (const extra of [{}, { proposal_branch: 'sting/proposals-20261213-0117' }]) {
      const { dir } = project({ items: { 'fix-20261213-1': { status: 'proposed', autonomy: 'manual', ...extra } } });
      assert.equal(proposeNight({ root: dir, now: NOW, open: () => assert.fail('no pull request is needed') }).outcome, 'none');
    }
  });

  it('builds a description from facts only, one section per proposal', () => {
    const { dir } = project();
    proposal(dir, 'fix-20261214-1');
    proposal(dir, 'fix-20261214-2', { type: 'feature' });
    const text = buildProposalsPr({ items: [readItem(dir, 'fix-20261214-1'), readItem(dir, 'fix-20261214-2')], now: NOW });
    assert.match(text.title, /2 proposals \(2026-12-14\)/);
    assert.match(text.body, /### `fix-20261214-1` · fix/);
    assert.match(text.body, /### `fix-20261214-2` · feature/);
    assert.match(text.body, /Saving on a narrow screen → the recipe is stored/);
  });
});

describe('night: merging the proposals pull request is the approval', () => {
  const BRANCH = 'sting/proposals-20261214-0117';
  const merged = (o = {}) => [{ url: 'https://github.example/o/r/pull/12', state: 'merged', mergedBy: { login: 'maintainer', bot: false }, files: ['.sting/queue/fix-20261214-1.md'], ...o }];
  const waiting = () => project({ items: { 'fix-20261214-1': { status: 'proposed', autonomy: 'manual', proposal_branch: BRANCH, stories: '[recipes-002]' } } });

  it('approves the item when a person merged it, and leaves its story to be written', () => {
    const { dir } = waiting();
    const changes = syncProposals({ root: dir, now: NOW, prsFor: () => merged() });
    assert.deepEqual(changes.map((c) => [c.id, c.to]), [['fix-20261214-1', 'approved']]);
    const item = readItem(dir, 'fix-20261214-1');
    assert.equal(item.status, 'approved');
    assert.equal(item.approved_via, 'pull-request');
    assert.equal(item.autonomy, 'manual', 'a merge never allows an unattended build');
    assert.deepEqual(storiesToWrite(dir, item), ['recipes-002']);
    const { approvals } = loadApprovals(dir);
    assert.ok(approvals['fix-20261214-1'].consumed_at, 'the item\'s approval is used up at once, like any other');
    assert.equal(approvals['recipes-002'].consumed_at, null, 'the story\'s stays open, so that the story and its test can be written');
    assert.equal(approvals['recipes-002'].via, 'pull-request');
  });

  it('finds the item among the pull request\'s files when the project sits in a folder of the repository', () => {
    const { dir } = waiting();
    const sub = join(dir, 'web');
    mkdirSync(sub);
    git(dir, 'mv', '.sting', 'web/.sting');
    git(dir, 'commit', '-qm', 'move');
    assert.deepEqual(syncProposals({ root: sub, now: NOW, prsFor: () => merged() }), [], 'GitHub lists the path from the repository root');
    const changes = syncProposals({ root: sub, now: NOW, prsFor: () => merged({ files: ['web/.sting/queue/fix-20261214-1.md'] }) });
    assert.deepEqual(changes.map((c) => c.to), ['approved']);
  });

  it('does not approve when a bot merged it, when it is closed, when the item was not among its files, or when GitHub names nobody', () => {
    for (const prs of [merged({ mergedBy: { login: 'github-actions', bot: true } }), merged({ state: 'closed' }), merged({ files: ['README.md'] }), merged({ mergedBy: null })]) {
      const { dir } = waiting();
      syncProposals({ root: dir, now: NOW, prsFor: () => prs });
      assert.equal(readItem(dir, 'fix-20261214-1').status, 'proposed');
    }
  });

  it('is part of `fix.mjs sync`, through the GitHub CLI', async () => {
    const { dir } = waiting();
    const bin = mkdtempSync(join(tmpdir(), 'sting-gh-'));
    const answer = JSON.stringify([{ url: 'https://github.example/o/r/pull/12', state: 'MERGED', createdAt: '2026-12-14T01:20:00Z', mergedBy: { id: 'x', is_bot: false, login: 'maintainer', name: 'P' }, files: [{ path: '.sting/queue/fix-20261214-1.md', additions: 1, deletions: 0 }] }]);
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node\nconst a = process.argv.slice(2);\nif (a[0] === '--version') { console.log('gh version 0.0-test'); process.exit(0); }\nif (a[0] === 'pr' && a[1] === 'list' && a.includes('--head')) { console.log(${JSON.stringify(answer)}); process.exit(0); }\nconsole.log('[]');\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    const r = await runScript(dir, 'fix.mjs', ['sync'], { env: { PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /fix-20261214-1 → approved \(the pull request was merged by maintainer/);
  });
});

describe('night: fixes built on the CI machine', () => {
  it('takes a pull request found on GitHub for an approved autonomous fix into the queue, and nothing older', () => {
    const { dir } = project({ items: { 'fix-20261213-1': { approved_at: '2026-12-13' } } });
    const found = (created) => () => [{ url: 'https://github.example/o/r/pull/21', created, state: 'open', mergedBy: null, files: [] }];
    assert.deepEqual(syncFixes({ root: dir, now: NOW, prsFor: found('2026-12-01'), prState: () => 'open' }), []);
    assert.equal(readItem(dir, 'fix-20261213-1').status, 'approved');
    const changes = syncFixes({ root: dir, now: NOW, prsFor: found('2026-12-14'), prState: () => 'open' });
    assert.deepEqual(changes, [{ id: 'fix-20261213-1', to: 'in-pr' }]);
    const item = readItem(dir, 'fix-20261213-1');
    assert.equal(item.status, 'in-pr');
    assert.equal(item.pr, 'https://github.example/o/r/pull/21');
    assert.deepEqual(syncFixes({ root: dir, now: NOW, offline: true, prsFor: () => assert.fail('offline never asks') }), []);
  });

  it('refuses to claim a fix whose branch is already on origin', () => {
    const { dir } = project({ items: { 'fix-20261213-1': {} } });
    git(dir, 'push', '-q', 'origin', 'main:refs/heads/sting/fix-20261213-1');
    assert.deepEqual([...remoteBranches(dir, 'sting/*')], ['sting/fix-20261213-1']);
    assert.throws(() => claimFix({ root: dir, id: 'fix-20261213-1', now: NOW }), /already exists on origin/);
    assert.equal(readItem(dir, 'fix-20261213-1').status, 'approved');
  });

  it('stops a run that was cut off, saves its work as a commit and pushes the branch, because the machine is about to go away', () => {
    const { dir, origin } = project({ items: { 'fix-20261213-1': {} } });
    const c = claimFix({ root: dir, id: 'fix-20261213-1', now: NOW });
    assert.equal(c.outcome, 'claimed');
    write(c.tree, 'src/save.js', 'export const save = () => 2; // half way\n');
    const r = afterRun({ root: dir, id: 'fix-20261213-1', now: NOW });
    assert.equal(r.outcome, 'abandoned');
    assert.equal(r.pushed, 'sting/fix-20261213-1');
    assert.match(git(origin, 'show', 'sting/fix-20261213-1:src/save.js').stdout, /half way/);
    assert.equal(readItem(dir, 'fix-20261213-1').status, 'approved');
  });

  it('keeps a fix that the worker gave up by itself, with its reason, so that the next night does not build it again', () => {
    for (const edited of [true, false]) {
      const { dir } = project({ items: { 'fix-20261213-1': {} } });
      const c = claimFix({ root: dir, id: 'fix-20261213-1', now: NOW });
      if (edited) write(c.tree, 'src/save.js', 'export const save = () => 2; // a try\n');
      abandonFix({ root: dir, id: 'fix-20261213-1', reason: 'the problem does not reproduce', now: NOW });
      const r = afterRun({ root: dir, id: 'fix-20261213-1', now: NOW });
      assert.deepEqual([r.outcome, r.reason, r.pushed], ['abandoned', 'the problem does not reproduce', 'sting/fix-20261213-1'], `edited: ${edited}`);
      assert.equal(remoteBranches(dir, 'sting/*').size, 1);
      git(dir, 'checkout', '--', '.sting/queue'); // the next night starts from a fresh clone, where the item is still waiting as autonomous
      assert.match(plan(dir, { remote: remoteBranches(dir, 'sting/*') }).skipped[0].why, /already on origin/, 'the next night leaves it alone');
      saveLog(dir, { plan: plan(dir), fixes: { [r.id]: r } }, { reset: true });
      assert.match(nightSummary(dir), /abandoned: the problem does not reproduce \(its work is on branch sting\/fix-20261213-1\)/);
    }
  });

  it('pushes nothing of a run that changed what a fix must never touch, but marks the fix as tried with an empty branch', () => {
    const { dir, origin } = project({ items: { 'fix-20261213-1': {} } });
    const c = claimFix({ root: dir, id: 'fix-20261213-1', now: NOW });
    write(c.tree, 'src/save.js', 'export const save = () => 2;\n');
    write(c.tree, '.github/workflows/steal.yml', 'on: push\n');
    const r = afterRun({ root: dir, id: 'fix-20261213-1', now: NOW });
    assert.equal(r.outcome, 'abandoned');
    assert.equal(r.pushed, null);
    assert.match(r.push_failed, /\.github\/workflows\/steal\.yml.*none of its work was pushed.*delete that branch/);
    const tip = git(origin, 'rev-parse', 'sting/fix-20261213-1').stdout.trim();
    assert.equal(tip, git(dir, 'rev-parse', 'main').stdout.trim(), 'the branch is the commit it started from, nothing more');
    git(dir, 'checkout', '--', '.sting/queue');
    assert.match(plan(dir, { remote: remoteBranches(dir, 'sting/*') }).skipped[0].why, /already on origin/);
  });

  it('reports a fix that was never started as not started, and writes the night\'s summary', () => {
    const { dir } = project({ items: { 'fix-20261213-1': {} } });
    assert.equal(afterRun({ root: dir, id: 'fix-20261213-1', now: NOW }).outcome, 'not-started');
    saveLog(dir, { plan: plan(dir), proposals: { outcome: 'opened', url: 'https://github.example/o/r/pull/12', ids: ['fix-20261214-1'] }, fixes: { 'fix-20261213-1': { id: 'fix-20261213-1', outcome: 'not-started' } } }, { reset: true });
    const text = nightSummary(dir);
    assert.match(text, /Opened https:\/\/github\.example\/o\/r\/pull\/12 with 1 proposal/);
    assert.match(text, /`fix-20261213-1`: not-started/);
  });
});

describe('night: the app that triage reads its signals from', () => {
  const cfg = (extra = '', sources = '  feedback: module\n') => loadConfig(tmpProject({ config: `language: en\napp:\n  url: http://localhost:3000\n  start: "node server.mjs"\nsignals:\n${sources}${extra}` })).config;
  const REMOTE = '  source:\n    url: https://app.example.test/mcp\n';
  const quiet = () => {};

  it('needs the app only when an app module is on and its address is a local one', () => {
    assert.equal(needsLocalApp(cfg()), true, 'the default address is the app\'s own');
    assert.equal(needsLocalApp(cfg('  source:\n    url: http://127.0.0.1:4000/mcp\n')), true);
    assert.equal(needsLocalApp(cfg(REMOTE)), false);
    assert.equal(needsLocalApp(cfg('', '  replay: posthog\n')), false, 'PostHog is read over the network');
    assert.equal(needsLocalApp(cfg('', '  feedback: none\n')), false, 'no source at all');
  });

  it('starts the app, runs the command, stops the app, and passes the exit code on', async () => {
    const calls = [];
    const ensure = async (o) => {
      calls.push(['start', o.isolated]);
      return { started: true, url: 'http://localhost:3000', stop: async () => calls.push(['stop']) };
    };
    assert.equal(await runWithApp({ root: tmpdir(), config: cfg(), command: [process.execPath, '-e', 'process.exit(3)'], ensure, log: quiet }), 3);
    assert.deepEqual(calls, [['start', false], ['stop']]);
  });

  it('leaves the app alone when the signals come from elsewhere, and still runs the command when the app cannot start', async () => {
    const logs = [];
    const never = async () => assert.fail('no app is needed');
    assert.equal(await runWithApp({ root: tmpdir(), config: cfg(REMOTE), command: [process.execPath, '-e', ''], ensure: never, log: quiet }), 0);
    const broken = async () => {
      throw new Error('app.start exited with code 1\nmore');
    };
    assert.equal(await runWithApp({ root: tmpdir(), config: cfg(), command: [process.execPath, '-e', ''], ensure: broken, log: (m) => logs.push(m) }), 0);
    assert.match(logs.join('\n'), /app could not be started.*app\.start exited with code 1/);
    assert.ok(!/more/.test(logs.join('\n')), 'one line of the reason');
    const up = async () => ({ started: false, url: 'http://localhost:3000', stop: async () => {} });
    assert.equal(await runWithApp({ root: tmpdir(), config: cfg(), command: ['/no/such/command'], ensure: up, log: quiet }), 127);
  });

  it('from the command line, with the real runner: the command finds the app running, and it is gone afterwards', async () => {
    const port = await new Promise((resolve) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const { port: free } = s.address();
        s.close(() => resolve(free));
      });
    });
    const url = `http://127.0.0.1:${port}`;
    const dir = tmpProject({
      config: `language: en\napp:\n  url: ${url}\n  start: "node server.mjs ${port}"\n  start_timeout: 20\nsignals:\n  feedback: module\n`,
      files: { 'server.mjs': "import { createServer } from 'node:http';\ncreateServer((req, res) => res.end('ok')).listen(Number(process.argv[2]), '127.0.0.1');\n" },
    });
    const ask = `fetch(${JSON.stringify(url)}).then((r) => { console.log('the app said ' + r.status); process.exit(0); }, () => process.exit(5));`;
    const r = await runScript(dir, 'night.mjs', ['with-app', '--', process.execPath, '-e', ask]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /the app said 200/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await fetch(url, { signal: AbortSignal.timeout(1000) }).then(() => 'up', () => 'down');
    assert.equal(after, 'down', 'the app was stopped');
    const failing = await runScript(dir, 'night.mjs', ['with-app', '--', process.execPath, '-e', 'process.exit(4)']);
    assert.equal(failing.code, 4, 'the command\'s own exit code');
    assert.equal((await runScript(dir, 'night.mjs', ['with-app'])).code, 2, 'a command is needed after --');
  });
});

describe('night: the workflow file and the settings behind it', () => {
  const { config } = loadConfig(tmpProject({ config: 'language: en\napp:\n  test_users:\n    admin: STING_ADMIN\nsignals:\n  feedback: module\n  source:\n    token_env: STING_SIGNALS_TOKEN\n' }));
  const base = { kind: 'night', config, root: tmpdir(), repo: 'owner/sting', ref: 'v0.4.0', install: 'npm ci' };

  it('names the secrets it reads and never writes a value', () => {
    const text = renderWorkflow(base);
    for (const name of ['ANTHROPIC_API_KEY', 'STING_ADMIN', 'STING_SIGNALS_TOKEN']) assert.match(text, new RegExp(`${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`));
    assert.match(text, /cron: "17 1 \* \* \*"/);
    assert.match(text, /STING_REF: v0\.4\.0/);
    assert.doesNotMatch(text, /__[A-Z]+__/);
    assert.match(renderWorkflow({ ...base, auth: 'oauth' }), /CLAUDE_CODE_OAUTH_TOKEN: \$\{\{ secrets\.CLAUDE_CODE_OAUTH_TOKEN \}\}/);
  });

  it('refuses values that would not be safe in a file a CI machine runs', () => {
    for (const bad of [{ repo: 'not a repo' }, { ref: 'v1;rm -rf /' }, { ref: '../x' }, { ref: 'f7ca33b' }, { cron: '* * *' }, { install: 'npm ci\nrm -rf /' }, { install: 'echo ${{ secrets.X }}' }, { auth: 'password' }, { kind: 'x' }]) {
      assert.throws(() => renderWorkflow({ ...base, ...bad }), QueueError, JSON.stringify(bad));
    }
    assert.throws(() => renderWorkflow({ ...base, install: undefined, root: mkdtempSync(join(tmpdir(), 'sting-nopkg-')) }), /no package\.json/);
  });

  it('takes a full commit or a tag as the version, and a project at the root of its repository only', () => {
    assert.match(renderWorkflow({ ...base, ref: 'a'.repeat(40) }), /STING_REF: a{40}/);
    assert.match(renderWorkflow({ ...base, ref: 'sting--v0.4.0' }), /STING_REF: sting--v0\.4\.0/, 'the tag `claude plugin tag` makes');
    const repo = tmpProject({ repo: true, files: { 'web/package.json': '{}' } });
    assert.match(renderWorkflow({ ...base, root: repo }), /STING_REF/);
    assert.throws(() => renderWorkflow({ ...base, root: join(repo, 'web') }), /folder of its repository \(web\/\).*needs the project at the root/);
  });

  it('keeps a failed step from stopping the ones that do not depend on it, and gives every run of Claude a time limit', () => {
    const text = renderWorkflow(base);
    assert.equal((text.match(/claude -p/g) ?? []).length, (text.match(/timeout \d+m claude -p/g) ?? []).length, 'every call is behind `timeout`');
    for (const name of ['Open the proposals pull request', 'Build the approved fixes']) {
      assert.match(text, new RegExp(`name: ${name}\\n\\s+if: \\$\\{\\{ !cancelled\\(\\) && .*steps\\.tools\\.outcome == 'success' \\}\\}`), name);
    }
  });

  it('writes the file, and does not replace one that differs without --force', () => {
    const dir = tmpProject();
    const text = renderWorkflow({ ...base, root: dir });
    assert.equal(writeWorkflow({ root: dir, kind: 'night', text }), '.github/workflows/sting-nightly.yml');
    writeFileSync(join(dir, '.github/workflows/sting-nightly.yml'), `${text}# edited\n`);
    assert.throws(() => writeWorkflow({ root: dir, kind: 'night', text }), /already exists and is different/);
    writeWorkflow({ root: dir, kind: 'night', text, force: true });
    assert.equal(readFileSync(join(dir, '.github/workflows/sting-nightly.yml'), 'utf8'), text);
  });

  it('the command line writes the file and lists the secret names (and only names) to create', async () => {
    const dir = tmpProject({ config: 'language: en\napp:\n  test_users:\n    admin: STING_ADMIN\n', files: { 'package-lock.json': '{}' } });
    const r = await runScript(dir, 'workflow.mjs', ['night', '--repo', 'owner/sting', '--ref', 'v0.4.0', '--cron', '17 4 * * *', '--auth', 'oauth', '--write']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Wrote \.github\/workflows\/sting-nightly\.yml/);
    assert.match(r.stdout, /CLAUDE_CODE_OAUTH_TOKEN/);
    assert.match(r.stdout, /STING_ADMIN/);
    assert.match(r.stdout, /Allow GitHub Actions to create and approve pull requests/);
    const text = readFileSync(join(dir, '.github/workflows/sting-nightly.yml'), 'utf8');
    assert.match(text, /cron: "17 4 \* \* \*"/);
    assert.match(text, /npm ci/, 'the install command comes from the lock file');
    assert.equal((await runScript(dir, 'workflow.mjs', ['night', '--repo', 'owner/sting', '--write'])).code, 1, 'a different file already there is not replaced');
    assert.equal((await runScript(dir, 'workflow.mjs', ['night', '--write'])).code, 1, 'the Sting repository has to be named');
  });

  it('renders the pull-request check too', () => {
    const text = renderWorkflow({ ...base, kind: 'suite', branch: 'release' });
    assert.match(text, /branches: \[release\]/);
    assert.match(text, /release\.mjs" test "pr-\$\{\{ github\.event\.number \}\}"/);
    assert.doesNotMatch(text, /ANTHROPIC_API_KEY/);
  });

  it('has to be told which Sting version to run, and never takes the newest by itself', () => {
    for (const ref of [undefined, '']) assert.throws(() => renderWorkflow({ ...base, ref }), /--ref/);
    assert.throws(() => renderWorkflow({ ...base, kind: 'suite', ref: undefined }), /--ref/);
  });

  it('gives each step only the secrets it needs: none to the ones that install dependencies', () => {
    const text = renderWorkflow(base);
    const [head, steps] = text.split('\n    steps:\n');
    assert.doesNotMatch(head.replace(/GH_TOKEN:.*\n/, ''), /secrets\./, 'the job-level environment holds no secret but the GitHub token');
    const step = (name) => steps.split(/\n {6}- /).find((s) => s.startsWith(`name: ${name}`)) ?? assert.fail(`no step "${name}"`);
    const triage = step('Triage');
    for (const n of ['ANTHROPIC_API_KEY', 'STING_ADMIN', 'STING_SIGNALS_TOKEN']) assert.match(triage, new RegExp(`${n}: \\$\\{\\{ secrets\\.${n} \\}\\}`), n);
    const fixes = step('Build the approved fixes');
    for (const n of ['ANTHROPIC_API_KEY', 'STING_ADMIN']) assert.match(fixes, new RegExp(`${n}: \\$\\{\\{ secrets\\.${n} \\}\\}`), n);
    assert.doesNotMatch(fixes, /STING_SIGNALS_TOKEN/, 'building a fix never needs the signal token');
    for (const name of ['Install the project', 'Install the Playwright browser and Claude Code', 'Plan the night', 'Open the proposals pull request', 'Summary']) assert.doesNotMatch(step(name), /secrets\./, name);
  });

  it('installs the Claude Code release named in the file, not the newest, and fills every placeholder', () => {
    const text = renderWorkflow(base);
    assert.match(text, /CLAUDE_CODE_VERSION: \d+\.\d+\.\d+ /);
    assert.match(text, /npm install -g "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}"/);
    assert.doesNotMatch(text, /@latest/);
    assert.doesNotMatch(text, /__[A-Z_]+__/);
  });

  it('gives the pull-request check the test users and nothing else, and keeps its report folder', () => {
    const { config: full } = loadConfig(tmpProject({ config: 'language: en\napp:\n  test_users:\n    admin: STING_ADMIN\nsignals:\n  feedback: module\n  replay: posthog\n  source:\n    token_env: STING_SIGNALS_TOKEN\n  posthog:\n    project_id: "1"\n' }));
    const text = renderWorkflow({ ...base, config: full, kind: 'suite' });
    assert.match(text, /STING_ADMIN: \$\{\{ secrets\.STING_ADMIN \}\}/);
    assert.doesNotMatch(text, /STING_SIGNALS_TOKEN|POSTHOG_PERSONAL_API_KEY|ANTHROPIC/);
    assert.doesNotMatch(text.split('\n    steps:\n')[0], /secrets\./, 'nothing secret in the job-level environment');
    assert.match(text, /include-hidden-files: true/, 'the report folder starts with a dot, and hidden files are left out otherwise');
    assert.doesNotMatch(text, /__[A-Z_]+__/);
  });

  it('keeps night mode switched off by default, and its settings out of reach of an agent', () => {
    assert.deepEqual(loadConfig(tmpProject()).config.nightly, { enabled: false, max_prs: 3 });
    assert.deepEqual(loadConfig(tmpProject({ config: 'nightly:\n  enabled: "true"\n  max_prs: 99\n' })).config.nightly, { enabled: true, max_prs: 3 });
    assert.deepEqual(protectedConfigChanges('nightly:\n  enabled: false\n', 'nightly:\n  enabled: true\n'), ['nightly']);
    assert.deepEqual(protectedConfigChanges('language: en\n', 'language: it\n'), []);
  });
});
