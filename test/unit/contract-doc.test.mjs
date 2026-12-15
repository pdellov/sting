import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { checkConformance } from '../../scripts/lib/conformance.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { validateWireRecord, SOURCES, SIGNAL_STATUSES } from '../../scripts/lib/signals.mjs';
import { MODULES, SHARED_TOOLS, fetchSignals } from '../../scripts/lib/sources.mjs';
import { PLUGIN, cleanup, tmpProject } from '../helpers.mjs';

// docs/signal-contract.md is what the module skills build against. These tests keep it honest: the
// example validates, the tool tables match the code, and the reference handler really works.

const doc = readFileSync(join(PLUGIN, 'docs/signal-contract.md'), 'utf8');
const blocks = (lang) => [...doc.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]*?)```', 'g'))].map((m) => m[1]);

let server;
let url;
const TOKEN = ['doc', 'test', 'value'].join('-');

before(async () => {
  const code = blocks('js').find((b) => b.startsWith('// sting:reference-handler'));
  assert.ok(code, 'the reference handler block is in the document');
  const dir = tmpProject();
  const file = join(dir, 'handler.mjs');
  writeFileSync(file, code);
  const { createStingServer } = await import(pathToFileURL(file).href);

  const store = [
    { id: 'fb_1', source: 'feedback', area: '/recipes', kind: 'bug', text: 'cannot save', user_id: 'u1', first_seen: '2026-12-12T10:00:00Z', last_seen: '2026-12-12T10:00:00Z', status: 'new' },
  ];
  const props = (o) => ({ type: 'object', properties: o });
  const tools = {
    feedback_list: { admin: true, description: 'list', inputSchema: props({ since: { type: 'string' }, status: { type: 'array' }, limit: { type: 'integer' } }), run: async () => ({ items: store }) },
    feedback_get: { admin: true, description: 'get', inputSchema: props({ id: { type: 'string' } }), run: async ({ id }) => store.find((s) => s.id === id) ?? null },
    feedback_set_status: { admin: true, description: 'set', inputSchema: props({ id: { type: 'string' }, status: { type: 'string' } }), run: async ({ id, status }) => { store.find((s) => s.id === id).status = status; return { ok: true }; } },
    explode: { admin: true, description: 'fails', inputSchema: props({}), run: async () => { throw new Error('boom'); } },
  };
  server = createStingServer(tools);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/mcp`;
  process.env.STING_ADMIN_TOKEN = TOKEN;
});
after(async () => {
  delete process.env.STING_ADMIN_TOKEN;
  server?.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  cleanup();
});

describe('signal-contract.md', () => {
  it('its example record is valid, and its field tables agree with the code', () => {
    const example = JSON.parse(blocks('json')[0]);
    assert.deepEqual(validateWireRecord(example), []);
    for (const s of SOURCES) assert.ok(doc.includes(`\`${s}\``), `source ${s} is documented`);
    for (const s of SIGNAL_STATUSES) assert.ok(doc.includes(`\`${s}\``), `status ${s} is documented`);
  });

  it('documents exactly the tools Sting calls and requires', () => {
    // only the rows of tables whose header starts with "tool", not the field table of §1
    const documented = new Set();
    let inToolTable = false;
    for (const line of doc.split('\n')) {
      if (/^\| tool \|/.test(line)) inToolTable = true;
      else if (!line.startsWith('|')) inToolTable = false;
      else if (inToolTable) {
        const m = /^\| `([a-z_]+)` \|/.exec(line);
        if (m) documented.add(m[1]);
      }
    }
    assert.ok(documented.size >= 9, `found ${[...documented]}`);
    const used = new Set([...Object.values(MODULES).flatMap((m) => [...m.required, ...m.recommended]), ...SHARED_TOOLS]);
    for (const tool of used) assert.ok(documented.has(tool), `${tool} is in the contract`);
    for (const tool of documented) assert.ok(used.has(tool), `${tool} in the contract is known to Sting`);
  });

  it('the reference handler passes `signals check` and serves `signals fetch`', async () => {
    const config = loadConfig(tmpProject({ config: `signals:\n  feedback: module\n  source:\n    url: "${url}"\n    token_env: STING_DOC_TOKEN\n` })).config;
    const check = await checkConformance({ config, env: { STING_DOC_TOKEN: TOKEN } });
    assert.equal(check.ok, true, JSON.stringify(check.checks.filter((c) => c.level !== 'ok')));
    assert.ok(check.checks.some((c) => c.module === 'feedback' && /feedback_list returned 1 record, all in the shared format/.test(c.message)));

    const fetched = await fetchSignals({ config, env: { STING_DOC_TOKEN: TOKEN } });
    assert.deepEqual(fetched.errors, {});
    assert.deepEqual(fetched.records.map((r) => r.id), ['feedback:fb_1']);
  });

  it('the reference handler refuses callers without the token, and fails closed when none is configured', async () => {
    const config = loadConfig(tmpProject({ config: `signals:\n  feedback: module\n  source:\n    url: "${url}"\n    token_env: STING_DOC_TOKEN\n` })).config;
    const wrong = await checkConformance({ config, env: { STING_DOC_TOKEN: 'nope' } });
    assert.match(wrong.checks[0].message, /rejected the credentials/);
    process.env.STING_ADMIN_TOKEN = '';
    try {
      const closed = await checkConformance({ config, env: { STING_DOC_TOKEN: TOKEN } });
      assert.match(closed.checks[0].message, /rejected the credentials/, 'no server token: nobody is admin');
    } finally {
      process.env.STING_ADMIN_TOKEN = TOKEN;
    }
  });

  it('the reference handler writes status back, reports tool failures as errors and unknown things as protocol errors', async () => {
    const config = loadConfig(tmpProject({ config: `signals:\n  feedback: module\n  source:\n    url: "${url}"\n    token_env: STING_DOC_TOKEN\n` })).config;
    const { McpClient } = await import('../../scripts/lib/mcp-client.mjs');
    const c = new McpClient({ url, token: TOKEN, timeoutMs: 3000 });
    assert.deepEqual(await c.callTool('feedback_set_status', { id: 'fb_1', status: 'planned' }), { ok: true });
    assert.equal((await c.callTool('feedback_get', { id: 'fb_1' })).status, 'planned');
    await assert.rejects(c.callTool('explode'), (e) => e.kind === 'tool' && /boom/.test(e.message));
    await assert.rejects(c.callTool('nothing'), (e) => e.kind === 'protocol' && /Unknown tool/.test(e.message));
    await assert.rejects(c.request('resources/list'), (e) => /Method not found/.test(e.message));
    assert.ok(config);
  });
});
