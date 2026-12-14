import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { cleanup, tmpProject } from '../helpers.mjs';

after(cleanup);

const load = (yaml) => loadConfig(tmpProject({ config: yaml })).config;

describe('autonomy and verification settings', () => {
  it('have safe defaults when the config says nothing', () => {
    const c = load('language: en\n');
    assert.deepEqual(c.autonomy, { small_fix_max_files: 5, small_fix_max_lines: 200, max_parallel: 2, share: ['node_modules'] });
    assert.deepEqual(c.verification, { min_sessions: 200, min_improvement: 0.3 });
    assert.deepEqual([c.gate.flaky_after, c.gate.retries, c.gate.flaky_window_days], [3, 1, 30]);
    assert.equal(c.gate.unmapped, 'critical');
  });

  it('take what the user wrote', () => {
    const c = load('autonomy:\n  small_fix_max_files: 8\n  small_fix_max_lines: 500\n  max_parallel: 1\n  share: [node_modules, .env]\nverification:\n  min_sessions: 50\n  min_improvement: 0.5\ngate:\n  flaky_after: 5\n  retries: 2\n  flaky_window_days: 14\n');
    assert.deepEqual(c.autonomy, { small_fix_max_files: 8, small_fix_max_lines: 500, max_parallel: 1, share: ['node_modules', '.env'] });
    assert.deepEqual(c.verification, { min_sessions: 50, min_improvement: 0.5 });
    assert.deepEqual([c.gate.flaky_after, c.gate.retries, c.gate.flaky_window_days], [5, 2, 14]);
  });

  it('fall back to the defaults for a value that makes no sense, instead of switching a safeguard off', () => {
    const c = load('autonomy:\n  small_fix_max_files: 0\n  small_fix_max_lines: -3\n  max_parallel: lots\nverification:\n  min_sessions: 0\n  min_improvement: 1.5\ngate:\n  flaky_after: 0\n  retries: 9\n  flaky_window_days: 0\n');
    assert.deepEqual(c.autonomy, { small_fix_max_files: 5, small_fix_max_lines: 200, max_parallel: 2, share: ['node_modules'] });
    assert.deepEqual(c.verification, { min_sessions: 200, min_improvement: 0.3 });
    assert.deepEqual([c.gate.flaky_after, c.gate.retries, c.gate.flaky_window_days], [3, 1, 30]);
    assert.equal(load('verification:\n  min_improvement: -0.2\n').verification.min_improvement, 0.3);
    assert.equal(load('verification:\n  min_improvement: 0\n').verification.min_improvement, 0, 'any improvement at all is a choice the user may make');
  });

  it('gate.unmapped is critical unless the user chose all or ignore; a value that makes no sense is the default', () => {
    assert.equal(load('language: en\n').gate.unmapped, 'critical');
    for (const v of ['all', 'ignore', 'critical']) assert.equal(load(`gate:\n  unmapped: ${v}\n`).gate.unmapped, v);
    assert.equal(load('gate:\n  unmapped: ALL\n').gate.unmapped, 'all');
    assert.equal(load('gate:\n  unmapped: sometimes\n').gate.unmapped, 'critical');
    assert.equal(load('gate:\n  unmapped: ""\n').gate.unmapped, 'critical');
  });

  it('allows switching flaky detection off with retries: 0', () => {
    assert.equal(load('gate:\n  retries: 0\n').gate.retries, 0);
  });

  it('only links plain relative paths into a worktree: nothing absolute, nothing that climbs out, nothing of git\'s', () => {
    const c = load('autonomy:\n  share: [node_modules, /etc, ../secrets, "a/../../b", .git, .git/hooks, .env, " vendor "]\n');
    assert.deepEqual(c.autonomy.share, ['node_modules', '.env', 'vendor']);
    assert.deepEqual(load('autonomy:\n  share: []\n').autonomy.share, [], 'an empty list means share nothing');
    assert.deepEqual(load('autonomy:\n  share: .env\n').autonomy.share, ['.env'], 'a single value is a list of one');
  });

  it('survive a config that cannot be read, with a warning, and never throw', () => {
    const { config, warnings } = loadConfig(tmpProject({ config: 'autonomy: [unclosed\n  max_parallel: 9\n' }));
    assert.equal(config.autonomy.max_parallel, 2);
    assert.ok(warnings.length > 0);
    const none = loadConfig(tmpProject({ config: 'language: en\n' }));
    assert.deepEqual(none.warnings, []);
  });
});
