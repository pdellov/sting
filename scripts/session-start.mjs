#!/usr/bin/env node
// SessionStart hook: remember where the session started so the gate can tell what the session touched,
// tell Claude that Sting is active, and, when signals or queued work exist, summarise them: a few lines
// for the person (systemMessage) and figures only for the model (never text that end users wrote).
import { loadConfig } from './lib/config.mjs';
import { headSha, isGitRepo } from './lib/git.mjs';
import { contextOutput, finish, readPayload } from './lib/io.mjs';
import { findProjectRoot, paths } from './lib/project.mjs';
import { appendLog, ensureDir, loadSession, pruneSessions, saveSession } from './lib/state.mjs';
import { loadStories } from './lib/stories.mjs';
import { buildSessionSummary } from './lib/summary.mjs';

const payload = await readPayload();
const root = findProjectRoot(payload);
if (!root) {
  finish(); // installed, but /sting:init has not run in this project: stay silent
} else {
  try {
    ensureDir(paths(root).cache);
    const session = loadSession(root, payload.session_id);
    // Keep the original base on resume/compact so "touched in this session" does not shrink.
    if (!session.started_at) {
      session.started_at = new Date().toISOString();
      session.base_sha = isGitRepo(root) ? headSha(root) : null;
      saveSession(root, session);
    }
    pruneSessions(root);

    const { config } = loadConfig(root);
    const { stories } = loadStories(root);
    const count = (status) => stories.filter((s) => s.status === status).length;
    const parts = [`${count('approved')} approved stor${count('approved') === 1 ? 'y' : 'ies'}`];
    if (count('awaiting-fix')) parts.push(`${count('awaiting-fix')} awaiting a fix`);
    const text = `[Sting] Active in this project: ${parts.join(', ')}. Gate checks on Stop: ${config.gate.checks.join(', ')}.`;
    appendLog(root, 'sting.log', { hook: 'session-start', source: payload.source ?? null, base_sha: session.base_sha });

    // The summary may touch the network, so a failure in it must never cost the session its basics.
    let summary = null;
    try {
      summary = await buildSessionSummary({ root, config, source: payload.source ?? 'startup' });
    } catch (e) {
      appendLog(root, 'sting.log', { hook: 'session-start', summary_error: String(e.stack ?? e).slice(0, 1000) });
    }
    finish({ stdout: contextOutput('SessionStart', summary ? `${text}\n${summary.model}` : text, summary?.user ? { systemMessage: summary.user } : {}) });
  } catch (e) {
    appendLog(root, 'sting.log', { hook: 'session-start', error: String(e.stack ?? e).slice(0, 1000) });
    finish();
  }
}
