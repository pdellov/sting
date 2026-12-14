#!/usr/bin/env node
// The work queue, from the command line. Skills run this with Bash; it is the one sanctioned way to
// change a work item's status, because it enforces the rules (an approval from the user is needed to
// approve; "done" needs green stories).
import { loadConfig } from './lib/config.mjs';
import { UsageError, parseArgs, readStdinText, rootOrThrow, runCli } from './lib/cli.mjs';
import { stateRoot } from './lib/project.mjs';
import {
  STATUSES, QueueError, approveItem, createProposal, discardItem, doneItem, loadQueue, mergeItem, nextItem, postponeItem,
  queuedAutoFixes, rankItems, readItem, reopenItem, replyItem, setAutonomy, startItem, storiesToWrite, validateProposalSpec,
} from './lib/queue.mjs';

const USAGE = `usage:
  queue.mjs list [--status proposed,approved,...] [--json]
  queue.mjs show <id>
  queue.mjs next
  queue.mjs propose [--allow-duplicate] [--spec '<json>']
                                            the proposal as JSON, on stdin or, on one line, after --spec (a night run cannot use a heredoc: permissions do not match one):
                                            {"title","summary","type","area","groups":[...],"signals":[...],"criteria":[...],"estimate":{"files","lines"}}
  queue.mjs approve <id>                    needs the user's approval (AskUserQuestion with [sting:approve <id>] or /sting:approve <id>)
  queue.mjs start <id> | done <id> | reopen <id> [--reason "..."] | reply <id>
  queue.mjs autonomy <id> auto|manual       auto = a worker may build this fix on its own; needs the user's approval of auto-<id>
  queue.mjs postpone <id> [--until YYYY-MM-DD]
  queue.mjs discard <id> [--reason "..."]
  queue.mjs merge <id> --into <id>
  common: [--root <dir>]`;

const line = (i) => `${i.id} · ${i.type} · ${i.status}${i.postponed_until ? ` until ${i.postponed_until}` : ''} · score ${i.score} · ${i.users} user${i.users === 1 ? '' : 's'} · ${i.area || '-'} · ${i.title.slice(0, 90)}`;

// An approved item whose story is not written yet (approving a proposal by merging its pull request leaves it so).
const toWrite = (root, i) => (storiesToWrite(root, i).length ? ` · story to write: ${storiesToWrite(root, i).join(', ')}` : '');

function need(args, n, what) {
  if (args._.length < n) throw new UsageError(`missing ${what}`);
  return args._[n - 1];
}

