import { runStories } from './gate.mjs';
import { judge, occurrences, originsOf, per100, readWindow } from './measure.mjs';
import { isQuarantined, loadQuarantine } from './quarantine.mjs';
import { QueueError, loadQueue, readItem, releaseItem, reopenItem, updateItem, verifyItem } from './queue.mjs';
import { assertVersion, readRelease, writeRelease } from './releases.mjs';
import { cleanText, plainLabel as label } from './signals.mjs';
import { WINDOW_DAYS } from './sources.mjs';
import { appendLog } from './state.mjs';
import { loadStories, storyIdFromTestFile } from './stories.mjs';

// The release loop: test the release (`runReleaseTest`), say what went out and take the "before" measure
// (`markReleased`), and later work out whether each fix did its job (`checkReleased`). Nothing here
// publishes anything: that is `publish.mjs`, and it needs the user's approval.

const DAY = 86_400_000;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const utc = (iso) => String(iso ?? '').slice(0, 16).replace('T', ' ');
const unique = (xs) => [...new Set(xs)];

function assertUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw new QueueError(`"${String(raw).slice(0, 80)}" is not a URL`);
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new QueueError('the production URL must start with http:// or https://');
  if (u.username || u.password) throw new QueueError('leave credentials out of the URL');
  return u.origin + u.pathname.replace(/\/$/, '');
}

// ---- the release test ----------------------------------------------------------------------------

/**
 * Run every approved story and write the report. With `prodUrl`, only the stories marked `prod_safe: true`
 * run, against that URL, without the visual comparison (production data is not the baselines' data).
 * Returns { result: 'pass' | 'fail', file, report, ... }; throws a QueueError when nothing could run.
 */
export async function runReleaseTest({ root, config, version, prodUrl = null, runner = undefined, now = new Date() }) {
  assertVersion(version);
  const target = prodUrl ? assertUrl(prodUrl) : null;
  const { stories } = loadStories(root);
  const approved = stories.filter((s) => s.status === 'approved');
  const known = stories.filter((s) => s.status === 'awaiting-fix');
  const selected = target ? approved.filter((s) => s.prodSafe) : approved;
  const notRun = target ? approved.filter((s) => !s.prodSafe) : [];
  if (!selected.length) throw new QueueError(target ? 'no approved story is marked prod_safe: nothing can run against production' : 'there are no approved stories to run');

  const runConfig = target ? { ...config, gate: { ...config.gate, checks: config.gate.checks.filter((c) => c !== 'visual') } } : config;
  const run = await runStories({ root, config: runConfig, selected, runner, runOptions: target ? { baseUrl: target } : {}, trackFlaky: !target, now });
  if (run.infraThrown) throw new QueueError(`the release test could not run: ${run.infra}`);

  const failedIds = unique(run.failures.map((f) => f.storyId));
  // Recorded like any other run of stories, so the work-item checks that look at the last result stay right.
  if (failedIds.length) appendLog(root, 'gate-log.jsonl', { via: 'cli', result: 'red', stories: failedIds, release: version });
  if (run.passed.length && !run.infra) appendLog(root, 'gate-log.jsonl', { via: 'cli', result: 'green', stories: run.passed, release: version });

  const result = run.failures.length || run.infra ? 'fail' : 'pass';
  const quarantined = loadQuarantine(root);
  const model = { version, now, target, selected, notRun, known, run, result, quarantined, failedIds };
  const report = renderTestReport(model);
  const written = writeRelease(
    root,
    version,
    { tested_at: now.toISOString(), result, against: target ?? 'local', stories_run: selected.length, passed_stories: run.passed, failed_stories: failedIds, unguarded_stories: run.unguarded },
    { report },
  );
  return { result, file: written.file, report, summary: summaryLine(model), failures: run.failures, infra: run.infra, passed: run.passed, unguarded: run.unguarded };
}

