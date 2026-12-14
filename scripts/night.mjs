#!/usr/bin/env node
// Night mode, from the command line: the steps the scheduled workflow runs between the model's sessions. They are plain
// scripts on purpose: what the night builds, how many pull requests it opens and what is saved afterwards are not
// left to a model. Nothing here merges, approves or publishes.
import { appendFileSync } from 'node:fs';
import { UsageError, parseArgs, rootOrThrow, runCli } from './lib/cli.mjs';
import { loadConfig } from './lib/config.mjs';
import { afterRun, nightSummary, planNight, proposeNight, recordFix, runWithApp, saveLog } from './lib/night.mjs';
import { stateRoot } from './lib/project.mjs';

const USAGE = `usage:
  night.mjs plan [--json] [--github-output <file>]   what tonight does: run triage?, which fixes to build; writes triage=, fixes= to the file
  night.mjs with-app -- <command> [args]            run the command with the app started (app.start, app.seed) when the signals come from it; stops it afterwards
  night.mjs propose-pr                               open the pull request with the proposals triage wrote (merging it approves them)
  night.mjs after <item id>                          a fix run is over: stop what is unfinished and push the work that has no pull request
  night.mjs summary                                  markdown for the job's summary page
  common: [--root <dir>]
exit codes: 0 done, 1 refused, 2 usage`;

runCli('night', USAGE, async () => {
  const [cmd, ...all] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === 'help') return { stdout: USAGE };
  const split = cmd === 'with-app' ? all.indexOf('--') : -1; // what follows `--` is the command to run, not options of this script
  if (cmd === 'with-app' && (split < 0 || split === all.length - 1)) throw new UsageError('with-app needs a command after `--`');
  const rest = split < 0 ? all : all.slice(0, split);
  const args = parseArgs(rest, { flags: ['json'], options: ['github-output', 'root'] });
  const root = stateRoot(rootOrThrow(args.options.root));
  const now = new Date();

  if (cmd === 'plan') {
    const { config } = loadConfig(root);
    const plan = planNight({ root, config });
    saveLog(root, { at: now.toISOString(), plan }, { reset: true });
    if (args.options['github-output']) {
      appendFileSync(args.options['github-output'], `enabled=${plan.enabled}\ntriage=${plan.triage}\nfixes=${plan.fixes.map((f) => f.id).join(' ')}\n`);
    }
    if (args.flags.json) return { stdout: JSON.stringify(plan, null, 2) };
    const L = [plan.enabled ? `Night mode is on (at most ${plan.max_prs} fix pull request${plan.max_prs === 1 ? '' : 's'} a night).` : plan.triage_note];
    if (plan.enabled) {
      L.push(plan.triage ? 'Triage: yes.' : `Triage: no, ${plan.triage_note}.`);
      L.push(plan.fixes.length ? `Fixes to build: ${plan.fixes.map((f) => f.id).join(', ')}` : 'Fixes to build: none.');
      for (const s of plan.skipped) L.push(`  left alone: ${s.id}, ${s.why}`);
    }
    return { stdout: L.join('\n') };
  }

  if (cmd === 'with-app') {
    const { config } = loadConfig(root);
    return { code: await runWithApp({ root, config, command: all.slice(split + 1) }) };
  }

  if (cmd === 'propose-pr') {
    const r = proposeNight({ root, now });
    saveLog(root, { proposals: r });
    if (r.outcome === 'none') return { stdout: 'Triage proposed nothing new: no pull request.' };
    if (r.outcome === 'opened') return { stdout: `Opened ${r.url} with ${r.ids.length} proposal${r.ids.length === 1 ? '' : 's'}: ${r.ids.join(', ')}. Merging it approves them.` };
    return { code: 1, stdout: `The proposals are on branch ${r.branch}, but no pull request was opened: ${r.why}` };
  }

  if (cmd === 'after') {
    if (!args._.length) throw new UsageError('missing item id');
    const r = afterRun({ root, id: args._[0], now });
    recordFix(root, r);
    return { stdout: `${r.id}: ${r.outcome}${r.pr ? ` (${r.pr})` : ''}${r.reason ? ` (${r.reason})` : ''}${r.pushed ? `; its work was pushed to ${r.pushed}` : ''}` };
  }

  if (cmd === 'summary') return { stdout: nightSummary(root) };
  throw new UsageError(`unknown command "${cmd}"`);
});
