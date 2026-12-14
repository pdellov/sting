#!/usr/bin/env node
// Signals, from the command line: fetch them from the app and PostHog, show the ranked digest,
// check that the app's modules follow the contract, and write status or reply drafts back to the app.
import { UsageError, parseArgs, readStdinText, rootOrThrow, runCli } from './lib/cli.mjs';
import { checkConformance, renderConformance } from './lib/conformance.mjs';
import { loadConfig, signalsEnabled } from './lib/config.mjs';
import { buildDigest, digestToJson, renderDigest } from './lib/digest.mjs';
import { McpClient, describeError } from './lib/mcp-client.mjs';
import { loadQueue } from './lib/queue.mjs';
import { SIGNAL_STATUSES, cleanText, loadSignalCache, loadSignalState, saveSignalCache, cachedRecords } from './lib/signals.mjs';
import { SOURCE_NAMES, credential, refreshSignals, withSourcesOn } from './lib/sources.mjs';
import { loadStories } from './lib/stories.mjs';

const USAGE = `usage:
  signals.mjs fetch [--only ${SOURCE_NAMES.join(',')}] [--json]
  signals.mjs digest [--no-fetch] [--limit N] [--json]
  signals.mjs check [--enable ${SOURCE_NAMES.join(',')}] [--json]     --enable proves a source before it is switched on; the config is not changed
  signals.mjs set-status <signal-id>... --status triage|planned|resolved|discarded
  signals.mjs reply-draft <signal-id>       JSON on stdin: {"text": "..."}
  common: [--root <dir>]`;

const NOT_CONFIGURED = 'No signal source is switched on. Run /sting:init, or set up a module with /sting:module-feedback, /sting:module-mcp-intents or /sting:module-replay.';

function describeFetch(result, cache) {
  const lines = [];
  for (const [origin, info] of Object.entries(result.origins)) lines.push(`  ${origin}: ${info.count} record${info.count === 1 ? '' : 's'}${info.dropped ? ` (${info.dropped} unusable record${info.dropped === 1 ? '' : 's'} skipped)` : ''}`);
  for (const [origin, message] of Object.entries(result.errors)) lines.push(`  ${origin}: ERROR ${message}`);
  lines.push(`Cache: ${cachedRecords(cache).length} open signals.`);
  return lines.join('\n');
}

async function connect(config, env, timeoutMs = 8000) {
  const { url, token_env: tokenEnv, protocol } = config.signals.source;
  if (config.signals.feedback !== 'module') throw new UsageError('the feedback module is not switched on (signals.feedback: module)');
  if (!url) throw new UsageError('no endpoint: set signals.source.url in .sting/config.yml');
  const token = credential(tokenEnv, env);
  if (token.missing) throw new UsageError(`environment variable ${tokenEnv} is not set (signals.source.token_env)`);
  return new McpClient({ url, token: token.value, protocol, timeoutMs });
}

