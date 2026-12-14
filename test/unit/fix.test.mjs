import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  WORKER_STALE_MS, abandonFix, buildPullRequest, claimFix, describeKept, finishFix, fixOverview, gateFix, offLimitsChanges, reclassifyFix, reviewBrief,
  scopeOf, syncFixes, touchWorker, uncommittedFor, workerAlive,
} from '../../scripts/lib/fix.mjs';
import { QueueError, readItem, updateItem } from '../../scripts/lib/queue.mjs';
import { changeSize, openPullRequest } from '../../scripts/lib/worktree.mjs';
import { cleanup, git, story, tmpProject, write } from '../helpers.mjs';

// Real git, a fake Playwright runner and a fake "open the pull request": nothing here needs a browser or a network.
after(cleanup);

const ID = 'fix-20261213-1';
const NOW = new Date('2026-12-13T12:00:00Z');
const STORY_FILE = '.sting/stories/recipes/recipes-001.md';

function fixture({ config = '', item = {}, files = {}, itemId = ID } = {}) {
  const dir = tmpProject({
    repo: false,
    config: `language: en\n${config}`,
    files: {
      [STORY_FILE]: story({ id: 'recipes-001', area: '/recipes', status: 'awaiting-fix', criteria: ['Saving on a narrow screen → the recipe is stored'] }),
      'tests/sting/recipes-001.spec.ts': '// test\n',
      'tests/sting/_sting.ts': '// support\n',
      'src/recipes/save.js': 'export const save = () => 1;\n',
      'package.json': '{"name":"app"}\n',
      ...files,
    },
  });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  const fields = { id: itemId, type: 'fix', status: 'approved', autonomy: 'auto', title: 'Saving a recipe fails on tablets', area: '/recipes', stories: '[recipes-001]', score: 50, users: 2, count: 3, ...item };
  write(dir, `.sting/queue/${itemId}.md`, `---\n${Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\nWhat is wrong.\n`);
  return dir;
}

const claimed = (opts) => {
  const dir = fixture(opts);
  const c = claimFix({ root: dir, id: ID, now: NOW });
  assert.equal(c.outcome, 'claimed');
  return { dir, tree: c.tree, c };
};

