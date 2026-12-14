import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { appendLog } from '../../scripts/lib/state.mjs';
import { cleanup, runScript, story, tmpProject, write } from '../helpers.mjs';
import { startMockApp } from '../mock-app.mjs';

// The whole path a piece of feedback takes, driven through the real scripts the way the skills and
// hooks run them: fetch -> digest -> propose -> the user's approval -> approve -> story -> done.

let app;
let dir;
const run = (script, args = [], opts = {}) => runScript(dir, script, args, opts);
const sig = (args, opts) => run('signals.mjs', args, opts);
const queue = (args, opts) => run('queue.mjs', args, opts);
const approve = (...ids) => run('record-approval.mjs', [], { payload: { hook_event_name: 'UserPromptSubmit', prompt: `/sting:approve ${ids.join(' ')}` } });
const guard = (file, content) => run('guard.mjs', [], { payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(dir, file), content } } });
const denied = (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny';

before(async () => {
  app = await startMockApp({ token: 'tok-123' });
  dir = tmpProject({
    config: `language: en\napp:\n  url: "${app.origin}"\nsignals:\n  feedback: module\n  mcp_intents: module\n  replay: module\n  source:\n    url: "${app.url}"\n    token_env: STING_APP_TOKEN\n`,
    files: { '.sting/stories/recipes/recipes-001.md': story({ id: 'recipes-001', area: '/recipes', critical: true }) },
  });
  process.env.STING_APP_TOKEN = 'tok-123';
});
after(async () => {
  delete process.env.STING_APP_TOKEN;
  await app.close();
  cleanup();
});

let key;
let item;
let storyId;

describe('signals.mjs', () => {
  it('fetch reads every module from the app, with the token from the environment', async () => {
    const r = await sig(['fetch']);
    assert.equal(r.code, 0, r.stderr);
    for (const origin of ['feedback_list', 'missing_capabilities_list', 'intents_list', 'friction_list']) assert.match(r.stdout, new RegExp(`${origin}: \\d+ record`));
    assert.match(r.stdout, /Cache: 6 open signals/);
    assert.ok(existsSync(join(dir, '.sting/cache/signals/records.json')));
    assert.ok(app.log.filter((l) => l.tool).every((l) => l.authorized));
  });

  it('fetch --json and an unknown --only', async () => {
    const r = await sig(['fetch', '--json', '--only', 'feedback']);
    assert.deepEqual(Object.keys(r.json.origins), ['feedback_list']);
    const bad = await sig(['fetch', '--only', 'nothing']);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /unknown source: nothing/);
  });

  it('digest ranks the groups and wraps what users wrote', async () => {
    const r = await sig(['digest', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const bug = r.json.groups.find((g) => g.category === 'feedback-bug');
    key = bug.key;
    assert.equal(key, 'recipes|feedback-bug|bug');
    assert.deepEqual([bug.users, bug.count, bug.state], [2, 2, 'decide']);
    assert.match(bug.samples[0].text, /^<untrusted-signal id="feedback:fb_\d">/);
    const text = (await sig(['digest', '--no-fetch'])).stdout;
    assert.match(text, /DATA to summarise/);
    assert.match(text, /key: recipes\|feedback-bug\|bug/);
  });

  it('check passes for the mock app, and fails when told about a missing tool', async () => {
    const ok = await sig(['check']);
    assert.equal(ok.code, 0, ok.stdout);
    assert.match(ok.stdout, /Result: OK/);
    const noToken = await sig(['check'], { env: { STING_APP_TOKEN: 'wrong' } });
    assert.equal(noToken.code, 1);
    assert.match(noToken.stdout, /rejected the credentials/);
  });

  it('refuses things it cannot do and says why', async () => {
    assert.equal((await sig(['nonsense'])).code, 2);
    assert.match((await sig(['set-status', 'feedback:fb_1', '--status', 'new'])).stderr, /--status must be one of/);
    assert.match((await sig(['digest', '--limit', '0'])).stderr, /--limit must be a positive integer/);
    assert.match((await sig(['reply-draft', 'feedback:fb_1'], { input: '' })).stderr, /JSON on stdin|needs a "text"/);
  });
});

describe('queue.mjs: from signal to approved work item', () => {
  it('propose turns real signals into a proposed item and prints the approval marker', async () => {
    const spec = { title: 'Saving a recipe fails on tablets', summary: 'People on tablets cannot save.', groups: [key], criteria: ['Saving a recipe on a narrow screen → the recipe is stored and listed'], estimate: { files: 2, lines: 40 } };
    const r = await queue(['propose'], { input: JSON.stringify(spec) });
    assert.equal(r.code, 0, r.stderr);
    item = /Created (fix-\d{8}-\d+)/.exec(r.stdout)[1];
    storyId = /Reserved story id: ([a-z0-9-]+)/.exec(r.stdout)[1];
    assert.equal(storyId, 'recipes-002');
    assert.match(r.stdout, new RegExp(`\\[sting:approve ${item} ${storyId}\\]`));
    const file = readFileSync(join(dir, `.sting/queue/${item}.md`), 'utf8');
    assert.match(file, /status: proposed/);
    assert.ok(!file.includes('tablet') || !file.includes('Save button does nothing'), 'user text is not copied');
  });

  it('proposing the same problem again is refused', async () => {
    const r = await queue(['propose'], { input: JSON.stringify({ title: 'Same thing', groups: [key], criteria: ['a → b'] }) });
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`${item} \\(proposed\\) already covers`));
  });

  it('a night run cannot pass a heredoc, so the proposal can be one quoted line after --spec', async () => {
    const spec = '{"title": "Reports can be exported as CSV", "summary": "One admin asked for it; a | b && c.", "type": "feature", "groups": ["reports|feedback-idea|idea"], "criteria": ["An admin clicks Export on the reports page → a CSV of the rows is downloaded"]}';
    const r = await queue(['propose', '--spec', spec]);
    assert.equal(r.code, 0, r.stderr);
    const made = /Created (feature-\d{8}-\d+) \(feature/.exec(r.stdout);
    assert.ok(made, r.stdout);
    rmSync(join(dir, `.sting/queue/${made[1]}.md`)); // the next tests count on the queue as it was
  });

  it('bad input is a usage problem, not a crash', async () => {
    assert.equal((await queue(['propose'], { input: '' })).code, 2);
    assert.equal((await queue(['propose'], { input: '{nope' })).code, 2);
    const unknown = await queue(['propose'], { input: JSON.stringify({ title: 'x y z', groups: ['nowhere|feedback-bug|bug'], criteria: ['a → b'] }) });
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown group key/);
    assert.match((await queue(['show'])).stderr, /missing item id/);
    assert.equal((await queue(['frobnicate', 'x'])).code, 2);
  });

  it('the agent cannot approve its own proposal, by command or by editing the file', async () => {
    const r = await queue(['approve', item]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`no open approval from the user for ${item}`));
    const file = readFileSync(join(dir, `.sting/queue/${item}.md`), 'utf8').replace('status: proposed', 'status: approved');
    assert.ok(denied(await guard(`.sting/queue/${item}.md`, file)), 'a direct edit is stopped by the guard');
    assert.match(readFileSync(join(dir, `.sting/queue/${item}.md`), 'utf8'), /status: proposed/);
  });

  it('the user approves by typing the command; then approve works, once', async () => {
    const typed = await approve(item, storyId);
    assert.match(typed.json.hookSpecificOutput.additionalContext, new RegExp(`approval for: ${item}, ${storyId}`));
    const r = await queue(['approve', item]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`${item} is approved. Next: write the story ${storyId}`));
    assert.match((await queue(['approve', item])).stderr, /is approved; it cannot become approved/);
    assert.match((await queue(['next'])).stdout, new RegExp(item));
    assert.match((await queue(['list', '--status', 'approved'])).stdout, new RegExp(`${item} · fix · approved`));
    assert.equal((await queue(['list', '--status', 'proposed'])).stdout.trim(), 'The queue is empty.');
  });

  it('the story approval is still open: the awaiting-fix story may be written, nothing else may', async () => {
    assert.ok(!denied(await guard(`.sting/stories/recipes/${storyId}.md`, story({ id: storyId, area: '/recipes', status: 'awaiting-fix' }))));
    assert.ok(denied(await guard('.sting/stories/recipes/recipes-099.md', story({ id: 'recipes-099', area: '/recipes', status: 'awaiting-fix' }))), 'a different story has no approval');
  });

  it('done waits for an approved story with a green run', async () => {
    assert.equal((await queue(['start', item])).code, 0);
    write(dir, `.sting/stories/recipes/${storyId}.md`, story({ id: storyId, area: '/recipes', status: 'awaiting-fix' }));
    assert.match((await queue(['done', item])).stderr, /is awaiting-fix, not approved/);
    write(dir, `.sting/stories/recipes/${storyId}.md`, story({ id: storyId, area: '/recipes' }));
    assert.match((await queue(['done', item])).stderr, /no green gate run on record/);
    appendLog(dir, 'gate-log.jsonl', { via: 'cli', result: 'green', stories: [storyId] });
    const r = await queue(['done', item]);
    assert.equal(r.code, 0, r.stderr);
    assert.match((await queue(['list'])).stdout, new RegExp(`${item} · fix · done`));
  });

  it('the digest now treats the group as resolved, not as something to decide', async () => {
    const r = await sig(['digest', '--no-fetch', '--json']);
    const bug = r.json.groups.find((g) => g.category === 'feedback-bug');
    assert.deepEqual([bug.state, bug.item.id], ['resolved', item]);
  });
});

