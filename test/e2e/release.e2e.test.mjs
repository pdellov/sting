// End-to-end for releases: the whole suite runs against the real app and writes the release report, a
// release is recorded and later judged by what users did (a mock app answers over MCP), items are verified
// or reopened, and nothing reaches the app's changelog or its users until the user approved the exact
// text, through the real hooks. Real hooks, git, Playwright and Chromium.
// One-time setup:  cd test/e2e && npm install && npx playwright install chromium
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { groupKeyOf, normalizeSignal } from '../../scripts/lib/signals.mjs';
import { runScript } from '../helpers.mjs';
import { startMockApp } from '../mock-app.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(HERE, '..', '..');
const SCRIPTS = join(PLUGIN, 'scripts');
const HAVE_PLAYWRIGHT = existsSync(join(HERE, 'node_modules', '@playwright', 'test'));
const TMP = mkdtempSync(join(tmpdir(), 'sting-e2e4-'));
const TOKEN = ['tok', 'release', 'e2e'].join('-');
const DAY = 86_400_000;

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
    input: JSON.stringify({ session_id: 'sess-4', cwd: dir, ...payload }),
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

const SPEC_RED = `import { test, expect } from './_sting';

test.describe('tasks-002 · /tasks', () => {
  test('A task title of 200 characters → the task is added and the page does not scroll sideways', async ({ page }) => {
    await page.goto('/tasks');
    await page.getByLabel('Task').fill('x'.repeat(200));
    await page.getByRole('button', { name: 'Add' }).click();
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(sideways).toBe(false);
  });
});
`;
const STORY_KNOWN_BUG = `---
id: tasks-002
area: /tasks
origin: feedback
status: awaiting-fix
critical: false
prod_safe: false
test: tests/sting/tasks-002.spec.ts
created: 2026-12-13
---
As a member I want long task titles to stay inside the page.

## Criteria
- A task title of 200 characters → the task is added and the page does not scroll sideways
`;

let golden;
let n = 0;

async function buildGolden() {
  const d = join(TMP, 'golden');
  cpSync(join(HERE, 'fixture'), d, { recursive: true });
  copyFileSync(join(PLUGIN, 'templates', '_sting.ts'), join(d, 'tests', 'sting', '_sting.ts'));
  const port = await freePort();
  const cfg = join(d, '.sting', 'config.yml');
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replaceAll('__PORT__', String(port)));
  appendFileSync(cfg, 'gate:\n  timeout: 120\n');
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

/** A copy of the golden project, with a known bug (a story awaiting its fix, whose test is red today). */
function project(name) {
  const dir = join(TMP, `${name}${(n += 1)}`);
  cpSync(golden.dir, dir, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(dir, '.sting/stories/tasks/tasks-002.md'), STORY_KNOWN_BUG);
  writeFileSync(join(dir, 'tests/sting/tasks-002.spec.ts'), SPEC_RED);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'known bug');
  return dir;
}

const release = (dir, args, extra = {}) => runScript(dir, 'release.mjs', args, extra);
const sting = (dir, script, args = [], extra = {}) => runScript(dir, script, args, extra);

