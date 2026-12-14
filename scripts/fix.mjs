#!/usr/bin/env node
// Autonomous fixes, from the command line. The sting:fix-worker agent runs this with Bash; so does
// /sting:next for an item the user marked autonomous. Run it from the main checkout (it finds the
// project from there, and from inside a worktree too). It never merges anything.
import { UsageError, parseArgs, rootOrThrow, runCli } from './lib/cli.mjs';
import { abandonFix, claimFix, describeGate, describeKept, finishFix, fixOverview, gateFix, offLimitsChanges, reclassifyFix, reviewBrief, scopeOf, syncFixes, touchWorker } from './lib/fix.mjs';
import { syncProposals } from './lib/night.mjs';
import { stateRoot } from './lib/project.mjs';
import { readItem } from './lib/queue.mjs';

const USAGE = `usage:
  fix.mjs list [--json]                          autonomous fixes: queued, running, waiting for review
  fix.mjs claim <id> [--resume]                  take an approved autonomous fix: creates its worktree and branch
  fix.mjs scope <id>                             how big the change is against the limits (exit 3 when it is not small any more)
  fix.mjs gate <id>                              the gate, run in the worktree (the app starts there on its own port)
  fix.mjs reclassify <id> --reason "..."         hand the item back as a feature
  fix.mjs finish <id> [--summary "..."] [--review-notes "..."]   check, commit, open the pull request
  fix.mjs abandon <id> [--reason "..."]          stop: the unfinished work is saved on the branch, the worktree goes, the item is approved and manual again
  fix.mjs review-brief <id>                      the diff, the story and the pitfalls, for a reviewer
  fix.mjs show <id>                              status, branch and pull request of an item
  fix.mjs off-limits <id>                        paths changed in the worktree that a fix may not touch
  fix.mjs sync [--offline]                       pull requests that were merged or closed; fixes a night run built; proposals approved by a merge
  common: [--root <dir>]
exit codes: 0 done, 1 refused or red, 2 usage or the gate could not run, 3 the fix is not small any more (it was reclassified or must be)`;

const need = (args, what = 'item id') => {
  if (!args._.length) throw new UsageError(`missing ${what}`);
  return args._[0];
};

function describeClaim(c, root) {
  const { item } = c;
  const L = [];
  L.push(`${c.resumed ? 'Resumed' : 'Claimed'} ${item.id}: ${item.title}`);
  L.push(`Worktree: ${c.tree}`);
  L.push(`Branch: ${c.branch}${item.base_branch ? ` (from ${item.base_branch} @ ${String(item.base_sha).slice(0, 10)})` : ` (from ${String(item.base_sha).slice(0, 10)})`}`);
  if (c.setAside) L.push(`An earlier run of this fix left work on its branch; it was kept as ${c.setAside} for the person, and this run starts clean from the commit above.`);
  L.push('Work only in that folder: give Edit and Write absolute paths under it, and start shell commands with `cd "<worktree>" &&`. The main checkout is not yours.');
  for (const s of c.stories) {
    L.push('', `Story ${s.id} (${s.status}) · test: ${s.test}`);
    for (const crit of s.criteria) L.push(`  - ${crit}`);
  }
  L.push('', `A small fix is at most ${c.limits.files} files and ${c.limits.lines} lines, with no change to dependencies (tests, stories and baselines do not count).`);
  if (c.linked?.length) L.push(`Linked from the main checkout: ${c.linked.join(', ')}. Do not run an install command: it would change the main checkout's copy.`);
  L.push('', 'Next:', `  1. node "<plugin>/scripts/fix.mjs" gate ${item.id}     (expected: the story's test is red, for the reason the item describes)`, '  2. fix the application code in the worktree', `  3. node "<plugin>/scripts/fix.mjs" scope ${item.id}    after each batch of edits (exit 3: stop and reclassify)`, `  4. node "<plugin>/scripts/fix.mjs" finish ${item.id} --summary "..."`);
  return L.join('\n');
}