const fakeRunner = (outcomes = {}, calls = []) => async (opts) => {
  calls.push(opts);
  return {
    durationMs: 30,
    parsed: {
      errors: [],
      tests: opts.testFiles.flatMap((f) => {
        const id = f.replace(/^tests\/sting\//, '').replace(/\.spec\.ts$/, '');
        return (outcomes[id] ?? [{ title: 'works', status: 'expected' }]).map((t) => ({ file: join(opts.root, f), line: 3, title: t.title, group: [], status: t.status, durationMs: 5, errors: t.errors ?? [], attachments: [] }));
      }),
    },
  };
};
const RED = { 'recipes-001': [{ title: 'works', status: 'unexpected', errors: ['Error: expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1'] }] };
const edit = (tree, rel, text) => writeFileSync(join(tree, rel), text);
const commitsAhead = (tree, base) => git(tree, 'log', '--format=%s', `${base}..HEAD`).stdout.trim().split('\n').filter(Boolean);

describe('claiming a fix', () => {
  it('builds the worktree and the branch from what is committed, links node_modules, and records where the work is', () => {
    const dir = fixture();
    mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true });
    write(dir, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
    const head = git(dir, 'rev-parse', 'HEAD').stdout.trim();

    const c = claimFix({ root: dir, id: ID, now: NOW });
    assert.equal(c.outcome, 'claimed');
    assert.equal(c.tree, join(dir, '.claude/worktrees', `sting-${ID}`));
    assert.equal(c.branch, `sting/${ID}`);
    assert.deepEqual(c.limits, { files: 5, lines: 200 });
    assert.deepEqual(c.stories.map((s) => s.id), ['recipes-001']);
    assert.ok(existsSync(join(c.tree, 'src/recipes/save.js')));
    assert.ok(existsSync(join(c.tree, 'tests/sting/recipes-001.spec.ts')));
    assert.ok(lstatSync(join(c.tree, 'node_modules')).isSymbolicLink());
    assert.deepEqual(c.linked, ['node_modules']);

    const item = readItem(dir, ID);
    assert.deepEqual([item.status, item.branch, item.worktree, item.base_branch, item.base_sha], ['in-progress', `sting/${ID}`, `.claude/worktrees/sting-${ID}`, 'main', head]);
    assert.equal(git(c.tree, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(), `sting/${ID}`);

    const exclude = readFileSync(join(dir, '.git/info/exclude'), 'utf8');
    assert.match(exclude, /^\/\.claude\/worktrees\/$/m);
    assert.match(exclude, /^\/node_modules$/m);
    assert.ok(!/\.claude/.test(git(dir, 'status', '--porcelain').stdout), 'the worktrees stay out of git status');
    assert.ok(!/node_modules/.test(git(c.tree, 'status', '--porcelain').stdout), 'and so does the link to node_modules');
  });

  it('refuses what is not committed, and says which file', () => {
    const dir = fixture();
    write(dir, STORY_FILE, `${readFileSync(join(dir, STORY_FILE), 'utf8')}\n- one more criterion\n`);
    assert.throws(() => claimFix({ root: dir, id: ID, now: NOW }), (e) => e instanceof QueueError && /a worktree is a checkout of what is committed/.test(e.message) && /recipes-001\.md \(has uncommitted changes\)/.test(e.message));
    assert.equal(readItem(dir, ID).status, 'approved');
    assert.ok(!existsSync(join(dir, '.claude/worktrees')), 'nothing was created');

    const other = fixture({ item: { stories: '[recipes-002]' } });
    write(other, '.sting/stories/recipes/recipes-002.md', story({ id: 'recipes-002', area: '/recipes', status: 'awaiting-fix' }));
    write(other, 'tests/sting/recipes-002.spec.ts', '// not committed\n');
    assert.deepEqual(uncommittedFor(other, readItem(other, ID)).map((s) => s.replace(/\s.*/, '')), ['.sting/stories/recipes/recipes-002.md', 'tests/sting/recipes-002.spec.ts']);
    assert.deepEqual(uncommittedFor(fixture(), readItem(fixture(), ID)), []);
  });

  it('refuses an item that is not an approved autonomous fix with a story', () => {
    assert.throws(() => claimFix({ root: fixture({ item: { autonomy: 'manual' } }), id: ID, now: NOW }), /is not an autonomous fix \(type fix, autonomy manual\)/);
    assert.throws(() => claimFix({ root: fixture({ item: { status: 'proposed' } }), id: ID, now: NOW }), /only an approved item can be claimed/);
    assert.throws(() => claimFix({ root: fixture({ item: { type: 'feature' } }), id: ID, now: NOW }), /is not an autonomous fix \(type feature/);
    assert.throws(() => claimFix({ root: fixture({ item: { stories: undefined } }), id: ID, now: NOW }), /needs its story first/);
    assert.throws(() => claimFix({ root: fixture({ item: { stories: '[recipes-009]' } }), id: ID, now: NOW }), /needs its story first \(recipes-009\)/);
    assert.throws(() => claimFix({ root: fixture({ files: { [STORY_FILE]: story({ id: 'recipes-001', area: '/recipes', status: 'retired' }) } }), id: ID, now: NOW }), /story recipes-001 is retired/);
  });

  it('hands the item back as a feature when its estimate is already over the limits', () => {
    const dir = fixture({ item: { estimate: '\n  files: 9\n  lines: 400' } });
    const c = claimFix({ root: dir, id: ID, now: NOW });
    assert.equal(c.outcome, 'reclassified');
    assert.match(c.reason, /the estimate \(9 files, 400 lines\) is above what counts as a small fix \(5 files, 200 lines\)/);
    const item = readItem(dir, ID);
    assert.deepEqual([item.type, item.status, item.autonomy], ['feature', 'proposed', 'manual']);
    assert.ok(!existsSync(join(dir, '.claude/worktrees')), 'no worktree was made for it');
  });

  it('keeps to autonomy.max_parallel', () => {
    const dir = fixture({ config: 'autonomy:\n  max_parallel: 1\n' });
    write(dir, '.sting/queue/fix-20261213-2.md', '---\nid: fix-20261213-2\ntype: fix\nstatus: in-progress\nautonomy: auto\nscore: 10\n---\nx\n');
    assert.throws(() => claimFix({ root: dir, id: ID, now: NOW }), /1 autonomous fixes are already running \(autonomy\.max_parallel is 1\)/);
  });

  it('cannot claim a fix twice, but can pick one up again after a crash, even when its folder is gone', () => {
    const { dir, tree } = claimed();
    assert.throws(() => claimFix({ root: dir, id: ID, now: NOW }), /already in progress \(a worker has it\)/);
    rmSync(tree, { recursive: true, force: true });
    const again = claimFix({ root: dir, id: ID, resume: true, now: NOW });
    assert.equal(again.resumed, true);
    assert.ok(existsSync(join(again.tree, 'src/recipes/save.js')), 'the worktree is back, on the same branch');
    assert.equal(git(again.tree, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(), `sting/${ID}`);
  });
});

describe('how big the change is', () => {
  it('counts what a fix changes, not what Sting writes (stories, tests, baselines), with new files by their lines', () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\nexport const more = 1;\n');
    write(tree, 'src/recipes/helper.js', 'a\nb\nc\n');
    write(tree, 'tests/sting/recipes-001.spec.ts', '// changed test\n');
    write(tree, '.sting/baselines/recipes-001.spec.ts/main.png', 'x');
    write(tree, '.sting/stories/recipes/recipes-001.md', 'changed');
    const s = scopeOf({ root: dir, id: ID });
    assert.deepEqual(s.paths, ['src/recipes/helper.js', 'src/recipes/save.js']);
    assert.deepEqual([s.files, s.lines, s.within], [2, 6, true]);
    assert.deepEqual(s.limits, { files: 5, lines: 200 });
    assert.deepEqual(s.reasons, []);
  });

  it('says why a change is no longer small: too many files, too many lines, or a change to what the app depends on', () => {
    const { dir, tree } = claimed({ config: 'autonomy:\n  small_fix_max_files: 2\n  small_fix_max_lines: 8\n' });
    for (const n of [1, 2, 3]) write(tree, `src/recipes/extra${n}.js`, 'x\n'.repeat(4));
    const big = scopeOf({ root: dir, id: ID });
    assert.equal(big.within, false);
    assert.deepEqual(big.reasons, ['3 files changed (a small fix is at most 2)', '12 lines changed (a small fix is at most 8)']);

    const deps = claimed();
    edit(deps.tree, 'package.json', '{"name":"app","dependencies":{"left-pad":"1"}}\n');
    const d = scopeOf({ root: deps.dir, id: ID });
    assert.equal(d.within, false);
    assert.match(d.reasons.join(), /it changes what the app depends on \(package\.json\)/);
  });

  it('a change of nothing counts as nothing, and binary files as one file with no lines', () => {
    const { tree, c } = claimed();
    const base = c.item.base_sha;
    assert.deepEqual(changeSize(tree, base), { files: 0, lines: 0, paths: [] });
    writeFileSync(join(tree, 'logo.bin'), Buffer.from([0, 1, 2, 0, 255, 0, 9]));
    git(tree, 'add', 'logo.bin');
    git(tree, 'commit', '-qm', 'binary');
    const size = changeSize(tree, base);
    assert.deepEqual([size.files, size.paths], [1, ['logo.bin']]);
    assert.equal(size.lines, 0);
  });

  it('counts committed work too, so a worker that committed on its own does not hide it', () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 3;\n');
    git(tree, 'commit', '-qam', 'worker commit');
    assert.deepEqual(scopeOf({ root: dir, id: ID }).paths, ['src/recipes/save.js']);
  });
});

describe('what a fix may not touch', () => {
  it('lists changes to tests, baselines, stories, settings, shared state and CI workflows, and ignores application code', () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    assert.deepEqual(offLimitsChanges({ root: dir, id: ID }), []);
    edit(tree, 'tests/sting/recipes-001.spec.ts', '// weakened\n');
    write(tree, '.sting/baselines/recipes-001.spec.ts/main.png', 'x');
    write(tree, '.sting/config.yml', 'language: en\ngate:\n  checks: []\n');
    write(tree, '.sting/queue/fix-20261213-9.md', 'x');
    write(tree, '.sting/releases/1.0.0.md', 'x');
    write(tree, '.sting/quarantine.md', 'x');
    write(tree, '.github/workflows/sting-nightly.yml', 'x');
    const off = offLimitsChanges({ root: dir, id: ID });
    for (const path of ['tests/sting/recipes-001.spec.ts', '.sting/baselines/recipes-001.spec.ts/main.png', '.sting/config.yml', '.sting/queue/fix-20261213-9.md', '.sting/releases/1.0.0.md', '.sting/quarantine.md', '.github/workflows/sting-nightly.yml']) assert.ok(off.includes(path), path);
    assert.ok(!off.includes('src/recipes/save.js'));
  });

  it('allows what a worker is told to write: a pitfall in the context folder', () => {
    const { dir, tree } = claimed();
    write(tree, '.sting/context/pitfalls.md', '## /recipes\n- Saving on a narrow screen lost the form → keep the form mounted\n');
    assert.deepEqual(offLimitsChanges({ root: dir, id: ID }), []);
  });
});

