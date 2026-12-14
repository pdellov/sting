// End-to-end for autonomous fixes and flaky tests: a worker takes an approved fix in a real git worktree,
// the gate runs there against the worktree's own copy of the app (while a decoy of the main checkout's app
// answers on the usual port), the pull request is opened through a stand-in for the GitHub CLI, a fix that
// grows is handed back as a feature, and a test that keeps flipping is quarantined and a work item is opened for it.
// Real hooks, git, Playwright and Chromium.
// One-time setup:  cd test/e2e && npm install && npx playwright install chromium
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runScript } from '../helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(HERE, '..', '..');
const SCRIPTS = join(PLUGIN, 'scripts');
const HAVE_PLAYWRIGHT = existsSync(join(HERE, 'node_modules', '@playwright', 'test'));
const TMP = mkdtempSync(join(tmpdir(), 'sting-e2e3-'));
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

const freePort = () =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
const git = (dir, ...args) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' });
const read = (dir, file) => readFileSync(join(dir, file), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hook(dir, script, payload) {
  const r = spawnSync(process.execPath, [join(SCRIPTS, script)], {
    cwd: dir,
    input: JSON.stringify({ session_id: 'sess-3', cwd: dir, ...payload }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
    encoding: 'utf8',
    timeout: 170_000,
  });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    /* plain output */
  }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}
const guard = (dir, toolName, toolInput) => hook(dir, 'guard.mjs', { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput });
const denied = (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny';
const typed = (dir, ids) => hook(dir, 'record-approval.mjs', { hook_event_name: 'UserPromptSubmit', prompt: `/sting:approve ${ids}` });

// ---- a stand-in for the GitHub CLI --------------------------------------------------------------------
const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
if (log) appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === '--version') { console.log('gh version 0.0-test'); process.exit(0); }
if (args[0] === 'pr' && args[1] === 'create') { console.log('https://github.example/test/repo/pull/7'); process.exit(0); }
if (args[0] === 'pr' && args[1] === 'view') {
  const f = process.env.FAKE_GH_STATE;
  console.log(JSON.stringify({ state: f && existsSync(f) ? readFileSync(f, 'utf8').trim() : 'OPEN' }));
  process.exit(0);
}
process.exit(1);
`;

// ---- the story and its red test (a different bug from the other suites: keeps the fixtures apart) ----------
const SPEC_RED = `// Story: .sting/stories/tasks/tasks-002.md
import { test, expect } from './_sting';

test.describe('tasks-002 · /tasks', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/tasks');
  });

  test('A task title of 200 characters → the task is added and the page does not scroll sideways', async ({ page }) => {
    await page.getByLabel('Task').fill('x'.repeat(200));
    await page.getByRole('button', { name: 'Add' }).click();
    await expect(page.getByTestId('task')).toHaveCount(1);
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(sideways).toBe(false);
  });
});
`;
const storyFile = (id, status, item) => `---
id: ${id}
area: /tasks
origin: feedback
status: ${status}
critical: false
prod_safe: false
test: tests/sting/${id}.spec.ts
work_item: ${item}
created: 2026-12-13
---
As a member I want long task titles to stay inside the page.

## Criteria
- A task title of 200 characters → the task is added and the page does not scroll sideways
`;
const itemFile = ({ id, status = 'proposed', autonomy = 'manual', story = 'tasks-002', files = 1, lines = 3 }) => `---
id: ${id}
type: fix
status: ${status}
autonomy: ${autonomy}
opportunity: bug
area: /tasks
title: "Long task titles break the layout"
stories: [${story}]
signals: [feedback:fb_1]
group_keys: ["/tasks|feedback-bug|bug"]
users: 2
count: 2
severity: 3
score: 70
estimate:
  files: ${files}
  lines: ${lines}