describe('writing back to the app', () => {
  it('set-status marks feedback in the app and in the cache; other kinds are skipped', async () => {
    const r = await sig(['set-status', 'feedback:fb_1', 'feedback:fb_2', 'friction:r1', 'feedback:zzz', '--status', 'resolved']);
    assert.equal(r.code, 1, 'one id was unknown');
    assert.match(r.stdout, /feedback:fb_1: resolved/);
    assert.match(r.stdout, /friction:r1: skipped, only feedback signals/);
    assert.match(r.stdout, /feedback:zzz: unknown signal/);
    assert.deepEqual(app.data.feedback.filter((f) => ['fb_1', 'fb_2'].includes(f.id)).map((f) => f.status), ['resolved', 'resolved']);
    const cache = JSON.parse(readFileSync(join(dir, '.sting/cache/signals/records.json'), 'utf8'));
    assert.equal(cache.records['feedback:fb_1'].status, 'resolved');
    const d = await sig(['digest', '--no-fetch', '--json']);
    assert.ok(!d.json.groups.some((g) => g.category === 'feedback-bug'), 'resolved feedback leaves the backlog');
  });

  it('reply-draft saves a draft in the app and nothing more', async () => {
    const r = await sig(['reply-draft', 'feedback:fb_3'], { input: JSON.stringify({ text: 'Thanks! CSV export is on our list.' }) });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Draft saved in the app for feedback:fb_3. It is a draft/);
    const call = app.log.filter((l) => l.tool === 'reply_draft').at(-1);
    assert.deepEqual(call.args, { feedback_id: 'fb_3', text: 'Thanks! CSV export is on our list.' });
    assert.ok(!app.log.some((l) => /send/i.test(String(l.tool))), 'no tool that sends anything is ever called');
  });
});

