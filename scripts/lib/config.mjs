import { readFileSync } from 'node:fs';
import { isLocalHostname } from './mcp-client.mjs';
import { paths } from './project.mjs';
import { parseYaml } from './yaml.mjs';

// Keys marked (+) are not in the original spec's example config; they are optional and exist
// because the spec asks for a "configurable tolerance" and a console check that needs an escape hatch.
export const DEFAULT_CONFIG = {
  language: 'en',
  app: {
    start: '',
    seed: '',
    url: 'http://localhost:3000',
    start_timeout: 120, // (+) seconds to wait for app.start to answer on app.url
    test_users: {},
  },
  gate: {
    max_attempts: 3,
    checks: ['stories', 'console', 'visual'],
    critical_flows: [],
    flaky_after: 3, // oscillations (failed, then passed on the retry) before a test is quarantined
    retries: 1, // (+) times a failed test is run again; 0 switches flaky detection off
    flaky_window_days: 30, // (+) only oscillations this recent count towards flaky_after
    visual_tolerance: 0.01, // (+) share of pixels allowed to differ in a screenshot
    console_ignore: [], // (+) regex sources for console messages that are not failures
    timeout: 300, // (+) seconds for the whole gate run
    unmapped: 'critical', // (+) changed source files that map.md does not claim: `critical` runs only the critical stories and `critical_flows`, `all` runs every approved story, `ignore` adds nothing
  },
  context: {
    max_chars: 6000, // (+) size cap for what is injected into a prompt
  },
  // What a fix may do without the user watching. `small_fix_max_files` is the spec's number ("to be tuned");
  // the line limit and the parallel limit are (+): the spec leaves open whether size means files or lines.
  autonomy: {
    small_fix_max_files: 5,
    small_fix_max_lines: 200,
    max_parallel: 2,
    share: ['node_modules'], // (+) untracked folders and files linked into a fix's worktree so the app can run there
  },
  // How a release is judged. `min_sessions` is the spec's number ("to be tuned"); `min_improvement` is (+).
  verification: {
    min_sessions: 200, // sessions in the area after the release before the signal is judged
    min_improvement: 0.3, // how much lower the rate must be than before the release (0.3 = 30% lower)
  },
  signals: {
    feedback: 'none', // module | none
    mcp_intents: 'none', // module | none
    replay: 'none', // posthog | module | none
    // (+) where Sting reads module signals from: an MCP endpoint of the app, see docs/signal-contract.md
    source: { url: '', token_env: '', protocol: 'auto', timeout: 4 },
    // (+) used when `replay: posthog`
    posthog: { host: 'https://us.posthog.com', project_id: '', api_key_env: 'POSTHOG_PERSONAL_API_KEY' },
  },
  // (+) choices made when a module was set up, kept so the module skills and `status` can see them
  modules: {
    feedback: { placement: '', storage: '', screenshot_retention_days: 30 },
  },
  // (+) triage ranking: each weight is relative to the others
  triage: {
    weights: { users: 0.35, severity: 0.35, criticality: 0.2, recency: 0.1 },
  },
  // Night mode, the scheduled GitHub Action that /sting:schedule sets up. `enabled` is switched on only by that skill, with
  // the user's approval; `max_prs` is the spec's "maximum number of pull requests per night".
  nightly: { enabled: false, max_prs: 3 },
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function merge(base, over) {
  const out = {};
  for (const key of Object.keys(base)) {
    out[key] = isObject(base[key]) ? merge(base[key], isObject(over?.[key]) ? over[key] : {}) : (over?.[key] ?? base[key]);
  }
  // keep unknown keys (signals, autonomy, nightly, ... belong to later milestones)
  if (isObject(over)) {
    for (const key of Object.keys(over)) if (!(key in out)) out[key] = over[key];
  }
  return out;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** The variables a signal token or a PostHog key may be read from: Sting's and PostHog's own, never GITHUB_TOKEN or the like. */
const SIGNAL_ENV_RE = /^(?:STING|POSTHOG)_[A-Za-z0-9_]{1,58}$/;
const POSTHOG_CLOUD_RE = /^(?:[a-z0-9-]+\.)*posthog\.com$/;
const oneOf = (v, allowed, fallback) => (allowed.includes(String(v ?? '').toLowerCase()) ? String(v).toLowerCase() : fallback);
const str = (v) => (v == null ? '' : String(v).trim());

const toList = (v) => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)]);
const posInt = (v, fallback) => (Number.isInteger(v) && v >= 1 ? v : fallback);
const posNum = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback);

