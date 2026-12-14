import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractAnswers, idsFromMarker, MAX_BATCH, readApprovals } from '../../scripts/lib/answers.mjs';

const Q1 = 'Save story tasks-012 and generate its test? [sting:approve tasks-012]';
const Q2 = 'Save story tasks-013 and generate its test? [sting:approve tasks-013]';
const input = (...qs) => ({ questions: qs.map((question) => ({ question, header: 'Approve', multiSelect: false, options: [{ label: 'Approve' }, { label: 'Change' }, { label: 'Reject' }] })) });
const read = (toolInput, toolResponse) => readApprovals(toolInput, extractAnswers(toolInput, toolResponse).answers);

describe('approval marker', () => {
  it('reads one or several ids and ignores junk', () => {
    assert.deepEqual(idsFromMarker('x [sting:approve tasks-012]'), ['tasks-012']);
    assert.deepEqual(idsFromMarker('x [sting:approve a-1, b-2  c-3]'), ['a-1', 'b-2', 'c-3']);
    assert.deepEqual(idsFromMarker('x [STING:APPROVE A-1]'), ['a-1']);
    assert.deepEqual(idsFromMarker('x [sting:approve ../etc/passwd Bad_Id ok-1]'), ['ok-1']);
    assert.deepEqual(idsFromMarker('no marker here'), []);
  });
});

// The PostToolUse payload for AskUserQuestion is not documented, so every plausible shape is covered.
describe('extracting the answer from tool_response', () => {
  it('shape A: an answers object keyed by question text', () => {
    const i = input(Q1, Q2);
    const r = read(i, { questions: i.questions, answers: { [Q1]: 'Approve', [Q2]: 'Reject' } });
    assert.deepEqual(r.approved.map((a) => a.ids), [['tasks-012']]);
    assert.deepEqual(r.declined.map((a) => a.ids), [['tasks-013']]);
    assert.equal(r.unreadable.length, 0);
  });

  it('shape B: a multi-select style array of labels', () => {
    const r = read(input(Q1), { answers: { [Q1]: ['Approve'] } });
    assert.equal(r.approved.length, 1);
  });

  it('shape C: the human-readable result string', () => {
    const text = `User has answered your questions: "${Q1}"="Approve", "${Q2}"="Change". You can now continue with the user's answers in mind.`;
    const r = read(input(Q1, Q2), text);
    assert.deepEqual(r.approved.map((a) => a.ids), [['tasks-012']]);
    assert.deepEqual(r.declined.map((a) => a.ids), [['tasks-013']]);
  });

  it('shape D: that string nested in content blocks', () => {
    const text = `User has answered your questions: "${Q1}"="Approve". You can now continue.`;
    assert.equal(read(input(Q1), { content: [{ type: 'text', text }] }).approved.length, 1);
    assert.equal(read(input(Q1), [{ type: 'text', text }]).approved.length, 1);
    assert.equal(read(input(Q1), { result: { text } }).approved.length, 1);
  });

  it('shape E: answers echoed on tool_input', () => {
    const i = { ...input(Q1), answers: { [Q1]: 'Approve' } };
    assert.equal(read(i, 'whatever').approved.length, 1);
  });

  it('never approves when the answer cannot be read', () => {
    for (const response of [undefined, null, '', {}, 'User dismissed the question', { questions: [], note: 'no answers' }, 42]) {
      const r = read(input(Q1), response);
      assert.equal(r.approved.length, 0, `approved from ${JSON.stringify(response)}`);
      assert.equal(r.unreadable.length, 1);
    }
  });

  it('only an exact "Approve" counts', () => {
    for (const label of ['Approve with changes', 'Approved?', 'Do not approve', 'Change', 'Reject', 'maybe', '']) {
      assert.equal(read(input(Q1), { answers: { [Q1]: label } }).approved.length, 0, label);
    }
    for (const label of ['Approve', 'approve', ' APPROVE ', 'Approve.']) {
      assert.equal(read(input(Q1), { answers: { [Q1]: label } }).approved.length, 1, label);
    }
  });

  it('an answer to a different question does not approve this one', () => {
    const r = read(input(Q1, Q2), { answers: { [Q2]: 'Approve' } });
    assert.deepEqual(r.approved.map((a) => a.ids), [['tasks-013']]);
    assert.deepEqual(r.unreadable.map((a) => a.ids), [['tasks-012']]);
  });

  it('ignores questions that are not Sting approvals', () => {
    const i = input('Which framework do you prefer?');
    const r = read(i, { answers: { 'Which framework do you prefer?': 'Approve' } });
    assert.deepEqual([r.approved, r.declined, r.unreadable], [[], [], []]);
  });

  it('describes the shape it saw, for the debug file', () => {
    assert.deepEqual(extractAnswers(input(Q1), { answers: { [Q1]: 'Approve' } }).shape, { type: 'object', keys: ['answers'], source: 'answers-object' });
    assert.equal(extractAnswers(input(Q1), `x "${Q1}"="Approve"`).shape.source, 'response-text');
    assert.equal(extractAnswers(input(Q1), 'nothing').shape.source, 'none');
  });
});

