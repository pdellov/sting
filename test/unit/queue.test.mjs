import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { APPROVAL_TTL_MS, hasOpenApproval, loadApprovals, recordApprovals } from '../../scripts/lib/approvals.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { decide } from '../../scripts/lib/guard-rules.mjs';
import {
  QueueError, approveItem, createProposal, discardItem, doneItem, loadQueue, mergeItem, nextItem, nextItemId, postponeItem,
  queueCounts, rankItems, readItem, replyItem, setAutonomy, settleApprovals, startItem, updateItem, validateProposalSpec,
} from '../../scripts/lib/queue.mjs';
import { cachedRecords, groupSignals, mergeIntoCache, normalizeSignal, saveSignalCache, loadSignalCache } from '../../scripts/lib/signals.mjs';
import { appendLog, readJson, writeJsonAtomic } from '../../scripts/lib/state.mjs';
import { createGateWorkItem } from '../../scripts/lib/workitem.mjs';
import { cleanup, story, tmpProject, write } from '../helpers.mjs';

after(cleanup);

const now = new Date('2026-12-13T12:00:00Z');
const iso = (daysAgo) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
const rec = (over) => normalizeSignal({ source: 'feedback', area: '/recipes', kind: 'bug', first_seen: iso(1), ...over }, { namespace: 'feedback', now });

let dir;
let config;
const keyOf = (category, area = '/recipes') => groupSignals(cachedRecords(loadSignalCache(dir))).find((g) => g.category === category && g.area === area)?.key;

beforeEach(() => {
  dir = tmpProject({
    files: {
      '.sting/stories/recipes/recipes-001.md': story({ id: 'recipes-001', area: '/recipes', critical: true }),
      '.sting/stories/reports/reports-001.md': story({ id: 'reports-001', area: '/reports' }),
    },
  });
  config = loadConfig(dir).config;
  const cache = loadSignalCache(dir);
  mergeIntoCache(
    cache,
    [
      rec({ id: 'fb_1', text: "The Save button does nothing when I use my tablet, mail me at anna.rossi@example.com", user_id: 'u1', evidence: ['https://app.example.test/admin/feedback/fb_1'] }),
      rec({ id: 'fb_2', text: 'Save does nothing on a tablet', user_id: 'u2' }),
      rec({ id: 'fb_3', text: 'CSV export please', kind: 'idea', area: '/reports', user_id: 'u3' }),
      rec({ id: 'fb_4', text: 'how do I change my password?', kind: 'question', area: '/settings', user_id: 'u4' }),
    ],
    { origin: 'feedback_list' },
  );
  mergeIntoCache(cache, [normalizeSignal({ id: 'r1', source: 'behavior', area: '/recipes', kind: 'rageclick', text: '12 rage clicks', count: 12, users: 5, first_seen: iso(4), last_seen: iso(0) }, { namespace: 'friction', now })], { origin: 'friction_list', aggregate: true });
  saveSignalCache(dir, cache, now);
});

const spec = (over = {}) => ({ title: 'Saving a recipe fails on tablets', summary: 'People cannot save on small screens.', groups: [keyOf('feedback-bug')], criteria: ['Saving a recipe on a narrow screen → the recipe is stored and listed'], ...over });
const propose = (over = {}, opts = {}) => createProposal({ root: dir, config, spec: validateProposalSpec(spec(over)).spec, now, ...opts });