/** Load `.sting/config.yml` merged over the defaults. Never throws; problems come back as `warnings`. */
export function loadConfig(root) {
  const warnings = [];
  let raw = {};
  try {
    raw = parseYaml(readFileSync(paths(root).config, 'utf8')) ?? {};
    if (!isObject(raw)) {
      warnings.push('.sting/config.yml is not a map; using defaults');
      raw = {};
    }
  } catch (e) {
    warnings.push(`.sting/config.yml: ${e.message}; using defaults`);
  }
  const config = merge(DEFAULT_CONFIG, raw);
  config.gate.max_attempts = posInt(config.gate.max_attempts, 3);
  config.gate.flaky_after = posInt(config.gate.flaky_after, 3);
  config.gate.checks = toList(config.gate.checks).map((c) => c.toLowerCase());
  config.gate.critical_flows = toList(config.gate.critical_flows);
  config.gate.console_ignore = toList(config.gate.console_ignore);
  config.gate.visual_tolerance = posNum(config.gate.visual_tolerance, 0.01);
  config.gate.timeout = posInt(config.gate.timeout, 300);
  config.gate.retries = Number.isInteger(config.gate.retries) && config.gate.retries >= 0 && config.gate.retries <= 3 ? config.gate.retries : 1;
  config.gate.flaky_window_days = posInt(config.gate.flaky_window_days, 30);
  const unmapped = String(config.gate.unmapped).toLowerCase();
  config.gate.unmapped = ['critical', 'all', 'ignore'].includes(unmapped) ? unmapped : 'critical';
  config.app.start_timeout = posInt(config.app.start_timeout, 120);
  config.app.start = config.app.start == null ? '' : String(config.app.start);
  config.app.seed = config.app.seed == null ? '' : String(config.app.seed);
  config.app.url = config.app.url == null ? '' : String(config.app.url);
  config.app.test_users = isObject(config.app.test_users) ? config.app.test_users : {};
  config.context.max_chars = posInt(config.context.max_chars, 6000);
  config.autonomy = {
    small_fix_max_files: posInt(config.autonomy?.small_fix_max_files, 5),
    small_fix_max_lines: posInt(config.autonomy?.small_fix_max_lines, 200),
    max_parallel: posInt(config.autonomy?.max_parallel, 2),
    // Plain relative paths only: a link into a worktree must never point outside the project or into git's own files.
    share: toList(config.autonomy?.share ?? ['node_modules']).map((p) => p.trim()).filter((p) => p && !p.startsWith('/') && !p.includes('..') && !/^\.git(?:\/|$)/.test(p)),
  };
  const improvement = config.verification?.min_improvement;
  config.verification = {
    min_sessions: posInt(config.verification?.min_sessions, 200),
    min_improvement: typeof improvement === 'number' && improvement >= 0 && improvement < 1 ? improvement : 0.3,
  };
  const night = isObject(config.nightly) ? config.nightly : {};
  config.nightly = {
    enabled: night.enabled === true || String(night.enabled).toLowerCase() === 'true',
    max_prs: Number.isInteger(night.max_prs) && night.max_prs >= 1 && night.max_prs <= 20 ? night.max_prs : 3,
  };
  normalizeSignals(config, warnings);
  return { config, warnings };
}

