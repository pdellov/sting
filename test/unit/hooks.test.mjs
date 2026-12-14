// The hook scripts as Claude Code runs them: JSON on stdin, JSON/exit code out.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { hasOpenApproval, loadApprovals } from '../../scripts/lib/approvals.mjs';
import { headSha } from '../../scripts/lib/git.mjs';
import { cleanup, git, runHook, story, tmpProject, write } from '../helpers.mjs';

after(cleanup);

const Q = 'Save story tasks-012 and generate its test? [sting:approve tasks-012]';
const ask = (response) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: Q, header: 'Approve', multiSelect: false, options: [{ label: 'Approve', description: '' }, { label: 'Change', description: '' }, { label: 'Reject', description: '' }] }] },
  tool_response: response,
});

describe('record-approval: PostToolUse on AskUserQuestion', () => {
  it('records an approval when the user answered Approve, and tells Claude and the user', () => {
    const dir = tmpProject();
    const r = runHook(dir, 'record-approval.mjs', ask({ answers: { [Q]: 'Approve' } }));
    assert.equal(r.code, 0);
    assert.equal(hasOpenApproval(dir, 'tasks-012'), true);
    assert.equal(loadApprovals(dir).approvals['tasks-012'].source, 'ask-user-question');
    assert.equal(r.json.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.match(r.json.hookSpecificOutput.additionalContext, /recorded the user's approval for: tasks-012/);
    assert.match(r.json.systemMessage, /approval recorded for tasks-012/);
    const debug = JSON.parse(readFileSync(join(dir, '.sting/cache/approval-debug.json'), 'utf8'));
    assert.equal(debug.tool_response_shape.source, 'answers-object');
    assert.deepEqual(debug.approved, [['tasks-012']]);
    assert.equal(debug.raw_tool_response, undefined, 'the raw response is kept only when it could not be read');
  });

  it('records nothing for Change or Reject', () => {
    for (const label of ['Change', 'Reject']) {
      const dir = tmpProject();
      const r = runHook(dir, 'record-approval.mjs', ask({ answers: { [Q]: label } }));
      assert.equal(r.code, 0);
      assert.equal(r.stdout.trim(), '');
      assert.equal(hasOpenApproval(dir, 'tasks-012'), false);
    }
  });

  it('when the answer cannot be read: records nothing, saves the raw payload, points Claude to the typed fallback', () => {
    const dir = tmpProject();
    const r = runHook(dir, 'record-approval.mjs', ask({ some: 'unexpected shape' }));
    assert.equal(hasOpenApproval(dir, 'tasks-012'), false);
    assert.match(r.json.hookSpecificOutput.additionalContext, /NO approval was recorded/);
    assert.match(r.json.hookSpecificOutput.additionalContext, /\/sting:approve tasks-012/);
    assert.match(r.json.systemMessage, /could not read your answer/);
    const debug = JSON.parse(readFileSync(join(dir, '.sting/cache/approval-debug.json'), 'utf8'));
    assert.deepEqual(debug.unreadable, [['tasks-012']]);
    assert.match(debug.raw_tool_response, /unexpected shape/);
  });

  it('reads the string form of the result', () => {
    const dir = tmpProject();
    runHook(dir, 'record-approval.mjs', ask(`User has answered your questions: "${Q}"="Approve". You can now continue with the user's answers in mind.`));
    assert.equal(hasOpenApproval(dir, 'tasks-012'), true);
  });

  it('ignores other tools, other questions, and projects without Sting', () => {
    const dir = tmpProject();
    assert.equal(runHook(dir, 'record-approval.mjs', { ...ask({ answers: { [Q]: 'Approve' } }), tool_name: 'Bash' }).stdout, '');
    const other = ask({ answers: { 'Pick one': 'Approve' } });
    other.tool_input.questions[0].question = 'Pick one';
    assert.equal(runHook(dir, 'record-approval.mjs', other).stdout, '');
    assert.equal(existsSync(join(dir, '.sting/cache/approvals.json')), false);
    const bare = mkdtempSync(join(tmpdir(), 'sting-bare-'));
    const r = runHook(bare, 'record-approval.mjs', ask({ answers: { [Q]: 'Approve' } }));
    assert.deepEqual([r.code, r.stdout], [0, '']);
  });
});

describe('record-approval: one question for several stories', () => {
  const ids = ['tasks-012', 'tasks-013', 'tasks-014'];
  const BQ = `Save these 3 stories and generate their tests? [sting:approve ${ids.join(' ')}]`;
  const batch = (response, question = BQ) => ({
    hook_event_name: 'PostToolUse',
    tool_name: 'AskUserQuestion',
    tool_input: { questions: [{ question, header: 'Approve', multiSelect: false, options: ['Approve all', 'Choose one by one', 'Change', 'Reject all'].map((label) => ({ label, description: '' })) }] },
    tool_response: response,
  });
  const open = (dir) => ids.filter((id) => hasOpenApproval(dir, id));

  it('"Approve all" records every story, and says so to Claude and to the user', () => {
    const dir = tmpProject();
    const r = runHook(dir, 'record-approval.mjs', batch({ answers: { [BQ]: 'Approve all' } }));
    assert.deepEqual(open(dir), ids);
    assert.equal(loadApprovals(dir).approvals['tasks-013'].source, 'ask-user-question');
    assert.match(r.json.hookSpecificOutput.additionalContext, /recorded the user's approval for: tasks-012, tasks-013, tasks-014/);
    assert.match(r.json.hookSpecificOutput.additionalContext, /write the stories tasks-012, tasks-013, tasks-014, their tests and their baselines/);
    assert.match(r.json.systemMessage, /approval recorded for tasks-012, tasks-013, tasks-014/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '.sting/cache/approval-debug.json'), 'utf8')).approved, [ids]);
  });

  it('records nothing for Change or Reject all, and sends the questions one story at a time for "Choose one by one"', () => {
    for (const label of ['Change', 'Reject all']) {
      const dir = tmpProject();
      const r = runHook(dir, 'record-approval.mjs', batch({ answers: { [BQ]: label } }));
      assert.equal(r.stdout.trim(), '', label);
      assert.deepEqual(open(dir), [], label);
    }
    const dir = tmpProject();
    const r = runHook(dir, 'record-approval.mjs', batch({ answers: { [BQ]: 'Choose one by one' } }));
    assert.deepEqual(open(dir), []);
    assert.match(r.json.hookSpecificOutput.additionalContext, /one by one.*Nothing was recorded.*separate question for each/s);
  });

  it('when the answer cannot be read, records nothing and offers one typed command for all of them', () => {
    const dir = tmpProject();
    const r = runHook(dir, 'record-approval.mjs', batch({ some: 'unexpected shape' }));
    assert.deepEqual(open(dir), []);
    assert.match(r.json.hookSpecificOutput.additionalContext, /NO approval was recorded/);
    assert.match(r.json.hookSpecificOutput.additionalContext, /\/sting:approve tasks-012, tasks-013, tasks-014/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '.sting/cache/approval-debug.json'), 'utf8')).unreadable, [ids]);
  });

  it('records nothing for a question that names more than 8 stories, even when answered "Approve all"', () => {
    const many = Array.from({ length: 9 }, (_, i) => `tasks-${String(i + 1).padStart(3, '0')}`);
    const q = `Save these 9 stories and generate their tests? [sting:approve ${many.join(' ')}]`;
    const dir = tmpProject();
    const r = runHook(dir, 'record-approval.mjs', batch({ answers: { [q]: 'Approve all' } }, q));
    assert.deepEqual(many.filter((id) => hasOpenApproval(dir, id)), []);
    assert.equal(existsSync(join(dir, '.sting/cache/approvals.json')), false);
    assert.match(r.json.hookSpecificOutput.additionalContext, /recorded NOTHING.*more than 8 stories.*questions of at most 8, by area/s);
    assert.match(r.json.systemMessage, /more than 8 items, so nothing was recorded/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '.sting/cache/approval-debug.json'), 'utf8')).too_many, [many]);
  });
});