describe('finishing a fix', () => {
  const finish = (dir, extra = {}) => finishFix({ root: dir, id: ID, runner: fakeRunner(), open: () => ({ url: 'https://github.example/o/r/pull/9' }), now: NOW, ...extra });

  it('commits the change, promotes the story in a second commit, opens the pull request and moves the item to in-pr', async () => {
    const { dir, tree, c } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    const opened = [];
    const calls = [];
    const r = await finish(dir, { summary: 'The form was unmounted on small screens. It stays mounted now.', reviewNotes: 'Reviewer: ship.', runner: fakeRunner({}, calls), open: (args) => (opened.push(args), { url: 'https://github.example/o/r/pull/9' }) });

    assert.equal(r.outcome, 'in-pr');
    assert.equal(r.pr, 'https://github.example/o/r/pull/9');
    assert.deepEqual(r.promoted, ['recipes-001']);
    assert.deepEqual(commitsAhead(tree, c.item.base_sha), ['Approve story recipes-001 (merging approves it)', 'Fix: Saving a recipe fails on tablets']);
    assert.match(git(tree, 'log', '-1', '--format=%B', 'HEAD~1').stdout, new RegExp(`Sting-Item: ${ID}`));
    assert.match(readFileSync(join(tree, STORY_FILE), 'utf8'), /^status: approved$/m, 'promoted in the branch');
    assert.match(readFileSync(join(dir, STORY_FILE), 'utf8'), /^status: awaiting-fix$/m, 'and not in the main checkout: merging does that');
    assert.deepEqual(calls[0].testFiles, ['tests/sting/recipes-001.spec.ts'], 'the gate ran in the worktree, on the story of this fix');
    assert.equal(calls[0].root, tree);

    assert.equal(opened.length, 1);
    assert.deepEqual([opened[0].tree, opened[0].branch, opened[0].base, opened[0].title], [tree, `sting/${ID}`, 'main', 'Fix: Saving a recipe fails on tablets']);
    assert.match(opened[0].body, /The form was unmounted on small screens\./);
    assert.match(opened[0].body, /Merging this pull request approves `recipes-001`/);
    assert.match(opened[0].body, /Sting opened this and never merges\./);

    const item = readItem(dir, ID);
    assert.deepEqual([item.status, item.pr], ['in-pr', 'https://github.example/o/r/pull/9']);
  });

  it('leaves the branch and says why when there is no remote (the default opener, in a repository without origin)', async () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    const r = await finishFix({ root: dir, id: ID, runner: fakeRunner(), now: NOW });
    assert.equal(r.outcome, 'in-pr');
    assert.equal(r.pr, null);
    assert.match(r.why, /no `origin` remote, so the branch was left local/);
    assert.deepEqual([readItem(dir, ID).status, readItem(dir, ID).pr], ['in-pr', null]);
    assert.deepEqual(openPullRequest({ tree, branch: `sting/${ID}`, base: 'main', title: 't', body: 'b' }), { url: null, why: 'this repository has no `origin` remote, so the branch was left local' });
  });

  it('does not finish while the gate is red, and commits nothing', async () => {
    const { dir, tree, c } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 1.5;\n');
    const r = await finish(dir, { runner: fakeRunner(RED) });
    assert.equal(r.outcome, 'red');
    assert.match(r.text, /recipes-001/);
    assert.deepEqual(commitsAhead(tree, c.item.base_sha), []);
    assert.equal(readItem(dir, ID).status, 'in-progress');
  });

  it('refuses a change that touches what the fix is judged by, and an empty change', async () => {
    const { dir, tree } = claimed();
    const empty = await finish(dir);
    assert.equal(empty.outcome, 'refused');
    assert.match(empty.why, /nothing changed in the worktree/);

    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    edit(tree, 'tests/sting/recipes-001.spec.ts', '// weakened\n');
    const off = await finish(dir);
    assert.equal(off.outcome, 'refused');
    assert.match(off.why, /off limits for a fix.*tests\/sting\/recipes-001\.spec\.ts/s);
    assert.equal(readItem(dir, ID).status, 'in-progress');
  });

  it('hands the item back as a feature when the change outgrew "small", and removes the worktree but keeps the branch', async () => {
    const { dir, tree } = claimed({ config: 'autonomy:\n  small_fix_max_files: 1\n' });
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    write(tree, 'src/recipes/second.js', 'x\n');
    const r = await finish(dir);
    assert.equal(r.outcome, 'reclassified');
    assert.match(r.reason, /2 files changed \(a small fix is at most 1\)/);
    const item = readItem(dir, ID);
    assert.deepEqual([item.type, item.status, item.autonomy], ['feature', 'proposed', 'manual']);
    assert.ok(!existsSync(tree), 'the worktree is gone');
    assert.ok(git(dir, 'branch', '--list', `sting/${ID}`).stdout.includes(`sting/${ID}`), 'its branch keeps the work');
  });

  it('refuses an item that is not in progress', async () => {
    const dir = fixture();
    await assert.rejects(finish(dir), /is approved; only an in-progress item can be finished/);
  });
});