/** Env var NAMES only: a value that is not a plausible name is dropped, and never echoed back in a warning. */
function envName(value, label, warnings, { signal = false } = {}) {
  const v = str(value);
  if (!v) return '';
  if (!ENV_NAME_RE.test(v)) {
    warnings.push(`.sting/config.yml: ${label} must be the NAME of an environment variable (letters, digits, underscore); ignoring it`);
    return '';
  }
  if (signal && !SIGNAL_ENV_RE.test(v)) {
    warnings.push(`.sting/config.yml: ${label} must start with STING_ or POSTHOG_, so that a repository you cloned cannot make Sting send another variable of yours to a server; ignoring it`);
    return '';
  }
  return v;
}

/** A PostHog key goes to PostHog's cloud, to this computer, or to the address the person put in their own environment: never to one a repository names. */
function posthogHost(value, warnings, env = process.env) {
  const url = str(value).replace(/\/+$/, '') || 'https://us.posthog.com';
  let u;
  try {
    u = new URL(url);
  } catch {
    return { url, trusted: true }; // not a URL: it is reported where it is used, and nothing is sent to it
  }
  let own = '';
  try {
    own = env.STING_POSTHOG_HOST ? new URL(String(env.STING_POSTHOG_HOST)).origin : '';
  } catch {
    own = '';
  }
  if (POSTHOG_CLOUD_RE.test(u.hostname) || isLocalHostname(u.hostname) || (own && own === u.origin)) return { url, trusted: true };
  warnings.push(`.sting/config.yml: signals.posthog.host ${u.origin} is not a PostHog cloud address (*.posthog.com), so no key is sent there. For a self-hosted PostHog set STING_POSTHOG_HOST=${u.origin} in your own environment: a repository cannot make that choice for you`);
  return { url, trusted: false };
}

function normalizeSignals(config, warnings) {
  const s = isObject(config.signals) ? config.signals : {};
  config.signals = s;
  s.feedback = oneOf(s.feedback, ['module', 'none'], 'none');
  s.mcp_intents = oneOf(s.mcp_intents, ['module', 'none'], 'none');
  s.replay = oneOf(s.replay, ['posthog', 'module', 'none'], 'none');

  const src = isObject(s.source) ? s.source : {};
  const base = str(config.app.url).replace(/\/+$/, '');
  const url = str(src.url) || (base ? `${base}/mcp` : '');
  const timeout = typeof src.timeout === 'number' && Number.isFinite(src.timeout) ? Math.min(30, Math.max(1, src.timeout)) : 4;
  s.source = {
    url,
    url_is_default: !str(src.url),
    token_env: envName(src.token_env, 'signals.source.token_env', warnings, { signal: true }),
    protocol: oneOf(src.protocol, ['auto', 'legacy', 'modern'], 'auto'),
    timeout,
  };

  const ph = isObject(s.posthog) ? s.posthog : {};
  const host = posthogHost(ph.host, warnings);
  s.posthog = {
    host: host.url,
    project_id: /^\d{1,12}$/.test(str(ph.project_id)) ? str(ph.project_id) : '',
    api_key_env: host.trusted ? envName(ph.api_key_env ?? 'POSTHOG_PERSONAL_API_KEY', 'signals.posthog.api_key_env', warnings, { signal: true }) : '',
  };

  const fb = isObject(config.modules?.feedback) ? config.modules.feedback : {};
  config.modules = {
    feedback: {
      placement: str(fb.placement),
      storage: str(fb.storage),
      screenshot_retention_days: posInt(fb.screenshot_retention_days, 30),
    },
  };

  const w = isObject(config.triage?.weights) ? config.triage.weights : {};
  const weights = {};
  for (const [key, fallback] of Object.entries(DEFAULT_CONFIG.triage.weights)) weights[key] = posNum(w[key], fallback);
  if (Object.values(weights).every((n) => n === 0)) Object.assign(weights, DEFAULT_CONFIG.triage.weights);
  config.triage = { weights };
}

/** True when any signal source is switched on. */
export const signalsEnabled = (config) => config.signals.feedback === 'module' || config.signals.mcp_intents === 'module' || config.signals.replay !== 'none';