function summaryLine({ version, selected, run, result, target, known, quarantined }) {
  const tests = run.parsed.tests.length;
  return [
    `Release ${version}: ${result === 'pass' ? 'PASS' : 'FAIL'} · ${plural(selected.length, 'story', 'stories')} run against ${target ?? 'the local app'} · ${plural(tests, 'test')}`,
    `${plural(run.passed.length, 'story', 'stories')} green · ${plural(new Set(run.failures.map((f) => f.storyId)).size, 'story', 'stories')} red · ${plural(known.length, 'known bug')} awaiting a fix · ${plural(quarantined.length, 'test')} in quarantine`,
  ].join('\n');
}

const KIND_TITLE = { console: 'Console errors', visual: 'Visual differences', story: 'Failed criteria', skipped: 'Skipped tests' };

export function renderTestReport({ version, now, target, selected, notRun, known, run, result, quarantined }) {
  const failedBy = new Map();
  for (const f of run.failures) failedBy.set(f.storyId, [...(failedBy.get(f.storyId) ?? []), f]);
  const testsOf = (id) => run.parsed.tests.filter((t) => storyIdFromTestFile(t.file) === id).length;
  const L = [];
  L.push(`# Release ${version}: test report`, '');
  L.push(`**${result === 'pass' ? 'PASS' : 'FAIL'}** · ${utc(now.toISOString())} UTC · ${target ? `against ${target} (stories marked prod_safe only, without visual comparison)` : 'against the local app'}`);
  L.push(`${plural(selected.length, 'story', 'stories')} run · ${plural(run.parsed.tests.length, 'test')} · ${(run.durationMs / 1000).toFixed(1)}s`, '');

  L.push('## Stories by area');
  const areas = new Map();
  for (const s of selected) areas.set(s.area || '(no area)', [...(areas.get(s.area || '(no area)') ?? []), s]);
  for (const [area, list] of [...areas].sort(([a], [b]) => a.localeCompare(b))) {
    L.push(`### ${label(area, 80)}`);
    for (const s of list) {
      const mark = failedBy.has(s.id) ? '✗' : run.unguarded.includes(s.id) ? '○' : '✓';
      const note = failedBy.has(s.id) ? `${plural(failedBy.get(s.id).length, 'failed check')}` : run.unguarded.includes(s.id) ? 'not guarded: every test is in quarantine' : plural(testsOf(s.id), 'test');
      L.push(`- ${mark} ${s.id} · ${label(s.title, 100)} · ${note}`);
    }
  }
  L.push('');

  if (run.infra) L.push('## The run reported errors', '', ...run.infra.split('\n').slice(0, 12).map((l) => `    ${l}`), '');
  if (run.failures.length) {
    L.push('## Problems');
    for (const kind of ['console', 'visual', 'story', 'skipped']) {
      const list = run.failures.filter((f) => f.kind === kind);
      if (!list.length) continue;
      L.push('', `### ${KIND_TITLE[kind]} (${list.length})`);
      for (const f of list.slice(0, 30)) {
        L.push(`- ${f.storyId} › ${label(f.title, 120)}`);
        const first = String(f.message ?? '').split('\n').find((l) => l.trim());
        if (first) L.push(`  ${label(first, 200)}`);
        if (f.diff) L.push(`  diff: ${f.diff}`);
      }
      if (list.length > 30) L.push(`- …and ${list.length - 30} more`);
    }
    L.push('');
  }

  L.push(`## Quarantined tests (${quarantined.length}), not run`);
  L.push(...(quarantined.length ? quarantined.map((q) => `- ${q.story} › ${label(q.title, 120)} · since ${q.since} · ${q.item}`) : ['None.']), '');
  L.push(`## Known bugs (${known.length}), stories awaiting a fix`);
  L.push(...(known.length ? known.map((s) => `- ${s.id} · ${label(s.area, 60)} · ${label(s.title, 100)}`) : ['None.']), '');
  if (notRun.length) L.push(`## Not run in production (${notRun.length}), not marked prod_safe`, ...notRun.map((s) => `- ${s.id} · ${label(s.title, 100)}`), '');
  return L.join('\n');
}

// ---- what went out ---------------------------------------------------------------------------------