describe('proposals', () => {
  it('opens a proposed item whose numbers come from the records, with a reserved story id and an approval marker', () => {
    const p = propose();
    assert.equal(p.id, 'fix-20261213-1');
    assert.deepEqual([p.type, p.users, p.count], ['fix', 2, 2]);
    assert.deepEqual(p.stories, ['recipes-002'], 'the next number after the existing story');
    assert.equal(p.marker, '[sting:approve fix-20261213-1 recipes-002]');
    const item = readItem(dir, p.id);
    assert.deepEqual([item.status, item.autonomy, item.type, item.opportunity, item.area, item.severity], ['proposed', 'manual', 'fix', 'bug', '/recipes', 3]);
    assert.deepEqual(item.signals.sort(), ['feedback:fb_1', 'feedback:fb_2']);
    assert.deepEqual(item.group_keys, [keyOf('feedback-bug')]);
    assert.deepEqual(item.evidence, ['https://app.example.test/admin/feedback/fb_1']);
    assert.ok(item.score > 40 && item.score <= 100, `score ${item.score}`);
    assert.equal(item.created, '2026-12-13');
    assert.match(item.body, /## Proposed criteria\n- Saving a recipe/);
  });

  it('a night run numbers its items from 100 and its stories from 500, so that they never meet what was made on another machine that day', () => {
    const night = propose({}, { night: true });
    assert.deepEqual([night.id, night.stories], ['fix-20261213-100', ['recipes-500']]);
    const second = propose({}, { night: true, allowDuplicate: true });
    assert.deepEqual([second.id, second.stories], ['fix-20261213-101', ['recipes-501']]);
    const local = propose({}, { allowDuplicate: true });
    assert.deepEqual([local.id, local.stories], ['fix-20261213-3', ['recipes-502']], 'a session on a machine that never saw them starts at 1: the ranges are apart');
  });

  it('never copies what users wrote into the committed file, and redacts what the agent wrote', () => {
    const p = propose({ summary: 'Write to anna.rossi@example.com or call +39 333 1234567 about the bug' });
    const text = readFileSync(join(dir, p.file), 'utf8');
    assert.ok(!text.includes('Save button does nothing when I use my tablet') && !text.includes('Tapping Save on my tablet'), 'user text stays in the cache');
    assert.ok(!/anna\.rossi|1234567/.test(text), text);
    assert.match(text, /\[email\]/);
  });

  it('a more severe or more recent group scores higher', () => {
    const friction = propose({ title: 'Rage clicks on the recipes page', groups: [keyOf('friction')], type: 'fix' });
    const idea = propose({ title: 'CSV export', groups: [keyOf('feedback-idea', '/reports')], type: 'feature' });
    assert.ok(readItem(dir, friction.id).score > readItem(dir, idea.id).score);
    assert.equal(readItem(dir, friction.id).users, 5, 'aggregate users, not the number of records');
  });

  it('suggests a type from the signals; a reply needs no story and no criteria', () => {
    const reply = propose({ title: 'Answer the password question', groups: [keyOf('feedback-question', '/settings')], criteria: [] });
    assert.equal(reply.type, 'reply');
    assert.deepEqual(reply.stories, []);
    assert.equal(propose({ title: 'CSV export', groups: [keyOf('feedback-idea', '/reports')] }).type, 'feature');
  });

  it('ids are unique and shared with the gate, which opens items with the same scheme', () => {
    const gate = createGateWorkItem({ root: dir, sessionId: 'abcdef12', attempts: 3, failures: [{ storyId: 'recipes-001', kind: 'story', title: 'Saves → listed', message: 'boom' }], config, date: now });
    assert.equal(gate.id, 'fix-20261213-1');
    assert.equal(propose().id, 'fix-20261213-2');
    assert.equal(nextItemId(dir, 'fix', now), 'fix-20261213-3');
    assert.equal(nextItemId(dir, 'reply', now), 'reply-20261213-1');
    const item = readItem(dir, gate.id);
    assert.deepEqual([item.status, item.type, item.opportunity, item.stories], ['proposed', 'fix', 'bug', ['recipes-001']]);
    assert.ok(item.score > 30, `a broken critical story ranks: ${item.score}`);
    assert.match(item.title, /recipes-001/);
  });

  it('refuses a duplicate of tracked work unless told otherwise', () => {
    const first = propose();
    assert.throws(() => propose(), (e) => e instanceof QueueError && e.message.includes(first.id) && /already covers/.test(e.message));
    const second = propose({}, { allowDuplicate: true });
    assert.notEqual(second.id, first.id);
    discardItem(dir, first.id, 'not a bug', { now });
    discardItem(dir, second.id, 'not a bug either', { now });
    assert.ok(propose().id, 'discarded items no longer block a new proposal');
  });

  it('rejects proposals that rest on nothing real', () => {
    assert.throws(() => propose({ groups: ['nowhere|feedback-bug|bug'] }), /unknown group key/);
    assert.throws(() => propose({ groups: [], signals: ['feedback:nope'] }), /unknown signal id/);
    assert.throws(() => propose({ criteria: [] }), /at least one criterion/);
    const { errors } = validateProposalSpec({ title: 'x', type: 'poem', groups: [], estimate: { files: 'a' } });
    assert.equal(errors.length, 4);
    assert.deepEqual(validateProposalSpec('nope').errors, ['the proposal must be a JSON object']);
  });

  it('keeps the title and criteria plain: no markup, no hidden characters, capped', () => {
    const { spec: s } = validateProposalSpec({ title: 'Fix <script>alert(1)</script>​ now', groups: ['x'], criteria: ['a'.repeat(500)] });
    assert.equal(s.title, 'Fix scriptalert(1)/script now');
    assert.equal(Array.from(s.criteria[0]).length, 300);
  });
});

describe('approval is the user\'s alone', () => {
  it('needs an open approval, then uses it up', () => {
    const { id } = propose();
    assert.throws(() => approveItem(dir, id, { now }), (e) => e instanceof QueueError && e.message.includes(`[sting:approve ${id} recipes-002]`));
    assert.equal(readItem(dir, id).status, 'proposed');

    recordApprovals(dir, [id, 'recipes-002'], { source: 'test' });
    const item = approveItem(dir, id, { now });
    assert.equal(item.status, 'approved');
    assert.equal(hasOpenApproval(dir, id), false, 'one approval, one use');
    assert.equal(hasOpenApproval(dir, 'recipes-002'), true, 'the story approval stays for the story');
    assert.throws(() => approveItem(dir, id, { now }), /cannot become approved/);
  });

  it('an approval older than its lifetime counts for nothing', () => {
    const { id } = propose();
    recordApprovals(dir, [id]);
    const file = join(dir, '.sting/cache/approvals.json');
    const data = readJson(file, null);
    data.approvals[id].approved_at = new Date(Date.now() - APPROVAL_TTL_MS - 60_000).toISOString();
    writeJsonAtomic(file, data);
    assert.equal(hasOpenApproval(dir, id), false);
    assert.throws(() => approveItem(dir, id, { now }), /no open approval/);
  });

  it('settling spends the approval of an item that moved on, and leaves everything else', () => {
    const a = propose();
    const b = propose({ title: 'Other', groups: [keyOf('friction')] });
    recordApprovals(dir, [a.id, b.id, 'recipes-002', 'unknown-id']);
    updateItem(dir, a.id, { status: 'approved' }); // edited by hand instead of through the CLI
    assert.deepEqual(settleApprovals(dir), [a.id]);
    const approvals = loadApprovals(dir).approvals;
    assert.ok(approvals[a.id].consumed_at);
    assert.equal(approvals[b.id].consumed_at, null, 'still proposed: its approval is still needed');
    assert.equal(approvals['recipes-002'].consumed_at, null, 'story approvals belong to the gate');
    assert.equal(approvals['unknown-id'].consumed_at, null);
    assert.deepEqual(settleApprovals(dir), []);
  });

  it('the config approval lasts one turn: settling spends it', () => {
    recordApprovals(dir, ['config', 'recipes-002']);
    assert.deepEqual(settleApprovals(dir), ['config']);
    assert.equal(hasOpenApproval(dir, 'config'), false);
    assert.equal(hasOpenApproval(dir, 'recipes-002'), true);
  });
});

describe('moves', () => {
  const approved = () => {
    const p = propose();
    recordApprovals(dir, [p.id]);
    approveItem(dir, p.id, { now });
    return p;
  };

  it('postpone, discard and the closed states', () => {
    const a = propose();
    assert.equal(postponeItem(dir, a.id, null, { now }).postponed_until, '2026-12-27');
    assert.throws(() => postponeItem(dir, a.id, 'tomorrow', { now }), /2026-12-31/);
    const d = discardItem(dir, a.id, 'duplicate of something, mail x@y.com', { now });
    assert.equal(d.status, 'discarded');
    assert.ok(!readFileSync(join(dir, d.file), 'utf8').includes('x@y.com'));
    assert.throws(() => startItem(dir, a.id, { now }), /it is closed/);
  });

  it('start only from approved; reopen only from done', () => {
    const p = propose();
    assert.throws(() => startItem(dir, p.id, { now }), /proposed; it cannot become in-progress/);
    recordApprovals(dir, [p.id]);
    approveItem(dir, p.id, { now });
    assert.equal(startItem(dir, p.id, { now }).status, 'in-progress');
  });

  it('done needs approved stories with a green gate run on record', () => {
    const p = approved();
    assert.throws(() => doneItem(dir, p.id, { now }), /story recipes-002 does not exist/);

    write(dir, '.sting/stories/recipes/recipes-002.md', story({ id: 'recipes-002', area: '/recipes', status: 'awaiting-fix' }));
    assert.throws(() => doneItem(dir, p.id, { now }), /is awaiting-fix, not approved/);

    write(dir, '.sting/stories/recipes/recipes-002.md', story({ id: 'recipes-002', area: '/recipes' }));
    assert.throws(() => doneItem(dir, p.id, { now }), /no green gate run on record/);

    appendLog(dir, 'gate-log.jsonl', { result: 'red', stories: ['recipes-002'] });
    assert.throws(() => doneItem(dir, p.id, { now }), /no green gate run/);

    appendLog(dir, 'gate-log.jsonl', { result: 'green', stories: ['recipes-001', 'recipes-002'] });
    const done = doneItem(dir, p.id, { now });
    assert.equal(done.status, 'done');
    assert.equal(done.done_at, now.toISOString());
    assert.equal(queueCounts(loadQueue(dir).items).done, 1);
  });

  it('a reply item is closed by replying, other items are not', () => {
    const reply = propose({ title: 'Answer the question', groups: [keyOf('feedback-question', '/settings')], criteria: [] });
    assert.equal(replyItem(dir, reply.id, { now }).status, 'replied');
    assert.throws(() => replyItem(dir, propose({ groups: [keyOf('friction')] }).id, { now }), /only reply items/);
  });

  it('a reply that was approved can be closed by replying: the answer is what is left to do', () => {
    const reply = propose({ title: 'Answer the question', groups: [keyOf('feedback-question', '/settings')], criteria: [] });
    recordApprovals(dir, [reply.id]);
    assert.equal(approveItem(dir, reply.id, { now }).status, 'approved');
    assert.equal(replyItem(dir, reply.id, { now }).status, 'replied');
  });

  it('start refuses an autonomous item: a worker claims it, and a start without a claim could not be resumed', () => {
    const p = approved();
    recordApprovals(dir, [`auto-${p.id}`]);
    setAutonomy(dir, p.id, 'auto', { now });
    assert.throws(() => startItem(dir, p.id, { now }), /is autonomous: a worker builds it \(fix\.mjs claim .*queue\.mjs autonomy .* manual/s);
    assert.equal(readItem(dir, p.id).status, 'approved');
    setAutonomy(dir, p.id, 'manual', { now });
    assert.equal(startItem(dir, p.id, { now }).status, 'in-progress');
  });

  it('merging folds signals, groups and evidence into the target and recomputes the numbers', () => {
    const bug = propose();
    const rage = propose({ title: 'Rage clicks', groups: [keyOf('friction')] });
    const merged = mergeItem(dir, rage.id, bug.id, { now });
    assert.deepEqual(merged.signals.sort(), ['feedback:fb_1', 'feedback:fb_2', 'friction:r1']);
    assert.equal(merged.group_keys.length, 2);
    assert.equal(merged.users, 5, 'five people behind the friction group, two behind the reports');
    assert.equal(merged.count, 14);
    assert.match(merged.body, new RegExp(`Merged ${rage.id} on 2026-12-13`));
    const src = readItem(dir, rage.id);
    assert.deepEqual([src.status, src.merged_into], ['merged', bug.id]);
    assert.throws(() => mergeItem(dir, bug.id, bug.id, { now }), /itself/);
    const reply = propose({ title: 'Reply', groups: [keyOf('feedback-question', '/settings')], criteria: [] });
    assert.throws(() => mergeItem(dir, reply.id, bug.id, { now }), /only the same type/);
    assert.throws(() => mergeItem(dir, src.id, bug.id, { now }), /cannot be merged/);
  });

  it('ranks by score and picks the best approved item next', () => {
    const low = propose({ title: 'CSV export', groups: [keyOf('feedback-idea', '/reports')], type: 'feature' });
    const high = propose({ title: 'Rage clicks', groups: [keyOf('friction')] });
    assert.deepEqual(rankItems(loadQueue(dir).items).map((i) => i.id), [high.id, low.id]);
    assert.equal(nextItem(loadQueue(dir).items), null, 'nothing is approved yet');
    recordApprovals(dir, [low.id]);
    approveItem(dir, low.id, { now });
    assert.equal(nextItem(loadQueue(dir).items).id, low.id);
  });
});

describe('items written by hand or by the gate', () => {
  it('keeps unknown keys and the body when it rewrites an item', () => {
    write(dir, '.sting/queue/fix-20260101-1.md', '---\nid: fix-20260101-1\ntype: fix\nstatus: proposed\nnotes: "keep me"\nstories: [a-1, b-2]\nestimate: null\n---\nBody text.\n');
    const item = updateItem(dir, 'fix-20260101-1', { status: 'postponed' });
    assert.equal(item.status, 'postponed');
    const text = readFileSync(join(dir, item.file), 'utf8');
    assert.match(text, /notes: keep me|notes: "keep me"/);
    assert.match(text, /Body text\./);
    assert.deepEqual(item.stories, ['a-1', 'b-2']);
  });

  it('lists a broken file as a problem instead of throwing', () => {
    write(dir, '.sting/queue/broken.md', '---\nid: [unterminated\n---\nx');
    write(dir, '.sting/queue/fine-20261213-1.md', '---\nid: fine-20261213-1\nstatus: proposed\n---\nok\n');
    const { items, problems } = loadQueue(dir);
    assert.deepEqual(problems, ['.sting/queue/broken.md: line 1: unterminated [ list']);
    assert.ok(items.some((i) => i.id === 'fine-20261213-1'), 'the good file is still listed');
    assert.equal(items.find((i) => i.id === 'broken').status, 'proposed', 'a broken file still shows up, with defaults');
    const before = readFileSync(join(dir, '.sting/queue/broken.md'), 'utf8');
    assert.throws(() => updateItem(dir, 'broken', { status: 'discarded' }), /cannot update .*unterminated/);
    assert.equal(readFileSync(join(dir, '.sting/queue/broken.md'), 'utf8'), before, 'the file is left exactly as it was');
  });
});

describe('guard: a work item reaches approved only with the user\'s go-ahead', () => {
  const edit = (file, from, to) => decide({ root: dir, baseDir: dir, toolName: 'Edit', toolInput: { file_path: join(dir, file), old_string: from, new_string: to } });
  const writeNew = (file, content) => decide({ root: dir, baseDir: dir, toolName: 'Write', toolInput: { file_path: join(dir, file), content } });
  const itemFile = (status) => `---\nid: fix-20261213-9\ntype: fix\nstatus: ${status}\n---\nx\n`;

  it('denies approving, jumping ahead, and creating an approved item; allows the rest', () => {
    write(dir, '.sting/queue/fix-20261213-9.md', itemFile('proposed'));
    const f = '.sting/queue/fix-20261213-9.md';
    const approving = edit(f, 'status: proposed', 'status: approved');
    assert.ok(approving.deny, 'proposed -> approved must be denied');
    assert.match(approving.deny, /\[sting:approve fix-20261213-9\]/);
    for (const to of ['in-progress', 'in-pr', 'done', 'released', 'verified']) {
      const r = edit(f, 'status: proposed', `status: ${to}`);
      assert.ok(r.deny, `proposed -> ${to} must be denied`);
      assert.match(r.deny, /done by Sting's own scripts/);
    }
    for (const to of ['postponed', 'discarded', 'merged', 'proposed']) assert.ok(edit(f, 'status: proposed', `status: ${to}`).allow, `proposed -> ${to}`);
    assert.ok(writeNew('.sting/queue/fix-20261213-8.md', itemFile('approved')).deny, 'a new item cannot start as approved');
    assert.ok(writeNew('.sting/queue/fix-20261213-8.md', itemFile('proposed')).allow);
    assert.ok(writeNew('.sting/queue/fix-20261213-8.md', '---\nid: fix-20261213-8\ntype: fix\n---\nno status means proposed\n').allow);
    assert.ok(edit(f, '---\nx\n', '---\ny\n').allow, 'edits of the text below the header are fine');
    assert.ok(edit(f, 'type: fix', 'type: feature').deny, 'the header fields scripts rely on are not edited by hand');
  });

  it('allows approved with an open approval; the moves after it are for the scripts, approved or not', () => {
    write(dir, '.sting/queue/fix-20261213-9.md', itemFile('proposed'));
    recordApprovals(dir, ['fix-20261213-9']);
    assert.ok(edit('.sting/queue/fix-20261213-9.md', 'status: proposed', 'status: approved').allow);
    for (const to of ['in-progress', 'in-pr', 'done', 'released', 'verified']) {
      assert.ok(edit('.sting/queue/fix-20261213-9.md', 'status: proposed', `status: ${to}`).deny, `even with the item approved, by hand proposed -> ${to}`);
    }

    write(dir, '.sting/queue/fix-20261213-7.md', itemFile('approved').replace('-9', '-7'));
    for (const to of ['in-progress', 'done']) assert.ok(edit('.sting/queue/fix-20261213-7.md', 'status: approved', `status: ${to}`).deny, `approved -> ${to} by hand`);
    assert.ok(edit('.sting/queue/fix-20261213-7.md', 'status: approved', 'status: postponed').allow, 'a step back is free');
    write(dir, '.sting/queue/fix-20261213-7.md', itemFile('done').replace('-9', '-7'));
    assert.ok(edit('.sting/queue/fix-20261213-7.md', 'status: done', 'status: reopened').allow);
    write(dir, '.sting/queue/fix-20261213-7.md', itemFile('reopened').replace('-9', '-7'));
    assert.ok(edit('.sting/queue/fix-20261213-7.md', 'status: reopened', 'status: approved').deny, 'a reopened item needs a fresh approval');
  });

  it('the approvals file itself is still off limits', () => {
    assert.ok(writeNew('.sting/cache/approvals.json', '{}').deny);
  });
});

describe('a postponed item that comes back', () => {
  const later = new Date('2026-12-21T09:00:00Z');
  const postponed = (until) => {
    const a = propose();
    postponeItem(dir, a.id, until, { now });
    return a;
  };
  const moreReports = () => {
    const cache = loadSignalCache(dir);
    mergeIntoCache(cache, [rec({ id: 'fb_5', text: 'Save does nothing on my tablet either', user_id: 'u5' }), rec({ id: 'fb_6', text: 'Cannot save on tablet', user_id: 'u6' })], { origin: 'feedback_list' });
    saveSignalCache(dir, cache, now);
  };

  it('is replaced by the new proposal once its date has passed, and says so', () => {
    const old = postponed('2026-12-20');
    const p = propose({}, { now: later });
    assert.deepEqual(p.brought_back, [old.id]);
    const before = readItem(dir, old.id);
    assert.deepEqual([before.status, before.merged_into], ['merged', p.id]);
    assert.match(before.body, /Brought back as fix-20261221-1 on 2026-12-21: it was postponed until 2026-12-20, which has passed/);
    assert.equal(readItem(dir, p.id).status, 'proposed');
  });

  it('is replaced when the problem has doubled since, even before its date', () => {
    const old = postponed('2026-12-27');
    moreReports();
    const p = propose({}, { now });
    assert.deepEqual(p.brought_back, [old.id]);
    assert.match(readItem(dir, old.id).body, /its problem has grown to 4 reports from 4 users/);
  });

  it('still refuses a duplicate while it waits and has not grown', () => {
    const old = postponed('2026-12-27');
    assert.throws(() => propose({}, { now }), (e) => e instanceof QueueError && e.message.includes(`${old.id} (postponed) already covers`));
    assert.equal(readItem(dir, old.id).status, 'postponed');
  });

  it('does not take an open item\'s place: that one is still being handled', () => {
    const open = propose();
    assert.throws(() => propose({}, { now: later }), (e) => e instanceof QueueError && e.message.includes(`${open.id} (proposed) already covers`));
    assert.equal(readItem(dir, open.id).status, 'proposed');
  });
});
