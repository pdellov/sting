#!/usr/bin/env node
// Stop hook: the quality gate. Also a small CLI so skills can run stories on demand:
//   node run-gate.mjs --stories tasks-012,login-001 [--update-baselines]
//   node run-gate.mjs --all
// Hook mode (no arguments) reads the Stop payload from stdin.
import { hasOpenApproval } from './lib/approvals.mjs';
import { loadConfig } from './lib/config.mjs';
import { evaluateStop, runStories } from './lib/gate.mjs';
import { finish, readPayload } from './lib/io.mjs';
import { findProjectRoot } from './lib/project.mjs';
import { describeFlaky } from './lib/quarantine.mjs';
import { formatFailures } from './lib/report.mjs';
import { appendLog } from './lib/state.mjs';
import { loadStories, ownsItsTest } from './lib/stories.mjs';

async function hook() {
  const payload = await readPayload();
  const root = findProjectRoot(payload);
  if (!root) return finish(); // Sting is not set up in this project
  const { config } = loadConfig(root);
  let decision;
  try {
    decision = await evaluateStop({ root, config, sessionId: payload.session_id });
  } catch (e) {
    appendLog(root, 'gate-log.jsonl', { result: 'crashed', error: String(e.stack ?? e).slice(0, 2000) });
    // A bug in the gate must never trap the user in a session they cannot close.
    return finish({ stdout: JSON.stringify({ systemMessage: `Sting gate crashed and did not run (${e.message}). Not blocking; details in .sting/cache/gate-log.jsonl.` }) });
  }
  if (decision.action === 'block') {
    // Exit 2 on Stop keeps Claude working and feeds it stderr. The stdout line is deliberate: Claude Code
    // treats an exit 2 with empty stdout and a "No such file" in stderr as a missing script and does
    // not block, and a failing test can legitimately print that phrase.
    return finish({ code: 2, stdout: 'Sting gate: red', stderr: decision.stderr });
  }
  if (decision.action === 'block-json') {
    return finish({ stdout: JSON.stringify({ decision: 'block', reason: decision.reason, ...(decision.systemMessage ? { systemMessage: decision.systemMessage } : {}) }) });
  }
  return finish({ stdout: decision.systemMessage ? JSON.stringify({ systemMessage: decision.systemMessage }) : '' });
}

function parseArgs(argv) {
  const args = { stories: [], all: false, update: false, root: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--all') args.all = true;
    else if (a === '--update-baselines') args.update = true;
    else if (a === '--stories') args.stories = String(argv[++i] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (a === '--root') args.root = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!args.all && !args.stories.length) throw new Error('give --stories <id,id> or --all');
  return args;
}

async function cli(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    return finish({ code: 2, stderr: `sting run-gate: ${e.message}\nusage: run-gate.mjs (--stories id[,id] | --all) [--update-baselines] [--root dir]` });
  }
  const root = args.root ?? findProjectRoot({ cwd: process.cwd() });
  if (!root) return finish({ code: 2, stderr: 'sting run-gate: no .sting/config.yml found; run /sting:init first.' });
  const { config } = loadConfig(root);
  const { stories } = loadStories(root);
  const selected = args.all ? stories.filter((s) => s.status === 'approved') : args.stories.map((id) => stories.find((s) => s.id === id));
  const unknown = args.stories.filter((id, i) => !args.all && !selected[i]);
  if (unknown.length) return finish({ code: 2, stderr: `sting run-gate: no story file for: ${unknown.join(', ')}` });
  if (!selected.length) return finish({ stdout: 'No approved stories to run.' });

  if (args.update) {
    const foreign = selected.filter((s) => !ownsItsTest(s));
    if (foreign.length) {
      return finish({
        code: 2,
        stderr: `sting run-gate: baselines are only written for a story's own test file, tests/sting/<story id>.spec.ts. ${foreign.map((s) => `${s.id} points at ${s.test}`).join('; ')}. Put the test where its story expects it, or ask the user.`,
      });
    }
    const locked = selected.filter((s) => !hasOpenApproval(root, s.id)).map((s) => s.id);
    if (locked.length) {
      return finish({
        code: 2,
        stderr: `sting run-gate: baselines can only be updated for stories with an open approval from the user. Not approved: ${locked.join(', ')}.\nAsk the user to approve them (AskUserQuestion with [sting:approve <id>], or /sting:approve <id>).`,
      });
    }
  }

  const run = await runStories({ root, config, selected, runOptions: { update: args.update } });
  if (run.infraThrown) return finish({ code: 2, stderr: `sting run-gate: ${run.infra}` });
  const bad = run.failures.length > 0 || Boolean(run.infra);
  // Recorded so that closing a work item can check the stories really went green (see queue.mjs `done`).
  const failedIds = [...new Set(run.failures.map((f) => f.storyId))];
  if (failedIds.length) appendLog(root, 'gate-log.jsonl', { via: 'cli', result: 'red', stories: failedIds });
  if (run.passed.length && !run.infra) appendLog(root, 'gate-log.jsonl', { via: 'cli', result: 'green', stories: run.passed });
  const lines = [];
  if (run.infra) lines.push(`Playwright reported errors:\n${run.infra}`);
  if (run.failures.length) lines.push(formatFailures(run.failures));
  if (!bad) {
    const n = run.parsed.tests.length;
    lines.push(`Green: ${n} test${n === 1 ? '' : 's'} in ${selected.length} stor${selected.length === 1 ? 'y' : 'ies'} (${(run.durationMs / 1000).toFixed(1)}s).${args.update ? ' Baselines written to .sting/baselines/.' : ''}`);
    if (run.unguarded.length) lines.push(`Not guarded right now: every test of ${run.unguarded.join(', ')} is in quarantine (.sting/quarantine.md).`);
  }
  lines.push(...describeFlaky(run.flaky));
  return finish({ code: bad ? 1 : 0, stdout: lines.join('\n\n') });
}

const argv = process.argv.slice(2);
if (argv.length) {
  cli(argv).catch((e) => finish({ code: 2, stderr: `sting run-gate: ${e.stack ?? e}` }));
} else {
  // Hook mode must fail open: exit 1 is a non-blocking error, exit 2 would keep Claude from stopping.
  hook().catch((e) => finish({ code: 1, stderr: `sting run-gate crashed: ${e.stack ?? e}` }));
}