runCli('fix', USAGE, async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === 'help') return { stdout: USAGE };
  const args = parseArgs(rest, { flags: ['json', 'resume', 'offline'], options: ['reason', 'summary', 'review-notes', 'root'] });
  const root = stateRoot(rootOrThrow(args.options.root));
  const now = new Date();

  if (cmd === 'list') {
    const o = fixOverview(root);
    if (args.flags.json) {
      const slim = (xs) => xs.map(({ body, ...i }) => i);
      return { stdout: JSON.stringify({ queued: slim(o.queued), running: slim(o.running), in_pr: slim(o.inPr) }, null, 2) };
    }
    const row = (i) => `  ${i.id} · score ${i.score} · ${i.area || '-'} · ${i.title.slice(0, 80)}${i.pr ? ` · ${i.pr}` : ''}`;
    const L = [];
    L.push(`Queued (approved, autonomous): ${o.queued.length}`, ...o.queued.map(row));
    L.push(`Running: ${o.running.length}`, ...o.running.map(row));
    L.push(`Waiting for review: ${o.inPr.length}`, ...o.inPr.map(row));
    return { stdout: L.join('\n') };
  }

  if (cmd === 'sync') {
    const changes = [...syncFixes({ root, offline: args.flags.offline, now }), ...(args.flags.offline ? [] : syncProposals({ root, now }))];
    return { stdout: changes.length ? changes.map((c) => `${c.id} → ${c.to}${c.note ? ` (${c.note})` : ''}`).join('\n') : 'Nothing changed: no pull request was merged or closed.' };
  }

  const id = need(args);
  if (['claim', 'scope', 'gate', 'reclassify', 'finish', 'review-brief'].includes(cmd)) touchWorker(root, id, now);

  if (cmd === 'claim') {
    const c = claimFix({ root, id, resume: args.flags.resume, now });
    if (c.outcome === 'reclassified') {
      return { code: 3, stdout: `${c.item.id} was not started: ${c.reason}.\nIt is now a feature (proposed), and needs the user's decision before anyone works on it.` };
    }
    return { stdout: describeClaim(c, root) };
  }

  if (cmd === 'scope') {
    const s = scopeOf({ root, id });
    const line = `${s.files} file${s.files === 1 ? '' : 's'} and ${s.lines} line${s.lines === 1 ? '' : 's'} changed (limits: ${s.limits.files} files, ${s.limits.lines} lines).`;
    if (s.within) return { stdout: `Still a small fix: ${line}` };
    return { code: 3, stdout: `NOT a small fix any more: ${s.reasons.join('; ')}.\nStop building. Run: fix.mjs reclassify ${id} --reason "<why it grew>". It becomes a feature for the user to decide on; what you did is saved on the branch.` };
  }

  if (cmd === 'gate') {
    const g = await gateFix({ root, id, now });
    if (g.infra && g.infraThrown) return { code: 2, stderr: `sting fix: ${g.infra}` };
    return { code: g.ok ? 0 : 1, stdout: describeGate(g) };
  }

  if (cmd === 'reclassify') {
    if (!args.options.reason) throw new UsageError('say why with --reason "..."');
    const { item, note, kept, branch } = reclassifyFix({ root, id, reason: args.options.reason, now });
    return { code: 3, stdout: `${item.id} is now a feature, proposed${note}. ${describeKept(kept, branch)} Nothing else to do for this item.`.replace(/\s+Nothing else/, ' Nothing else') };
  }

  if (cmd === 'finish') {
    const r = await finishFix({ root, id, summary: args.options.summary ?? '', reviewNotes: args.options['review-notes'] ?? '', now });
    if (r.outcome === 'in-pr') {
      const where = r.pr ? `Pull request: ${r.pr}` : `Branch ${r.branch} is ready, but no pull request was opened: ${r.why}.`;
      return { stdout: [`${r.item.id} is ready for review (${r.scope.files} files, ${r.scope.lines} lines; ${r.gate.ranCount} tests green).`, where, r.promoted.length ? `Merging approves story ${r.promoted.join(', ')}.` : '', 'Sting does not merge.'].filter(Boolean).join('\n') };
    }
    if (r.outcome === 'reclassified') return { code: 3, stdout: `${id} is not a small fix: ${r.reason}.\nIt was handed back as a feature (proposed) for the user to decide on; the work done so far is saved on its branch.` };
    if (r.outcome === 'red') return { code: 1, stdout: `Not finished: the gate is red in the worktree.\n\n${r.text}` };
    return { code: 1, stderr: `sting fix: not finished: ${r.why}` };
  }

  if (cmd === 'abandon') {
    const { item, note, kept, branch } = abandonFix({ root, id, reason: args.options.reason ?? '', now });
    return { stdout: `${item.id} is approved and manual again${note}. ${describeKept(kept, branch)}` };
  }

  if (cmd === 'review-brief') return { stdout: reviewBrief({ root, id }) };

  if (cmd === 'off-limits') return { stdout: offLimitsChanges({ root, id }).join('\n') || 'None.' };

  if (cmd === 'show') {
    const i = readItem(root, id);
    return { stdout: `${i.id} · ${i.status} · autonomy ${i.autonomy} · branch ${i.branch ?? '-'} · pr ${i.pr ?? '-'}` };
  }
  throw new UsageError(`unknown command "${cmd}"`);
});

