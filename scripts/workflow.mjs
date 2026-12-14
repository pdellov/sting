#!/usr/bin/env node
// Sets up a GitHub workflow for the project: night mode, or the whole-suite check for pull requests. Run by
// /sting:schedule (`--suite` for the check on pull requests). It writes only the workflow file; it never commits, pushes or sets a secret.
import { UsageError, parseArgs, rootOrThrow, runCli } from './lib/cli.mjs';
import { loadConfig } from './lib/config.mjs';
import { stateRoot } from './lib/project.mjs';
import { AUTH_SECRETS, secretNames, renderWorkflow, writeWorkflow } from './lib/workflow.mjs';

const USAGE = `usage:
  workflow.mjs night --repo <owner/sting> --ref <tag|commit> [--cron "17 1 * * *"] [--install "<command>"] [--auth api-key|oauth] [--write [--force]]
  workflow.mjs suite --repo <owner/sting> --ref <tag|commit> [--branch main] [--install "<command>"] [--write [--force]]
  Without --write the workflow is printed. --repo is where Sting is installed from; --ref is the release tag (sting--v<version>) or the full commit it runs at, and is never defaulted.
  common: [--root <dir>]`;

runCli('workflow', USAGE, async () => {
  const [kind, ...rest] = process.argv.slice(2);
  if (!kind || kind === '--help' || kind === 'help') return { stdout: USAGE };
  if (!['night', 'suite'].includes(kind)) throw new UsageError(`unknown workflow "${kind}" (night or suite)`);
  const args = parseArgs(rest, { flags: ['write', 'force'], options: ['repo', 'ref', 'cron', 'install', 'branch', 'auth', 'root'] });
  const root = stateRoot(rootOrThrow(args.options.root));
  const { config } = loadConfig(root);
  const o = args.options;
  const text = renderWorkflow({ kind, config, root, repo: o.repo, ref: o.ref, cron: o.cron, install: o.install, branch: o.branch, auth: o.auth });
  if (!args.flags.write) return { stdout: text.trimEnd() };

  const file = writeWorkflow({ root, kind, text, force: args.flags.force });
  const names = secretNames(config, { signals: kind === 'night' });
  const L = [`Wrote ${file}. It is not committed or pushed: that is yours to do.`, '', 'Repository secrets it reads (by name; create them under Settings → Secrets and variables → Actions):'];
  if (kind === 'night') L.push(`  ${AUTH_SECRETS[o.auth ?? 'api-key']}   the Claude credential for the run`);
  for (const n of names) L.push(`  ${n}`);
  if (!names.length) L.push('  (none for the app: no test user or signal token is named in .sting/config.yml)');
  L.push('Optional: STING_GH_TOKEN (a personal access token, so that the pull requests start your other workflows), STING_REPO_TOKEN (read access to the Sting repository, while it is private).');
  if (kind === 'night') L.push('', 'Also needed once: Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests".');
  return { stdout: L.join('\n') };
});
