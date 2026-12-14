import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueueError } from './queue.mjs';
import { git } from './worktree.mjs';

// The GitHub workflows Sting can set up: night mode, and the whole-suite check for pull requests. They are rendered
// from the files in templates/github/. What goes into them is checked here, because they run on a machine that holds
// the project's secrets. Only the NAMES of secrets ever appear; no value is read or written.

const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'templates', 'github');
export const WORKFLOWS = {
  night: { template: 'sting-nightly.yml', file: '.github/workflows/sting-nightly.yml' },
  suite: { template: 'sting-release-suite.yml', file: '.github/workflows/sting-release-suite.yml' },
};

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CRON_RE = /^[0-9*,/-]+ [0-9*,/-]+ [0-9*,/-]+ [0-9*,/A-Za-z-]+ [0-9*,/A-Za-z-]+$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export const AUTH_SECRETS = { 'api-key': 'ANTHROPIC_API_KEY', oauth: 'CLAUDE_CODE_OAUTH_TOKEN' };
/** The Claude Code release night mode installs on the CI machine: the one it was tested with, raised on purpose and never "latest". */
export const CLAUDE_CODE_VERSION = '2.1.335';

/**
 * The environment variables the app's tests and the signal sources read, by name: each becomes a repository secret of the same name.
 * `signals: false` leaves out the ones only the signal sources read (building a fix and the check on pull requests never need them).
 */
export function secretNames(config, { signals = true } = {}) {
  const names = new Set();
  for (const v of Object.values(config.app.test_users ?? {})) if (ENV_NAME_RE.test(String(v))) names.add(String(v));
  if (signals && config.signals.source.token_env) names.add(config.signals.source.token_env);
  if (signals && config.signals.replay === 'posthog' && config.signals.posthog.api_key_env) names.add(config.signals.posthog.api_key_env);
  return [...names];
}

/** How the project installs its dependencies, guessed from its lock files; the person can always replace it. */
export function defaultInstall(root) {
  const has = (f) => existsSync(join(root, f));
  if (has('pnpm-lock.yaml')) return 'corepack enable && pnpm install --frozen-lockfile';
  if (has('yarn.lock')) return 'corepack enable && yarn install --frozen-lockfile';
  if (has('package-lock.json')) return 'npm ci';
  return has('package.json') ? 'npm install' : '';
}

const secretLine = (name) => `${name}: \${{ secrets.${name} }}`;
/** Replace the comment line `# MARKER` by `lines`, each at the comment's own indentation (or by a note when there are none). */
const fill = (text, marker, lines, whenEmpty) => text.replace(new RegExp(`^( *)# ${marker}[ \\t]*$`, 'gm'), (_m, indent) => (lines.length ? lines.map((l) => `${indent}${l}`).join('\n') : `${indent}# ${whenEmpty}`));
/** The `env:` of one step: the secrets that step needs and no others, so that installing dependencies never runs next to them. */
const stepEnv = (names) => (names.length ? ['env:', ...names.map((n) => `  ${secretLine(n)}`)] : []);

/**
 * The workflow text for `kind` (`night` or `suite`). Every value is checked before it is written into a file that a CI
 * machine runs; a bad one is an error that says what is wrong, not something to be quoted around.
 */
export function renderWorkflow({ kind, config, root, repo, ref, cron = '17 1 * * *', install, branch = 'main', auth = 'api-key' }) {
  const spec = WORKFLOWS[kind];
  if (!spec) throw new QueueError('the workflow is night or suite');
  if (!REPO_RE.test(String(repo ?? ''))) throw new QueueError('say where Sting is installed from, as owner/repository (--repo)');
  if (!ref) throw new QueueError('say which Sting version the workflow runs (--ref): a release tag such as sting--v0.4.0 or, strictest, a full commit. It is never picked for you, because what it names runs with your secrets');
  if (!REF_RE.test(ref) || ref.includes('..')) throw new QueueError('the Sting version to use (--ref) is a tag or a commit: letters, digits, . _ - /');
  if (/^[0-9a-f]{7,39}$/.test(ref)) throw new QueueError('a commit is given in full, as its 40 characters (a short one cannot be fetched): or use a tag (--ref)');
  if (!REF_RE.test(branch) || branch.includes('..')) throw new QueueError('the release branch (--branch) is a branch name: letters, digits, . _ - /');
  if (kind === 'night' && !CRON_RE.test(cron)) throw new QueueError('the schedule (--cron) is five cron fields, for example "17 1 * * *" (UTC)');
  if (kind === 'night' && !AUTH_SECRETS[auth]) throw new QueueError(`--auth is ${Object.keys(AUTH_SECRETS).join(' or ')}`);
  const inside = git(root, ['rev-parse', '--show-prefix']);
  if (inside.ok && inside.out.trim()) throw new QueueError(`this project is in a folder of its repository (${inside.out.trim()}): GitHub only reads workflows from the repository root, and the run starts there, so for now ${kind === 'night' ? 'night mode' : 'this check'} needs the project at the root`);
  const how = install ?? defaultInstall(root);
  if (!how) throw new QueueError('there is no package.json to install from: say which one command installs the project\'s dependencies (--install "<command>")');
  if (how.length > 300 || /[\r\n]/.test(how) || how.includes('${{')) throw new QueueError('the install command (--install) is one line of at most 300 characters, without ${{ }}');

  let text = readFileSync(join(TEMPLATES, spec.template), 'utf8');
  text = text.replaceAll('__REPO__', () => repo).replaceAll('__REF__', () => ref).replaceAll('__BRANCH__', () => branch).replaceAll('__CRON__', () => cron).replaceAll('__INSTALL__', () => how).replaceAll('__CLAUDE__', () => CLAUDE_CODE_VERSION);
  const claude = kind === 'night' ? [AUTH_SECRETS[auth]] : [];
  text = fill(text, '__TRIAGE_ENV__', stepEnv([...claude, ...secretNames(config)]), 'no secrets');
  text = fill(text, '__FIX_ENV__', [...claude, ...secretNames(config, { signals: false })].map(secretLine), 'no secrets');
  text = fill(text, '__SUITE_ENV__', stepEnv(secretNames(config, { signals: false })), 'the app needs no secrets here (set app.test_users in .sting/config.yml if its tests sign in)');
  return text;
}

/** Write the workflow into the project. An existing file that differs is left alone unless `force` is set. */
export function writeWorkflow({ root, kind, text, force = false }) {
  const file = join(root, WORKFLOWS[kind].file);
  if (existsSync(file) && readFileSync(file, 'utf8') !== text && !force) {
    throw new QueueError(`${WORKFLOWS[kind].file} already exists and is different. Compare it with the new one (run without --write to print it), then pass --force to replace it.`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return WORKFLOWS[kind].file;
}
