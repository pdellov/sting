import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, beforeEach, describe, it } from 'node:test';
import { hasOpenApproval, recordApprovals } from '../../scripts/lib/approvals.mjs';
import {
  QueueError, abandonItem, approveItem, claimItem, doneItem, landItem, nextItem, prItem, publishedItem, queuedAutoFixes, readItem,
  reclassifyItem, reopenItem, releaseItem, setAutonomy, verifyItem, loadQueue,
} from '../../scripts/lib/queue.mjs';
import { cleanup, story, tmpProject, write } from '../helpers.mjs';

after(cleanup);

const NOW = new Date('2026-12-13T12:00:00Z');
let dir;

const make = (id, over = {}) => {
  const fields = { id, type: 'fix', status: 'approved', autonomy: 'manual', title: 'Saving a recipe fails on tablets', area: '/recipes', stories: '[recipes-001]', score: 50, ...over };
  write(dir, `.sting/queue/${id}.md`, `---\n${Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\nWhat is wrong.\n`);
  return id;
};
const approve = (...ids) => recordApprovals(dir, ids, { via: 'test' });

beforeEach(() => {
  dir = tmpProject({ files: { '.sting/stories/recipes/recipes-001.md': story({ id: 'recipes-001', area: '/recipes' }) } });
});

describe('letting a fix be built on its own', () => {
  it('needs the user\'s approval of auto-<id>, uses it up, and records when it was given', () => {
    const id = make('fix-20261213-1');
    assert.throws(() => setAutonomy(dir, id, 'auto', { now: NOW }), (e) => e instanceof QueueError && /no open approval from the user.*\[sting:approve auto-fix-20261213-1\]/s.test(e.message));
    assert.equal(readItem(dir, id).autonomy, 'manual');

    approve('auto-fix-20261213-1');
    const item = setAutonomy(dir, id, 'auto', { now: NOW });
    assert.equal(item.autonomy, 'auto');
    assert.match(readItemText(id), /autonomy_approved_at: 2026-12-13/);
    assert.equal(hasOpenApproval(dir, 'auto-fix-20261213-1'), false, 'used up');
    assert.throws(() => setAutonomy(dir, id, 'auto', { now: NOW }), /no open approval/, 'a second time needs a second approval');
  });

  it('an approval of the item itself is not an approval to run it on its own', () => {
    const id = make('fix-20261213-1', { status: 'proposed' });
    approve(id, 'recipes-001');
    assert.throws(() => setAutonomy(dir, id, 'auto', { now: NOW }), /no open approval/);
  });

  it('is only for fixes, and only while the item waits for approval or work', () => {
    approve('auto-feature-20261213-1', 'auto-reply-20261213-1', 'auto-fix-20261213-2', 'auto-fix-20261213-3');
    assert.throws(() => setAutonomy(dir, make('feature-20261213-1', { type: 'feature' }), 'auto', { now: NOW }), /only a fix can be built without the user watching/);
    assert.throws(() => setAutonomy(dir, make('reply-20261213-1', { type: 'reply', status: 'proposed' }), 'auto', { now: NOW }), /only a fix/);
    assert.throws(() => setAutonomy(dir, make('fix-20261213-2', { status: 'in-progress' }), 'auto', { now: NOW }), /is in-progress: autonomy is chosen while an item waits/);
    assert.throws(() => setAutonomy(dir, make('fix-20261213-3', { status: 'done' }), 'auto', { now: NOW }), /is done/);
    for (const status of ['proposed', 'approved', 'reopened']) {
      const id = make(`fix-20261214-${status.length}`, { status });
      approve(`auto-${id}`);
      assert.equal(setAutonomy(dir, id, 'auto', { now: NOW }).autonomy, 'auto', status);
    }
  });

  it('can always go back to manual, with no approval', () => {
    const id = make('fix-20261213-1', { autonomy: 'auto' });
    assert.equal(setAutonomy(dir, id, 'manual', { now: NOW }).autonomy, 'manual');
    assert.throws(() => setAutonomy(dir, id, 'sometimes', { now: NOW }), /autonomy must be "auto" or "manual"/);
  });

  it('/sting:next leaves autonomous items to the workers, and the queue lists them best score first', () => {
    make('fix-20261213-1', { autonomy: 'auto', score: 90 });
    make('fix-20261213-2', { score: 40 });
    make('fix-20261213-3', { autonomy: 'auto', score: 70 });
    make('fix-20261213-4', { autonomy: 'auto', status: 'proposed', score: 99 });
    make('feature-20261213-1', { type: 'feature', autonomy: 'auto', score: 99 });
    const { items } = loadQueue(dir);
    assert.equal(nextItem(items).id, 'fix-20261213-2');
    assert.deepEqual(queuedAutoFixes(items).map((i) => i.id), ['fix-20261213-1', 'fix-20261213-3']);
  });
});

