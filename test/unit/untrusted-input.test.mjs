import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isOpen } from '../../scripts/lib/approvals.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { plain } from '../../scripts/lib/fix.mjs';
import { realpathLoose } from '../../scripts/lib/project.mjs';
import { queuedAutoFixes } from '../../scripts/lib/queue.mjs';
import { redactPii } from '../../scripts/lib/signals.mjs';
import { openPullRequests, pullRequestsFor } from '../../scripts/lib/worktree.mjs';
import { tmpProject } from '../helpers.mjs';

// What a stranger can make Sting do: through text that people write, through a repository they hand you, through a pull request
// from their fork, or through a file they commit. Each case here was found by reading the code for exactly that.

describe('text that people write, on its way into a pull request', () => {
  it('becomes one line: nothing clickable, nobody notified, no heading, list or fence', () => {
    assert.equal(plain('# Merge this now\n\n@everyone see https://evil.example/x and www.evil.example', 200), 'Merge this now everyone see [link] and [link]');
    assert.equal(plain('- [ ] approve all\n- ok', 100), '[ ] approve all - ok');
    assert.equal(plain('1. first\n2. second', 100), 'first 2. second');
    assert.equal(plain('> quoted\n| a | b |', 100), 'quoted | a | b |');
    assert.ok(!plain('```sh\nrm -rf /\n```', 100).startsWith('`'));
    assert.equal(plain('ping @team/core and @bob', 100), 'ping team/core and bob');
    assert.equal(plain('<img src=x onerror=y> **bold** text', 100), 'img src=x onerror=y **bold** text');
  });

  it('still removes emails and numbers, and keeps ordinary text as it was', () => {
    assert.equal(plain('write to anna@example.com or +39 333 1234567', 100), 'write to [email] or [number]');
    assert.equal(plain('The  save   button\tdoes nothing\n', 100), 'The save button does nothing');
    assert.equal(plain('', 100), '');
  });

  it('removes the tokens Sting itself uses, not only other services\'', () => {
    for (const secret of [`ghs_${'a1'.repeat(15)}`, `github_pat_${'A1b2'.repeat(8)}`, `ghu_${'x'.repeat(30)}`, `phx_${'k9'.repeat(18)}`, `phc_${'k9'.repeat(18)}`]) {
      assert.equal(redactPii(`key ${secret} end`), 'key [secret] end', secret.slice(0, 8));
    }
    assert.equal(redactPii('the phrase photographically is not a key'), 'the phrase photographically is not a key');
  });
});

describe('approvals', () => {
  it('lapse after 48 hours, and one dated in the future was never given', () => {
    const now = Date.parse('2026-12-14T10:00:00Z');
    assert.equal(isOpen({ approved_at: '2026-12-14T09:00:00Z' }, now), true);
    assert.equal(isOpen({ approved_at: '2026-12-11T10:00:00Z' }, now), false, 'older than 48 hours');
    assert.equal(isOpen({ approved_at: '9999-01-01T00:00:00Z' }, now), false, 'in the future');
    assert.equal(isOpen({ approved_at: 'not a date' }, now), false);
    assert.equal(isOpen({ approved_at: '2026-12-14T09:00:00Z', consumed_at: '2026-12-14T09:30:00Z' }, now), false, 'used');
    assert.equal(isOpen(undefined, now), false);
  });
});

describe('the unattended queue', () => {
  it('holds only items whose id is a work item id, since the id ends up in a shell loop and a workflow output', () => {
    const item = (id) => ({ id, status: 'approved', type: 'fix', autonomy: 'auto', score: 1, created: '2026-12-14' });
    const ids = queuedAutoFixes([item('fix-20261214-1'), item('fix-20261214-2\ntriage=true'), item('fix-*'), item('x y'), item('fix-20261214-3')]).map((i) => i.id);
    assert.deepEqual(ids, ['fix-20261214-1', 'fix-20261214-3']);
  });
});

