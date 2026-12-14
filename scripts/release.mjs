#!/usr/bin/env node
// Releases, from the command line: test a release, record that it went out, check later whether each fix
// worked, and publish what changed once the user has approved the text. Run by /sting:release-test and
// /sting:release-check. Nothing here merges, deploys or publishes without the user's approval.
import { UsageError, parseArgs, readStdinText, rootOrThrow, runCli } from './lib/cli.mjs';
import { loadConfig } from './lib/config.mjs';
import { stateRoot } from './lib/project.mjs';
import { draftPublication, publishItem } from './lib/publish.mjs';
import { QueueError } from './lib/queue.mjs';
import { checkReleased, describeCheck, markReleased, runReleaseTest, verifyByHand } from './lib/release.mjs';
import { assertVersion, latestRelease, listReleases, readRelease } from './lib/releases.mjs';

const USAGE = `usage:
  release.mjs test <version> [--prod-url <url>] [--json]   run every approved story and write .sting/releases/<version>.md
                                                            (--prod-url: only stories marked prod_safe, against that URL)
  release.mjs mark-released <version> [--at <iso>] [--items id,id] [--no-baseline]
                                                            the release went out: done items become released, "before" measure taken
  release.mjs check [<version>|<item id>] [--apply] [--json]
                                                            did each released fix work? --apply moves the items (verified / reopened)
  release.mjs verify <item id> --reason "..."               verify by hand an item nothing else can judge (the user's call)
  release.mjs draft <item id>                               JSON on stdin: {"text": "...", "notification": "..."}; prints the approval to ask for
  release.mjs publish <item id>                             send the approved text to the app and mark the feedback resolved
  release.mjs show [<version>]                              the release file (the latest one without a version)
  release.mjs list                                          every release
  common: [--root <dir>]`;

const need = (args, what) => {
  if (!args._.length) throw new UsageError(`missing ${what}`);
  return args._[0];
};