describe('a worker\'s item: claim, pull request, merge', () => {
  const claim = (id) => claimItem(dir, id, { branch: `sting/${id}`, worktree: `.claude/worktrees/sting-${id}`, baseBranch: 'main', baseSha: 'a'.repeat(40), now: NOW });

  it('claims only an approved autonomous fix, and records where the work happens', () => {
    assert.throws(() => claim(make('fix-20261213-1')), /is not an autonomous fix \(type fix, autonomy manual\)/);
    assert.throws(() => claim(make('fix-20261213-2', { autonomy: 'auto', status: 'proposed' })), /only an approved item can be claimed/);
    assert.throws(() => claim(make('feature-20261213-1', { type: 'feature', autonomy: 'auto' })), /is not an autonomous fix/);

    const id = make('fix-20261213-3', { autonomy: 'auto' });
    const item = claim(id);
    assert.deepEqual([item.status, item.branch, item.worktree, item.base_branch, item.claimed_at], ['in-progress', 'sting/fix-20261213-3', '.claude/worktrees/sting-fix-20261213-3', 'main', NOW.toISOString()]);
    assert.equal(item.base_sha, 'a'.repeat(40));
    assert.throws(() => claim(id), /only an approved item can be claimed/, 'nobody else takes it');
  });

  it('goes to in-pr with the link, then to done when the pull request is merged (and nothing here merges)', () => {
    const id = make('fix-20261213-1', { autonomy: 'auto' });
    claim(id);
    const inPr = prItem(dir, id, { pr: 'https://github.example/o/r/pull/7', now: NOW });
    assert.deepEqual([inPr.status, inPr.pr], ['in-pr', 'https://github.example/o/r/pull/7']);
    const done = landItem(dir, id, { now: NOW });
    assert.equal(done.status, 'done');
    assert.match(readItemText(id), /landed_by: pull-request/);
  });

  it('a branch without a pull request is in-pr too, with no link', () => {
    const id = make('fix-20261213-1', { autonomy: 'auto' });
    claim(id);
    assert.deepEqual([prItem(dir, id, { pr: null, now: NOW }).status, readItem(dir, id).pr], ['in-pr', null]);
  });

  it('abandoning puts the item back to approved and manual, forgets the worktree, keeps the story of what happened', () => {
    const id = make('fix-20261213-1', { autonomy: 'auto' });
    claim(id);
    const back = abandonItem(dir, id, 'the story does not reproduce', { now: NOW });
    assert.deepEqual([back.status, back.autonomy, back.worktree, back.branch], ['approved', 'manual', null, null]);
    assert.match(back.body, /The autonomous run stopped on 2026-12-13: the story does not reproduce\. It is back to approved and manual\./);
    assert.equal(nextItem(loadQueue(dir).items).id, id, 'a person can take it with /sting:next now');
  });
});

describe('a fix that is not small', () => {
  it('becomes a feature that needs a new decision, and is no longer autonomous', () => {
    const id = make('fix-20261213-1', { autonomy: 'auto', approved_at: '2026-12-10', autonomy_approved_at: '2026-12-10' });
    const item = reclassifyItem(dir, id, 'it touches nine files across three areas', { now: NOW });
    assert.deepEqual([item.type, item.status, item.autonomy], ['feature', 'proposed', 'manual']);
    const text = readItemText(id);
    assert.match(text, /reclassified_from: fix/);
    assert.match(text, /reclassified_reason: it touches nine files across three areas/);
    assert.doesNotMatch(text, /autonomy_approved_at|approved_at: 2026-12-10/, 'the earlier approvals do not carry over');
    assert.match(item.body, /Reclassified as a feature on 2026-12-13: it touches nine files across three areas\. It was approved as a small fix, so it needs a new decision\./);

    assert.throws(() => approveItem(dir, id, { now: NOW }), /no open approval from the user/);
    approve(id);
    assert.equal(approveItem(dir, id, { now: NOW }).status, 'approved');
    approve(`auto-${id}`);
    assert.throws(() => setAutonomy(dir, id, 'auto', { now: NOW }), /only a fix can be built/, 'as a feature it cannot run unattended');
  });

  it('is refused for a feature, for an item that is not approved or in progress, and without a reason', () => {
    assert.throws(() => reclassifyItem(dir, make('feature-20261213-1', { type: 'feature' }), 'big', { now: NOW }), /only a fix is reclassified/);
    assert.throws(() => reclassifyItem(dir, make('fix-20261213-2', { status: 'proposed' }), 'big', { now: NOW }), /only an approved or in-progress fix/);
    assert.throws(() => reclassifyItem(dir, make('fix-20261213-3'), '   ', { now: NOW }), /say why/);
    assert.equal(readItem(dir, 'fix-20261213-3').type, 'fix');
  });
});