runCli('queue', USAGE, async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === 'help') return { stdout: USAGE };
  const args = parseArgs(rest, { flags: ['json', 'allow-duplicate'], options: ['status', 'until', 'reason', 'into', 'spec', 'root'] });
  const root = stateRoot(rootOrThrow(args.options.root));
  const now = new Date();

  if (cmd === 'list') {
    const wanted = args.options.status ? args.options.status.split(',').map((s) => s.trim()) : null;
    const bad = (wanted ?? []).filter((s) => !STATUSES.includes(s));
    if (bad.length) throw new UsageError(`unknown status: ${bad.join(', ')} (known: ${STATUSES.join(', ')})`);
    const { items, problems } = loadQueue(root);
    const shown = rankItems(items.filter((i) => !wanted || wanted.includes(i.status)));
    if (args.flags.json) return { stdout: JSON.stringify({ items: shown.map(({ body, ...rest }) => rest), problems }, null, 2) };
    const out = shown.length ? shown.map((i) => line(i) + toWrite(root, i)) : ['The queue is empty.'];
    for (const p of problems) out.push(`PROBLEM ${p}`);
    return { stdout: out.join('\n') };
  }

  if (cmd === 'show') {
    const item = readItem(root, need(args, 1, 'item id'));
    return { stdout: `${line(item)}${toWrite(root, item)}\nfile: ${item.file}\nstories: ${item.stories.join(', ') || '-'}\nsignals: ${item.signals.length}\n\n${item.body.trim()}` };
  }

  if (cmd === 'next') {
    const { items } = loadQueue(root);
    const item = nextItem(items);
    if (item) return { stdout: `${line(item)}${toWrite(root, item)}\nfile: ${item.file}\nstories: ${item.stories.join(', ') || '-'}` };
    const auto = queuedAutoFixes(items);
    return { stdout: auto.length ? `No approved item is left for this session. ${auto.length} approved fix${auto.length === 1 ? ' is' : 'es are'} marked autonomous and left to workers: ${auto.map((i) => i.id).join(', ')}.` : 'No approved work item is waiting.' };
  }

  if (cmd === 'propose') {
    const raw = (args.options.spec ?? (await readStdinText())).trim();
    if (!raw) throw new UsageError('give the proposal as JSON on stdin, or on one line after --spec');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new UsageError(`the proposal is not valid JSON (${e.message})`);
    }
    const { spec, errors } = validateProposalSpec(parsed);
    if (errors.length) throw new QueueError(`the proposal is not valid:\n- ${errors.join('\n- ')}`);
    const { config } = loadConfig(root);
    const p = createProposal({ root, config, spec, allowDuplicate: args.flags['allow-duplicate'] || parsed.allow_duplicate === true, night: process.env.STING_NIGHT === '1', now });
    return {
      stdout: [
        `Created ${p.id} (${p.type}, score ${p.score}, ${p.users} user${p.users === 1 ? '' : 's'}, ${p.count} report${p.count === 1 ? '' : 's'}) → ${p.file}`,
        ...(p.brought_back.length ? [`Brought back: ${p.brought_back.join(', ')} ${p.brought_back.length === 1 ? 'was' : 'were'} postponed and is up for a decision again; this proposal replaces ${p.brought_back.length === 1 ? 'it' : 'them'}.`] : []),
        p.stories.length ? `Reserved story id: ${p.stories.join(', ')} (create the story file only after the user approves).` : 'A reply: no story is needed.',
        'To ask for approval, use AskUserQuestion with this marker in the question text (options: Approve / Postpone / Discard):',
        `  ${p.marker}`,
      ].join('\n'),
    };
  }

  const id = need(args, 1, 'item id');
  if (cmd === 'approve') {
    const i = approveItem(root, id, { now });
    return { stdout: `${i.id} is approved. ${i.stories.length ? `Next: write the story ${i.stories.join(', ')} (see the story-to-test skill), then fix.` : 'Next: draft the reply.'}` };
  }
  if (cmd === 'start') return { stdout: `${startItem(root, id, { now }).id} is in progress.` };
  if (cmd === 'done') return { stdout: `${doneItem(root, id, { now }).id} is done.` };
  if (cmd === 'reopen') return { stdout: `${reopenItem(root, id, { now, note: args.options.reason ?? '' }).id} is reopened: it needs a fresh approval before work starts again.` };
  if (cmd === 'autonomy') {
    const mode = args._[1];
    if (!['auto', 'manual'].includes(mode)) throw new UsageError('autonomy needs auto or manual');
    const i = setAutonomy(root, id, mode, { now });
    return { stdout: mode === 'auto' ? `${i.id} is autonomous: at the start of a session a worker builds it in a worktree of its own and opens a pull request. It never merges.` : `${i.id} is manual again.` };
  }
  if (cmd === 'reply') return { stdout: `${replyItem(root, id, { now }).id} is marked as replied.` };
  if (cmd === 'postpone') {
    const i = postponeItem(root, id, args.options.until ?? null, { now });
    return { stdout: `${i.id} is postponed until ${i.postponed_until}.` };
  }
  if (cmd === 'discard') return { stdout: `${discardItem(root, id, args.options.reason ?? '', { now }).id} is discarded.` };
  if (cmd === 'merge') {
    if (!args.options.into) throw new UsageError('merge needs --into <id>');
    const target = mergeItem(root, id, args.options.into, { now });
    return { stdout: `${id} is merged into ${target.id} (now ${target.signals.length} signals, ${target.users} users, score ${target.score}).` };
  }
  throw new UsageError(`unknown command "${cmd}"`);
});