describe('approving several stories with one question', () => {
  const nums = (n, from = 1) => Array.from({ length: n }, (_, i) => `tasks-${String(from + i).padStart(3, '0')}`);
  const items = (n) => Array.from({ length: n }, (_, i) => `fix-20261213-${i + 1}`);
  const question = (list) => `Save these ${list.length} stories and generate their tests? [sting:approve ${list.join(' ')}]`;
  const batch = (list) => {
    const q = question(list);
    return { q, input: { questions: [{ question: q, header: 'Approve', multiSelect: false, options: ['Approve all', 'Choose one by one', 'Change', 'Reject all'].map((label) => ({ label })) }] } };
  };
  const answer = (list, label) => {
    const { q, input } = batch(list);
    return read(input, { answers: { [q]: label } });
  };

  it('"Approve all" approves every story the marker names', () => {
    const r = answer(nums(3), 'Approve all');
    assert.deepEqual(r.approved.map((a) => a.ids), [['tasks-001', 'tasks-002', 'tasks-003']]);
    assert.deepEqual([r.declined.length, r.unreadable.length, r.tooMany.length], [0, 0, 0]);
  });

  it('matches "Approve all" exactly, the way it matches "Approve"', () => {
    for (const label of ['Approve all', 'approve all', ' APPROVE ALL ', 'Approve all.']) assert.equal(answer(nums(3), label).approved.length, 1, label);
    for (const label of ['Approve all of them', 'Approve allow', 'Approve none', 'Do not approve all', 'Approve all but tasks-003', 'Approve  all', 'All']) {
      assert.equal(answer(nums(3), label).approved.length, 0, label);
    }
  });

  it('a declined batch approves none of its stories', () => {
    for (const label of ['Choose one by one', 'Change', 'Reject all']) {
      const r = answer(nums(3), label);
      assert.equal(r.approved.length, 0, label);
      assert.deepEqual(r.declined.map((d) => d.ids.length), [3], label);
    }
  });

  it('a batch whose answer cannot be read approves nothing and keeps all its ids for the typed fallback', () => {
    const { input } = batch(nums(3));
    for (const response of [undefined, null, '', {}, 'User dismissed the question']) {
      const r = read(input, response);
      assert.equal(r.approved.length, 0);
      assert.deepEqual(r.unreadable.map((u) => u.ids), [['tasks-001', 'tasks-002', 'tasks-003']]);
    }
  });

  it('the answer to one batch does not approve another', () => {
    const first = batch(nums(2));
    const second = batch(nums(2, 3));
    const input = { questions: [...first.input.questions, ...second.input.questions] };
    const r = read(input, { answers: { [first.q]: 'Approve all', [second.q]: 'Choose one by one' } });
    assert.deepEqual(r.approved.map((a) => a.ids), [['tasks-001', 'tasks-002']]);
    assert.deepEqual(r.declined.map((a) => a.ids), [['tasks-003', 'tasks-004']]);
  });

  it(`holds at most ${MAX_BATCH} stories: more are never approved, whatever the answer`, () => {
    assert.equal(MAX_BATCH, 8);
    assert.equal(answer(nums(8), 'Approve all').approved.length, 1, 'eight are fine');
    for (const label of ['Approve all', 'Approve']) {
      const r = answer(nums(9), label);
      assert.equal(r.approved.length, 0, label);
      assert.deepEqual(r.tooMany.map((t) => [t.ids.length, t.kind]), [[9, 'story']], label);
    }
  });

  it('counts each kind of id on its own: five proposals with their five stories are one batch, nine work items are not', () => {
    assert.equal(answer([...items(5), ...nums(5)], 'Approve all').approved.length, 1);
    assert.equal(answer(items(8), 'Approve all').approved.length, 1);
    const r = answer(items(9), 'Approve all');
    assert.equal(r.approved.length, 0);
    assert.equal(r.tooMany[0].kind, 'item');
  });
});