runCli('signals', USAGE, async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === 'help') return { stdout: USAGE };
  const args = parseArgs(rest, { flags: ['json', 'no-fetch'], options: ['only', 'limit', 'status', 'root', 'enable'] });
  const root = rootOrThrow(args.options.root);
  const { config } = loadConfig(root);
  const env = process.env;

  if (cmd === 'fetch') {
    if (!signalsEnabled(config)) return { stdout: NOT_CONFIGURED };
    const only = args.options.only ? args.options.only.split(',').map((s) => s.trim()) : null;
    const unknown = (only ?? []).filter((s) => !SOURCE_NAMES.includes(s));
    if (unknown.length) throw new UsageError(`unknown source: ${unknown.join(', ')} (known: ${SOURCE_NAMES.join(', ')})`);
    const { cache, result } = await refreshSignals({ root, config, only, env });
    const allFailed = Object.keys(result.errors).length > 0 && !Object.keys(result.origins).length;
    if (args.flags.json) return { code: allFailed ? 1 : 0, stdout: JSON.stringify({ origins: result.origins, errors: result.errors, open_signals: cachedRecords(cache).length }, null, 2) };
    return { code: allFailed ? 1 : 0, stdout: `Fetched ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC\n${describeFetch(result, cache)}` };
  }

  if (cmd === 'digest') {
    const limit = args.options.limit === undefined ? 10 : Number(args.options.limit);
    if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit must be a positive integer');
    if (!signalsEnabled(config)) return { stdout: NOT_CONFIGURED };
    if (!args.flags['no-fetch']) await refreshSignals({ root, config, env });
    const cache = loadSignalCache(root);
    const digest = buildDigest({ config, cache, items: loadQueue(root).items, stories: loadStories(root).stories, since: loadSignalState(root).summary_since });
    return { stdout: args.flags.json ? JSON.stringify(digestToJson(digest, { limit }), null, 2) : renderDigest(digest, { limit }) };
  }

  if (cmd === 'check') {
    // `--enable` checks sources as if they were switched on, so a module is proven before it is switched on for real.
    const enable = args.options.enable ? args.options.enable.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const unknown = enable.filter((s) => !SOURCE_NAMES.includes(s));
    if (unknown.length) throw new UsageError(`unknown source: ${unknown.join(', ')} (known: ${SOURCE_NAMES.join(', ')})`);
    if (enable.includes('friction') && enable.includes('posthog')) throw new UsageError('friction and posthog are two values of signals.replay: enable one of them');
    const result = await checkConformance({ config: withSourcesOn(config, enable), env });
    const note = enable.length ? `Checking ${enable.join(', ')} as if switched on (the config is not changed).\n` : '';
    return { code: result.ok ? 0 : 1, stdout: args.flags.json ? JSON.stringify(result, null, 2) : note + renderConformance(result) };
  }

  if (cmd === 'set-status') {
    const status = String(args.options.status ?? '');
    if (!SIGNAL_STATUSES.includes(status) || status === 'new') throw new UsageError('--status must be one of triage, planned, resolved, discarded');
    if (!args._.length) throw new UsageError('give at least one signal id (see the digest)');
    const cache = loadSignalCache(root);
    const client = await connect(config, env);
    const lines = [];
    let failed = false;
    try {
      for (const id of args._) {
        const rec = cache.records[id];
        if (!rec) {
          lines.push(`  ${id}: unknown signal (not in the cache)`);
          failed = true;
        } else if (!id.startsWith('feedback:')) {
          lines.push(`  ${id}: skipped, only feedback signals have a status in the app`);
        } else {
          try {
            await client.callTool('feedback_set_status', { id: rec.ref, status });
            rec.status = status;
            lines.push(`  ${id}: ${status}`);
          } catch (e) {
            lines.push(`  ${id}: ERROR ${describeError(e)}`);
            failed = true;
          }
        }
      }
    } finally {
      await client.close();
    }
    saveSignalCache(root, cache);
    return { code: failed ? 1 : 0, stdout: `Status in the app:\n${lines.join('\n')}` };
  }

  if (cmd === 'reply-draft') {
    const id = args._[0];
    if (!id) throw new UsageError('give the feedback signal id');
    let body;
    try {
      body = JSON.parse((await readStdinText()) || 'null');
    } catch {
      throw new UsageError('the reply must be JSON on stdin: {"text": "..."}');
    }
    const text = cleanText(body?.text ?? '', 2000);
    if (!text) throw new UsageError('the reply needs a "text"');
    const rec = loadSignalCache(root).records[id];
    if (!rec || !id.startsWith('feedback:')) throw new UsageError(`${id} is not a feedback signal in the cache`);
    const client = await connect(config, env);
    try {
      const out = await client.callTool('reply_draft', { feedback_id: rec.ref, text });
      return { stdout: `Draft saved in the app for ${id}. It is a draft: a person reviews and sends it from there.\n${cleanText(typeof out === 'string' ? out : JSON.stringify(out), 300)}` };
    } catch (e) {
      return { code: 1, stderr: `sting signals: could not save the draft: ${describeError(e)}` };
    } finally {
      await client.close();
    }
  }

  throw new UsageError(`unknown command "${cmd}"`);
});