describe('after the release', () => {
  const NEXT = new Date('2026-12-20T09:00:00Z');

  it('done → released → verified → published, each only from the right place, keeping what was measured', () => {
    const id = make('fix-20261213-1', { status: 'done', signal: 'feedback:fb_1' });
    const released = releaseItem(dir, id, { at: '2026-12-14T10:00:00.000Z', version: '1.4.0', signal: { baseline_count: 8, baseline_sessions: 400 }, now: NOW });
    assert.deepEqual([released.status, released.release, released.released_at], ['released', '1.4.0', '2026-12-14T10:00:00.000Z']);
    assert.deepEqual(released.signal, { id: 'feedback:fb_1', baseline_count: 8, baseline_sessions: 400 }, 'the origin of the signal is kept next to the measure');

    assert.throws(() => publishedItem(dir, id, { now: NEXT }), /only a verified item is published/);
    const verified = verifyItem(dir, id, { by: 'signal', signal: { after_count: 1 }, now: NEXT });
    assert.deepEqual([verified.status, verified.verified_by], ['verified', 'signal']);
    assert.equal(verified.signal.baseline_count, 8);
    assert.equal(verified.signal.after_count, 1);
    assert.equal(publishedItem(dir, id, { now: NEXT }).published_at, NEXT.toISOString());
  });

  it('refuses the shortcuts: nothing is released before it is done, and nothing is verified before it is released', () => {
    assert.throws(() => releaseItem(dir, make('fix-20261213-1'), { at: NOW.toISOString(), now: NOW }), /cannot move|approved/i);
    assert.throws(() => releaseItem(dir, make('fix-20261213-2', { status: 'in-pr' }), { at: NOW.toISOString(), now: NOW }), QueueError);
    assert.throws(() => verifyItem(dir, make('fix-20261213-3', { status: 'done' }), { by: 'gate', now: NOW }), QueueError);
    assert.throws(() => verifyItem(dir, make('fix-20261213-4', { status: 'proposed' }), { by: 'user', now: NOW }), QueueError);
  });

  it('reopening, from released or verified, takes the item back to the queue as manual, with the reason', () => {
    for (const status of ['done', 'released', 'verified']) {
      const id = make(`fix-20261213-${status.length}`, { status, autonomy: 'auto' });
      const item = reopenItem(dir, id, { now: NEXT, note: 'it still happens, 12 per 100 sessions before and 11 after' });
      assert.deepEqual([item.status, item.autonomy], ['reopened', 'manual'], status);
      assert.match(item.body, /Reopened 2026-12-20: it still happens, 12 per 100 sessions before and 11 after/);
    }
    assert.throws(() => reopenItem(dir, make('fix-20261213-9', { status: 'approved' }), { now: NEXT }), QueueError);
  });

  it('reopening forgets that it was verified or published, and releasing again does not inherit the old measure', () => {
    const id = make('fix-20261213-1', { status: 'done', signal: 'feedback:fb_1' });
    releaseItem(dir, id, { at: '2026-12-14T10:00:00.000Z', version: '1.4.0', signal: { baseline_count: 8, baseline_sessions: 400 }, now: NOW });
    verifyItem(dir, id, { by: 'signal', signal: { after_count: 7, after_sessions: 400 }, now: NEXT });
    publishedItem(dir, id, { now: NEXT });
    const reopened = reopenItem(dir, id, { now: NEXT, note: 'it came back' });
    assert.deepEqual([reopened.status, reopened.verified_at, reopened.verified_by, reopened.published_at], ['reopened', null, null, null]);
    assert.equal(reopened.release, '1.4.0', 'which release it was in stays on the record');
    assert.equal(reopened.signal.baseline_count, 8, 'and so does what was measured then');

    // the next fix is a new attempt: approved, done, released again, and judged by a measure taken for it
    recordApprovals(dir, [id], { via: 'test' });
    approveItem(dir, id, { now: NEXT });
    landItem(dir, id, { now: NEXT });
    const again = releaseItem(dir, id, { at: '2027-01-05T10:00:00.000Z', version: '1.5.0', now: NEXT });
    assert.deepEqual([again.status, again.release], ['released', '1.5.0']);
    assert.equal(again.signal.id, 'feedback:fb_1', 'where the signal comes from is kept');
    assert.equal(again.signal.baseline_count, undefined, 'a release without a new measure must not carry the old one');
    assert.equal(again.signal.after_count, undefined);
  });

  it('a reopened item goes back through approval like any proposal', () => {
    const id = make('fix-20261213-1', { status: 'released' });
    reopenItem(dir, id, { now: NEXT });
    assert.throws(() => approveItem(dir, id, { now: NEXT }), (e) => /no open approval/.test(e.message) && e.message.includes(`[sting:approve ${id}]`) && !e.message.includes('recipes-001'), 'a reopened item is asked for on its own: its story is already approved');
    approve(id);
    assert.equal(approveItem(dir, id, { now: NEXT }).status, 'approved');
  });

  it('done is still checked against the story for a manual fix, but a merged pull request lands without that check', () => {
    const manual = make('fix-20261213-1', { status: 'in-progress' });
    assert.throws(() => doneItem(dir, manual, { now: NOW }), /story recipes-001 is approved|has no green gate run on record/);
    const viaPr = make('fix-20261213-2', { status: 'in-pr', stories: '[recipes-001]' });
    assert.equal(landItem(dir, viaPr, { now: NOW }).status, 'done');
  });
});

function readItemText(id) {
  return readFileSync(`${dir}/.sting/queue/${id}.md`, 'utf8');
}
