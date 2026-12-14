import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { McpClient, McpError, checkEndpoint, toolValue } from '../../scripts/lib/mcp-client.mjs';
import { startMockApp } from '../mock-app.mjs';

const servers = [];
const app = async (opts) => {
  const s = await startMockApp(opts);
  servers.push(s);
  return s;
};
after(() => Promise.all(servers.map((s) => s.close())));

const client = (s, extra = {}) => new McpClient({ url: s.url, timeoutMs: 3000, ...extra });
const methods = (s) => s.log.map((l) => l.method);

describe('MCP client: legacy servers (initialize + session)', () => {
  it('handshakes, sends the session and protocol headers, lists and calls tools, then ends the session', async () => {
    const s = await app({ mode: 'legacy' });
    const c = client(s);
    const tools = await c.listTools();
    assert.ok(tools.some((t) => t.name === 'feedback_list'));
    const value = await c.callTool('feedback_list', { status: ['new'] });
    assert.ok(Array.isArray(value.items) && value.items.length >= 3);
    assert.equal(c.mode, 'legacy');
    assert.deepEqual(methods(s).slice(0, 4), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
    const call = s.log.find((l) => l.method === 'tools/call');
    assert.ok(call.headers['mcp-session-id']);
    assert.equal(call.headers['mcp-protocol-version'], '2025-11-25');
    assert.match(call.headers.accept, /application\/json/);
    assert.match(call.headers.accept, /text\/event-stream/);
    await c.close();
    assert.equal(s.sessions.size, 0, 'the session was closed');
    assert.equal(methods(s).at(-1), 'DELETE');
  });

  it('works with a stateless server that issues no session id', async () => {
    const s = await app({ mode: 'stateless' });
    const c = client(s);
    assert.ok((await c.callTool('missing_capabilities_list')).items.length);
    assert.equal(s.log.find((l) => l.method === 'tools/call').headers['mcp-session-id'], undefined);
  });

  it('reads answers delivered as a server-sent event stream, skipping notifications', async () => {
    const s = await app({ mode: 'sse' });
    const c = client(s);
    assert.equal((await c.callTool('friction_list')).items[0].kind, 'rageclick');
  });

  it('starts a new session once when the server has dropped it', async () => {
    const s = await app({ mode: 'legacy' });
    const c = client(s);
    await c.callTool('friction_list');
    s.sessions.clear();
    assert.ok((await c.callTool('friction_list')).items.length);
    assert.equal(methods(s).filter((m) => m === 'initialize').length, 2);
  });
});

describe('MCP client: modern servers (no handshake)', () => {
  it('auto falls back to the modern protocol when initialize is not implemented', async () => {
    const s = await app({ mode: 'modern' });
    const c = client(s);
    assert.ok((await c.callTool('feedback_list')).items.length);
    assert.equal(c.mode, 'modern');
    const call = s.log.find((l) => l.method === 'tools/call');
    assert.equal(call.headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(call.headers['mcp-method'], 'tools/call');
    assert.equal(call.headers['mcp-name'], 'feedback_list');
    assert.equal(call.headers['mcp-session-id'], undefined);
  });

  it('protocol: modern skips the handshake entirely; protocol: legacy does not fall back', async () => {
    const s = await app({ mode: 'modern' });
    await client(s, { protocol: 'modern' }).callTool('friction_list');
    assert.ok(!methods(s).includes('initialize'));
    await assert.rejects(client(s, { protocol: 'legacy' }).callTool('friction_list'), (e) => e instanceof McpError && e.kind === 'http');
  });
});

describe('MCP client: failures say what is wrong', () => {
  it('a rejected token is an auth error; the right token works', async () => {
    const s = await app({ token: 'sekrit' });
    await assert.rejects(client(s).listTools(), (e) => e.kind === 'auth' && !String(e.message).includes('sekrit'));
    await assert.rejects(client(s, { token: 'wrong' }).listTools(), (e) => e.kind === 'auth');
    assert.ok((await client(s, { token: 'sekrit' }).listTools()).length > 5);
  });

  it('never sends a token over plain http to a non-local host', () => {
    assert.throws(() => checkEndpoint('http://example.test/mcp', true), (e) => e.kind === 'config' && /https/.test(e.message));
    assert.doesNotThrow(() => checkEndpoint('https://example.test/mcp', true));
    assert.doesNotThrow(() => checkEndpoint('http://localhost:3000/mcp', true));
    assert.doesNotThrow(() => checkEndpoint('http://127.0.0.1:3000/mcp', true));
    assert.doesNotThrow(() => checkEndpoint('http://example.test/mcp', false));
    assert.throws(() => checkEndpoint('ftp://example.test/mcp', false), (e) => e.kind === 'config');
    assert.throws(() => checkEndpoint('nonsense', false), (e) => e.kind === 'config');
  });

  it('times out within the budget', async () => {
    const s = await app({ delayMs: 400 });
    const started = Date.now();
    await assert.rejects(client(s, { timeoutMs: 120 }).listTools(), (e) => e.kind === 'timeout');
    assert.ok(Date.now() - started < 1500);
  });

  it('reports an unreachable server', async () => {
    const s = await app();
    const url = s.url;
    await s.close();
    servers.splice(servers.indexOf(s), 1);
    await assert.rejects(new McpClient({ url, timeoutMs: 1000 }).listTools(), (e) => e.kind === 'network' && /cannot reach/.test(e.message));
  });

  it('does not follow redirects, because a token must not travel to another place', async () => {
    const s = await app();
    await assert.rejects(new McpClient({ url: `${s.origin}/redirect`, timeoutMs: 1000 }).listTools(), (e) => /redirects/.test(e.message));
  });

  it('separates a tool that failed from a tool that does not exist', async () => {
    const s = await app({ handlers: { friction_list: () => { throw new Error('database is down'); } } });
    const c = client(s);
    await assert.rejects(c.callTool('friction_list'), (e) => e.kind === 'tool' && /database is down/.test(e.message));
    await assert.rejects(c.callTool('no_such_tool'), (e) => e.kind === 'protocol' && /Unknown tool/.test(e.message));
  });

  it('rejects an endpoint that does not speak JSON-RPC', async () => {
    const s = await app();
    await assert.rejects(new McpClient({ url: `${s.origin}/other`, timeoutMs: 1000 }).listTools(), (e) => e instanceof McpError);
  });
});

describe('toolValue', () => {
  it('prefers structured content, then JSON text, then plain text', () => {
    assert.deepEqual(toolValue({ structuredContent: { a: 1 }, content: [{ type: 'text', text: '{"a":2}' }] }), { a: 1 });
    assert.deepEqual(toolValue({ content: [{ type: 'text', text: '{"a":2}' }] }), { a: 2 });
    assert.equal(toolValue({ content: [{ type: 'text', text: 'not json' }] }), 'not json');
    assert.equal(toolValue({}), '');
  });
});
