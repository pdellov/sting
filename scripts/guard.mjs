#!/usr/bin/env node
// PreToolUse hook on Edit/Write/MultiEdit/NotebookEdit and Bash: protects tests, baselines, story statuses and settings.
// A shell command is read for the files it would write and the snapshots it would update (see lib/guard-shell.mjs).
// Allowing prints nothing, so Claude Code's normal permission flow still applies. It never answers
// "allow" itself, which would skip the user's own permission prompts.
import { finish, readPayload } from './lib/io.mjs';
import { decide } from './lib/guard-rules.mjs';
import { decideShell } from './lib/guard-shell.mjs';
import { findProjectRoot } from './lib/project.mjs';
import { appendLog } from './lib/state.mjs';

const denyOutput = (reason) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

const payload = await readPayload();
const root = findProjectRoot(payload);
if (!root) {
  finish();
} else {
  try {
    const verdict = payload.tool_name === 'Bash'
      ? decideShell({ root, baseDir: payload.cwd ?? root, command: payload.tool_input?.command })
      : decide({ root, baseDir: payload.cwd ?? root, toolName: payload.tool_name, toolInput: payload.tool_input });
    if (verdict.deny) {
      appendLog(root, 'sting.log', { hook: 'guard', tool: payload.tool_name, file: payload.tool_input?.file_path ?? null, denied: true });
      finish({ stdout: denyOutput(verdict.deny) });
    } else {
      finish();
    }
  } catch (e) {
    // The guard is a safety net, so when it breaks, fail closed for the file-editing tools on the paths it exists to protect.
    // A shell command it cannot read goes through: it has no file_path, and a net against lazy mistakes must not stop all shell work.
    appendLog(root, 'sting.log', { hook: 'guard', error: String(e.stack ?? e).slice(0, 1000) });
    const file = String(payload.tool_input?.file_path ?? '').replace(/\\/g, '/');
    if (/(^|\/)(tests\/sting\/|\.sting\/(baselines|cache|releases)\/|\.sting\/quarantine\.md$)/i.test(file)) {
      finish({ stdout: denyOutput(`Sting guard hit an internal error and blocked this edit to a protected path (${file}). Details are in .sting/cache/sting.log.`) });
    } else {
      finish();
    }
  }
}