describe('gating a fix in its worktree', () => {
  it('runs the story of the fix and every story the change touches, and records the run', async () => {
    const { dir, tree } = claimed({
      files: {
        '.sting/stories/recipes/recipes-002.md': story({ id: 'recipes-002', area: '/recipes' }),
        'tests/sting/recipes-002.spec.ts': '// other\n',
        '.sting/context/map.md': '## recipes\n- name: /recipes\n- files: src/recipes/**\n- keywords: recipe\n',
      },
    });
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    const calls = [];
    const g = await gateFix({ root: dir, id: ID, runner: fakeRunner({}, calls), now: NOW });
    assert.equal(g.ok, true);
    assert.deepEqual(calls[0].testFiles.sort(), ['tests/sting/recipes-001.spec.ts', 'tests/sting/recipes-002.spec.ts']);
    const log = readFileSync(join(dir, '.sting/cache/gate-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(log.some((e) => e.via === 'cli' && e.result === 'green' && e.item === ID && e.worktree === true && e.stories.includes('recipes-001')));
  });

  it('is not ok when the story of the fix is still red, or did not run', async () => {
    const { dir } = claimed();
    assert.equal((await gateFix({ root: dir, id: ID, runner: fakeRunner(RED), now: NOW })).ok, false);
    assert.equal((await gateFix({ root: dir, id: ID, runner: fakeRunner({ 'recipes-001': [] }), now: NOW })).ok, false, 'a story with no test that ran guards nothing');
  });
});

describe('giving up on a fix', () => {
  it('abandoning removes the worktree, keeps the branch, and puts the item back to approved and manual', () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    git(tree, 'commit', '-qam', 'partial work');
    const { item } = abandonFix({ root: dir, id: ID, reason: 'it does not reproduce', now: NOW });
    assert.deepEqual([item.status, item.autonomy], ['approved', 'manual']);
    assert.ok(!existsSync(tree));
    assert.ok(git(dir, 'branch', '--list', `sting/${ID}`).stdout.includes(`sting/${ID}`));
  });

  it('reclassifying removes the worktree and turns the item into a proposed feature', () => {
    const { dir, tree } = claimed();
    const { item } = reclassifyFix({ root: dir, id: ID, reason: 'the cause is in the data model', now: NOW });
    assert.deepEqual([item.type, item.status], ['feature', 'proposed']);
    assert.ok(!existsSync(tree));
  });
});

describe('pull requests merged or closed', () => {
  const inPr = (id, extra = '') => {
    const { dir, tree, c } = claimed({ itemId: id });
    edit(tree, 'src/recipes/save.js', `export const save = () => ${id.length};\n`);
    git(tree, 'commit', '-qam', 'fix');
    write(dir, `.sting/queue/${id}.md`, readFileSync(join(dir, `.sting/queue/${id}.md`), 'utf8').replace('status: in-progress', `status: in-pr\npr: "https://github.example/o/r/pull/${id.length}"${extra}`));
    return { dir, tree, c };
  };

  it('a merged pull request makes the item done and removes its worktree', () => {
    const { dir } = inPr(ID);
    const asked = [];
    const changes = syncFixes({ root: dir, now: NOW, prState: (url) => (asked.push(url), 'merged') });
    assert.deepEqual(changes, [{ id: ID, to: 'done' }]);
    assert.deepEqual(asked, [`https://github.example/o/r/pull/${ID.length}`], 'asked about the link the item recorded');
    assert.equal(readItem(dir, ID).status, 'done');
    assert.match(readFileSync(join(dir, `.sting/queue/${ID}.md`), 'utf8'), /landed_by: pull-request/);
    assert.ok(!existsSync(join(dir, '.claude/worktrees', `sting-${ID}`)));
  });

  it('closed without merging discards the item with the reason; an open pull request is left alone', () => {
    const closed = inPr(ID);
    assert.deepEqual(syncFixes({ root: closed.dir, now: NOW, prState: () => 'closed' }), [{ id: ID, to: 'discarded' }]);
    assert.equal(readItem(closed.dir, ID).status, 'discarded');
    assert.match(readFileSync(join(closed.dir, `.sting/queue/${ID}.md`), 'utf8'), /discarded_reason: the pull request was closed without merging/);

    const open = inPr(ID);
    assert.deepEqual(syncFixes({ root: open.dir, now: NOW, prState: () => 'open' }), []);
    assert.equal(readItem(open.dir, ID).status, 'in-pr');
    assert.deepEqual(syncFixes({ root: open.dir, now: NOW, prState: () => null }), [], 'nothing can be told');
  });

  it('offline, it notices a merge from git alone, and never asks for the state', () => {
    const { dir, c } = inPr(ID);
    const asked = [];
    assert.deepEqual(syncFixes({ root: dir, offline: true, now: NOW, prState: (u) => (asked.push(u), 'merged') }), []);
    assert.deepEqual(asked, []);
    git(dir, 'merge', '-q', '--ff-only', `sting/${ID}`);
    assert.equal(c.item.base_branch, 'main');
    assert.deepEqual(syncFixes({ root: dir, offline: true, now: NOW, prState: () => null }), [{ id: ID, to: 'done' }]);
  });

  it('only looks at items waiting for review, so a merged branch of another item is ignored', () => {
    const { dir } = claimed();
    assert.deepEqual(syncFixes({ root: dir, now: NOW, prState: () => 'merged' }), []);
    assert.equal(readItem(dir, ID).status, 'in-progress');
  });
});

describe('the brief for a reviewer', () => {
  it('has the worktree, the size against the limits, the story, the pitfalls and the diff without Sting\'s own files', () => {
    const { dir, tree } = claimed({ files: { '.sting/context/pitfalls.md': '## /recipes\n- A form unmounted on small screens lost its input → keep it mounted\n' } });
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    write(tree, 'src/recipes/new.js', 'export const n = 1;\n');
    write(tree, '.sting/baselines/recipes-001.spec.ts/main.png', 'changed by a worker');
    const brief = reviewBrief({ root: dir, id: ID });
    assert.match(brief, new RegExp(`^# Review brief for ${ID}: Saving a recipe fails on tablets\\n\\nWorktree: ${tree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(brief, /size: 2 files, 3 lines \(limits 5 \/ 200\)/);
    assert.match(brief, /## Story recipes-001 \(awaiting-fix\)\n- Saving on a narrow screen → the recipe is stored/);
    assert.match(brief, /## Pitfalls recorded for this project\n## \/recipes\n- A form unmounted/);
    assert.match(brief, /-export const save = \(\) => 1;\n\+export const save = \(\) => 2;/);
    assert.match(brief, /New untracked files: src\/recipes\/new\.js/);
    assert.ok(!/changed by a worker/.test(brief), 'Sting\'s own files are not part of the diff');
  });

  it('is cut at a limit, and says so', () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', `${'export const x = 1;\n'.repeat(500)}`);
    const brief = reviewBrief({ root: dir, id: ID, maxChars: 800 });
    assert.ok(brief.length < 900);
    assert.match(brief, /…\(cut at 800 characters\)/);
  });

  it('says it when the change is over the limits', () => {
    const { dir, tree } = claimed({ config: 'autonomy:\n  small_fix_max_files: 1\n' });
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    write(tree, 'src/recipes/two.js', 'x\n');
    assert.match(reviewBrief({ root: dir, id: ID }), /OVER THE LIMITS: 2 files changed \(a small fix is at most 1\)/);
  });
});

describe('the pull request text', () => {
  const item = { id: ID, title: 'Saving a recipe <b>fails</b> on tablets', area: '/recipes', users: 2, count: 3 };
  const stories = [{ id: 'recipes-001', criteria: ['Saving on a narrow screen → the recipe is stored'] }];
  const scope = { files: 1, lines: 2, paths: ['src/recipes/save.js'], limits: { files: 5, lines: 200 } };
  const gate = { ranCount: 3, selected: [{}, {}] };

  it('says what changed and what was checked, never copies what users wrote, and strips markup and personal data', () => {
    const p = buildPullRequest({ item, stories, scope, gate, promoted: ['recipes-001'], summary: 'Reported by anna.rossi@example.com: the form <script>x</script> was unmounted.', reviewNotes: 'Ship it.' });
    assert.equal(p.title, 'Fix: Saving a recipe bfails/b on tablets');
    assert.match(p.body, /Autonomous fix for work item `fix-20261213-1` \(\/recipes\)\. 2 users reported it, 3 reports in all; the reports themselves are not copied here\./);
    assert.match(p.body, /## Story `recipes-001`\n- Saving on a narrow screen → the recipe is stored/);
    assert.match(p.body, /1 file, 2 lines \(limits for an unattended fix: 5 files, 200 lines\)\.\n- `src\/recipes\/save\.js`/);
    assert.match(p.body, /3 tests in 2 stories, all green\./);
    assert.match(p.body, /## Review notes\nShip it\./);
    assert.match(p.body, /Merging this pull request approves `recipes-001`/);
    assert.ok(!/anna\.rossi@example\.com/.test(p.body), 'no email address');
    assert.ok(!/[<>]/.test(p.title + p.body.replace(/->/g, '')), 'no markup');
  });

  it('does not promise an approval when nothing was awaiting a fix, and lists at most 25 paths', () => {
    const many = { ...scope, files: 30, paths: Array.from({ length: 30 }, (_, i) => `src/f${i}.js`) };
    const p = buildPullRequest({ item, stories, scope: many, gate, promoted: [] });
    assert.ok(!/Merging this pull request approves/.test(p.body));
    assert.match(p.body, /…and 5 more/);
    assert.equal((p.body.match(/^- `src\/f/gm) ?? []).length, 25);
  });
});

