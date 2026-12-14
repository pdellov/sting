import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { consumeApprovals } from './approvals.mjs';
import { loadMap } from './areas.mjs';
import { changedFiles, fingerprint } from './git.mjs';
import { describeFlaky, grepInvertFor, loadQuarantine, recordFlaky } from './quarantine.mjs';
import { evaluate, formatFailures } from './report.mjs';
import { GateInfraError, runPlaywright } from './runner.mjs';
import { relevantChanges, selectStories } from './select.mjs';
import { appendLog, loadSession, saveSession } from './state.mjs';
import { loadStories } from './stories.mjs';
import { settleApprovals } from './queue.mjs';
import { createGateWorkItem } from './workitem.mjs';

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

const GUIDANCE = [
  'Fix the application code, then finish again. Do not edit tests/sting/**, .sting/baselines/** or a story\'s status to make this pass: a guard blocks it,',
  'and if a story genuinely has to change, ask the user to approve the change (see the write-stories skill).',
].join('\n');

function contextRequest({ ranCount, durationMs, unmapped }) {
  const lines = [
    `Sting gate: green${ranCount ? ` (${ranCount} test${ranCount === 1 ? '' : 's'}, ${seconds(durationMs)})` : ''}.`,
    'Before you finish, update the context layer in .sting/context/ with what this session did. Keep it short, and skip files where nothing applies:',
    '- map.md: add or adjust the area and its files for features you added or moved.',
    '- decisions.md: product decisions made in this session and anything that must not be touched.',
    '- pitfalls.md: any bug you hit or fixed, under its area, so it is not repeated.',
    '- conventions.md: only if you established a new UI, naming, API or test pattern.',
  ];
  if (unmapped.length) {
    const shown = unmapped.slice(0, 8).join(', ');
    lines.push(`These changed files are not claimed by any area in map.md: ${shown}${unmapped.length > 8 ? `, +${unmapped.length - 8} more` : ''}.`);
  }
  lines.push('When that is done, end your turn. This is asked once per session.');
  return lines.join('\n');
}

/**
 * Run the given stories and judge them. The one place that does it, for the Stop gate, for the command
 * line and for fixes built in worktrees:
 *  - a story whose test file is missing is a failure, and anything that stops the gate from running is
 *    reported as `infra`, never thrown;
 *  - quarantined tests are left out of the run, and a story whose every test is quarantined is neither
 *    green nor red (it is in `unguarded`);
 *  - tests that went red and then green on the retry are counted as oscillations, and may be quarantined
 *    (`flaky` in the result says what happened, for the message the person reads); a run against somebody
 *    else's server (`trackFlaky: false`) is not counted, because a slow network is not the test's fault.
 * `runner` is injectable so tests can run the whole state machine without a browser; `runOptions` reaches it.
 */
export async function runStories({ root, config, selected, runner = runPlaywright, runOptions = {}, trackFlaky = true, now = new Date() }) {
  const started = Date.now();
  const empty = { failures: [], passed: [], unguarded: [], ranCount: 0, infra: null, durationMs: 0, parsed: { tests: [], errors: [] }, flaky: { flaky: [], quarantined: [] } };
  if (!selected.length) return empty;
  const missingTests = selected.filter((s) => !existsSync(join(root, s.test)));
  const runnable = selected.filter((s) => !missingTests.includes(s));
  const quarantine = loadQuarantine(root);
  try {
    let parsed = { tests: [], errors: [] };
    if (runnable.length) {
      const run = await runner({ root, config, testFiles: runnable.map((s) => s.test), grepInvert: grepInvertFor(quarantine), ...runOptions });
      parsed = run.parsed;
    }
    const ev = evaluate({ root, selected, parsed, missingTests, quarantined: quarantine });
    const ranCount = parsed.tests.filter((t) => t.status !== 'skipped').length;
    let flaky = { flaky: [], quarantined: [] };
    try {
      if (trackFlaky) flaky = recordFlaky({ root, config, parsed, now });
    } catch (e) {
      appendLog(root, 'gate-log.jsonl', { result: 'note', flaky_error: String(e.message ?? e).slice(0, 200) });
    }
    const result = { ...empty, ...ev, ranCount, parsed, flaky, infra: ev.infraErrors.length ? ev.infraErrors.join('\n') : null, durationMs: Date.now() - started };
    if (ev.browserMissing) result.infra = `${result.infra ? `${result.infra}\n` : ''}A Playwright browser is not installed. Run: npx playwright install chromium`;
    return result;
  } catch (e) {
    if (!(e instanceof GateInfraError)) throw e;
    return { ...empty, infra: e.message, infraThrown: true, durationMs: Date.now() - started };
  }
}

/**
 * The Stop gate. Returns what the hook should do:
 *   { action: 'allow', systemMessage? }  let Claude finish
 *   { action: 'block', stderr }          red: exit 2 so Claude keeps working
 *   { action: 'block-json', reason }     green, but ask once for the context update
 *
 * `runner` is injectable so tests can run the whole state machine without a browser.
 */
