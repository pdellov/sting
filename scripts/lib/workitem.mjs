import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.mjs';
import { paths } from './project.mjs';
import { OPEN_STATUSES, createItemFile } from './queue.mjs';
import { areaCriticality, scoreOpportunity } from './score.mjs';
import { cleanText, redactPii } from './signals.mjs';
import { loadStories } from './stories.mjs';

const q = (s) => JSON.stringify(String(s)); // a JSON string is a valid double-quoted YAML scalar

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

/**
 * Create the work item the gate opens when it lets Claude close with red checks. It is only ever
 * `proposed`: only the user moves an item past this point, never Sting. If an open fix item already covers exactly the
 * same stories, a line is appended to it instead of creating a duplicate.
 *
 * With `config`, the item also gets a score, worked out like any other (a broken approved story is a
 * blocking error, however few users have met it), so it ranks alongside the items made from signals.
 */
export function createGateWorkItem({ root, sessionId, attempts, failures, config = null, date = new Date() }) {
  const dir = paths(root).queue;
  const stories = [...new Set(failures.map((f) => f.storyId))].sort();
  const day = date.toISOString().slice(0, 10);
  const note = `Gate still red after ${attempts} attempts in session ${String(sessionId ?? 'unknown').slice(0, 8)} on ${day}.`;

  let existing = [];
  try {
    existing = readdirSync(dir).filter((n) => n.endsWith('.md'));
  } catch {
    /* no queue yet */
  }
  for (const name of existing) {
    const file = join(dir, name);
    const fm = parseFrontmatter(readFileSync(file, 'utf8'));
    const items = Array.isArray(fm.data.stories) ? fm.data.stories.map(String) : [];
    if (fm.data.type === 'fix' && OPEN_STATUSES.has(String(fm.data.status)) && sameSet(items, stories)) {
      appendFileSync(file, `\n- ${note} (failed again)\n`);
      return { id: String(fm.data.id ?? name.replace(/\.md$/, '')), file: relative(root, file).split('\\').join('/'), reused: true };
    }
  }

  const evidence = [`gate: ${note}`];
  for (const f of failures) {
    evidence.push(`test: ${f.storyId} › ${f.title} [${f.kind}]`);
    if (f.trace) evidence.push(`trace: ${f.trace}`);
    if (f.diff) evidence.push(`screenshot diff: ${f.diff}`);
  }

  let score = null;
  let area = '';
  if (config) {
    const known = loadStories(root).stories.filter((s) => stories.includes(s.id));
    area = known.find((s) => s.area)?.area ?? '';
    const criticality = Math.max(0.2, ...known.map((s) => areaCriticality(known, config, s.area)));
    score = scoreOpportunity({ users: 0, severity: 3, criticality, lastSeen: date.toISOString(), weights: config.triage?.weights, now: date });
  }

  const created = createItemFile(root, 'fix', date, (id) =>
    [
      '---',
      `id: ${id}`,
      'type: fix',
      'status: proposed',
      'autonomy: manual',
      'opportunity: bug',
      `title: ${q(`Gate still red: ${stories.join(', ')}`.slice(0, 120))}`,
      ...(area ? [`area: ${q(area)}`] : []),
      `stories: [${stories.join(', ')}]`,
      ...(score === null ? [] : ['severity: 3', `score: ${score}`]),
      'evidence:',
      ...evidence.map((e) => `  - ${q(e)}`),
      'estimate: null',
      'signal: null',
      'pr: null',
      `created: ${day}`,
      '---',
      `${note} The session was allowed to close, so this is a known problem that ships unless it is fixed.`,
      '',
      '## Still failing',
      ...failures.map((f) => `- ${f.storyId}: ${f.title} (${f.kind})${f.message ? `: ${f.message.split('\n')[0]}` : ''}`),
      '',
      'Nothing here is approved: review it, then approve, merge into another item, or discard.',
      '',
    ].join('\n'),
  );
  return { ...created, reused: false };
}


const plain = (text, max) => redactPii(cleanText(text, max)).replace(/[<>]/g, '').trim();

/**
 * The work item opened when a flaky test is quarantined: a fix, `proposed`, never autonomous. If an open
 * item already covers the same test, a line is added to it instead.
 */
export function createFlakyWorkItem({ root, config, story, title, oscillations, date = new Date() }) {
  const dir = paths(root).queue;
  const day = date.toISOString().slice(0, 10);
  const key = `${story}::${plain(title, 200)}`;
  let existing = [];
  try {
    existing = readdirSync(dir).filter((n) => n.endsWith('.md'));
  } catch {
    /* no queue yet */
  }
  for (const name of existing) {
    const file = join(dir, name);
    const fm = parseFrontmatter(readFileSync(file, 'utf8'));
    if (fm.data.flaky_test === key && OPEN_STATUSES.has(String(fm.data.status))) {
      appendFileSync(file, `\n- Quarantined again on ${day} after ${oscillations.length} more oscillations.\n`);
      return { id: String(fm.data.id ?? name.replace(/\.md$/, '')), file: relative(root, file).split('\\').join('/'), reused: true };
    }
  }

  const known = loadStories(root).stories.find((s) => s.id === story);
  const area = known?.area ?? '';
  const score = scoreOpportunity({
    users: 0,
    severity: 2,
    criticality: known ? areaCriticality([known], config, known.area) : 0.2,
    lastSeen: date.toISOString(),
    weights: config.triage?.weights,
    now: date,
  });
  const first = oscillations[0].slice(0, 10);
  const label = plain(title, 120);
  const body = [
    `The test "${label}" of story ${story} went red and then green on its retry ${oscillations.length} times between ${first} and ${day}. Sting has set it aside in \`.sting/quarantine.md\`: the gate no longer runs it, so it guards nothing until it is fixed.`,
    '',
    '## What to do',
    'Find out why it flips (timing, test data shared between tests, something non-deterministic in the app) and fix that. Then run `quarantine.mjs release` for it: the test goes back into the gate once it has passed five runs in a row.',
    '',
    'Nothing here is approved: review it, then approve, merge into another item, or discard.',
    '',
  ].join('\n');
  const created = createItemFile(root, 'fix', date, (id) =>
    stringifyFrontmatter(
      {
        id,
        type: 'fix',
        status: 'proposed',
        autonomy: 'manual',
        opportunity: 'bug',
        area,
        title: `Flaky test quarantined: ${story} › ${label}`.slice(0, 120),
        stories: [story],
        severity: 2,
        score,
        evidence: [`quarantine: ${oscillations.length} oscillations, ${first} to ${day}`],
        estimate: null,
        signal: null,
        flaky_test: key,
        pr: null,
        created: day,
      },
      body,
    ),
  );
  return { ...created, reused: false };
}
