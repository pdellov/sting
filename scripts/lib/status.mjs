import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadApprovals, isOpen, APPROVAL_TTL_MS } from './approvals.mjs';
import { loadMap } from './areas.mjs';
import { signalsEnabled } from './config.mjs';
import { buildDigest } from './digest.mjs';
import { flakyCounts, loadQuarantine } from './quarantine.mjs';
import { loadQueue, queueCounts, queuedAutoFixes, readGateLog } from './queue.mjs';
import { latestRelease } from './releases.mjs';
import { loadSignalCache, loadSignalState, plainLabel, safeLabel } from './signals.mjs';
import { loadStories, matchesCriticalFlow, normArea } from './stories.mjs';

// `/sting:status`: where the project stands, from what Sting already has on disk. It makes no network
// calls (`--fetch` refreshes the signals first, in the script).

const DAY = 86_400_000;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function gateSummary(entries, now, days = 30) {
  const cutoff = new Date(now.getTime() - days * DAY).toISOString();
  const recent = entries.filter((e) => e.via !== 'cli' && String(e.at ?? '') >= cutoff);
  const bySession = new Map();
  for (const e of recent) {
    if (!['green', 'red', 'released'].includes(e.result)) continue;
    const key = e.session ?? '-';
    bySession.set(key, [...(bySession.get(key) ?? []), e.result]);
  }
  let fixedInSession = 0;
  for (const results of bySession.values()) {
    const firstRed = results.indexOf('red');
    if (firstRed !== -1 && results.slice(firstRed + 1).includes('green')) fixedInSession += 1;
  }
  const count = (r) => recent.filter((e) => e.result === r).length;
  const last = [...recent].reverse().find((e) => ['green', 'red', 'released'].includes(e.result));
  return {
    days,
    green: count('green'),
    red: count('red'),
    released: count('released'),
    skipped: count('skipped'),
    blocked_then_fixed: fixedInSession,
    last: last ? { result: last.result, at: last.at } : null,
  };
}

export function areaCoverage(root, map, stories) {
  const keys = new Map();
  for (const m of map) keys.set(m.key, m.area);
  for (const s of stories) if (s.area && !keys.has(normArea(s.area))) keys.set(normArea(s.area), s.area);
  const rows = [];
  for (const [key, area] of keys) {
    const inArea = stories.filter((s) => normArea(s.area) === key);
    const by = (status) => inArea.filter((s) => s.status === status);
    const approved = by('approved');
    rows.push({
      area,
      mapped: map.some((m) => m.key === key),
      approved: approved.length,
      awaiting_fix: by('awaiting-fix').length,
      proposed: by('proposed').length,
      with_test: approved.filter((s) => existsSync(join(root, s.test))).length,
      critical: inArea.some((s) => s.critical),
    });
  }
  return rows.sort((a, b) => a.area.localeCompare(b.area));
}

