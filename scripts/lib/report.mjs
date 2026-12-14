import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { storyIdFromTestFile } from './stories.mjs';

export const stripAnsi = (s) => String(s ?? '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');

// Marker thrown by the console fixture in templates/_sting.ts.
const CONSOLE_MARKER = '[sting:console]';
// What Playwright says when a screenshot differs ("expect(page).toHaveScreenshot(expected) failed ... N pixels
// (ratio R of all image pixels) are different"), has no baseline, or never settles.
const VISUAL_RE = /toHaveScreenshot|toMatchSnapshot|Screenshot comparison failed|A snapshot doesn't exist|pixels \(ratio [\d.]+ of all image pixels\) are different|Expected an image .* received an image/i;
const BROWSER_MISSING_RE = /Executable doesn't exist|npx playwright install/i;

export function classify(message) {
  if (message.includes(CONSOLE_MARKER)) return 'console';
  if (VISUAL_RE.test(message)) return 'visual';
  return 'story';
}

/** Playwright error text without the call log, code frame, ANSI codes and stack noise, capped. */
export function cleanMessage(raw, max = 700) {
  let m = stripAnsi(raw).replace(/\r/g, '');
  const cut = m.search(/\n\s*Call log:/);
  if (cut !== -1) m = m.slice(0, cut);
  m = m
    .split('\n')
    .filter((line) => !/^\s*>?\s*\d+\s\|/.test(line) && !/^\s+\|\s*\^/.test(line) && !/^\s+at\s/.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return m.length > max ? `${m.slice(0, max).trimEnd()}…` : m;
}

const RUN_GATE = fileURLToPath(new URL('../run-gate.mjs', import.meta.url));

/** The one-line explanation Claude gets for a failure, with a concrete next step where there is one. */
function explain(kind, message, root, storyId) {
  const missing = /A snapshot doesn't exist at (.+?)\.(?:\s|$)/.exec(message);
  if (kind === 'visual' && missing) {
    const where = missing[1].startsWith(root) ? relative(root, missing[1]).split('\\').join('/') : missing[1];
    return `No baseline exists yet at ${where}. Once the page shows the intended state, create it (needs the story's approval) with:\n  node "${RUN_GATE}" --stories ${storyId} --update-baselines\nthen look at the image to confirm it is right.`;
  }
  return message;
}

/** Flatten Playwright's JSON report into one record per test. */
export function parseReport(report) {
  const tests = [];
  const walk = (suite, titles) => {
    const here = suite.title && !/\.(?:[cm]?[jt]sx?)$/.test(suite.title) ? [...titles, suite.title] : titles;
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const results = t.results ?? [];
        const last = results[results.length - 1] ?? {};
        const errs = (last.errors?.length ? last.errors : last.error ? [last.error] : []).map((e) => e.message ?? String(e));
        tests.push({
          file: spec.file ?? suite.file ?? '',
          line: spec.line ?? null,
          title: spec.title,
          group: here,
          status: t.status, // expected | unexpected | flaky | skipped
          durationMs: results.reduce((n, r) => n + (r.duration ?? 0), 0),
          errors: errs,
          attachments: last.attachments ?? [],
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child, here);
  };
  for (const s of report.suites ?? []) walk(s, []);
  return {
    tests,
    errors: (report.errors ?? []).map((e) => cleanMessage(e.message ?? String(e), 1500)),
    durationMs: report.stats?.duration ?? 0,
  };
}

/**
 * Compare what ran with what was selected. A story is green only if it has at least one test and
 * every test passed; skipped tests count as failures so `test.skip` cannot hide a red. A story whose
 * tests are all quarantined (`quarantined`: `[{story, title}]`) is reported as `unguarded`: not red, not green.
 */
export function evaluate({ root, selected, parsed, missingTests = [], quarantined = [] }) {
  const failures = [];
  const passed = [];
  const unguarded = [];
  const toRel = (p) => (p ? relative(root, p).split('\\').join('/') : null);

  for (const story of missingTests) {
    failures.push({
      storyId: story.id,
      area: story.area,
      kind: 'story',
      title: '(no test file)',
      message: `${story.test} does not exist. An approved story needs its test: generate it with the sting:story-to-test skill.`,
    });
  }

  for (const story of selected) {
    if (missingTests.includes(story)) continue;
    const mine = parsed.tests.filter((t) => storyIdFromTestFile(t.file) === story.id);
    if (!mine.length) {
      // Every test of the story is set aside in quarantine: nothing ran, and nothing is claimed to be green either.
      if (quarantined.some((q) => q.story === story.id)) {
        unguarded.push(story.id);
        continue;
      }
      failures.push({
        storyId: story.id,
        area: story.area,
        kind: 'story',
        title: '(no tests ran)',
        message: `${story.test} contains no runnable tests for this story.`,
      });
      continue;
    }
    let ok = true;
    for (const t of mine) {
      if (t.status === 'expected' || t.status === 'flaky') continue;
      ok = false;
      const raw = t.errors.join('\n');
      const cleaned = cleanMessage(raw, 1200); // classify on the cleaned text: code frames can mention unrelated calls
      const kind = t.status === 'skipped' ? 'skipped' : classify(cleaned);
      const trace = t.attachments.find((a) => a.name === 'trace' && a.path);
      const diff = t.attachments.find((a) => /-diff\.png$/.test(a.name ?? '') && a.path);
      failures.push({
        storyId: story.id,
        area: story.area,
        kind,
        title: [...t.group.filter((g) => g !== story.id && !g.startsWith(`${story.id} `)), t.title].join(' › '),
        line: t.line,
        message:
          t.status === 'skipped'
            ? 'Test was skipped (test.skip/fixme or a focused test). Skipped tests are not allowed in the gate.'
            : explain(kind, cleaned, root, story.id).slice(0, 900),
        trace: toRel(trace?.path),
        diff: toRel(diff?.path),
      });
    }
    if (ok) passed.push(story.id);
  }

  const infra = parsed.errors.length ? parsed.errors : [];
  const browserMissing = [...infra, ...failures.map((f) => f.message)].some((m) => BROWSER_MISSING_RE.test(m));
  return { failures, passed, unguarded, infraErrors: infra, browserMissing };
}

const KIND_LABEL = { story: 'story', console: 'console', visual: 'visual', skipped: 'skipped' };

/** The text Claude receives on stderr when the gate is red: story, failed criterion, trace path. */
export function formatFailures(failures, { max = 6000 } = {}) {
  const byStory = new Map();
  for (const f of failures) {
    if (!byStory.has(f.storyId)) byStory.set(f.storyId, []);
    byStory.get(f.storyId).push(f);
  }
  const out = [];
  for (const [id, list] of byStory) {
    out.push(`Story ${id}${list[0].area ? ` (${list[0].area})` : ''}`);
    for (const f of list) {
      out.push(`  ✗ [${KIND_LABEL[f.kind] ?? f.kind}] ${f.title}`);
      if (f.message) out.push(...f.message.split('\n').map((l) => `      ${l}`));
      if (f.diff) out.push(`      screenshot diff: ${f.diff}`);
      if (f.trace) out.push(`      trace: ${f.trace}   (npx playwright show-trace ${f.trace})`);
    }
  }
  const text = out.join('\n');
  return text.length > max ? `${text.slice(0, max).trimEnd()}\n  …(output truncated)` : text;
}
