import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { anyOpenApproval, CONFIG_APPROVAL, hasOpenApproval, hasOpenStoryApproval } from './approvals.mjs';
import { baselineOwner, CACHE, NESTED, needsApproval, SCRIPTED, SUPPORT } from './guard-rules.mjs';
import { locate, realpathLoose } from './project.mjs';
import { shellEffects } from './shell-effects.mjs';
import { storyIdFromTestFile } from './stories.mjs';

// The guard's rules for the Bash tool. It reads the command line (see shell-effects.mjs) and applies to the files
// it would write the same rules `decide` applies to the file-editing tools, without being able to see what a shell
// command changes inside a file, so it asks for the approval that would let the user's own edit through:
//   redirections, tee, sed -i, cp, mv, rm into
//     tests/sting/<id>.spec.*        need an open approval for <id>
//     tests/sting/<other>            need any open story approval
//     tests/sting/_sting.*           never (except `cp` of the plugin's own template, which is /sting:init installing it)
//     .sting/baselines/<id>.../*     need an open approval for <id>
//     .sting/stories/**/<id>.md      need an open approval for <id> (the Edit tool allows what leaves status and gate fields alone)
//     .sting/config.yml              needs an open `config` approval, once it exists
//     .sting/cache, releases, queue, quarantine.md   never (written by hooks and Sting's own scripts)
//   removing or moving a whole folder that holds any of those: never
//   playwright test -u / --update-snapshots   needs an open approval for every story whose test it could run
// A command the reader cannot make sense of is let through: this is a net against lazy mistakes, not a sandbox.

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ALLOW = { allow: true };
const deny = (reason) => ({ deny: reason });

const REGION_ROOTS = ['tests/sting', '.sting/baselines', '.sting/stories', '.sting/queue', '.sting/cache', '.sting/releases'];

const FOLDER = (rel) =>
  `Sting guard: \`${rel}\` is, or holds, folders that Sting protects (tests, baselines, stories, the work queue, approvals), and removing or moving a whole folder takes everything in it along. Do not work around this. ` +
  `Change files one at a time, each with the approval of its story, or ask the user to do it themselves.`;

const CONFIG_BY_SHELL = (rel) =>
  `Sting guard: a shell command would change \`${rel}\`, and the guard cannot see which settings that changes. Some of them decide what Sting runs, how strict the gate is and where it sends tokens, so they are the user's to change, and there is no open approval of \`config\`. Do not work around this. ` +
  `Make the change with the Edit tool instead: the guard then sees what changes, and asks for approval only for those protected settings (one question with \`[sting:approve config]\`, or the user types \`/sting:approve config\`).`;

const STORY_BY_SHELL = ' A change of wording with the Edit or Write tool needs no approval when it leaves the status and the gate fields alone; a shell command does, because the guard cannot see what it changes.';

const needsSnapshotApproval = (missing) => {
  const list = missing.slice(0, 8).map((id) => `\`${id}\``).join(', ') + (missing.length > 8 ? ` and ${missing.length - 8} more` : '');
  return (
    `Sting guard: updating Playwright snapshots (\`-u\` or \`--update-snapshots\`) replaces the reference screenshots that tests are judged by, and there is no open approval for ${missing.length === 1 ? 'story' : 'stories'} ${list}. Do not work around this. ` +
    `If the screen really changed on purpose, show the user and ask for approval (AskUserQuestion, its text containing \`[sting:approve ${missing.slice(0, 8).join(' ')}]\`), then update through Sting: ` +
    `\`node "\${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" --stories ${missing.slice(0, 8).join(',')} --update-baselines\`. If a visual test is failing, fix the application instead of the baseline.`
  );
};

const isDirectory = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** `cp <the plugin's templates/_sting.ts> tests/sting/_sting.ts` is how /sting:init installs the support file. */
const isOwnTemplate = (from, name, pluginRoot) => {
  if (!from) return false;
  const template = join(pluginRoot, 'templates', name);
  return from === template || realpathLoose(from) === realpathLoose(template);
};