runCli('release', USAGE, async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === 'help') return { stdout: USAGE };
  const args = parseArgs(rest, { flags: ['json', 'apply', 'no-baseline'], options: ['prod-url', 'at', 'items', 'reason', 'root'] });
  const root = stateRoot(rootOrThrow(args.options.root));
  const { config } = loadConfig(root);
  const now = new Date();

  if (cmd === 'test') {
    const version = assertVersion(need(args, 'release name (for example 1.4.0)'));
    const r = await runReleaseTest({ root, config, version, prodUrl: args.options['prod-url'] ?? null, now });
    if (args.flags.json) return { code: r.result === 'pass' ? 0 : 1, stdout: JSON.stringify({ result: r.result, file: r.file, failures: r.failures, unguarded: r.unguarded }, null, 2) };
    const L = [r.summary, `Report: ${r.file}`];
    if (r.unguarded.length) L.push(`Not guarded: every test of ${r.unguarded.join(', ')} is in quarantine.`);
    for (const f of r.failures.slice(0, 8)) L.push(`  ✗ [${f.kind}] ${f.storyId} › ${f.title}`);
    if (r.failures.length > 8) L.push(`  …and ${r.failures.length - 8} more: see the report`);
    return { code: r.result === 'pass' ? 0 : 1, stdout: L.join('\n') };
  }

  if (cmd === 'mark-released') {
    const version = assertVersion(need(args, 'release name (for example 1.4.0)'));
    const only = args.options.items ? args.options.items.split(',').map((s) => s.trim()).filter(Boolean) : null;
    const r = await markReleased({ root, config, version, at: args.options.at ?? null, only, baseline: !args.flags['no-baseline'], now });
    const L = [`Release ${r.version} recorded at ${r.at.slice(0, 16).replace('T', ' ')} UTC: ${r.released.length} work item${r.released.length === 1 ? '' : 's'} released.`];
    for (const i of r.released) {
      const how = i.measured ? `measured before: ${i.signal.baseline_count} in ${i.signal.baseline_sessions} sessions` : 'no field measure: it will be verified by the release test';
      L.push(`  ${i.id} · ${i.title.slice(0, 70)} · ${how}`);
    }
    if (r.skipped.length) L.push(`Not part of this release, because they were done after ${r.at.slice(0, 16).replace('T', ' ')} UTC: ${r.skipped.join(', ')}. They stay done, for the next release.`);
    L.push(`File: .sting/releases/${r.version}.md. Later: /sting:release-check ${r.version}`);
    return { stdout: L.join('\n') };
  }

  if (cmd === 'check') {
    const r = await checkReleased({ root, config, selector: args._[0] ?? null, apply: Boolean(args.flags.apply), now });
    if (args.flags.json) {
      return { stdout: JSON.stringify({ applied: r.applied, results: r.results.map(({ item, occ, ...rest }) => ({ id: item.id, title: item.title, release: item.release, ...rest, ...(occ ? { count: occ.count, sessions: occ.sessions } : {}) })) }, null, 2) };
    }
    return { stdout: describeCheck(r) };
  }

  if (cmd === 'verify') {
    const id = need(args, 'work item id');
    const item = verifyByHand(root, id, args.options.reason, { now });
    return { stdout: `${item.id} verified by hand. Its publication still needs the user's approval of the text.` };
  }

  if (cmd === 'draft') {
    const id = need(args, 'work item id');
    let body;
    try {
      body = JSON.parse((await readStdinText()) || 'null');
    } catch {
      throw new UsageError('the text must be JSON on stdin: {"text": "...", "notification": "..."}');
    }
    if (!body || typeof body.text !== 'string') throw new UsageError('the JSON needs a "text"');
    const d = draftPublication({ root, id, text: body.text, notification: typeof body.notification === 'string' ? body.notification : '', now });
    const L = [`Draft for ${d.draft.id}. Nothing has been published.`, '', 'Changelog entry:', `  ${d.draft.text}`];
    if (d.draft.notification) L.push('', 'Notification for the people who reported it:', `  ${d.draft.notification}`);
    L.push('', d.draft.feedback_ids.length ? `Feedback marked resolved when published: ${d.draft.feedback_ids.join(', ')}` : 'No feedback record is linked to this item, so no one is notified and nothing is marked resolved.');
    L.push('', `Ask the user to approve exactly this text: ${d.marker}`, `(or have them type /sting:approve ${d.approval_id}). Then: release.mjs publish ${d.draft.id}`);
    return { stdout: L.join('\n') };
  }

  if (cmd === 'publish') {
    const id = need(args, 'work item id');
    const r = await publishItem({ root, config, id, now });
    return { stdout: [`${r.id} published.`, ...r.lines].join('\n') };
  }

  if (cmd === 'show') {
    const rel = args._[0] ? readRelease(root, assertVersion(args._[0])) : latestRelease(root);
    if (!rel) throw new QueueError(args._[0] ? `no release named "${args._[0]}" in .sting/releases/` : 'no release yet: run release.mjs test <version>');
    return { stdout: `${rel.file}\n\n${rel.body.trim()}` };
  }

  if (cmd === 'list') {
    const all = listReleases(root);
    if (args.flags.json) return { stdout: JSON.stringify(all.map((r) => ({ version: r.version, ...r.data })), null, 2) };
    if (!all.length) return { stdout: 'No release yet.' };
    return { stdout: all.map((r) => `${r.version} · ${r.data.released_at ? `released ${String(r.data.released_at).slice(0, 10)}` : 'not released'} · ${r.data.tested_at ? `tested ${r.data.result} ${String(r.data.tested_at).slice(0, 10)}` : 'not tested'} · ${r.data.items.length} item${r.data.items.length === 1 ? '' : 's'}`).join('\n') };
  }

  throw new UsageError(`unknown command "${cmd}"`);
});