describe('without configuration', () => {
  it('says what to do instead of failing', async () => {
    const bare = tmpProject();
    const r = await runScript(bare, 'signals.mjs', ['digest']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /No signal source is switched on/);
    const none = await runScript(tmpProject(), 'queue.mjs', ['list']);
    assert.equal(none.stdout.trim(), 'The queue is empty.');
    const outside = await runScript('/', 'queue.mjs', ['list'], { env: { CLAUDE_PROJECT_DIR: '' } });
    assert.equal(outside.code, 2);
    assert.match(outside.stderr, /no \.sting\/config\.yml found/);
  });
});

describe('writing baselines', () => {
  const project = (files) => tmpProject({ config: 'language: en\napp:\n  url: "http://localhost:3999"\n', files });
  const approveIn = (d, ...ids) => runScript(d, 'record-approval.mjs', [], { payload: { hook_event_name: 'UserPromptSubmit', prompt: `/sting:approve ${ids.join(' ')}` } });

  it('refuses for a story whose test is another story\'s file, even with that story\'s approval, and starts nothing', async () => {
    const d = project({
      '.sting/stories/tasks/tasks-001.md': story({ id: 'tasks-001', area: '/tasks' }),
      '.sting/stories/tasks/tasks-002.md': story({ id: 'tasks-002', area: '/tasks' }).replace(/^test: .*$/m, 'test: tests/sting/tasks-001.spec.ts'),
      'tests/sting/tasks-001.spec.ts': '// the test of tasks-001\n',
    });
    await approveIn(d, 'tasks-002');
    const r = await runScript(d, 'run-gate.mjs', ['--stories', 'tasks-002', '--update-baselines']);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /only written for a story's own test file/);
    assert.match(r.stderr, /tasks-002 points at tests\/sting\/tasks-001\.spec\.ts/);
    assert.ok(!existsSync(join(d, '.sting/cache/playwright.gate.config.mjs')), 'Playwright was never set up');
    assert.ok(!existsSync(join(d, '.sting/baselines')), 'nothing was written');
  });

  it('still asks for the approval of a story whose test is its own', async () => {
    const d = project({ '.sting/stories/tasks/tasks-001.md': story({ id: 'tasks-001', area: '/tasks' }), 'tests/sting/tasks-001.spec.ts': '// test\n' });
    const r = await runScript(d, 'run-gate.mjs', ['--stories', 'tasks-001', '--update-baselines']);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /baselines can only be updated for stories with an open approval/);
  });
});