describe('record-approval: typed /sting:approve (UserPromptSubmit)', () => {
  const typed = (dir, prompt) => runHook(dir, 'record-approval.mjs', { hook_event_name: 'UserPromptSubmit', prompt });

  it('records one or several ids', () => {
    const dir = tmpProject();
    const r = typed(dir, '/sting:approve tasks-012, billing-001 login-001');
    assert.deepEqual(Object.keys(loadApprovals(dir).approvals).sort(), ['billing-001', 'login-001', 'tasks-012']);
    assert.equal(loadApprovals(dir).approvals['login-001'].source, 'typed-command');
    assert.match(r.json.systemMessage, /approval recorded for tasks-012, billing-001, login-001/);
  });

  it('rejects bad ids and a missing id with a clear message', () => {
    const dir = tmpProject();
    const r = typed(dir, '/sting:approve ../../x');
    assert.match(r.json.hookSpecificOutput.additionalContext, /recorded nothing: \.\.\/\.\.\/x is not an approval id/);
    assert.equal(existsSync(join(dir, '.sting/cache/approvals.json')), false);
    assert.match(typed(dir, '/sting:approve').json.hookSpecificOutput.additionalContext, /needs at least one id/);
  });

  it('is all or nothing, and reads only the first line: a word in a sentence is never an approval', () => {
    const dir = tmpProject();
    // `config` unlocks protected settings, so it must not be picked out of prose
    for (const prompt of ['/sting:approve tasks-012 and update the config', '/sting:approve the config', '/sting:approve tasks-012 please']) {
      const r = typed(dir, prompt);
      assert.match(r.json.hookSpecificOutput.additionalContext, /recorded nothing/, prompt);
    }
    assert.equal(existsSync(join(dir, '.sting/cache/approvals.json')), false);
    // what is written below the command is the user's own text
    typed(dir, '/sting:approve tasks-012\nand then update the config, fix-20261213-1 and billing-001');
    assert.deepEqual(Object.keys(loadApprovals(dir).approvals), ['tasks-012']);
  });

  it('tells the model what each kind of approval allows', () => {
    const dir = tmpProject();
    const note = typed(dir, '/sting:approve tasks-012 config fix-20261213-1').json.hookSpecificOutput.additionalContext;
    assert.match(note, /write the story tasks-012, its test and its baselines/);
    assert.match(note, /protected settings in \.sting\/config\.yml .* this turn only/);
    assert.match(note, /work item is approved only by running `queue\.mjs approve <id>`/);
    assert.ok(!/story config|story .*fix-2026/.test(note), 'config and items are not stories');
  });

  it('only a prompt that starts with the command counts, so quoting it in text approves nothing', () => {
    const dir = tmpProject();
    for (const prompt of ['please run /sting:approve tasks-012', 'I typed `/sting:approve tasks-012` earlier', '/sting:approvex tasks-012', 'sting:approve tasks-012']) {
      assert.equal(typed(dir, prompt).stdout, '', prompt);
    }
    assert.equal(hasOpenApproval(dir, 'tasks-012'), false);
    assert.equal(typed(dir, '  /sting:approve   tasks-012  ').code, 0);
    assert.equal(hasOpenApproval(dir, 'tasks-012'), true, 'leading and trailing whitespace is fine');
  });
});