evidence: []
pr: null
created: 2026-12-13
---
Two members report the page scrolling sideways after adding a task with a very long title.
`;

let golden;
let n = 0;
let origins;

async function buildGolden() {
  const d = join(TMP, 'golden');
  cpSync(join(HERE, 'fixture'), d, { recursive: true });
  copyFileSync(join(PLUGIN, 'templates', '_sting.ts'), join(d, 'tests', 'sting', '_sting.ts'));
  const port = await freePort();
  const cfg = join(d, '.sting', 'config.yml');
  // `app.start` honours $PORT, which is what lets a worktree run its own copy beside the main checkout's.
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('start: "node server.mjs __PORT__"', `start: "node server.mjs \${PORT:-${port}}"`).replaceAll('__PORT__', String(port)));
  appendFileSync(cfg, 'gate:\n  timeout: 120\n  flaky_after: 3\n');
  // An installed project: a real node_modules folder (ignored by git), here made of links to the e2e dependencies.
  mkdirSync(join(d, 'node_modules'));
  for (const name of readdirSync(join(HERE, 'node_modules'))) symlinkSync(join(HERE, 'node_modules', name), join(d, 'node_modules', name), 'dir');
  writeFileSync(join(d, '.gitignore'), 'node_modules/\n.sting/cache/\n');
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'add', '-A');
  git(d, 'commit', '-qm', 'fixture');
  assert.equal(typed(d, 'tasks-001').code, 0);
  const made = spawnSync(process.execPath, [join(SCRIPTS, 'run-gate.mjs'), '--stories', 'tasks-001', '--update-baselines'], { cwd: d, encoding: 'utf8', timeout: 170_000 });
  assert.equal(made.status, 0, made.stdout + made.stderr);
  rmSync(join(d, '.sting', 'cache'), { recursive: true, force: true });
  git(d, 'add', '-A');
  git(d, 'commit', '-qm', 'baselines');
  return { dir: d, port };
}

/** A copy of the golden project with a bare `origin`, the fake `gh`, and the awaiting-fix story committed. */
function project(name, { commitStory = true } = {}) {
  const dir = join(TMP, `${name}${(n += 1)}`);
  cpSync(golden.dir, dir, { recursive: true, verbatimSymlinks: true });
  const remote = join(TMP, `remote-${name}${n}.git`);
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', 'origin', 'main');
  const bin = join(TMP, `bin-${name}${n}`);
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), FAKE_GH);
  chmodSync(join(bin, 'gh'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_LOG: join(bin, 'gh.log'), FAKE_GH_STATE: join(bin, 'pr-state'), ...IDENTITY };
  writeFileSync(join(dir, '.sting/stories/tasks/tasks-002.md'), storyFile('tasks-002', 'awaiting-fix', 'fix-20261213-1'));
  writeFileSync(join(dir, 'tests/sting/tasks-002.spec.ts'), SPEC_RED);
  mkdirSync(join(dir, '.sting/queue'), { recursive: true });
  if (commitStory) {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'story and failing test');
  }
  return { dir, remote, bin, env };
}

/** Approve the item and its autonomy through the real hooks and CLIs, the way the user would. */
async function approveAutonomous(p, id, { commit = true } = {}) {
  writeFileSync(join(p.dir, `.sting/queue/${id}.md`), itemFile({ id }));
  assert.equal(typed(p.dir, id).code, 0);
  const a = await runScript(p.dir, 'queue.mjs', ['approve', id], { env: p.env });
  assert.equal(a.code, 0, a.stderr);
  assert.equal(typed(p.dir, `auto-${id}`).code, 0);
  const b = await runScript(p.dir, 'queue.mjs', ['autonomy', id, 'auto'], { env: p.env });
  assert.equal(b.code, 0, b.stderr);
  if (commit) {
    git(p.dir, 'add', '-A');
    git(p.dir, 'commit', '-qm', `work item ${id}`);
  }
}
const fix = (p, args, extra = {}) => runScript(p.dir, 'fix.mjs', args, { env: p.env, ...extra });

describe('autonomy and flaky tests, end to end', { skip: !HAVE_PLAYWRIGHT && 'run `npm install && npx playwright install chromium` in test/e2e first' }, () => {
  before(async () => {
    golden = await buildGolden();
  });
  after(() => rmSync(TMP, { recursive: true, force: true }));

  describe('a worker builds the fix in its own worktree and opens a pull request', () => {
    let p;
    let tree;
    let decoy;
    const ID = 'fix-20261213-1';
    before(async () => {
      p = project('flow');
      await approveAutonomous(p, ID);
    });
    after(() => decoy?.kill());

    it('autonomy needs its own approval: not by hand, not by the CLI', async () => {
      const q = project('auto');
      writeFileSync(join(q.dir, `.sting/queue/${ID}.md`), itemFile({ id: ID }));
      assert.equal(typed(q.dir, ID).code, 0);
      assert.equal((await runScript(q.dir, 'queue.mjs', ['approve', ID], { env: q.env })).code, 0);
      const refused = await runScript(q.dir, 'queue.mjs', ['autonomy', ID, 'auto'], { env: q.env });
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /no open approval from the user for building/);
      const byHand = read(q.dir, `.sting/queue/${ID}.md`).replace('autonomy: manual', 'autonomy: auto');
      const r = guard(q.dir, 'Write', { file_path: join(q.dir, `.sting/queue/${ID}.md`), content: byHand });
      assert.ok(denied(r));
      assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /\[sting:approve auto-fix-20261213-1\]/);
      assert.match(typed(q.dir, `auto-${ID}`).json.hookSpecificOutput.additionalContext, /may be built on its own/);
      assert.ok(!denied(guard(q.dir, 'Write', { file_path: join(q.dir, `.sting/queue/${ID}.md`), content: byHand })), 'allowed once the user approved it');
      assert.equal((await runScript(q.dir, 'queue.mjs', ['autonomy', ID, 'auto'], { env: q.env })).code, 0);
    });

    it('the claim creates the worktree and branch, links node_modules, and keeps the state in the main checkout', async () => {
      const r = await fix(p, ['claim', ID]);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      tree = join(p.dir, '.claude/worktrees', `sting-${ID}`);
      assert.match(r.stdout, /Claimed fix-20261213-1/);
      assert.ok(existsSync(join(tree, '.git')));
      assert.ok(existsSync(join(tree, 'node_modules')), 'node_modules is linked from the main checkout');
      assert.equal(git(tree, 'status', '--porcelain').stdout.trim(), '', 'the link is not an untracked file in the worktree');
      assert.equal(git(tree, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(), `sting/${ID}`);
      assert.equal(git(p.dir, 'status', '--porcelain', '--', '.claude').stdout.trim(), '', 'worktrees do not show up in git status');
      const item = read(p.dir, `.sting/queue/${ID}.md`);
      assert.match(item, /status: in-progress/);
      assert.match(item, /branch: sting\/fix-20261213-1/);
      assert.ok(!item.includes(tmpdir()), 'no machine-specific absolute path in the committed item');
      assert.ok(!existsSync(join(tree, '.sting/cache')), 'the cache is not copied: it is shared');
      assert.equal((await fix(p, ['claim', ID])).code, 1, 'a second claim is refused');
    });

    it('the guard applies inside the worktree: the red test and quarantine are locked, application code is free', () => {
      assert.ok(denied(guard(p.dir, 'Write', { file_path: join(tree, 'tests/sting/tasks-002.spec.ts'), content: 'x' })), 'the test');
      assert.ok(denied(guard(p.dir, 'Write', { file_path: join(tree, '.sting/quarantine.md'), content: 'x' })), 'quarantine');
      assert.ok(denied(guard(p.dir, 'Write', { file_path: join(tree, '.sting/cache/approvals.json'), content: '{}' })), 'approvals, whichever copy the path names');
      assert.ok(!denied(guard(p.dir, 'Write', { file_path: join(tree, 'app/style.css'), content: 'x' })), 'application code');
      // a session whose project root is the worktree itself sees the same shared state
      assert.ok(denied(hook(tree, 'guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(p.dir, '.sting/cache/approvals.json'), content: '{}' } })), 'the main checkout, from inside the worktree');
    });

    it('the gate in the worktree runs the worktree\'s app, never a server that already answers on the usual port', async () => {
      // A decoy: the main checkout's (buggy) app, running on the configured port.
      decoy = spawn(process.execPath, ['server.mjs', String(golden.port)], { cwd: p.dir, stdio: 'ignore' });
      for (let i = 0; i < 40; i += 1) {
        if (await fetch(`http://localhost:${golden.port}/tasks`).then((r) => r.ok, () => false)) break;
        await sleep(100);
      }
      const red = await fix(p, ['gate', ID]);
      assert.equal(red.code, 1, red.stdout + red.stderr);
      assert.match(red.stdout, /A task title of 200 characters/);

      appendFileSync(join(tree, 'app', 'style.css'), 'li { overflow-wrap: anywhere; }\n');
      const green = await fix(p, ['gate', ID]);
      assert.equal(green.code, 0, 'green only if the worktree\'s own copy of the app was tested: the decoy has no fix\n' + green.stdout + green.stderr);
      decoy.kill();
      decoy = null;
    });

    it('scope: still a small fix', async () => {
      const r = await fix(p, ['scope', ID]);
      assert.equal(r.code, 0, r.stdout);
      assert.match(r.stdout, /Still a small fix: 1 file and 1 line changed/);
    });

    it('finish: checks, commits, promotes the story in its own commit, pushes, opens the pull request, never merges', async () => {
      const r = await fix(p, ['finish', ID, '--summary', 'Long words in a task title now wrap instead of widening the page.']);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Pull request: https:\/\/github\.example\/test\/repo\/pull\/7/);
      assert.match(r.stdout, /Merging approves story tasks-002/);

      const item = read(p.dir, `.sting/queue/${ID}.md`);
      assert.match(item, /status: in-pr/);
      assert.match(item, /pr: "?https:\/\/github\.example\/test\/repo\/pull\/7/);

      const log = read(dirname(p.env.FAKE_GH_LOG), 'gh.log').trim().split('\n').map((l) => JSON.parse(l));
      const create = log.find((a) => a[0] === 'pr' && a[1] === 'create');
      assert.ok(create, 'gh pr create was called');
      assert.deepEqual([create[create.indexOf('--head') + 1], create[create.indexOf('--base') + 1]], [`sting/${ID}`, 'main']);
      const body = create[create.indexOf('--body') + 1];
      assert.match(body, /Merging this pull request approves `tasks-002`/);
      assert.match(body, /A task title of 200 characters/);
      assert.ok(!/very long title|scrolling sideways/i.test(body), 'what users wrote is not in the pull request');
      assert.ok(!log.some((a) => a.includes('merge')), 'Sting never merges');

      assert.ok(git(p.remote, 'branch', '--list', `sting/${ID}`).stdout.includes(`sting/${ID}`), 'the branch reached the remote');
      const commits = git(p.dir, 'log', '--format=%s', `main..sting/${ID}`).stdout.trim().split('\n');
      assert.equal(commits.length, 2);
      assert.match(commits[0], /^Approve story tasks-002/);
      assert.match(git(p.dir, 'show', `sting/${ID}:.sting/stories/tasks/tasks-002.md`).stdout, /status: approved/);
      assert.match(git(p.dir, 'show', `sting/${ID}:app/style.css`).stdout, /overflow-wrap: anywhere/);

      // the main checkout is untouched: the story still awaits its fix and the CSS has no fix yet
      assert.match(read(p.dir, '.sting/stories/tasks/tasks-002.md'), /status: awaiting-fix/);
      assert.ok(!read(p.dir, 'app/style.css').includes('overflow-wrap'));
    });

    it('a merged pull request lands the item (done) and the worktree goes away', async () => {
      assert.match((await fix(p, ['sync'])).stdout, /Nothing changed/);
      writeFileSync(p.env.FAKE_GH_STATE, 'MERGED');
      const r = await fix(p, ['sync']);
      assert.match(r.stdout, new RegExp(`${ID} → done`));
      assert.match(read(p.dir, `.sting/queue/${ID}.md`), /status: done/);
      assert.ok(!existsSync(tree), 'the worktree was removed');
      assert.ok(git(p.dir, 'branch', '--list', `sting/${ID}`).stdout.includes(`sting/${ID}`), 'the branch is kept');
    });
  });

  describe('a fix that outgrows "small" is handed back as a feature', () => {
    it('while it is being built: scope says stop, and finish reclassifies it instead of opening a pull request', async () => {
      const p = project('grow');
      const ID = 'fix-20261213-2';
      await approveAutonomous(p, ID);
      assert.equal((await fix(p, ['claim', ID])).code, 0);
      const tree = join(p.dir, '.claude/worktrees', `sting-${ID}`);
      for (let i = 1; i <= 6; i += 1) writeFileSync(join(tree, 'app', `extra-${i}.js`), `export const n${i} = ${i};\n`);
      const scope = await fix(p, ['scope', ID]);
      assert.equal(scope.code, 3);
      assert.match(scope.stdout, /NOT a small fix any more: 6 files changed \(a small fix is at most 5\)/);

      const r = await fix(p, ['finish', ID, '--summary', 'x']);
      assert.equal(r.code, 3, r.stdout + r.stderr);
      assert.match(r.stdout, /handed back as a feature/);
      const item = read(p.dir, `.sting/queue/${ID}.md`);
      assert.match(item, /type: feature/);
      assert.match(item, /status: proposed/);
      assert.match(item, /autonomy: manual/);
      assert.match(item, /reclassified_reason: .*6 files changed/);
      assert.ok(!/^(?:autonomy_)?approved_at:/m.test(item), 'the approval of the small fix does not carry over');
      assert.ok(!existsSync(tree), 'the worktree is removed');
      assert.ok(git(p.dir, 'branch', '--list', `sting/${ID}`).stdout.includes(`sting/${ID}`), 'the branch keeps what was done');
      assert.ok(!existsSync(join(dirname(p.env.FAKE_GH_LOG), 'gh.log')) || !read(dirname(p.env.FAKE_GH_LOG), 'gh.log').includes('create'), 'no pull request');
    });

    it('a change to what the app depends on is not a small fix either', async () => {
      const p = project('deps');
      const ID = 'fix-20261213-3';
      await approveAutonomous(p, ID);
      assert.equal((await fix(p, ['claim', ID])).code, 0);
      const tree = join(p.dir, '.claude/worktrees', `sting-${ID}`);
      writeFileSync(join(tree, 'package.json'), '{"name":"x","dependencies":{"left-pad":"1.3.0"}}\n');
      const scope = await fix(p, ['scope', ID]);
      assert.equal(scope.code, 3);
      assert.match(scope.stdout, /changes what the app depends on \(package\.json\)/);
    });

    it('before it starts: an estimate above the limits reclassifies it at the claim', async () => {
      const p = project('estimate');
      const ID = 'fix-20261213-4';
      await approveAutonomous(p, ID);
      writeFileSync(join(p.dir, `.sting/queue/${ID}.md`), read(p.dir, `.sting/queue/${ID}.md`).replace('files: 1\n  lines: 3', 'files: 9\n  lines: 40'));
      git(p.dir, 'commit', '-qam', 'bigger estimate');
      const r = await fix(p, ['claim', ID]);
      assert.equal(r.code, 3, r.stdout + r.stderr);
      assert.match(r.stdout, /was not started: the estimate \(9 files, 40 lines\)/);
      assert.match(read(p.dir, `.sting/queue/${ID}.md`), /type: feature/);
      assert.ok(!existsSync(join(p.dir, '.claude/worktrees')), 'no worktree was made');
    });
  });

  describe('a worker cannot move the goalposts', () => {
    it('finish refuses a fix that changed the story\'s own test, and a claim refuses a story that is not committed', async () => {
      const p = project('cheat');
      const ID = 'fix-20261213-5';
      await approveAutonomous(p, ID);
      assert.equal((await fix(p, ['claim', ID])).code, 0);
      const tree = join(p.dir, '.claude/worktrees', `sting-${ID}`);
      writeFileSync(join(tree, 'tests/sting/tasks-002.spec.ts'), SPEC_RED.replace('toBe(false)', 'toBe(true)')); // a Bash-level workaround of the guard
      appendFileSync(join(tree, 'app', 'style.css'), 'li { color: red; }\n');
      const r = await fix(p, ['finish', ID, '--summary', 'x']);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /off limits for a fix.*tests\/sting\/tasks-002\.spec\.ts/);
      assert.match(read(p.dir, `.sting/queue/${ID}.md`), /status: in-progress/, 'the item did not move');

      const q = project('uncommitted', { commitStory: false });
      await approveAutonomous(q, 'fix-20261213-6', { commit: false });
      const c = await fix(q, ['claim', 'fix-20261213-6']);
      assert.equal(c.code, 1);
      assert.match(c.stderr, /not tracked by git/);
      assert.match(c.stderr, /Sting never commits for you/);
    });

    it('abandon: the unfinished work is saved on the branch, the worktree goes, and the item is approved and manual again', async () => {
      const p = project('abandon');
      const ID = 'fix-20261213-7';
      await approveAutonomous(p, ID);
      assert.equal((await fix(p, ['claim', ID])).code, 0);
      const tree = join(p.dir, '.claude/worktrees', `sting-${ID}`);
      writeFileSync(join(tree, 'half-done.txt'), 'the start of a change\n');
      const r = await fix(p, ['abandon', ID, '--reason', 'the cause is outside this repository']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, new RegExp(`The branch sting/${ID} keeps the unfinished work, saved as a commit`));
      const item = read(p.dir, `.sting/queue/${ID}.md`);
      assert.match(item, /status: approved/);
      assert.match(item, /autonomy: manual/);
      assert.match(item, /The autonomous run stopped/);
      assert.ok(!existsSync(tree));
      assert.equal(git(p.dir, 'show', `sting/${ID}:half-done.txt`).stdout, 'the start of a change\n');

      // claimed again, it starts clean, and the earlier work is still on a branch of its own
      assert.equal(typed(p.dir, `auto-${ID}`).code, 0);
      const back = await runScript(p.dir, 'queue.mjs', ['autonomy', ID, 'auto'], { env: p.env });
      assert.equal(back.code, 0, back.stderr);
      const again = await fix(p, ['claim', ID]);
      assert.equal(again.code, 0, again.stderr);
      assert.match(again.stdout, new RegExp(`kept as sting/${ID}-saved-\\d{14}`));
      assert.ok(!existsSync(join(tree, 'half-done.txt')), 'the new run does not start from the old work');
    });
  });

  describe('a flaky test', () => {
  const FLAKY = `import { test, expect } from './_sting';

test.describe('tasks-003 · /tasks', () => {
  test('Page opens → the heading is shown', async ({ page }, testInfo) => {
    await page.goto('/tasks');
    if (testInfo.retry === 0) throw new Error('flaky on purpose: fails the first time only');
    await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible();
  });
});
`;
  const STABLE = FLAKY.replace("    if (testInfo.retry === 0) throw new Error('flaky on purpose: fails the first time only');\n", '').replace('async ({ page }, testInfo)', 'async ({ page })');
  let p;
  const gate = (...args) => runScript(p.dir, 'run-gate.mjs', args, { env: p.env });

  before(() => {
    if (!golden) return;
    p = project('flaky');
    writeFileSync(join(p.dir, '.sting/stories/tasks/tasks-003.md'), storyFile('tasks-003', 'approved', 'none').replace('work_item: none\n', ''));
    writeFileSync(join(p.dir, 'tests/sting/tasks-003.spec.ts'), FLAKY);
    git(p.dir, 'add', '-A');
    git(p.dir, 'commit', '-qm', 'a flaky story');
  });

  it('a test that goes red and then green on the retry is counted, and the gate stays green', async () => {
    const first = await gate('--stories', 'tasks-003');
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /flaky: tasks-003 › Page opens → the heading is shown failed, then passed on the retry \(1 of 3/);
    const second = await gate('--stories', 'tasks-003');
    assert.match(second.stdout, /\(2 of 3/);
  });

  it('after gate.flaky_after oscillations it is quarantined, and a work item is opened', async () => {
    const third = await gate('--stories', 'tasks-003');
    assert.equal(third.code, 0, third.stdout + third.stderr);
    assert.match(third.stdout, /quarantined: tasks-003 › Page opens → the heading is shown flipped too often/);
    const quarantine = read(p.dir, '.sting/quarantine.md');
    assert.match(quarantine, /- tasks-003 \| "Page opens → the heading is shown" \| \d{4}-\d{2}-\d{2} \| fix-\d{8}-\d+/);
    const file = readdirSync(join(p.dir, '.sting/queue')).find((f) => f.startsWith('fix-'));
    const item = read(p.dir, `.sting/queue/${file}`);
    assert.match(item, /status: proposed/);
    assert.match(item, /autonomy: manual/);
    assert.match(item, /flaky_test: "tasks-003::Page opens → the heading is shown"/);
    assert.match(item, /stories: \[tasks-003\]/);
  });

  it('a quarantined test no longer runs: its story is not green, and not red either', async () => {
    const r = await gate('--stories', 'tasks-003');
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Not guarded right now: every test of tasks-003 is in quarantine/);
    assert.ok(!/flaky:/.test(r.stdout), 'it did not run, so it cannot oscillate');
  });

  it('the list is script-managed: the guard refuses a hand edit', () => {
    const r = guard(p.dir, 'Write', { file_path: join(p.dir, '.sting/quarantine.md'), content: '# empty\n' });
    assert.ok(denied(r));
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /written by Sting's own script/);
  });

  it('release: a test that is still flaky stays in quarantine; one that passes five runs in a row goes back', async () => {
    const still = await runScript(p.dir, 'quarantine.mjs', ['release', 'tasks-003', 'Page opens → the heading is shown'], { env: p.env });
    assert.equal(still.code, 1, still.stdout + still.stderr);
    assert.match(still.stdout, /Not released: 5 of 5 runs failed, with no retries/);
    assert.match(read(p.dir, '.sting/quarantine.md'), /tasks-003/);

    writeFileSync(join(p.dir, 'tests/sting/tasks-003.spec.ts'), STABLE);
    const ok = await runScript(p.dir, 'quarantine.mjs', ['release', 'tasks-003', 'Page opens → the heading is shown'], { env: p.env });
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /passed 5 runs in a row and is back in the gate/);
    assert.ok(!/tasks-003 \|/.test(read(p.dir, '.sting/quarantine.md')));
    const again = await gate('--stories', 'tasks-003');
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.ok(!/Not guarded/.test(again.stdout), 'it runs again');
  });
});
});
