#!/usr/bin/env node
// Quarantined tests, from the command line. Sting puts a test in quarantine itself, when it keeps
// flipping (gate.flaky_after); this is how to look at the list and how a fixed test leaves it.
import { UsageError, parseArgs, rootOrThrow, runCli } from './lib/cli.mjs';
import { loadConfig } from './lib/config.mjs';
import { flakyCounts, forgetFlaky, isQuarantined, loadQuarantine, removeQuarantine } from './lib/quarantine.mjs';
import { stateRoot } from './lib/project.mjs';
import { QueueError } from './lib/queue.mjs';
import { GateInfraError, escapeRegExp, runPlaywright } from './lib/runner.mjs';
import { storyIdFromTestFile, loadStories } from './lib/stories.mjs';

const REPEATS = 5;

const USAGE = `usage:
  quarantine.mjs list [--json]                   tests set aside, and tests that flipped but are not (yet) set aside
  quarantine.mjs release <story-id> "<title>"    put a test back in the gate after it passed ${REPEATS} runs in a row, with no retries
  common: [--root <dir>]`;

runCli('quarantine', USAGE, async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === 'help') return { stdout: USAGE };
  const args = parseArgs(rest, { flags: ['json'], options: ['root'] });
  const root = stateRoot(rootOrThrow(args.options.root));
  const { config } = loadConfig(root);

  if (cmd === 'list') {
    const entries = loadQuarantine(root);
    const counts = flakyCounts(root, { windowDays: config.gate.flaky_window_days });
    if (args.flags.json) return { stdout: JSON.stringify({ quarantined: entries, flipping: counts, flaky_after: config.gate.flaky_after }, null, 2) };
    const L = [`Quarantined: ${entries.length}`, ...entries.map((e) => `  ${e.story} › ${e.title} · since ${e.since} · work item ${e.item}`)];
    L.push(`Flipped, not yet quarantined (${config.gate.flaky_after} oscillations in ${config.gate.flaky_window_days} days quarantines a test): ${counts.length}`, ...counts.map((c) => `  ${c.story} › ${c.title} · ${c.count} of ${config.gate.flaky_after}`));
    return { stdout: L.join('\n') };
  }

  if (cmd === 'release') {
    const [story, ...titleParts] = args._;
    const title = titleParts.join(' ');
    if (!story || !title) throw new UsageError('give the story id and the test title');
    const entries = loadQuarantine(root);
    if (!isQuarantined(entries, story.toLowerCase(), title)) throw new QueueError(`"${title}" of ${story} is not in quarantine. See: quarantine.mjs list`);
    const found = loadStories(root).stories.find((s) => s.id === story.toLowerCase());
    if (!found) throw new QueueError(`no story file for ${story}`);
    let run;
    try {
      run = await runPlaywright({ root, config, testFiles: [found.test], retries: 0, repeatEach: REPEATS, grep: `${escapeRegExp(title)}$` });
    } catch (e) {
      if (e instanceof GateInfraError) return { code: 2, stderr: `sting quarantine: ${e.message}` };
      throw e;
    }
    const mine = run.parsed.tests.filter((t) => storyIdFromTestFile(t.file) === found.id && t.title === title);
    if (mine.length < REPEATS) throw new QueueError(`found only ${mine.length} run(s) of "${title}" in ${found.test}: was the test renamed or removed? Nothing was released.`);
    const bad = mine.filter((t) => t.status !== 'expected');
    if (bad.length) {
      return { code: 1, stdout: `Not released: ${bad.length} of ${mine.length} runs failed, with no retries. The test is still flaky (or broken). It stays in quarantine.\n${bad[0].errors.join('\n').slice(0, 600)}` };
    }
    removeQuarantine(root, found.id, title);
    forgetFlaky(root, found.id, title);
    return { stdout: `Released: "${title}" of ${found.id} passed ${mine.length} runs in a row and is back in the gate. Its work item (${entries.find((e) => e.story === found.id && e.title === title).item}) can be closed once you are satisfied.` };
  }
  throw new UsageError(`unknown command "${cmd}"`);
});