/** The reason this write is not allowed, or null. */
function writeReason(root, baseDir, w, pluginRoot) {
  const located = locate(root, w.file, baseDir);
  if (!located) return null;
  const { rel } = located;
  const lower = rel.toLowerCase();
  const say = (reason) => reason.replace(/^Sting guard: /, `Sting guard (shell command, ${w.how}): `);

  if (/(^|\/)\.sting(\/|$)/.test(lower) && !/^\.sting(\/|$)/.test(lower)) return say(NESTED(rel));

  // Removing or moving a whole folder takes everything in it along: the folders Sting protects, and the ones that hold them.
  if ((w.how === 'rm' || w.how === 'mv-source') && isDirectory(w.file) && REGION_ROOTS.some((r) => r === lower || r.startsWith(`${lower}/`))) return say(FOLDER(rel));

  if (lower === '.sting/cache' || lower.startsWith('.sting/cache/')) return say(CACHE(rel));
  if (lower === '.sting/quarantine.md') return say(SCRIPTED(rel, 'the list of tests set aside', 'quarantine.mjs and the gate'));
  if (lower === '.sting/releases' || lower.startsWith('.sting/releases/')) return say(SCRIPTED(rel, 'a release report', 'release.mjs'));
  if (lower === '.sting/queue' || lower.startsWith('.sting/queue/')) return say(SCRIPTED(rel, 'a work item', 'queue.mjs, fix.mjs and release.mjs'));

  if (lower === '.sting/baselines' || lower.startsWith('.sting/baselines/')) {
    const id = baselineOwner(lower);
    if (id ? hasOpenStoryApproval(root, id) : anyOpenApproval(root)) return null;
    return say(needsApproval('changing the baseline', rel, id ?? '<story-id>'));
  }

  if (lower === 'tests/sting' || lower.startsWith('tests/sting/')) {
    const name = basename(lower);
    if (lower !== 'tests/sting' && /^_sting\.[cm]?[jt]sx?$/.test(name)) return w.how === 'cp' && isOwnTemplate(w.from, name, pluginRoot) ? null : say(SUPPORT(rel));
    const id = storyIdFromTestFile(name);
    if (id) return hasOpenStoryApproval(root, id) ? null : say(needsApproval('changing the test', rel, id));
    return anyOpenApproval(root) ? null : say(needsApproval('changing the test helper', rel, '<story-id>'));
  }

  if (lower.startsWith('.sting/stories/') && lower.endsWith('.md')) {
    const id = basename(lower).replace(/\.md$/, '');
    return hasOpenStoryApproval(root, id) ? null : say(needsApproval('changing the story', rel, id)) + STORY_BY_SHELL;
  }

  if (lower === '.sting/config.yml') {
    if (!existsSync(w.file)) return null; // creating it is /sting:init
    return hasOpenApproval(root, CONFIG_APPROVAL) ? null : say(CONFIG_BY_SHELL(rel));
  }

  return null;
}

/** The stories a `playwright test -u` could update, and which of them have no open approval. */
function snapshotReason(root, update) {
  const tree = locate(root, update.cwd, update.cwd)?.tree ?? root;
  const dir = join(tree, 'tests', 'sting');
  const files = existsSync(dir) ? readdirSync(dir) : [];
  const idOf = new Map(files.map((f) => [f, storyIdFromTestFile(f)]).filter(([, id]) => id));
  const all = [...new Set(idOf.values())].sort();
  if (!all.length) return null; // no Sting test: nothing of Sting's to protect

  let affected = all;
  if (update.filters?.length) {
    const named = new Set();
    for (const raw of update.filters) {
      const filter = raw.replace(/\\/g, '/');
      if (/(^|\/)tests\/sting\/?$/i.test(filter)) all.forEach((id) => named.add(id));
      else {
        const inside = /(^|\/)tests\/sting\/([^/]+)$/i.exec(filter);
        if (inside && idOf.get(inside[2])) named.add(idOf.get(inside[2]));
        // a filter is matched against the path of each test file, so it names every file that contains it
        for (const [file, id] of idOf) if (file.includes(filter) || filter.includes(id)) named.add(id);
      }
    }
    affected = [...named]; // filters that name no Sting test point at the app's own tests
  }
  const missing = affected.filter((id) => !hasOpenStoryApproval(root, id));
  return missing.length ? needsSnapshotApproval(missing) : null;
}

/** Decide whether a Bash command may go ahead. */
export function decideShell({ root, baseDir, command, pluginRoot = PLUGIN_ROOT }) {
  if (typeof command !== 'string' || !command.trim()) return ALLOW;
  const effects = shellEffects(command, baseDir ?? root, { pluginRoot });
  const seen = new Set();
  for (const w of effects.writes.slice(0, 500)) {
    const key = `${w.how}|${w.file}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const reason = writeReason(root, baseDir, w, pluginRoot);
    if (reason) return deny(reason);
  }
  for (const update of effects.snapshotUpdates) {
    const reason = snapshotReason(root, update);
    if (reason) return deny(reason);
  }
  return ALLOW;
}
