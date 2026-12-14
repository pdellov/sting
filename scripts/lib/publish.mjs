import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ITEM_ID_RE, PUBLISH_HASH_LENGTH, consumeApprovals, hasOpenApproval, publishApprovalId } from './approvals.mjs';
import { McpClient, describeError } from './mcp-client.mjs';
import { paths } from './project.mjs';
import { QueueError, publishedItem, readItem } from './queue.mjs';
import { cleanText, loadSignalCache, redactPii, saveSignalCache } from './signals.mjs';
import { credential } from './sources.mjs';
import { readJson, writeJsonAtomic } from './state.mjs';

// Publishing what a fix changed: a changelog entry, a short notification for the people who reported the
// problem, and the status of their feedback. All of it reaches the app, so none of it happens without the
// user's approval of the exact text. The text is drafted first and stored with a hash of what it says and
// who it concerns; the approval the user gives is for that hash (`publish-<item>-<hash>`), so a draft that
// changes afterwards is not covered by it. Nothing is written to the app until `publishItem` runs.

const MAX_TEXT = 1500;
const MAX_NOTIFICATION = 300;

export const draftFile = (root, id) => {
  if (!ITEM_ID_RE.test(String(id))) throw new QueueError(`"${String(id).slice(0, 60)}" is not a work item id`);
  return join(paths(root).cache, 'publish', `${id}.json`);
};

const clip = (value, max) => redactPii(cleanText(value ?? '', max)).replace(/[<>]/g, '').trim();

/** A code (hex digits) that stands for exactly this text, this notification and these feedback records. */
export const hashDraft = ({ id, text, notification, feedback_ids: ids }) => createHash('sha256').update(JSON.stringify([id, text, notification ?? '', ids])).digest('hex').slice(0, PUBLISH_HASH_LENGTH);

export const loadDraft = (root, id) => readJson(draftFile(root, id), null);

function assertPublishable(item) {
  if (item.status !== 'verified') throw new QueueError(`${item.id} is ${item.status}; only a verified item is published (run /sting:release-check first)`);
  if (item.published_at) throw new QueueError(`${item.id} was already published on ${item.published_at.slice(0, 10)}`);
}

/**
 * Store the text to publish for a verified item. `text` is the changelog entry, `notification` (optional)
 * a message for the people who reported the problem. Both are cleaned and stripped of personal data here.
 * Returns the draft and the approval id the user has to give for it.
 */
export function draftPublication({ root, id, text, notification = '', now = new Date() }) {
  const item = readItem(root, id);
  assertPublishable(item);
  const cleanedText = clip(text, MAX_TEXT);
  const cleanedNote = clip(notification, MAX_NOTIFICATION);
  if (cleanedText.length < 10) throw new QueueError('the changelog text is too short to publish (at least 10 characters)');

  const cache = loadSignalCache(root);
  const feedbackIds = [...new Set(item.signals.filter((s) => s.startsWith('feedback:')).map((s) => cache.records[s]?.ref ?? s.slice('feedback:'.length)))];
  const draft = { id: item.id, text: cleanedText, notification: cleanedNote, feedback_ids: feedbackIds, created_at: now.toISOString(), done: { changelog: false, resolved: [] } };
  writeJsonAtomic(draftFile(root, item.id), draft);
  const hash = hashDraft(draft);
  return { draft, hash, approval_id: publishApprovalId(item.id, hash), marker: `[sting:approve ${publishApprovalId(item.id, hash)}]` };
}

/**
 * Publish a drafted text, once the user approved it: the changelog entry and notification through the app's
 * `changelog_draft` (with `approved: true`, which tells the app a person approved this exact text), and the
 * feedback records marked resolved. Progress is kept in the draft, so a run that stopped half way continues
 * without repeating what is done. The item gets `published_at` only when everything went through.
 */
export async function publishItem({ root, config, id, env = process.env, fetchImpl = globalThis.fetch, now = new Date() }) {
  const item = readItem(root, id);
  assertPublishable(item);
  const draft = loadDraft(root, item.id);
  if (!draft) throw new QueueError(`there is no draft for ${item.id}: write one with release.mjs draft ${item.id}`);
  const approval = publishApprovalId(item.id, hashDraft(draft));
  if (!hasOpenApproval(root, approval)) {
    throw new QueueError(
      `the user has not approved this text. Show it to them and ask with AskUserQuestion: a question that contains \`[sting:approve ${approval}]\`, options \`Approve\` / \`Edit\` / \`Not now\`; or ask them to type \`/sting:approve ${approval}\`. Nothing was published.`,
    );
  }

  const { url, token_env: tokenEnv, protocol, timeout } = config.signals.source;
  if (config.signals.feedback !== 'module' || !url) throw new QueueError('there is no app to publish to: the feedback module is not switched on (signals.feedback: module), so nothing was published. The approved text is still in the draft.');
  const token = credential(tokenEnv, env);
  if (token.missing) throw new QueueError(`environment variable ${tokenEnv} is not set (signals.source.token_env), so nothing was published`);
  const client = new McpClient({ url, token: token.value, protocol, timeoutMs: timeout * 1000, fetchImpl });
  const lines = [];
  const problems = [];
  try {
    const names = new Set((await client.listTools()).map((t) => t.name));
    const save = () => writeJsonAtomic(draftFile(root, item.id), draft);

    if (!draft.done.changelog) {
      if (!names.has('changelog_draft')) {
        draft.done.changelog = 'unavailable';
        lines.push('The app has no changelog_draft tool: nothing was sent for the changelog or the notification. Publish this text yourself:', `  ${draft.text}`);
      } else {
        try {
          await client.callTool('changelog_draft', { text: draft.text, ...(draft.notification ? { notification: draft.notification } : {}), feedback_ids: draft.feedback_ids, approved: true });
          draft.done.changelog = true;
          lines.push('Changelog entry sent to the app (approved: true)' + (draft.notification ? ', with the notification.' : '.'));
        } catch (e) {
          problems.push(`changelog_draft: ${describeError(e)}`);
        }
      }
      save();
    }

    if (!names.has('feedback_set_status')) problems.push('feedback_set_status: the app does not provide it');
    else {
      const cache = loadSignalCache(root);
      for (const ref of draft.feedback_ids) {
        if (draft.done.resolved.includes(ref)) continue;
        try {
          await client.callTool('feedback_set_status', { id: ref, status: 'resolved' });
          draft.done.resolved.push(ref);
          const rec = cache.records[`feedback:${ref}`];
          if (rec) rec.status = 'resolved';
          lines.push(`Feedback ${ref} marked resolved.`);
        } catch (e) {
          problems.push(`feedback_set_status ${ref}: ${describeError(e)}`);
        }
      }
      save();
      saveSignalCache(root, cache);
    }
  } catch (e) {
    problems.push(describeError(e));
  } finally {
    await client.close();
  }

  if (problems.length) {
    throw new QueueError(`published only part of it; run the same command again to finish the rest (what is done is not repeated):\n${lines.map((l) => `  ${l}`).join('\n')}\n${problems.map((p) => `  ✘ ${p}`).join('\n')}`);
  }
  publishedItem(root, item.id, { now });
  consumeApprovals(root, [approval]); // one approval, one publication: a second run needs the user to approve again
  if (existsSync(draftFile(root, item.id))) rmSync(draftFile(root, item.id), { force: true });
  return { id: item.id, lines, unavailable: draft.done.changelog === 'unavailable' };
}