export async function evaluateStop({ root, config, sessionId, runner = runPlaywright }) {
  const session = loadSession(root, sessionId);
  const gate = session.gate;
  const log = (entry) => appendLog(root, 'gate-log.jsonl', { session: sessionId, ...entry });

  // A work item's approval is a one-time permission: once the item has moved on, it is spent.
  try {
    settleApprovals(root);
  } catch (e) {
    log({ result: 'note', settle_error: String(e.message ?? e).slice(0, 200) });
  }

  const changed = changedFiles(root, session.base_sha);
  if (changed === null) {
    if (gate.warned_no_git) return { action: 'allow' };
    gate.warned_no_git = true;
    saveSession(root, session);
    log({ result: 'skipped', why: 'not a git repository' });
    return { action: 'allow', systemMessage: 'Sting gate skipped: this folder is not a git repository, so Sting cannot tell what the session touched.' };
  }

  const relevant = relevantChanges(changed);
  if (!relevant.length) {
    log({ result: 'skipped', why: 'no relevant changes' });
    return { action: 'allow' };
  }
  const fp = fingerprint(root, relevant);
  if (fp === gate.last_green_fp) {
    log({ result: 'skipped', why: 'unchanged since last green' });
    return { action: 'allow' };
  }
  if (fp === gate.released_fp) {
    log({ result: 'skipped', why: 'unchanged since the gate released with red' });
    return { action: 'allow' };
  }

  const { stories } = loadStories(root);
  const map = loadMap(root);
  const sel = selectStories({ stories, map, relevant, config });
  const unclaimed = `${sel.unmapped.length} changed file${sel.unmapped.length === 1 ? ' is' : 's are'} not claimed by any area in .sting/context/map.md (${sel.unmapped.slice(0, 3).join(', ')}${sel.unmapped.length > 3 ? ', …' : ''})`;
  const scopeNote = sel.fellBackToAll
    ? `Ran every approved story because ${unclaimed}.`
    : sel.onlyCritical
      ? `Changes outside every area run only the critical stories: ${unclaimed}. Claim them in map.md, or set gate.unmapped: all to run every approved story for them.`
      : '';

  // Run the selected stories. Anything that stops the gate from running at all is reported as red too.
  const result = await runStories({ root, config, selected: sel.selected, runner });

  // A story that passed is done, whatever its neighbours are doing: lock it again so a later "make the
  // test pass" edit needs a fresh approval. Stories that are still red keep theirs open so the agent can finish.
  consumeApprovals(root, result.passed);

  const red = result.failures.length > 0 || Boolean(result.infra);

  if (!red) {
    gate.attempts = 0;
    gate.last_green_fp = fp;
    gate.released_fp = null;
    const askContext = !gate.context_asked;
    if (askContext) gate.context_asked = true;
    saveSession(root, session);
    log({ result: 'green', stories: sel.selected.map((s) => s.id), tests: result.ranCount, duration_ms: result.durationMs });
    const headline = sel.selected.length
      ? `Sting gate: green · ${result.ranCount} test${result.ranCount === 1 ? '' : 's'} · ${sel.selected.length} stor${sel.selected.length === 1 ? 'y' : 'ies'} · ${seconds(result.durationMs)}`
      : 'Sting gate: nothing to run for this change (no approved story covers the touched areas).';
    const flakyNote = describeFlaky(result.flaky);
    const note = [headline, ...(scopeNote ? [scopeNote] : []), ...flakyNote].join('\n');
    if (askContext) {
      return {
        action: 'block-json',
        reason: contextRequest({ ranCount: result.ranCount, durationMs: result.durationMs, unmapped: sel.unmapped }),
        systemMessage: note,
      };
    }
    return { action: 'allow', systemMessage: note };
  }

  gate.attempts += 1;
  const attempt = gate.attempts;
  const failedStories = [...new Set(result.failures.map((f) => f.storyId))];
  const detail = [
    result.infra ? `The gate could not run properly:\n${result.infra}` : '',
    formatFailures(result.failures),
  ].filter(Boolean).join('\n\n');

  if (attempt < config.gate.max_attempts) {
    saveSession(root, session);
    log({ result: 'red', attempt, stories: failedStories, infra: Boolean(result.infra), duration_ms: result.durationMs });
    const stderr = [
      `Sting gate: RED, attempt ${attempt} of ${config.gate.max_attempts}. You cannot finish while it is red.`,
      ...(scopeNote ? [scopeNote] : []),
      '',
      detail,
      '',
      GUIDANCE,
    ].join('\n');
    return { action: 'block', stderr };
  }

  // Last attempt used: let Claude close, but make the red impossible to miss and queue a work item.
  const failuresForItem = result.failures.length
    ? result.failures
    : [{ storyId: 'gate', kind: 'story', title: 'the gate could not run', message: result.infra ?? '' }];
  const item = createGateWorkItem({ root, sessionId, attempts: attempt, failures: failuresForItem, config });
  gate.attempts = 0;
  gate.released_fp = fp;
  saveSession(root, session);
  log({ result: 'released', attempt, stories: failedStories, work_item: item.id, duration_ms: result.durationMs });
  const lines = result.failures.slice(0, 10).map((f) => `  - ${f.storyId}: ${f.title} [${f.kind}]`);
  if (result.failures.length > 10) lines.push(`  - …and ${result.failures.length - 10} more`);
  const systemMessage = [
    `Sting gate is still RED after ${attempt} attempts. Claude was allowed to close, so these ship broken unless you act:`,
    ...(lines.length ? lines : [`  - ${(result.infra ?? '').split('\n')[0]}`]),
    `${item.reused ? 'Existing work item updated' : 'Work item created'}: ${item.file} (status: proposed, awaiting your review).`,
  ].join('\n');
  return { action: 'allow', systemMessage };
}