describe('a worker that is still alive', () => {
  it('is alive for a while after its last sign of life, and gone after that', () => {
    const dir = tmpProject();
    assert.equal(workerAlive(dir, ID, NOW), false, 'never seen');
    touchWorker(dir, ID, NOW);
    assert.equal(workerAlive(dir, ID, new Date(NOW.getTime() + 5 * 60_000)), true);
    assert.equal(workerAlive(dir, ID, new Date(NOW.getTime() + WORKER_STALE_MS - 1000)), true);
    assert.equal(workerAlive(dir, ID, new Date(NOW.getTime() + WORKER_STALE_MS + 1000)), false);
    assert.equal(workerAlive(dir, 'fix-20261213-2', NOW), false, 'another item');
  });

  it('is told apart per item, and an odd id cannot reach outside the cache', () => {
    const dir = tmpProject();
    touchWorker(dir, '../../escape', NOW);
    assert.ok(!existsSync(join(dir, 'escape.json')));
    assert.equal(workerAlive(dir, '../../escape', NOW), true);
  });
});

describe('the overview', () => {
  it('lists the queued, the running and the waiting-for-review autonomous fixes, and no manual ones', () => {
    const dir = tmpProject();
    const item = (id, status, autonomy = 'auto', score = 10) => write(dir, `.sting/queue/${id}.md`, `---\nid: ${id}\ntype: fix\nstatus: ${status}\nautonomy: ${autonomy}\nscore: ${score}\n---\nx\n`);
    item('fix-20261213-1', 'approved', 'auto', 30);
    item('fix-20261213-2', 'approved', 'auto', 80);
    item('fix-20261213-3', 'approved', 'manual');
    item('fix-20261213-4', 'in-progress');
    item('fix-20261213-5', 'in-pr');
    item('fix-20261213-6', 'in-pr', 'manual');
    const o = fixOverview(dir);
    assert.deepEqual(o.queued.map((i) => i.id), ['fix-20261213-2', 'fix-20261213-1']);
    assert.deepEqual(o.running.map((i) => i.id), ['fix-20261213-4']);
    assert.deepEqual(o.inPr.map((i) => i.id).sort(), ['fix-20261213-5', 'fix-20261213-6'], 'every pull request waiting for a person');
  });
});

