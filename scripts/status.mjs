#!/usr/bin/env node
// `/sting:status`: coverage, gate history, work queue and signals in one screen.
import { UsageError, parseArgs, rootOrThrow, runCli } from './lib/cli.mjs';
import { loadConfig, signalsEnabled } from './lib/config.mjs';
import { refreshSignals } from './lib/sources.mjs';
import { buildStatus, renderStatus } from './lib/status.mjs';

const USAGE = 'usage: status.mjs [--fetch] [--json] [--root <dir>]';

runCli('status', USAGE, async () => {
  const args = parseArgs(process.argv.slice(2), { flags: ['fetch', 'json'], options: ['root'] });
  if (args._.length) throw new UsageError(`unexpected argument "${args._[0]}"`);
  const root = rootOrThrow(args.options.root);
  const { config } = loadConfig(root);
  if (args.flags.fetch && signalsEnabled(config)) await refreshSignals({ root, config });
  const status = buildStatus({ root, config });
  return { stdout: args.flags.json ? JSON.stringify(status, null, 2) : renderStatus(status) };
});