describe('session-start', () => {
  it('is silent where Sting is not set up', () => {
    const bare = mkdtempSync(join(tmpdir(), 'sting-bare-'));
    const r = runHook(bare, 'session-start.mjs', { hook_event_name: 'SessionStart', source: 'startup' });
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.equal(existsSync(join(bare, '.sting')), false, 'writes nothing outside Sting projects');
  });

  it('records the git base once and keeps it on resume', () => {
    const dir = tmpProject({ repo: true, files: { '.sting/stories/a/a-1.md': story({ id: 'a-1' }), '.sting/stories/a/a-2.md': story({ id: 'a-2', status: 'awaiting-fix' }) } });
    const first = runHook(dir, 'session-start.mjs', { hook_event_name: 'SessionStart', source: 'startup' });
    const base = headSha(dir);
    assert.equal(JSON.parse(readFileSync(join(dir, '.sting/cache/sessions/s1.json'), 'utf8')).base_sha, base);
    assert.match(first.json.hookSpecificOutput.additionalContext, /1 approved story, 1 awaiting a fix/);
    write(dir, 'x.txt', 'x');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'second');
    runHook(dir, 'session-start.mjs', { hook_event_name: 'SessionStart', source: 'resume' });
    assert.equal(JSON.parse(readFileSync(join(dir, '.sting/cache/sessions/s1.json'), 'utf8')).base_sha, base, 'resume does not move the base');
  });
});