/** The part of the release file that lists its work items and where each stands. */
export function renderReleasedBlock(root, version) {
  const items = loadQueue(root).items.filter((i) => i.release === version);
  const L = [`## Released with ${version} (${items.length})`];
  for (const i of items) {
    const s = i.signal ?? {};
    const measure = Number.isFinite(s.baseline_sessions) && s.baseline_sessions > 0 ? `before: ${s.baseline_count} in ${plural(s.baseline_sessions, 'session')} (${fmt(per100(s.baseline_count, s.baseline_sessions))} per 100)` : 'no measure before the release';
    const outcome = i.status === 'verified' ? `verified by ${i.verified_by ?? '?'} ${String(i.verified_at ?? '').slice(0, 10)}` : i.status;
    L.push(`- ${i.id} · ${label(i.title, 100)} · ${outcome} · ${measure}`);
  }
  return L.join('\n');
}

const fmt = (n) => (n === null || n === undefined ? '-' : String(Number(n.toFixed(2))));

function parseWhen(raw, now) {
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) throw new QueueError(`"${String(raw).slice(0, 40)}" is not a date: use an ISO date such as 2026-12-13 or 2026-12-13T10:00:00Z`);
  if (d.getTime() > now.getTime() + 5 * 60_000) throw new QueueError('a release cannot have happened in the future');
  return d;
}

/**
 * Record that a release went out: every `done` item (or the ones in `only`) becomes `released`, and each item
 * that has field signals gets its "before" measure. Refuses, before changing anything, when such a measure
 * cannot be taken, unless `baseline: false` says to go without (those items are then verified by the gate only).
 */
export async function markReleased({ root, config, version, at = null, only = null, baseline = true, now = new Date(), env = process.env, fetchImpl = globalThis.fetch, reader = readWindow }) {
  assertVersion(version);
  const when = at ? parseWhen(at, now) : now;
  const { items } = loadQueue(root);
  let chosen = items.filter((i) => i.status === 'done' && i.type !== 'reply');
  const skipped = [];
  if (only?.length) {
    const wanted = only.map((s) => s.toLowerCase());
    const unknown = wanted.filter((id) => !items.some((i) => i.id === id));
    if (unknown.length) throw new QueueError(`no work item named ${unknown.join(', ')}`);
    const notDone = wanted.filter((id) => items.find((i) => i.id === id).status !== 'done');
    if (notDone.length) throw new QueueError(`${notDone.join(', ')} ${notDone.length === 1 ? 'is' : 'are'} not done, so it cannot be part of a release`);
    chosen = items.filter((i) => wanted.includes(i.id));
    // A fix cannot be part of a release that went out before the fix was done: the period measured "after" would
    // start before the fix existed, and the verdict would be about nothing.
    const late = chosen.filter((i) => i.done_at && Date.parse(i.done_at) > when.getTime());
    if (late.length) throw new QueueError(`${late.map((i) => `${i.id} (done ${i.done_at.slice(0, 16).replace('T', ' ')} UTC)`).join(', ')} ${late.length === 1 ? 'was' : 'were'} done after the release time ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC, so ${late.length === 1 ? 'it' : 'they'} cannot be part of that release`);
  } else {
    skipped.push(...chosen.filter((i) => i.done_at && Date.parse(i.done_at) > when.getTime()).map((i) => i.id));
    chosen = chosen.filter((i) => !skipped.includes(i.id));
  }
  if (!chosen.length) throw new QueueError(`nothing to release: no work item that was done by ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC is waiting (an item is done once its pull request is merged, or /sting:next finished it)${skipped.length ? `. Done later, so not part of this release: ${skipped.join(', ')}` : ''}`);

  const from = new Date(when.getTime() - WINDOW_DAYS * DAY).toISOString();
  const to = when.toISOString();
  const measurable = chosen.filter((i) => originsOf(i));
  let window = null;
  if (baseline && measurable.length) {
    window = await reader({ config, since: from, until: to, env, fetchImpl, now });
    const bad = measurable.map((i) => ({ i, occ: occurrences(i, window) })).filter((x) => !x.occ.ok);
    if (bad.length) {
      throw new QueueError(
        `cannot take the measure before the release, so nothing was changed:\n${bad.map((x) => `  ${x.i.id}: ${x.occ.reason}`).join('\n')}\n` +
          'Fix the source (signals.mjs check shows what is missing) and run this again, or add --no-baseline to release without it: those items will then be verified by the gate only, not by what users do.',
      );
    }
  }

  const released = [];
  for (const item of chosen) {
    let signal = null;
    let measured = false;
    if (window && originsOf(item)) {
      const occ = occurrences(item, window);
      signal = { baseline_count: occ.count, baseline_sessions: occ.sessions, baseline_from: from, baseline_to: to };
      measured = true;
    }
    releaseItem(root, item.id, { at: to, version, signal, now });
    released.push({ id: item.id, title: item.title, measured, signal });
  }
  const current = readRelease(root, version);
  writeRelease(root, version, { released_at: current?.data.released_at ?? to, items: unique([...(current?.data.items ?? []), ...released.map((r) => r.id)]) }, { released: renderReleasedBlock(root, version) });
  return { version, at: to, released, skipped };
}