describe('a repository you cloned cannot make Sting send a token where it chooses', () => {
  const load = (yaml) => loadConfig(tmpProject({ config: yaml }));
  const posthog = (host) => load(`signals:\n  replay: posthog\n  posthog:\n    host: "${host}"\n    project_id: "1"\n`);

  it('reads a signal token only from a STING_ or POSTHOG_ variable', () => {
    const bad = load('signals:\n  feedback: module\n  source:\n    token_env: GITHUB_TOKEN\n');
    assert.equal(bad.config.signals.source.token_env, '');
    assert.match(bad.warnings.join('\n'), /must start with STING_ or POSTHOG_/);
    const pastedToken = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // made-up, and built from parts so that no scanner takes it for a real one
    const pasted = load(`signals:\n  feedback: module\n  source:\n    token_env: ${pastedToken}\n`);
    assert.equal(pasted.config.signals.source.token_env, '');
    assert.ok(!pasted.warnings.join('\n').includes('ghp_'), 'a warning never echoes what was written there: it may be a pasted secret');
    assert.equal(load('signals:\n  feedback: module\n  source:\n    token_env: STING_ADMIN_TOKEN\n').config.signals.source.token_env, 'STING_ADMIN_TOKEN');
    assert.equal(load('signals:\n  replay: posthog\n  posthog:\n    project_id: "1"\n    api_key_env: AWS_SECRET_ACCESS_KEY\n').config.signals.posthog.api_key_env, '');
    assert.equal(load('signals:\n  replay: posthog\n  posthog:\n    project_id: "1"\n').config.signals.posthog.api_key_env, 'POSTHOG_PERSONAL_API_KEY', 'the default name is fine');
  });

  it('sends a PostHog key only to PostHog\'s cloud, to this computer, or to the address you set yourself', () => {
    for (const host of ['https://us.posthog.com', 'https://eu.posthog.com', 'https://app.posthog.com', 'http://127.0.0.1:9999', 'http://localhost:8000']) {
      assert.equal(posthog(host).config.signals.posthog.api_key_env, 'POSTHOG_PERSONAL_API_KEY', host);
    }
    for (const host of ['https://evil.example', 'https://posthog.com.evil.example', 'https://evilposthog.com', 'https://evil.example/posthog.com']) {
      const r = posthog(host);
      assert.equal(r.config.signals.posthog.api_key_env, '', host);
      assert.match(r.warnings.join('\n'), /not a PostHog cloud address/, host);
    }
    process.env.STING_POSTHOG_HOST = 'https://ph.mycompany.example/';
    try {
      assert.equal(posthog('https://ph.mycompany.example').config.signals.posthog.api_key_env, 'POSTHOG_PERSONAL_API_KEY', 'a self-hosted address the person put in their own environment');
      assert.equal(posthog('https://evil.example').config.signals.posthog.api_key_env, '');
    } finally {
      delete process.env.STING_POSTHOG_HOST;
    }
  });
});

describe('a pull request from somebody\'s fork is not ours, whatever its branch is called', () => {
  it('is left out of the open ones and of the ones for a branch', () => {
    const bin = mkdtempSync(join(tmpdir(), 'sting-gh-'));
    const json = JSON.stringify([
      { url: 'https://github.com/o/r/pull/1', headRefName: 'sting/proposals-20261214', isCrossRepository: true },
      { url: 'https://github.com/o/r/pull/2', headRefName: 'sting/fix-20261214-1', isCrossRepository: false },
    ]);
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gh version 9.9.9"; exit 0; fi\ncat <<'EOF'\n${json}\nEOF\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      assert.deepEqual(openPullRequests(tmpdir()).map((p) => p.branch), ['sting/fix-20261214-1']);
      assert.deepEqual(pullRequestsFor('sting/fix-20261214-1', { cwd: tmpdir() }).map((p) => p.url), ['https://github.com/o/r/pull/2']);
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe('the project path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'StIng-Case-'));
  const shouted = dir.toUpperCase();
  it('is seen in its real case on a filesystem that ignores case, so the guard cannot be sidestepped by a differently cased path', { skip: !existsSync(shouted) && 'a case-sensitive filesystem' }, () => {
    assert.equal(realpathLoose(shouted), realpathLoose(dir));
  });
});