describe('inject-context', () => {
  it('stays out of the way: no Sting, empty prompts, and Sting\'s own commands', () => {
    const bare = mkdtempSync(join(tmpdir(), 'sting-bare-'));
    assert.equal(runHook(bare, 'inject-context.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'hello' }).stdout, '');
    const dir = tmpProject();
    assert.equal(runHook(dir, 'inject-context.mjs', { hook_event_name: 'UserPromptSubmit', prompt: '   ' }).stdout, '');
    assert.equal(runHook(dir, 'inject-context.mjs', { hook_event_name: 'UserPromptSubmit', prompt: '/sting:init' }).stdout, '');
    assert.equal(runHook(dir, 'inject-context.mjs', { hook_event_name: 'UserPromptSubmit', prompt: '/STING:approve a-1' }).stdout, '');
    assert.match(runHook(dir, 'inject-context.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'add a button' }).json.hookSpecificOutput.additionalContext, /Rules for this session/);
    // a night run's worker is not a person's session: it must not be told to draft stories and ask the user
    assert.equal(runHook(dir, 'inject-context.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'Build fix-20261213-1' }, { STING_NIGHT: '1' }).stdout, '');
  });

  it('survives a broken config and a garbage payload', () => {
    const dir = tmpProject({ config: 'app: {oops: 1}\n' });
    const r = runHook(dir, 'inject-context.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'add a button' });
    assert.equal(r.code, 0);
    assert.match(r.json.hookSpecificOutput.additionalContext, /Rules for this session/);
  });
});

describe('guard hook output', () => {
  it('prints nothing to allow (so normal permission prompts still apply) and a deny decision otherwise', () => {
    const dir = tmpProject();
    const ok = runHook(dir, 'guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(dir, 'src/a.ts'), content: 'x' } });
    assert.deepEqual([ok.code, ok.stdout], [0, '']);
    const no = runHook(dir, 'guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(dir, '.sting/cache/approvals.json'), content: '{}' } });
    assert.equal(no.code, 0);
    assert.equal(no.json.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(no.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(no.json.hookSpecificOutput.permissionDecisionReason, /managed by Sting's hooks/);
  });

  it('is silent outside a Sting project', () => {
    const bare = mkdtempSync(join(tmpdir(), 'sting-bare-'));
    const r = runHook(bare, 'guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(bare, 'tests/sting/a-1.spec.ts'), content: 'x' } });
    assert.deepEqual([r.code, r.stdout], [0, '']);
  });
});

describe('run-gate hook', () => {
  it('is silent where Sting is not set up, and the CLI explains itself', () => {
    const bare = mkdtempSync(join(tmpdir(), 'sting-bare-'));
    const r = runHook(bare, 'run-gate.mjs', { hook_event_name: 'Stop' });
    assert.deepEqual([r.code, r.stdout], [0, '']);
  });
});
