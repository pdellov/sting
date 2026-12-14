#!/usr/bin/env node
// Records the user's approvals. Two entry points, both human-only:
//   PostToolUse (AskUserQuestion)  the user answered "Approve" to a question marked [sting:approve <id>]
//   UserPromptSubmit               the user typed  /sting:approve <id> [<id> ...]   (fallback path)
// Nothing here is reachable by the agent: it cannot answer its own question, and guard.mjs blocks
// writes to .sting/cache/approvals.json.
import { join } from 'node:path';
import { extractAnswers, readApprovals } from './lib/answers.mjs';
import { AUTO_ID_RE, CONFIG_APPROVAL, isApprovalId, isStoryApprovalId, ITEM_ID_RE, PUBLISH_ID_RE, recordApprovals } from './lib/approvals.mjs';
import { contextOutput, finish, readPayload } from './lib/io.mjs';
import { findProjectRoot, paths } from './lib/project.mjs';
import { appendLog, ensureDir, writeJsonAtomic } from './lib/state.mjs';

const payload = await readPayload();
const root = findProjectRoot(payload);
if (!root) finish();
else {
  try {
    if (payload.hook_event_name === 'PostToolUse' && payload.tool_name === 'AskUserQuestion') fromQuestion(root, payload);
    else if (payload.hook_event_name === 'UserPromptSubmit') fromTypedCommand(root, payload);
    else finish();
  } catch (e) {
    appendLog(root, 'sting.log', { hook: 'record-approval', error: String(e.stack ?? e).slice(0, 1000) });
    finish();
  }
}

/** What the model is told after an approval: story ids unlock the story's files, `config` the protected settings, items nothing yet. */
function approvalNote(ids, what) {
  const lines = [`Sting recorded the user's ${what} for: ${ids.join(', ')}.`];
  const stories = ids.filter(isStoryApprovalId);
  if (stories.length) lines.push(`You may now write the story ${stories.join(', ')}, its test and its baselines.`);
  if (ids.includes(CONFIG_APPROVAL)) lines.push('You may now change the protected settings in .sting/config.yml that the user was asked about, in this turn only, and nothing else in them.');
  if (ids.some((id) => ITEM_ID_RE.test(id))) lines.push('A work item is approved only by running `queue.mjs approve <id>`; the approval alone does not change the item.');
  for (const id of ids.filter((i) => AUTO_ID_RE.test(i))) lines.push(`The user agreed that ${AUTO_ID_RE.exec(id)[1]} may be built on its own, in a worktree, ending in a pull request that nobody merges for them. Record it with \`queue.mjs autonomy ${AUTO_ID_RE.exec(id)[1]} auto\`; the approval alone changes nothing.`);
  for (const id of ids.filter((i) => PUBLISH_ID_RE.test(i))) lines.push(`The user approved publishing exactly the text drafted for ${PUBLISH_ID_RE.exec(id)[1]}. Publish it with \`release.mjs publish ${PUBLISH_ID_RE.exec(id)[1]}\`; if the text changes, the approval no longer applies.`);
  return lines.join(' ');
}

function fromQuestion(root, p) {
  const { answers, shape } = extractAnswers(p.tool_input, p.tool_response);
  const { approved, declined, unreadable } = readApprovals(p.tool_input, answers);
  if (!approved.length && !declined.length && !unreadable.length) return finish(); // not a Sting question

  // Verification aid for the unverified part of the contract: what did PostToolUse actually carry?
  const raw = unreadable.length ? JSON.stringify(p.tool_response ?? null).slice(0, 4000) : undefined;
  writeJsonAtomic(join(ensureDir(paths(root).cache), 'approval-debug.json'), {
    at: new Date().toISOString(),
    session_id: p.session_id ?? null,
    tool_response_shape: shape,
    approved: approved.map((a) => a.ids),
    declined: declined.map((d) => d.ids),
    unreadable: unreadable.map((u) => u.ids),
    raw_tool_response: raw,
  });

  const ids = approved.flatMap((a) => a.ids);
  if (ids.length) {
    recordApprovals(root, ids, { source: 'ask-user-question', session_id: p.session_id ?? null, answered: approved.map((a) => a.answer[0]) });
    appendLog(root, 'sting.log', { hook: 'record-approval', event: 'PostToolUse', approved: ids });
  }
  const notes = [];
  if (ids.length) notes.push(approvalNote(ids, 'approval'));
  if (unreadable.length) {
    const un = unreadable.flatMap((u) => u.ids).join(', ');
    notes.push(`Sting could not read the user's answer for: ${un}, so NO approval was recorded. Do not write those stories or tests yet. Ask the user to type /sting:approve ${un} instead.`);
  }
  const user = [];
  if (ids.length) user.push(`Sting: approval recorded for ${ids.join(', ')}`);
  if (unreadable.length) user.push('Sting could not read your answer from the question result; type /sting:approve <id> to approve.');
  finish({
    stdout: notes.length
      ? contextOutput('PostToolUse', notes.join('\n'), user.length ? { systemMessage: user.join(' · ') } : {})
      : '',
  });
}

function fromTypedCommand(root, p) {
  // Only the first line is the command: what the user wrote on the lines below is their own text, never a list of approvals.
  const m = /^[ \t]*\/sting:approve(?:[ \t]+([^\r\n]*))?[ \t]*(?:\r?\n|$)/.exec(String(p.prompt ?? ''));
  if (!m) return finish();
  const wanted = String(m[1] ?? '').split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  // All or nothing: a word that is not an approval id means this was not a clean command, and a stray word such
  // as `config` in a sentence must never be taken for one.
  const bad = wanted.filter((s) => !isApprovalId(s));
  const ids = bad.length ? [] : wanted;
  if (ids.length) {
    recordApprovals(root, ids, { source: 'typed-command', session_id: p.session_id ?? null });
    appendLog(root, 'sting.log', { hook: 'record-approval', event: 'UserPromptSubmit', approved: ids });
  }
  const lines = [];
  if (ids.length) lines.push(approvalNote(ids, 'typed approval'));
  if (bad.length) lines.push(`Sting recorded nothing: ${bad.map((b) => b.slice(0, 40)).join(', ')} ${bad.length === 1 ? 'is' : 'are'} not an approval id. Ids are a story (tasks-012), a work item (fix-20261213-1), config, auto-<item> or publish-<item>-<code>, separated by spaces.`);
  if (!wanted.length) lines.push('Sting: /sting:approve needs at least one id, e.g. /sting:approve tasks-012. Nothing was recorded.');
  finish({
    stdout: contextOutput('UserPromptSubmit', lines.join('\n'), { systemMessage: ids.length ? `Sting: approval recorded for ${ids.join(', ')}` : 'Sting: no approval recorded' }),
  });
}