export function buildStatus({ root, config, now = new Date() }) {
  const stories = loadStories(root).stories;
  const map = loadMap(root);
  const { items, problems } = loadQueue(root);
  const counts = queueCounts(items);
  const areas = areaCoverage(root, map, stories);

  const flows = config.gate.critical_flows.map((flow) => {
    const matched = stories.filter((s) => matchesCriticalFlow(s, [flow]));
    return { flow, stories: matched.length, approved: matched.filter((s) => s.status === 'approved').length };
  });
  const criticalStories = stories.filter((s) => s.critical);

  const enabled = signalsEnabled(config);
  const cache = loadSignalCache(root);
  const digest = enabled ? buildDigest({ config, cache, items, stories, since: loadSignalState(root).summary_since, now }) : null;

  const open = Object.values(loadApprovals(root).approvals).filter((a) => isOpen(a, now.getTime()));
  const autoItems = items.filter((i) => i.type === 'fix' && i.autonomy === 'auto');
  const latest = latestRelease(root);
  return {
    generated_at: now.toISOString(),
    areas,
    flows,
    critical_stories: criticalStories.length,
    stories: { approved: stories.filter((s) => s.status === 'approved').length, awaiting_fix: stories.filter((s) => s.status === 'awaiting-fix').length, proposed: stories.filter((s) => s.status === 'proposed').length },
    gate: gateSummary(readGateLog(root), now),
    queue: { counts, problems, regressions: digest ? digest.groups.filter((g) => g.regression).length : 0 },
    signals: digest
      ? { enabled: true, open: digest.totals.signals, groups: digest.totals.groups, to_decide: digest.totals.to_decide, fetched: digest.sources.fetched, errors: digest.sources.errors }
      : { enabled: false },
    approvals: open.map((a) => ({ id: a.id, expires: new Date(Date.parse(a.approved_at) + APPROVAL_TTL_MS).toISOString() })),
    autonomy: {
      limits: { files: config.autonomy.small_fix_max_files, lines: config.autonomy.small_fix_max_lines, parallel: config.autonomy.max_parallel },
      queued: queuedAutoFixes(items).map((i) => i.id),
      running: autoItems.filter((i) => i.status === 'in-progress').map((i) => i.id),
      in_pr: items.filter((i) => i.status === 'in-pr').map((i) => ({ id: i.id, pr: i.pr })),
    },
    quarantine: {
      entries: loadQuarantine(root),
      flipping: flakyCounts(root, { windowDays: config.gate.flaky_window_days, now }),
      flaky_after: config.gate.flaky_after,
      window_days: config.gate.flaky_window_days,
    },
    releases: {
      latest: latest ? { version: latest.version, tested_at: latest.data.tested_at ?? null, result: latest.data.result ?? null, against: latest.data.against ?? null, released_at: latest.data.released_at ?? null } : null,
      done_not_released: items.filter((i) => i.status === 'done').length,
      waiting: items.filter((i) => i.status === 'released').map((i) => ({ id: i.id, release: i.release, released_at: i.released_at })),
      verified: items.filter((i) => i.status === 'verified').length,
      min_sessions: config.verification.min_sessions,
    },
  };
}