// What a review of this code found: the item file is only a file, so nothing in it may steer git or a path; stopping a
// run must not lose work; and a second run of a fix starts from a clean, consistent base.
describe('an item file is not trusted', () => {
  it('builds nothing for an id that is not one Sting made', () => {
    const dir = fixture({ item: { id: 'fix-1/../../other' } });
    for (const call of [() => claimFix({ root: dir, id: 'fix-1/../../other', now: NOW }), () => abandonFix({ root: dir, id: 'fix-1/../../other', now: NOW })]) {
      assert.throws(call, /is not a work item id/);
    }
    assert.ok(!existsSync(join(dir, '.claude/worktrees')), 'nothing was created');
  });

  it('uses the base commit only when it is a commit hash', async () => {
    const { dir } = claimed();
    for (const bad of ['--output=/tmp/sting-should-not-exist', 'HEAD', 'main', '']) {
      updateItem(dir, ID, { base_sha: bad });
      assert.throws(() => scopeOf({ root: dir, id: ID }), /no usable base commit/, bad);
      assert.throws(() => offLimitsChanges({ root: dir, id: ID }), /no usable base commit/, bad);
      await assert.rejects(finishFix({ root: dir, id: ID, runner: fakeRunner(), open: () => ({ url: null }), now: NOW }), /no usable base commit/, bad);
    }
    assert.ok(!existsSync('/tmp/sting-should-not-exist'));
  });

  it('takes the branch and the folder from the id, whatever the file says', async () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    updateItem(dir, ID, { branch: 'HEAD:refs/heads/main', worktree: '../../elsewhere', base_branch: '--mirror' });
    let seen;
    const r = await finishFix({ root: dir, id: ID, runner: fakeRunner(), open: (a) => { seen = a; return { url: null, why: 'test' }; }, now: NOW });
    assert.equal(r.outcome, 'in-pr');
    assert.equal(seen.branch, `sting/${ID}`);
    assert.equal(seen.tree, join(dir, '.claude/worktrees', `sting-${ID}`));
    assert.equal(seen.base, null, 'a base branch that is not a branch name is not passed on');
  });

  it('promotes a story whose status line carries a comment, with or without quotes, and leaves the comment alone', async () => {
    for (const [i, line] of ['status: awaiting-fix   # a known bug', 'status: "awaiting-fix"  # a known bug', "status: 'awaiting-fix'", 'status: awaiting-fix'].entries()) {
      const id = `fix-20261213-${i + 1}`;
      const dir = fixture({ itemId: id, files: { [STORY_FILE]: story({ id: 'recipes-001', area: '/recipes', status: 'awaiting-fix' }).replace(/^status: awaiting-fix$/m, line) } });
      const c = claimFix({ root: dir, id, now: NOW });
      edit(c.tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
      const r = await finishFix({ root: dir, id, runner: fakeRunner(), open: () => ({ url: null, why: 'test' }), now: NOW });
      assert.equal(r.outcome, 'in-pr', line);
      assert.deepEqual(r.promoted, ['recipes-001'], line);
      const text = git(c.tree, 'show', `HEAD:${STORY_FILE}`).stdout;
      assert.match(text, /^status: ["']?approved["']?(?:\s+# a known bug)?$/m, line);
      assert.ok(!/awaiting-fix/.test(text.split('---')[1]), line);
    }
  });

  it('finishes only a fix that a worker claimed: this is what pushes and opens a pull request', async () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    updateItem(dir, ID, { autonomy: 'manual' });
    await assert.rejects(finishFix({ root: dir, id: ID, runner: fakeRunner(), open: () => assert.fail('must not push'), now: NOW }), /not an autonomous fix that was claimed/);
    updateItem(dir, ID, { autonomy: 'auto', claimed_at: undefined });
    await assert.rejects(finishFix({ root: dir, id: ID, runner: fakeRunner(), open: () => assert.fail('must not push'), now: NOW }), /not an autonomous fix that was claimed/);
  });

  it('asks the code host only about a real link, and the git history only about a real branch name', () => {
    const dir = fixture({ item: { status: 'in-pr', pr: '--web', base_branch: '--evil', worktree: 'x' } });
    const asked = [];
    const changes = syncFixes({ root: dir, now: NOW, prState: (url) => { asked.push(url); return null; } });
    assert.deepEqual(asked, []);
    assert.deepEqual(changes, []);
  });

  it('keeps the file that says which stories run for which files out of a fix\'s reach', () => {
    const { dir, tree } = claimed();
    mkdirSync(join(tree, '.sting/context'), { recursive: true });
    edit(tree, '.sting/context/map.md', '# map\n');
    edit(tree, '.sting/context/pitfalls.md', '# pitfalls\n');
    assert.deepEqual(offLimitsChanges({ root: dir, id: ID }), ['.sting/context/map.md'], 'the pitfalls it is asked to record are fine');
  });
});

describe('a huge new file is not "no lines at all"', () => {
  it('counts a file too big to read by its size, so a generated blob cannot hide inside a small fix', () => {
    const { tree, c } = claimed();
    edit(tree, 'src/recipes/blob.js', 'x'.repeat(3 * 1024 * 1024));
    const size = changeSize(tree, c.item.base_sha);
    assert.equal(size.files, 1);
    assert.ok(size.lines > 200, `${size.lines} lines`);
  });
});

describe('stopping a run keeps the work', () => {
  it('abandoning saves what is in the worktree as a commit on the branch, then removes the folder', () => {
    const { dir, tree, c } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    edit(tree, 'src/recipes/helper.js', 'export const help = 1;\n');
    const r = abandonFix({ root: dir, id: ID, reason: 'wrong approach', now: NOW });
    assert.equal(r.kept.committed, true);
    assert.match(describeKept(r.kept, r.branch), /keeps the unfinished work, saved as a commit/);
    assert.equal(existsSync(tree), false, 'the folder is gone');
    assert.match(git(dir, 'log', '--format=%s', `${c.item.base_sha}..${r.branch}`).stdout, /WIP: unfinished work on fix-20261213-1 \(stopped\)/);
    assert.equal(git(dir, 'show', `${r.branch}:src/recipes/save.js`).stdout, 'export const save = () => 2;\n');
    assert.equal(git(dir, 'show', `${r.branch}:src/recipes/helper.js`).stdout, 'export const help = 1;\n');
    const item = readItem(dir, ID);
    assert.deepEqual([item.status, item.autonomy], ['approved', 'manual']);
  });

  it('says so when there was nothing to keep', () => {
    const { dir } = claimed();
    const r = abandonFix({ root: dir, id: ID, now: NOW });
    assert.equal(r.kept.committed, false);
    assert.match(describeKept(r.kept, r.branch), /Nothing had been changed/);
  });

  it('handing the item back as a feature keeps the work too', () => {
    const { dir, tree, c } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    const r = reclassifyFix({ root: dir, id: ID, reason: 'it needs a new screen', now: NOW });
    assert.equal(r.kept.committed, true);
    assert.equal(git(dir, 'show', `sting/${ID}:src/recipes/save.js`).stdout, 'export const save = () => 2;\n');
    assert.match(git(dir, 'log', '--format=%s', `${c.item.base_sha}..sting/${ID}`).stdout, /handed back as a feature/);
    assert.equal(readItem(dir, ID).type, 'feature');
  });

  it('a request that is refused leaves nothing behind: no commit on the branch, the folder as it was', async () => {
    const { dir, tree, c } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    await finishFix({ root: dir, id: ID, runner: fakeRunner(), open: () => ({ url: 'https://github.example/o/r/pull/9' }), now: NOW });
    assert.equal(readItem(dir, ID).status, 'in-pr');
    const tip = git(dir, 'rev-parse', `sting/${ID}`).stdout.trim();
    edit(tree, 'src/recipes/after.js', 'export const late = 1;\n');
    assert.throws(() => abandonFix({ root: dir, id: ID, now: NOW }), QueueError, 'an item in a pull request is not abandoned');
    assert.throws(() => reclassifyFix({ root: dir, id: ID, reason: 'x', now: NOW }), QueueError);
    assert.equal(git(dir, 'rev-parse', `sting/${ID}`).stdout.trim(), tip, 'the branch of the pull request has no stray commit');
    assert.ok(existsSync(join(tree, 'src/recipes/after.js')), 'and the folder is untouched');
    const { dir: other, tree: tree2 } = claimed();
    edit(tree2, 'src/recipes/save.js', 'export const save = () => 3;\n');
    assert.throws(() => reclassifyFix({ root: other, id: ID, reason: '', now: NOW }), /say why/);
    assert.equal(git(other, 'log', '--format=%s', `sting/${ID}`).stdout.includes('WIP'), false);
    assert.equal(git(tree2, 'status', '--porcelain').stdout.includes('save.js'), true, 'the change is still in the folder, uncommitted');
  });

  it('leaves the folder where it is, and says why, when the work cannot be saved', () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    const hook = join(dir, '.git/hooks/pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    const r = abandonFix({ root: dir, id: ID, now: NOW });
    assert.equal(r.kept.ok, false);
    assert.match(r.note, /could not be saved as a commit/);
    assert.ok(existsSync(join(tree, 'src/recipes/save.js')), 'nothing was thrown away');
  });
});

describe('claiming a fix again after it was stopped', () => {
  const again = (dir) => {
    updateItem(dir, ID, { autonomy: 'auto' });
    return claimFix({ root: dir, id: ID, now: NOW });
  };

  it('starts clean from where the repository is now, and keeps the earlier work on a branch of its own', () => {
    const { dir, tree } = claimed();
    edit(tree, 'src/recipes/save.js', 'export const save = () => 2;\n');
    abandonFix({ root: dir, id: ID, now: NOW });
    write(dir, 'src/other.js', 'export {};\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'main moved on');
    const head = git(dir, 'rev-parse', 'HEAD').stdout.trim();

    const c = again(dir);
    assert.match(c.setAside, new RegExp(`^sting/${ID}-saved-\\d{14}$`));
    assert.equal(git(dir, 'show', `${c.setAside}:src/recipes/save.js`).stdout, 'export const save = () => 2;\n', 'the earlier work is kept');
    assert.equal(readItem(dir, ID).base_sha, head);
    assert.equal(git(c.tree, 'rev-parse', 'HEAD').stdout.trim(), head, 'the new worktree is at the recorded base');
    const scope = scopeOf({ root: dir, id: ID });
    assert.deepEqual([scope.files, scope.lines, scope.within], [0, 0, true], 'nothing is counted that the worker never touched');
  });

  it('refuses to start over in a folder of the earlier run that is still there, because its base is older', () => {
    const { dir, tree } = claimed();
    updateItem(dir, ID, { status: 'approved', autonomy: 'auto', claimed_at: undefined }); // as if the item went back, the folder was not removed
    assert.throws(() => claimFix({ root: dir, id: ID, now: NOW }), /left over from an earlier run.*git worktree remove --force/s);
    assert.ok(existsSync(tree));
  });

  it('moves a branch that holds nothing of its own, instead of keeping a copy', () => {
    const { dir } = claimed();
    abandonFix({ root: dir, id: ID, now: NOW });
    write(dir, 'src/other.js', 'export {};\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'main moved on');
    const c = again(dir);
    assert.equal(c.setAside, null);
    assert.equal(git(dir, 'rev-parse', `sting/${ID}`).stdout.trim(), git(dir, 'rev-parse', 'HEAD').stdout.trim());
    assert.equal(git(dir, 'branch', '--list', `sting/${ID}-saved-*`).stdout.trim(), '');
  });
});

describe('forgetting a deleted worktree', () => {
  it('forgets ours and only ours: a worktree of the person\'s own on a drive that is not plugged in stays registered', () => {
    const dir = fixture();
    const theirs = join(dir, '..', `other-worktree-${Date.now()}`);
    assert.equal(git(dir, 'worktree', 'add', '-q', '-b', 'their-branch', theirs).status, 0);
    rmSync(theirs, { recursive: true, force: true }); // the drive is gone

    const c = claimFix({ root: dir, id: ID, now: NOW });
    rmSync(c.tree, { recursive: true, force: true }); // ours is deleted by hand
    const resumed = claimFix({ root: dir, id: ID, resume: true, now: NOW });
    assert.equal(resumed.resumed, true);
    const list = git(dir, 'worktree', 'list', '--porcelain').stdout;
    assert.ok(list.includes('their-branch') || list.includes('other-worktree'), 'the other worktree is still known to git');
  });
});
