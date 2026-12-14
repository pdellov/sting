#!/usr/bin/env node
// UserPromptSubmit hook: puts the stories, pitfalls, decisions and conventions of the area a prompt
// touches in front of the agent, together with the standing rules about when stories are needed.
import { areasForFiles, loadMap } from './lib/areas.mjs';
import { loadConfig } from './lib/config.mjs';
import { buildPromptContext } from './lib/context.mjs';
import { changedFiles } from './lib/git.mjs';
import { contextOutput, finish, readPayload } from './lib/io.mjs';
import { findProjectRoot } from './lib/project.mjs';
import { relevantChanges } from './lib/select.mjs';
import { appendLog, loadSession } from './lib/state.mjs';

const payload = await readPayload();
const root = findProjectRoot(payload);
const prompt = String(payload.prompt ?? '');

// Sting commands (/sting:init, /sting:approve, ...) carry their own instructions, and so does a night run (STING_NIGHT=1, set
// by the workflow): its worker starts from its own brief, and the standing rules about drafting stories and asking the user are for a person's session.
if (!root || !prompt.trim() || /^\s*\/sting:/i.test(prompt) || process.env.STING_NIGHT === '1') {
  finish();
} else {
  try {
    const { config } = loadConfig(root);
    // Areas the session has already changed count as "touched" even if this prompt does not name them.
    let touchedAreas = [];
    const session = loadSession(root, payload.session_id);
    const changed = changedFiles(root, session.base_sha);
    if (changed) touchedAreas = [...areasForFiles(loadMap(root), relevantChanges(changed))];

    const { text, focus } = buildPromptContext({ root, prompt, touchedAreas, maxChars: config.context.max_chars });
    appendLog(root, 'sting.log', { hook: 'inject-context', areas: focus, chars: text.length });
    finish({ stdout: contextOutput('UserPromptSubmit', text) });
  } catch (e) {
    appendLog(root, 'sting.log', { hook: 'inject-context', error: String(e.stack ?? e).slice(0, 1000) });
    finish(); // never block a prompt because context could not be built
  }
}