export function renderStatus(s) {
  const L = [];
  L.push('# Sting status', '');

  L.push('## Coverage');
  const covered = s.areas.filter((a) => a.approved > 0).length;
  L.push(`${covered} of ${plural(s.areas.length, 'area')} ${covered === 1 && s.areas.length === 1 ? 'has' : 'have'} an approved story · ${s.stories.approved} approved, ${s.stories.awaiting_fix} awaiting a fix, ${s.stories.proposed} proposed.`);
  for (const a of s.areas) {
    const tags = [];
    if (a.critical) tags.push('critical');
    if (!a.mapped) tags.push('not in map.md');
    if (a.approved && a.with_test < a.approved) tags.push(`${a.approved - a.with_test} test file${a.approved - a.with_test === 1 ? '' : 's'} missing`);
    const parts = [`${a.approved} approved`];
    if (a.awaiting_fix) parts.push(`${a.awaiting_fix} awaiting fix`);
    if (a.proposed) parts.push(`${a.proposed} proposed`);
    L.push(`- ${safeLabel(a.area, 60)}: ${a.approved || a.awaiting_fix || a.proposed ? parts.join(', ') : 'NO STORIES'}${tags.length ? ` (${tags.join(', ')})` : ''}`);
  }
  if (s.flows.length || s.critical_stories) {
    L.push('', 'Critical flows:');
    for (const f of s.flows) L.push(`- ${safeLabel(f.flow, 40)}: ${f.approved ? `${plural(f.approved, 'approved story', 'approved stories')}` : 'NO APPROVED STORY'}`);
    if (s.critical_stories) L.push(`- ${plural(s.critical_stories, 'story', 'stories')} marked critical`);
  }

  L.push('', `## Gate (last ${s.gate.days} days)`);
  if (!s.gate.green && !s.gate.red && !s.gate.released) L.push('No gate runs recorded yet.');
  else {
    L.push(`${plural(s.gate.green, 'green run')} · ${plural(s.gate.red, 'red run')} · ${s.gate.released} released with red · ${s.gate.skipped} skipped (nothing to run).`);
    L.push(`Blocked and fixed before closing: ${plural(s.gate.blocked_then_fixed, 'session')}.`);
    if (s.gate.last) L.push(`Last result: ${s.gate.last.result} (${String(s.gate.last.at).slice(0, 16).replace('T', ' ')} UTC).`);
  }

  L.push('', '## Work queue');
  const c = s.queue.counts;
  const order = ['proposed', 'approved', 'in-progress', 'in-pr', 'reopened', 'postponed', 'done', 'released', 'verified', 'discarded', 'merged', 'replied'];
  const shown = order.filter((k) => c[k]).map((k) => `${c[k]} ${k}`);
  L.push(shown.length ? shown.join(' · ') : 'Empty.');
  if (s.queue.regressions) L.push(`${plural(s.queue.regressions, 'problem')} came back after being verified as fixed: see /sting:triage.`);
  for (const p of s.queue.problems) L.push(`PROBLEM ${p}`);
  if (s.approvals.length) L.push(`Open approvals: ${s.approvals.map((a) => `${a.id} (until ${a.expires.slice(0, 16).replace('T', ' ')} UTC)`).join(', ')}.`);

  L.push('', '## Signals');
  if (!s.signals.enabled) L.push('No signal source is switched on. Set one up with /sting:module-feedback, /sting:module-mcp-intents or /sting:module-replay.');
  else {
    L.push(`${plural(s.signals.open, 'open signal')} in ${plural(s.signals.groups, 'group')} · ${s.signals.to_decide} need a decision.`);
    const fetched = Object.entries(s.signals.fetched).map(([k, v]) => `${k} ${v.slice(0, 16).replace('T', ' ')}Z`);
    L.push(`Last fetch: ${fetched.length ? fetched.join(' · ') : 'never (run signals.mjs fetch)'}.`);
    for (const [origin, e] of Object.entries(s.signals.errors)) L.push(`PROBLEM ${origin}: ${String(e.message).slice(0, 200)}`);
  }

  L.push('', '## Autonomous fixes');
  const a = s.autonomy;
  if (!a.queued.length && !a.running.length && !a.in_pr.length) L.push('None queued or running. A fix runs on its own only when you allow it while approving it (/sting:triage).');
  else {
    if (a.queued.length) L.push(`Queued, built at the start of the next session: ${a.queued.join(', ')}.`);
    if (a.running.length) L.push(`In progress (a worker, or one that was interrupted: it is resumed at the next start): ${a.running.join(', ')}.`);
    for (const p of a.in_pr) L.push(`Waiting for your review: ${p.id}${p.pr ? ` · ${safeLabel(p.pr, 200)}` : ' · branch only (no pull request could be opened)'}`);
  }
  L.push(`A fix stays small at up to ${plural(a.limits.files, 'file')} and ${plural(a.limits.lines, 'line')}; at most ${a.limits.parallel} run at once. Nothing is ever merged for you.`);

  L.push('', '## Quarantine');
  const q = s.quarantine;
  if (!q.entries.length) L.push('No test is set aside.');
  else {
    L.push(`${plural(q.entries.length, 'test')} set aside: the gate does not run ${q.entries.length === 1 ? 'it' : 'them'}, so ${q.entries.length === 1 ? 'it guards' : 'they guard'} nothing until fixed.`);
    for (const e of q.entries) L.push(`- ${safeLabel(e.story, 40)} › ${plainLabel(e.title, 90)} · since ${e.since} · ${e.item}`);
  }
  if (q.flipping.length) L.push(`Flipped but not set aside yet (${q.flaky_after} flips in ${q.window_days} days sets one aside): ${q.flipping.map((f) => `${safeLabel(f.story, 40)} › ${plainLabel(f.title, 60)} (${f.count})`).join(', ')}.`);

  L.push('', '## Releases');
  const r = s.releases;
  if (!r.latest) L.push('No release recorded yet. /sting:release-test <version> tests one; /sting:release-check follows up after it went out.');
  else {
    const l = r.latest;
    L.push(`Latest: ${safeLabel(l.version, 40)} · ${l.tested_at ? `tested ${l.result === 'pass' ? 'PASS' : 'FAIL'} ${String(l.tested_at).slice(0, 10)}${l.against && l.against !== 'local' ? ` against ${safeLabel(l.against, 80)}` : ''}` : 'not tested'} · ${l.released_at ? `released ${String(l.released_at).slice(0, 10)}` : 'not released'}.`);
  }
  L.push(`${plural(r.done_not_released, 'item')} done and not in a release yet · ${plural(r.waiting.length, 'item')} released and waiting to be checked (${r.min_sessions} sessions after release are needed to judge by what users did) · ${r.verified} verified.`);
  for (const w of r.waiting.slice(0, 10)) L.push(`- ${w.id} · ${safeLabel(w.release ?? '?', 40)} · released ${String(w.released_at ?? '').slice(0, 10)}`);

  L.push('', 'Not available yet: scheduled and night runs (a later milestone).');
  return `${L.join('\n')}\n`;
}