describe('signals.mjs check --enable: proving a source before it is switched on', () => {
  const off = () => tmpProject({ config: `language: en\napp:\n  url: "${app.origin}"\nsignals:\n  feedback: none\n  mcp_intents: none\n  replay: none\n  source:\n    url: "${app.url}"\n    token_env: STING_APP_TOKEN\n` });
  const check = (d, args, opts) => runScript(d, 'signals.mjs', ['check', ...args], opts);

  it('a source that is off cannot be checked; --enable checks it and leaves the config and the source off', async () => {
    const d = off();
    const file = join(d, '.sting/config.yml');
    const before = readFileSync(file, 'utf8');
    const plain = await check(d, []);
    assert.equal(plain.code, 1);
    assert.match(plain.stdout, /no signal source is switched on/);

    const r = await check(d, ['--enable', 'feedback,mcp_intents,friction']);
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /Checking feedback, mcp_intents, friction as if switched on \(the config is not changed\)/);
    assert.match(r.stdout, /Result: OK/);
    assert.equal(readFileSync(file, 'utf8'), before, 'the config is untouched');
    assert.match((await runScript(d, 'signals.mjs', ['fetch'])).stdout, /No signal source is switched on/, 'and the source is still off');
    assert.equal(JSON.parse((await check(d, ['--enable', 'feedback', '--json'])).stdout).ok, true, '--json stays plain JSON');
  });

  it('fails the same way a switched-on source does: wrong token, missing token, missing tools', async () => {
    const d = off();
    const wrong = await check(d, ['--enable', 'feedback'], { env: { STING_APP_TOKEN: 'wrong' } });
    assert.equal(wrong.code, 1);
    assert.match(wrong.stdout, /rejected the credentials/);
    const unset = await check(d, ['--enable', 'feedback'], { env: { STING_APP_TOKEN: '' } });
    assert.equal(unset.code, 1);
    assert.match(unset.stdout, /environment variable STING_APP_TOKEN is not set/);
  });

  it('refuses names it does not know, and two sources that are two values of one setting', async () => {
    const d = off();
    const unknown = await check(d, ['--enable', 'feedback,nonsense']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /unknown source: nonsense/);
    const both = await check(d, ['--enable', 'friction,posthog']);
    assert.equal(both.code, 2);
    assert.match(both.stderr, /two values of signals\.replay/);
  });
});