describe('releases, end to end', { skip: !HAVE_PLAYWRIGHT && 'run `npm install && npx playwright install chromium` in test/e2e first' }, () => {
  before(async () => {
    golden = await buildGolden();
  });
  after(() => rmSync(TMP, { recursive: true, force: true }));

  describe('/sting:release-test runs the whole suite and writes the report', () => {
    it('passes on a healthy app: every approved story, the known bug listed apart, the report where Sting can read it', async () => {
      const dir = project('pass');
      const r = await release(dir, ['test', '1.4.0']);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Release 1\.4\.0: PASS · 1 story run against the local app/);
      assert.match(r.stdout, /1 story green · 0 stories red · 1 known bug awaiting a fix · 0 tests in quarantine/);

      const file = read(dir, '.sting/releases/1.4.0.md');
      assert.match(file, /^result: pass$/m);
      assert.match(file, /^against: local$/m);
      assert.match(file, /^passed_stories: \[tasks-001\]$/m);
      assert.match(file, /### \/tasks\n- ✓ tasks-001 · .* · \d+ tests?/);
      assert.match(file, /## Known bugs \(1\), stories awaiting a fix\n- tasks-002 · \/tasks/);
      assert.ok(!file.includes('## Problems'));
      const log = read(dir, '.sting/cache/gate-log.jsonl').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(log.some((e) => e.via === 'cli' && e.result === 'green' && e.release === '1.4.0'), 'recorded like any other run of stories');

      const shown = await release(dir, ['show', '1.4.0']);
      assert.match(shown.stdout, /Release 1\.4\.0: test report/);
      assert.match((await release(dir, ['list'])).stdout, /1\.4\.0 · not released · tested pass/);
    });

    it('the agent cannot write or edit what a release report says', () => {
      const dir = project('guard');
      for (const file of ['.sting/releases/1.4.0.md', '.sting/quarantine.md']) {
        assert.ok(denied(guard(dir, 'Write', { file_path: join(dir, file), content: 'x' })), file);
      }
    });

    it('fails, and says what, when the app is broken', async () => {
      const dir = project('fail');
      writeFileSync(join(dir, 'app/tasks.js'), `throw new Error('release boom');\n${read(dir, 'app/tasks.js')}`);
      const r = await release(dir, ['test', '1.4.1']);
      assert.equal(r.code, 1, r.stdout + r.stderr);
      assert.match(r.stdout, /Release 1\.4\.1: FAIL/);
      assert.match(r.stdout, /✗ \[(console|story|visual)\] tasks-001 ›/);
      const file = read(dir, '.sting/releases/1.4.1.md');
      assert.match(file, /^result: fail$/m);
      assert.match(file, /^failed_stories: \[tasks-001\]$/m);
      assert.match(file, /## Problems/);
      assert.match(file, /- ✗ tasks-001 · /);
    });

    it('against production it runs only the stories marked prod_safe, read-only, without the visual comparison', async () => {
      const dir = project('prod');
      writeFileSync(join(dir, '.sting/stories/tasks/tasks-001.md'), read(dir, '.sting/stories/tasks/tasks-001.md').replace('prod_safe: false', 'prod_safe: true'));
      const port = await freePort();
      const server = spawn(process.execPath, ['server.mjs', String(port)], { cwd: dir, stdio: 'ignore' });
      try {
        for (let i = 0; i < 40; i += 1) {
          if (await fetch(`http://localhost:${port}/tasks`).then((res) => res.ok, () => false)) break;
          await sleep(100);
        }
        // nothing is listening on the configured port: the run can only have used the address it was given
        const r = await release(dir, ['test', '1.4.2', '--prod-url', `http://localhost:${port}`]);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.match(r.stdout, new RegExp(`against http://localhost:${port}`));
        const file = read(dir, '.sting/releases/1.4.2.md');
        assert.match(file, new RegExp(`^against: "?http://localhost:${port}/?"?$`, 'm'));
        assert.match(file, /stories marked prod_safe only, without visual comparison/);
        assert.ok(!existsSync(join(dir, '.sting/cache/flaky.json')) || !/tasks-001/.test(read(dir, '.sting/cache/flaky.json')), 'no flaky counting against production');
      } finally {
        server.kill();
      }
    });

    it('refuses to run against production when no story is marked prod_safe, and writes nothing', async () => {
      const dir = project('prodnone');
      const r = await release(dir, ['test', '1.4.3', '--prod-url', 'http://localhost:9']);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /no approved story is marked prod_safe/);
      assert.ok(!existsSync(join(dir, '.sting/releases/1.4.3.md')));
    });
  });

  describe('after the release: did the fix work, and what may be published', () => {
    let app;
    let dir;
    let env;
    let R;
    const A = 'fix-20261213-1'; // the problem became rarer
    const B = 'fix-20261213-2'; // it did not
    const GROUP_TASKS = groupKeyOf(normalizeSignal({ id: 'x', source: 'feedback', area: '/tasks', kind: 'bug' }));
    const GROUP_SETTINGS = groupKeyOf(normalizeSignal({ id: 'x', source: 'feedback', area: '/settings', kind: 'bug' }));
    const iso = (ms) => new Date(ms).toISOString();
    const fb = (id, area, when) => ({ id, source: 'feedback', area, kind: 'bug', text: `report ${id}`, user_id: `u-${id}`, first_seen: iso(when), last_seen: iso(when), status: 'triage' });
    const itemFile = (id, { area, group, signals, title }) => `---
id: ${id}
type: fix
status: done
autonomy: manual
opportunity: bug
area: ${area}
title: "${title}"
stories: [tasks-001]
signals: [${signals.map((s) => `feedback:${s}`).join(', ')}]
group_keys: ["${group}"]
users: 2
count: 8
severity: 3
score: 70
signal: feedback:${signals[0]}
pr: null
created: 2026-12-01
---
The fix is in the code.
`;

    before(async () => {
      const now = Date.now();
      R = now - 5 * DAY;
      const before = (prefix, area, count) => Array.from({ length: count }, (_, i) => fb(`${prefix}${i}`, area, R - DAY - i * 0.5 * DAY / 2));
      const after = (prefix, area, count) => Array.from({ length: count }, (_, i) => fb(`${prefix}${i}`, area, R + DAY + i * 0.5 * DAY / 4));
      const data = {
        feedback: [...before('b', '/tasks', 8), ...after('a', '/tasks', 1), ...before('s', '/settings', 6), ...after('t', '/settings', 6)],
        missing: [],
        intents: [],
        friction: [],
        sessions: [{ at: iso(R - 5 * DAY), count: 2000 }, { at: iso(R + 2 * DAY), count: 1000 }],
        changelog: [],
      };
      app = await startMockApp({ data, token: TOKEN });
      dir = project('verify');
      appendFileSync(join(dir, '.sting/config.yml'), `signals:\n  feedback: module\n  source:\n    url: "${app.url}"\n    token_env: STING_E2E_TOKEN\n    timeout: 5\n`);
      env = { STING_E2E_TOKEN: TOKEN };
      const fetched = await sting(dir, 'signals.mjs', ['fetch'], { env });
      assert.equal(fetched.code, 0, fetched.stdout + fetched.stderr);
      mkdirSync(join(dir, '.sting/queue'), { recursive: true });
      writeFileSync(join(dir, `.sting/queue/${A}.md`), itemFile(A, { area: '/tasks', group: GROUP_TASKS, signals: ['b0', 'b1'], title: 'Long task titles break the layout' }));
      writeFileSync(join(dir, `.sting/queue/${B}.md`), itemFile(B, { area: '/settings', group: GROUP_SETTINGS, signals: ['s0', 's1'], title: 'Settings do not save on small screens' }));
    });
    after(async () => {
      await app?.close();
    });

    it('recording the release takes the measure from before it: how often the problem happened per session', async () => {
      const r = await release(dir, ['mark-released', '1.5.0', '--at', iso(R)], { env });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Release 1\.5\.0 recorded at .* UTC: 2 work items released\./);
      assert.match(r.stdout, new RegExp(`${A} · .* · measured before: 8 in 2000 sessions`));
      assert.match(r.stdout, new RegExp(`${B} · .* · measured before: 6 in 2000 sessions`));
      for (const id of [A, B]) {
        const text = read(dir, `.sting/queue/${id}.md`);
        assert.match(text, /^status: released$/m, id);
        assert.match(text, /^release: 1\.5\.0$/m, id);
        assert.match(text, /baseline_sessions: 2000/);
      }
      const rel = read(dir, '.sting/releases/1.5.0.md');
      assert.match(rel, /^released_at: /m);
      assert.match(rel, /## Released with 1\.5\.0 \(2\)/);
      assert.match(rel, /before: 8 in 2000 sessions \(0\.4 per 100\)/);
      assert.match(rel, /before: 6 in 2000 sessions \(0\.3 per 100\)/);
    });

    it('the session summary reminds the user that released items wait to be checked', async () => {
      const r = await runScript(dir, 'session-start.mjs', [], { env, payload: { hook_event_name: 'SessionStart', source: 'startup', session_id: 'rel-1' } });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.json.systemMessage, /2 released items waiting to be checked: \/sting:release-check/);
    });

    it('a check without --apply tells what it would do and moves nothing', async () => {
      const r = await release(dir, ['check'], { env });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, new RegExp(`${A} · .* · 1\\.5\\.0\\n {4}✔ verified \\(what users did\\): .*0\\.4 → 0\\.1 per 100 sessions`));
      assert.match(r.stdout, new RegExp(`${B} · .* · 1\\.5\\.0\\n {4}✘ did not work \\(what users did\\): .*0\\.3 → 0\\.6 per 100 sessions`));
      assert.match(r.stdout, /1 to verify · 1 to reopen · 0 waiting · 0 cannot be judged\. Nothing was changed: add --apply/);
      assert.match(read(dir, `.sting/queue/${A}.md`), /^status: released$/m);
    });

    it('--apply verifies the fix that worked and reopens the one that did not, with the numbers on the record', async () => {
      const r = await release(dir, ['check', '--apply'], { env });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /→ now verified/);
      assert.match(r.stdout, /→ now reopened/);
      const a = read(dir, `.sting/queue/${A}.md`);
      assert.match(a, /^status: verified$/m);
      assert.match(a, /^verified_by: signal$/m);
      assert.match(a, /after_sessions: 1000/);
      const b = read(dir, `.sting/queue/${B}.md`);
      assert.match(b, /^status: reopened$/m);
      assert.match(b, /^autonomy: manual$/m);
      assert.match(b, /Reopened \d{4}-\d{2}-\d{2}: .*0\.3 → 0\.6 per 100 sessions/);
      assert.match(read(dir, '.sting/releases/1.5.0.md'), new RegExp(`${A} · .* · verified by signal`));
      assert.match((await release(dir, ['check'], { env })).stdout, /No released work item is waiting for verification\./);
    });

    it('/sting:status shows the release and what became of it', async () => {
      const r = await sting(dir, 'status.mjs', [], { env });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /## Releases/);
      assert.match(r.stdout, /1\.5\.0/);
    });

    describe('publishing only what the user approved', () => {
      const TEXT = 'Adding a task with a very long title no longer breaks the page.';
      const NOTE = 'Thank you for telling us: long task titles stay inside the page now.';
      const draft = (text, notification = NOTE) => release(dir, ['draft', A], { input: JSON.stringify({ text, notification }) });
      const marker = (out) => /\[sting:approve (publish-fix-20261213-1-[0-9a-f]{20})\]/.exec(out)?.[1];
      const approveByQuestion = (id) => {
        const question = `Publish exactly this? ${TEXT} [sting:approve ${id}]`;
        return hook(dir, 'record-approval.mjs', {
          hook_event_name: 'PostToolUse',
          tool_name: 'AskUserQuestion',
          tool_input: { questions: [{ question, header: 'Publish', multiSelect: false, options: [{ label: 'Approve', description: 'a' }, { label: 'Edit', description: 'b' }, { label: 'Not now', description: 'c' }] }] },
          tool_response: { answers: { [question]: 'Approve' } },
        });
      };

      it('a draft sends nothing, and shows the exact text, the feedback it would resolve and the approval to ask for', async () => {
        const r = await draft(TEXT);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.match(r.stdout, /Nothing has been published\./);
        assert.ok(r.stdout.includes(TEXT) && r.stdout.includes(NOTE));
        assert.match(r.stdout, /Feedback marked resolved when published: b0, b1/);
        assert.ok(marker(r.stdout), r.stdout);
        assert.deepEqual(app.data.changelog, [], 'nothing reached the app');
      });

      it('publishing without the user\'s approval is refused, and nothing reaches the app', async () => {
        const r = await release(dir, ['publish', A], { env });
        assert.equal(r.code, 1);
        assert.match(r.stderr, /the user has not approved this text/);
        assert.deepEqual(app.data.changelog, []);
        assert.equal(app.log.filter((e) => e.tool === 'changelog_draft' || e.tool === 'feedback_set_status').length, 0);
      });

      it('an approval covers the text that was shown and not another: a changed wording needs a new approval', async () => {
        const first = marker((await draft(TEXT)).stdout);
        const answered = approveByQuestion(first);
        assert.match(answered.json.hookSpecificOutput.additionalContext, new RegExp(`approval for: ${first}`));
        const second = marker((await draft(`${TEXT} It also works on phones.`)).stdout);
        assert.notEqual(first, second, 'a different text is a different approval');
        const r = await release(dir, ['publish', A], { env });
        assert.equal(r.code, 1);
        assert.match(r.stderr, new RegExp(`\\[sting:approve ${second}\\]`));
        assert.deepEqual(app.data.changelog, []);
      });

      it('after the right approval it publishes the approved text, notifies, and marks the feedback resolved', async () => {
        const id = marker((await draft(TEXT)).stdout);
        assert.equal(approveByQuestion(id).code, 0);
        const r = await release(dir, ['publish', A], { env });
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.match(r.stdout, new RegExp(`${A} published\\.`));
        assert.match(r.stdout, /Changelog entry sent to the app \(approved: true\), with the notification\./);
        assert.match(r.stdout, /Feedback b0 marked resolved\./);

        assert.equal(app.data.changelog.length, 1);
        assert.deepEqual(app.data.changelog[0], { text: TEXT, notification: NOTE, feedback_ids: ['b0', 'b1'], approved: true });
        assert.deepEqual(app.data.feedback.filter((f) => ['b0', 'b1'].includes(f.id)).map((f) => f.status), ['resolved', 'resolved']);
        assert.equal(app.data.feedback.find((f) => f.id === 'b2').status, 'triage', 'only what is linked to this fix');
        assert.match(read(dir, `.sting/queue/${A}.md`), /^published_at: /m);
        assert.ok(!existsSync(join(dir, `.sting/cache/publish/${A}.json`)), 'the draft is gone once published');
      });

      it('the approval is used up: nothing is published twice', async () => {
        const r = await release(dir, ['publish', A], { env });
        assert.equal(r.code, 1);
        assert.match(r.stderr, /was already published on \d{4}-\d{2}-\d{2}/);
        assert.equal(app.data.changelog.length, 1);
      });

      it('an item that is not verified cannot be drafted or published (the reopened one)', async () => {
        const r = await release(dir, ['draft', B], { input: JSON.stringify({ text: 'Settings now save on small screens.' }) });
        assert.equal(r.code, 1);
        assert.match(r.stderr, /is reopened; only a verified item is published/);
      });
    });
  });
});
