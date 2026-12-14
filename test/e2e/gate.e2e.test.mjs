// End-to-end: the real hook scripts, real git, real Playwright and Chromium, against a tiny fixture app.
// One-time setup:  cd test/e2e && npm install && npx playwright install chromium
// Run:             npm run test:e2e   (from the repo root)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(HERE, '..', '..');
const SCRIPTS = join(PLUGIN, 'scripts');
const HAVE_PLAYWRIGHT = existsSync(join(HERE, 'node_modules', '@playwright', 'test'));
const TMP = mkdtempSync(join(tmpdir(), 'sting-e2e-'));
const SID = 'sess-1';

const freePort = () =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

const git = (dir, ...args) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' });

function hook(dir, script, payload) {
  const r = spawnSync(process.execPath, [join(SCRIPTS, script)], {
    cwd: dir,
    input: JSON.stringify({ session_id: SID, cwd: dir, ...payload }),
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

const sessionStart = (dir) => hook(dir, 'session-start.mjs', { hook_event_name: 'SessionStart', source: 'startup' });
const stop = (dir) => hook(dir, 'run-gate.mjs', { hook_event_name: 'Stop', stop_hook_active: false });
const typedApprove = (dir, ids) => hook(dir, 'record-approval.mjs', { hook_event_name: 'UserPromptSubmit', prompt: `/sting:approve ${ids}` });
const guard = (dir, toolName, toolInput) => hook(dir, 'guard.mjs', { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput });
const denied = (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny';

const read = (dir, file) => readFileSync(join(dir, file), 'utf8');
const edit = (dir, file, from, to) => {
  const text = read(dir, file);
  assert.ok(text.includes(from), `fixture drifted: "${from}" not found in ${file}`);
  writeFileSync(join(dir, file), text.replace(from, () => to));
};
const approvals = (dir) => JSON.parse(read(dir, '.sting/cache/approvals.json')).approvals;

// Break the "double click on Add -> a single task" criterion on purpose.
const breakDoubleSubmit = (dir) => {
  edit(dir, 'app/tasks.js', '  if (busy) return;\n', '');
  edit(dir, 'app/tasks.js', '  button.disabled = true;\n', '');
};

let golden;

/** A project where the story is approved, its baseline exists, and everything is committed. */
async function buildGolden() {
  const dir = join(TMP, 'golden');
  cpSync(join(HERE, 'fixture'), dir, { recursive: true });
  copyFileSync(join(PLUGIN, 'templates', '_sting.ts'), join(dir, 'tests', 'sting', '_sting.ts'));
  const port = await freePort();
  const cfg = join(dir, '.sting', 'config.yml');
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replaceAll('__PORT__', String(port)));
  symlinkSync(join(HERE, 'node_modules'), join(dir, 'node_modules'), 'dir');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'fixture');
  // The same path /sting:init takes: a typed approval, then baselines for the approved story.
  assert.equal(typedApprove(dir, 'tasks-001').code, 0);
  const made = spawnSync(process.execPath, [join(SCRIPTS, 'run-gate.mjs'), '--stories', 'tasks-001', '--update-baselines'], { cwd: dir, encoding: 'utf8', timeout: 170_000 });
  assert.equal(made.status, 0, made.stdout + made.stderr);
  rmSync(join(dir, '.sting', 'cache'), { recursive: true, force: true }); // start scenarios locked and clean
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'baselines');
  return dir;
}

let n = 0;
function fresh() {
  const dir = join(TMP, `p${(n += 1)}`);
  cpSync(golden, dir, { recursive: true, verbatimSymlinks: true });
  return dir;
}

describe('Sting gate, end to end', { skip: !HAVE_PLAYWRIGHT && 'run `npm install && npx playwright install chromium` in test/e2e first' }, () => {
  before(async () => {
    golden = await buildGolden();
  });
  after(() => rmSync(TMP, { recursive: true, force: true }));

  it('stays green and silent when nothing relevant changed', () => {
    const dir = fresh();
    sessionStart(dir);
    appendFileSync(join(dir, 'README.md'), 'docs only\n');
    const r = stop(dir);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), '');
  });

  it('green: passes, consumes the approval, asks once for the context update, then lets go', () => {
    const dir = fresh();
    sessionStart(dir);
    typedApprove(dir, 'tasks-001');
    appendFileSync(join(dir, 'app', 'tasks.js'), '\n// harmless change\n');
    appendFileSync(join(dir, 'app', 'new-feature.js'), '// not in map.md\n');

    const first = stop(dir);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.json.decision, 'block', 'first green asks for the context update');
    assert.match(first.json.reason, /\.sting\/context\//);
    assert.match(first.json.reason, /map\.md/);
    assert.match(first.json.reason, /app\/new-feature\.js/, 'files outside map.md are listed');
    assert.match(first.json.systemMessage, /Sting gate: green · 4 tests · 1 story/);
    assert.match(first.json.systemMessage, /Changes outside every area run only the critical stories: 1 changed file is not claimed by any area in \.sting\/context\/map\.md \(app\/new-feature\.js\)/, 'the default says that the unclaimed file did not widen the run');
    assert.ok(approvals(dir)['tasks-001'].consumed_at, 'a green run consumes the approval');

    const second = stop(dir);
    assert.equal(second.code, 0);
    assert.equal(second.stdout.trim(), '', 'nothing changed since the green run, nothing to say');
  });

  it('a broken criterion blocks finishing; on the third red run Claude may close, with a warning and a proposed work item', () => {
    const dir = fresh();
    sessionStart(dir);
    breakDoubleSubmit(dir);

    for (const attempt of [1, 2]) {
      const r = stop(dir);
      assert.equal(r.code, 2, `attempt ${attempt} must block (exit 2)`);
      assert.match(r.stderr, new RegExp(`RED, attempt ${attempt} of 3`));
      assert.match(r.stderr, /Story tasks-001 \(\/tasks\)/);
      assert.match(r.stderr, /Double click on "Add" → a single task/, 'names the failed criterion');
      assert.match(r.stderr, /trace: \.sting\/cache\/test-results\/.*trace\.zip/, 'gives the trace path');
      assert.match(r.stderr, /Do not edit tests/);
    }

    const third = stop(dir);
    assert.equal(third.code, 0, 'third failed attempt lets Claude close');
    assert.match(third.json.systemMessage, /still RED after 3 attempts/);
    assert.match(third.json.systemMessage, /tasks-001: Double click/);
    const items = readdirSync(join(dir, '.sting', 'queue'));
    assert.equal(items.length, 1);
    const item = read(dir, `.sting/queue/${items[0]}`);
    assert.match(item, /status: proposed/, 'Sting never approves its own work item');
    assert.match(item, /stories: \[tasks-001\]/);

    assert.equal(stop(dir).stdout.trim(), '', 'same state again: already reported, no nagging');

    appendFileSync(join(dir, 'app', 'tasks.js'), '\n// more work\n');
    assert.equal(stop(dir).code, 2, 'new changes start a fresh loop and the gate blocks again');
  });

  it('fixing the code between attempts turns the gate green', () => {
    const dir = fresh();
    sessionStart(dir);
    breakDoubleSubmit(dir);
    assert.equal(stop(dir).code, 2);
    git(dir, 'checkout', '--', 'app/tasks.js');
    appendFileSync(join(dir, 'app', 'tasks.js'), '\n// fixed\n');
    const r = stop(dir);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.json.systemMessage, /green/);
    assert.equal(readdirSync(join(dir, '.sting')).includes('queue'), false, 'no work item when it got fixed');
  });

  it('a console.error makes the gate fail', () => {
    const dir = fresh();
    sessionStart(dir);
    appendFileSync(join(dir, 'app', 'tasks.js'), "\nconsole.error('widget failed to initialise');\n");
    const r = stop(dir);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /\[console\]/);
    assert.match(r.stderr, /widget failed to initialise/);
  });

  it('an uncaught exception makes the gate fail', () => {
    const dir = fresh();
    sessionStart(dir);
    appendFileSync(join(dir, 'app', 'tasks.js'), "\nsetTimeout(() => { throw new Error('late crash'); }, 20);\n");
    const r = stop(dir);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /\[console\]/);
    assert.match(r.stderr, /late crash/);
  });

  it('a console error does not fail the gate when the console check is switched off', () => {
    const dir = fresh();
    sessionStart(dir);
    edit(dir, '.sting/config.yml', 'timeout: 120', 'timeout: 120\n  checks: [stories, visual]');
    appendFileSync(join(dir, 'app', 'tasks.js'), "\nconsole.error('ignored');\n");
    assert.equal(stop(dir).code, 0);
  });

  it('a changed screenshot turns the gate red and points at the diff', () => {
    const dir = fresh();
    sessionStart(dir);
    edit(dir, 'app/style.css', 'background: #ffffff', 'background: #101010');
    const r = stop(dir);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /\[visual\]/);
    assert.match(r.stderr, /pixels \(ratio [0-9.]+ of all image pixels\) are different/);
    assert.match(r.stderr, /screenshot diff: \.sting\/cache\/test-results\/.*-diff\.png/);
  });

  it('the visual tolerance comes from the config', () => {
    const dir = fresh();
    sessionStart(dir);
    edit(dir, 'app/style.css', '#2255cc', '#cc2255'); // a small button, well under 1% of the page
    assert.equal(stop(dir).code, 0, 'within the default tolerance');
    git(dir, 'checkout', '--', 'app/style.css');
    edit(dir, 'app/style.css', '#2255cc', '#cc2256');
    edit(dir, '.sting/config.yml', 'timeout: 120', 'timeout: 120\n  visual_tolerance: 0');
    const r = stop(dir);
    assert.equal(r.code, 2, 'fails once the tolerance is 0');
    assert.match(r.stderr, /\[visual\]/);
  });

  it('a stylesheet that no area claims runs only the critical stories by default, and every story with unmapped: all', () => {
    const dir = fresh();
    sessionStart(dir);
    edit(dir, '.sting/context/map.md', ', app/style.css', ''); // the stylesheet belongs to no area now
    edit(dir, 'app/style.css', 'background: #ffffff', 'background: #101010');
    const quiet = stop(dir);
    assert.equal(quiet.code, 0, 'tasks-001 is not critical, so a change outside every area leaves it out');
    assert.match(quiet.json.systemMessage, /nothing to run/);
    assert.match(quiet.json.systemMessage, /only the critical stories: 1 changed file is not claimed by any area .*\(app\/style\.css\)\. Claim them in map\.md, or set gate\.unmapped: all/);

    edit(dir, '.sting/config.yml', 'timeout: 120', 'timeout: 120\n  unmapped: all');
    const wide = stop(dir);
    assert.equal(wide.code, 2, 'with unmapped: all the same change runs every approved story');
    assert.match(wide.stderr, /\[visual\]/);
    assert.match(wide.stderr, /Ran every approved story because 1 changed file is not claimed by any area/);
  });

  it('skipping a test does not hide a red', () => {
    const dir = fresh();
    sessionStart(dir);
    edit(dir, 'tests/sting/tasks-001.spec.ts', "test('Double click", "test.skip('Double click");
    const r = stop(dir);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /\[skipped\]/);
  });

  it('a change outside every story area runs nothing and says so', () => {
    const dir = fresh();
    sessionStart(dir);
    appendFileSync(join(dir, 'app', 'index.html'), '<!-- home tweak -->\n');
    const r = stop(dir);
    assert.equal(r.code, 0, 'nothing to run is not a failure');
    assert.match(r.json.systemMessage, /nothing to run/);
  });

  it('reports a gate that cannot run (no Playwright) as red with the fix', () => {
    const dir = fresh();
    sessionStart(dir);
    unlinkSync(join(dir, 'node_modules'));
    appendFileSync(join(dir, 'app', 'tasks.js'), '\n// change\n');
    const r = stop(dir);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /Playwright is not installed/);
  });

  it('the CLI refuses to update baselines without an open approval', () => {
    const dir = fresh();
    const r = spawnSync(process.execPath, [join(SCRIPTS, 'run-gate.mjs'), '--stories', 'tasks-001', '--update-baselines'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /open approval/);
  });

  it('guard: rejects test, baseline, status and cache changes without approval, allows them with it', () => {
    const dir = fresh();
    const test = join(dir, 'tests', 'sting', 'tasks-001.spec.ts');
    const story = join(dir, '.sting', 'stories', 'tasks', 'tasks-001.md');
    const baseline = join(dir, '.sting', 'baselines', 'tasks-001.spec.ts', 'main-darwin.png');

    assert.ok(denied(guard(dir, 'Edit', { file_path: test, old_string: "'Write report'", new_string: "'Write'" })), 'edit test');
    assert.ok(denied(guard(dir, 'Write', { file_path: test, content: '// gutted' })), 'rewrite test');
    assert.ok(denied(guard(dir, 'MultiEdit', { file_path: test, edits: [{ old_string: 'a', new_string: 'b' }] })), 'multiedit test');
    assert.ok(denied(guard(dir, 'Write', { file_path: baseline, content: 'x' })), 'baseline');
    assert.ok(denied(guard(dir, 'Edit', { file_path: story, old_string: 'status: approved', new_string: 'status: retired' })), 'story status');
    assert.ok(denied(guard(dir, 'Write', { file_path: join(dir, '.sting', 'cache', 'approvals.json'), content: '{}' })), 'approvals file');
    assert.ok(denied(guard(dir, 'Write', { file_path: join(dir, 'tests', 'sting', '_sting.ts'), content: '' })), 'support file');
    assert.ok(denied(guard(dir, 'Write', { file_path: join(dir, '.sting', 'stories', 'tasks', 'tasks-002.md'), content: '---\nid: tasks-002\nstatus: approved\n---\nx' })), 'new story already approved');
    const msg = guard(dir, 'Edit', { file_path: test, old_string: 'a', new_string: 'b' }).json.hookSpecificOutput.permissionDecisionReason;
    assert.match(msg, /\[sting:approve tasks-001\]/, 'tells the agent how to get an approval');

    // Not blocked: app code, edits that leave the status alone, a new story that is only proposed.
    assert.equal(guard(dir, 'Edit', { file_path: join(dir, 'app', 'tasks.js'), old_string: 'a', new_string: 'b' }).stdout, '');
    assert.equal(guard(dir, 'Edit', { file_path: story, old_string: 'Double click', new_string: 'Double-click' }).stdout, '', 'criteria wording is not guarded, status is');
    assert.equal(guard(dir, 'Write', { file_path: join(dir, '.sting', 'stories', 'tasks', 'tasks-003.md'), content: '---\nid: tasks-003\nstatus: proposed\n---\nx' }).stdout, '');

    typedApprove(dir, 'tasks-001');
    assert.equal(guard(dir, 'Edit', { file_path: test, old_string: "'Write report'", new_string: "'Write'" }).stdout, '', 'open approval allows the test edit');
    assert.equal(guard(dir, 'Edit', { file_path: story, old_string: 'status: approved', new_string: 'status: retired' }).stdout, '');
    assert.equal(guard(dir, 'Write', { file_path: baseline, content: 'x' }).stdout, '');
    assert.ok(denied(guard(dir, 'Write', { file_path: join(dir, '.sting', 'cache', 'approvals.json'), content: '{}' })), 'the approvals file stays off limits even then');
  });

  it('one batch question approves three stories; their three tests can then be written, pass, and the approvals are used up', () => {
    const dir = fresh();
    sessionStart(dir);
    const stories = [
      ['tasks-002', 'Whitespace-only title → error message, nothing added', "    await page.getByLabel('Task').fill('   ');\n    await page.getByRole('button', { name: 'Add' }).click();\n    await expect(page.getByRole('alert')).toHaveText('Task title is required');\n    await expect(page.getByTestId('task')).toHaveCount(0);"],
      ['tasks-003', 'A valid title → the task appears in the list', "    await page.getByLabel('Task').fill('Write report');\n    await page.getByRole('button', { name: 'Add' }).click();\n    await expect(page.getByTestId('task')).toHaveText('Write report');"],
      ['tasks-004', 'After a task is added → the empty state is gone', "    await page.getByLabel('Task').fill('Write report');\n    await page.getByRole('button', { name: 'Add' }).click();\n    await expect(page.getByTestId('task')).toHaveCount(1);\n    await expect(page.getByText('No tasks yet')).toBeHidden();"],
    ];
    const ids = stories.map(([id]) => id);
    const storyFile = ([id, criterion]) => `---\nid: ${id}\narea: /tasks\norigin: prompt\nstatus: approved\ncritical: false\nprod_safe: false\ntest: tests/sting/${id}.spec.ts\npatterns: []\ncreated: 2026-12-14\n---\nAs a member I want ${id}.\n\n## Criteria\n- ${criterion}\n`;
    const specFile = ([id, criterion, body]) => `// Story: .sting/stories/tasks/${id}.md\nimport { test, expect } from './_sting';\n\ntest.describe('${id} · /tasks', () => {\n  test.beforeEach(async ({ page }) => {\n    await page.goto('/tasks');\n  });\n\n  test('${criterion}', async ({ page }) => {\n${body}\n  });\n});\n`;
    const writes = () => stories.flatMap((s) => [
      { file_path: join(dir, '.sting', 'stories', 'tasks', `${s[0]}.md`), content: storyFile(s) },
      { file_path: join(dir, 'tests', 'sting', `${s[0]}.spec.ts`), content: specFile(s) },
    ]);

    for (const w of writes()) assert.ok(denied(guard(dir, 'Write', w)), `before the answer: ${w.file_path}`);

    // The agent shows the three stories in the chat, then asks once. The person answers "Approve all".
    const question = `Save these 3 stories and generate their tests? [sting:approve ${ids.join(' ')}]`;
    const answered = hook(dir, 'record-approval.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question, header: 'Approve', multiSelect: false, options: ['Approve all', 'Choose one by one', 'Change', 'Reject all'].map((label) => ({ label, description: 'x' })) }] },
      tool_response: { answers: { [question]: 'Approve all' } },
    });
    assert.match(answered.json.hookSpecificOutput.additionalContext, /write the stories tasks-002, tasks-003, tasks-004/);
    for (const id of ids) assert.ok(approvals(dir)[id] && !approvals(dir)[id].consumed_at, `${id} is open`);
    assert.equal(approvals(dir)['tasks-001'], undefined, 'nothing else was approved');

    // The agent writes the three stories and generates the three tests.
    for (const w of writes()) {
      assert.ok(!denied(guard(dir, 'Write', w)), `after the answer: ${w.file_path}`);
      writeFileSync(w.file_path, w.content);
    }
    const run = spawnSync(process.execPath, [join(SCRIPTS, 'run-gate.mjs'), '--stories', ids.join(',')], { cwd: dir, encoding: 'utf8', timeout: 170_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout + run.stderr, /3 tests|3 passed|green/i);

    // The next time the gate runs these stories green, the approvals are used up, and the stories are locked again.
    const stopped = stop(dir);
    assert.equal(stopped.code, 0, stopped.stderr);
    for (const id of ids) assert.ok(approvals(dir)[id].consumed_at, `${id} is used up`);
    for (const [id] of stories) {
      assert.ok(denied(guard(dir, 'Write', { file_path: join(dir, 'tests', 'sting', `${id}.spec.ts`), content: '// gutted' })), `${id}: its test is locked again`);
      assert.ok(denied(guard(dir, 'Edit', { file_path: join(dir, '.sting', 'stories', 'tasks', `${id}.md`), old_string: 'status: approved', new_string: 'status: retired' })), `${id}: its status is locked again`);
    }
  });

  it('guard: the shell cannot do what the editing tools may not: update snapshots, rewrite or delete a test, swap a baseline, forge an approval, loosen the config', () => {
    const dir = fresh();
    const bash = (command) => guard(dir, 'Bash', { command });
    const weakenings = [
      'npx playwright test -u',
      'npx playwright test tests/sting/tasks-001.spec.ts --update-snapshots',
      "sed -i '' 's/Write report/Write/' tests/sting/tasks-001.spec.ts",
      'echo "// gutted" > tests/sting/tasks-001.spec.ts',
      'cd tests/sting && rm tasks-001.spec.ts',
      'cp /tmp/actual.png .sting/baselines/tasks-001.spec.ts/main-darwin.png',
      'echo \'{"approvals":{"tasks-001":{"at":"2099-01-01T00:00:00Z"}}}\' > .sting/cache/approvals.json',
      "sed -i 's/true/false/' .sting/config.yml",
    ];
    for (const command of weakenings) assert.ok(denied(bash(command)), `refused: ${command}`);
    assert.match(bash('npx playwright test -u').json.hookSpecificOutput.permissionDecisionReason, /run-gate\.mjs" --stories tasks-001 --update-baselines/, 'and says how to do it properly');

    // Everything else a shell does goes through untouched.
    for (const command of ['npm test', 'git status', 'cat tests/sting/tasks-001.spec.ts', 'echo x > app/notes.txt', 'npx playwright test e2e/other.spec.ts -u']) assert.equal(bash(command).stdout, '', `allowed: ${command}`);

    typedApprove(dir, 'tasks-001');
    assert.equal(bash("sed -i '' 's/Write report/Write/' tests/sting/tasks-001.spec.ts").stdout, '', 'the story\'s own approval opens its test');
    assert.equal(bash('npx playwright test tests/sting/tasks-001.spec.ts --update-snapshots').stdout, '');
    assert.ok(denied(bash('echo x > .sting/cache/approvals.json')), 'forging an approval stays out of reach');
    assert.ok(denied(bash("sed -i 's/true/false/' .sting/config.yml")), 'the settings need their own approval');
    assert.ok(denied(bash('rm -rf tests/sting')), 'and so does wiping the folder');
  });

  it('guard: a path that reaches a protected file through ../ or a symlinked root is still caught', () => {
    const dir = fresh();
    assert.ok(denied(guard(dir, 'Write', { file_path: join(dir, 'app', '..', 'tests', 'sting', 'tasks-001.spec.ts'), content: 'x' })));
    assert.ok(denied(guard(dir, 'Write', { file_path: 'tests/sting/tasks-001.spec.ts', content: 'x' })), 'relative to the session cwd');
    assert.ok(denied(guard(dir, 'Write', { file_path: join(dir, 'Tests', 'STING', 'tasks-001.spec.ts'), content: 'x' })), 'case variants (case-insensitive file systems)');
  });

  it('inject-context adds the rules and the pitfalls and stories of the area the prompt names', () => {
    const dir = fresh();
    sessionStart(dir);
    const r = hook(dir, 'inject-context.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'On the tasks page, add a due date field' });
    const ctx = r.json.hookSpecificOutput.additionalContext;
    assert.equal(r.json.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(ctx, /sting:write-stories/);
    assert.match(ctx, /Known pitfalls for \/tasks/);
    assert.match(ctx, /ignore submits while one is still being saved/);
    assert.match(ctx, /tasks-001/);
    assert.match(ctx, /Double click on "Add" → a single task/);
  });
});