// ---- did it work -----------------------------------------------------------------------------------

/**
 * What the release test of the item's version says about the item's stories. The way an item is verified
 * when no field signal can judge it (a failure the gate caught, a flaky test, no usable measure).
 */
function verdictFromGate(root, item) {
  if (item.flaky_test) {
    const [story, ...title] = item.flaky_test.split('::');
    if (isQuarantined(loadQuarantine(root), story, title.join('::'))) return { verdict: 'wait', by: 'gate', reason: 'the test is still in quarantine: prove it stable with quarantine.mjs release' };
  }
  const rel = item.release ? readRelease(root, item.release) : null;
  if (!rel?.data.tested_at) return { verdict: 'wait', by: 'gate', reason: `no release test for ${item.release ?? 'this release'} yet: run /sting:release-test ${item.release ?? '<version>'}` };
  const existing = new Set(loadStories(root).stories.filter((s) => s.status === 'approved').map((s) => s.id));
  const stories = item.stories.filter((id) => existing.has(id));
  if (!stories.length) return { verdict: 'unverifiable', by: 'gate', reason: 'no approved story guards this item, so nothing can confirm it' };
  const failed = stories.filter((id) => rel.data.failed_stories.includes(id));
  if (failed.length) return { verdict: 'reopen', by: 'gate', reason: `${failed.join(', ')} failed in the release test of ${rel.version}` };
  const missing = stories.filter((id) => !rel.data.passed_stories.includes(id));
  if (missing.length) return { verdict: 'wait', by: 'gate', reason: `${missing.join(', ')} did not run in the release test of ${rel.version}${rel.data.against !== 'local' ? ` (it ran against ${rel.data.against}: only prod_safe stories run there)` : ''}` };
  return { verdict: 'verified', by: 'gate', reason: `${stories.join(', ')} passed in the release test of ${rel.version}` };
}

/**
 * Judge every released item. `apply` moves them: `verified` for the ones that worked, `reopened` for the
 * ones that did not (they need a new approval); the rest stay `released`.
 * Each result: { item, verdict, by, reason, ... } with verdict one of
 *   verified | reopen | wait | unmeasurable (a measure was promised and cannot be taken now) | unverifiable (nothing can judge it)
 */
export async function checkReleased({ root, config, selector = null, apply = false, now = new Date(), env = process.env, fetchImpl = globalThis.fetch, reader = readWindow }) {
  let pool = loadQueue(root).items.filter((i) => i.status === 'released');
  if (selector) {
    const wanted = String(selector).toLowerCase();
    pool = pool.filter((i) => i.id === wanted || String(i.release ?? '').toLowerCase() === wanted);
    if (!pool.length) throw new QueueError(`no released work item matches "${String(selector).slice(0, 60)}" (an item or a release name)`);
  }
  const windows = new Map();
  const results = [];
  for (const item of pool) {
    const s = item.signal ?? {};
    const hasBaseline = Number.isFinite(s.baseline_sessions) && Number.isFinite(s.baseline_count);
    let outcome;
    if (hasBaseline && originsOf(item)) {
      const since = item.released_at;
      if (Number.isNaN(Date.parse(since ?? ''))) outcome = { verdict: 'unmeasurable', by: 'signal', reason: 'the item has no valid release time' };
      else {
        if (!windows.has(since)) windows.set(since, await reader({ config, since, until: now.toISOString(), env, fetchImpl, now }));
        const occ = occurrences(item, windows.get(since));
        if (!occ.ok) outcome = { verdict: 'unmeasurable', by: 'signal', reason: `cannot measure what happened since the release: ${occ.reason}` };
        else {
          const j = judge({ baseline: { count: s.baseline_count, sessions: s.baseline_sessions }, after: occ, minSessions: config.verification.min_sessions, minImprovement: config.verification.min_improvement });
          outcome = j.verdict === 'no-baseline' ? { ...verdictFromGate(root, item), note: `not judged by users: ${j.reason}` } : { ...j, by: 'signal', occ };
        }
      }
    } else {
      outcome = verdictFromGate(root, item);
    }
    results.push({ item, ...outcome });
  }

  if (apply) {
    const touched = new Set();
    for (const r of results) {
      if (r.verdict === 'verified') {
        const signal = r.by === 'signal' ? { after_count: r.occ.count, after_sessions: r.occ.sessions, before_per_100: round(r.before_per_100), after_per_100: round(r.after_per_100), checked_at: now.toISOString() } : null;
        verifyItem(root, r.item.id, { by: r.by, signal, now });
        r.moved = 'verified';
      } else if (r.verdict === 'reopen') {
        reopenItem(root, r.item.id, { now, note: `did not hold after release ${r.item.release ?? ''}: ${r.reason}`.replace(/\s+/g, ' ').trim() });
        r.moved = 'reopened';
      }
      if (r.moved && r.item.release) touched.add(r.item.release);
    }
    for (const version of touched) if (readRelease(root, version)) writeRelease(root, version, {}, { released: renderReleasedBlock(root, version) });
  }
  return { results, applied: apply };
}

const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100);

/** The user's own call, for an item nothing can judge: verified by hand, on the record. */
export function verifyByHand(root, id, reason, { now = new Date() } = {}) {
  const item = readItem(root, id);
  if (item.status !== 'released') throw new QueueError(`${item.id} is ${item.status}; only a released item can be verified`);
  const why = cleanText(reason ?? '', 300).replace(/[<>]/g, '').trim();
  if (!why) throw new QueueError('say why: --reason "what you checked"');
  verifyItem(root, item.id, { by: 'user', now });
  updateItem(root, item.id, {}, { append: `Verified by the user ${now.toISOString().slice(0, 10)}: ${why}` });
  if (item.release && readRelease(root, item.release)) writeRelease(root, item.release, {}, { released: renderReleasedBlock(root, item.release) });
  return readItem(root, item.id);
}

export function describeCheck({ results, applied }) {
  if (!results.length) return 'No released work item is waiting for verification.';
  const mark = { verified: '✔ verified', reopen: '✘ did not work', wait: '… waiting', unmeasurable: '? cannot measure', unverifiable: '? nothing can judge it' };
  const L = [`${plural(results.length, 'released item')}:`];
  for (const r of results) {
    const moved = r.moved ? ` → now ${r.moved}` : '';
    L.push(`  ${r.item.id} · ${label(r.item.title, 70)}${r.item.release ? ` · ${r.item.release}` : ''}`);
    L.push(`    ${mark[r.verdict] ?? r.verdict}${r.by ? ` (${r.by === 'signal' ? 'what users did' : r.by === 'gate' ? 'the release test' : r.by})` : ''}: ${r.reason}${moved}`);
    if (r.note) L.push(`    ${r.note}`);
  }
  const count = (v) => results.filter((r) => r.verdict === v).length;
  L.push('', `${count('verified')} to verify · ${count('reopen')} to reopen · ${count('wait')} waiting · ${count('unmeasurable') + count('unverifiable')} cannot be judged.${applied ? '' : ' Nothing was changed: add --apply to move the items.'}`);
  return L.join('\n');
}
