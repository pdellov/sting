// Test doubles: a mock app MCP server that exposes the signal tools, and a mock PostHog query API.
// Both listen on a free local port and keep a log of what they were asked.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const iso = (daysAgo, hours = 0) => new Date(Date.now() - daysAgo * 86_400_000 - hours * 3_600_000).toISOString();

/**
 * Aggregated records for a window: with `since`/`until` only the records last seen inside it (a test says
 * when each was "last seen" to place it before or after a release); without them, all of them.
 */
function windowed(records, { since, until } = {}) {
  if (!since && !until) return records;
  return records.filter((r) => (!since || !(Date.parse(r.last_seen) < Date.parse(since))) && (!until || Date.parse(r.last_seen) < Date.parse(until)));
}

/** `data.sessions`: a number (the same for every window), a function (since, until) => number, or a list of { at, count }. */
function sessionsIn(sessions, since, until) {
  if (typeof sessions === 'number') return sessions;
  if (typeof sessions === 'function') return sessions(since, until);
  if (Array.isArray(sessions)) {
    return sessions.filter((s) => (!since || Date.parse(s.at) >= Date.parse(since)) && (!until || Date.parse(s.at) < Date.parse(until))).reduce((n, s) => n + s.count, 0);
  }
  return 0;
}

export function defaultData() {
  return {
    feedback: [
      { id: 'fb_1', source: 'feedback', area: '/recipes', kind: 'bug', text: "The Save button does nothing when I use my tablet", user_id: 'u1', role: 'member', evidence: ['https://app.example.test/admin/feedback/fb_1'], first_seen: iso(1), last_seen: iso(1), status: 'new' },
      { id: 'fb_2', source: 'feedback', area: '/recipes', kind: 'bug', text: 'Tapping Save on my tablet does nothing', user_id: 'u2', role: 'member', first_seen: iso(0, 5), last_seen: iso(0, 5), status: 'new' },
      { id: 'fb_3', source: 'feedback', area: '/reports', kind: 'idea', text: 'Please add CSV export', user_id: 'u3', role: 'admin', first_seen: iso(2), last_seen: iso(2), status: 'new' },
      { id: 'fb_4', source: 'feedback', area: '/reports', kind: 'bug', text: 'old and already resolved', user_id: 'u4', role: 'admin', first_seen: iso(9), last_seen: iso(9), status: 'resolved' },
    ],
    missing: [{ id: 'm1', source: 'mcp', area: 'mcp:export_recipes', kind: 'missing-capability', text: "export my favourite recipes as a printable PDF", count: 4, users: 2, first_seen: iso(5), last_seen: iso(1) }],
    intents: [{ id: 'i1', source: 'mcp', area: 'mcp:list_entries', kind: 'tool-error', text: 'invalid date range', count: 3, users: 1, first_seen: iso(3), last_seen: iso(2) }],
    friction: [{ id: 'r1', source: 'behavior', area: '/recipes', kind: 'rageclick', text: '12 rage clicks on Save', count: 12, users: 5, first_seen: iso(4), last_seen: iso(0, 2) }],
  };
}

function tool(name, properties = {}, required = []) {
  return { name, description: `${name} (mock)`, inputSchema: { type: 'object', properties, required } };
}

export function defaultTools({ contextArg = true } = {}) {
  const ctx = contextArg ? { context: { type: 'string', description: 'why you call this tool' } } : {};
  return [
    tool('feedback_list', { since: { type: 'string' }, status: { type: 'array' }, limit: { type: 'integer' } }),
    tool('feedback_get', { id: { type: 'string' } }, ['id']),
    tool('feedback_set_status', { id: { type: 'string' }, status: { type: 'string' } }, ['id', 'status']),
    tool('reply_draft', { feedback_id: { type: 'string' }, text: { type: 'string' } }, ['feedback_id', 'text']),
    tool('changelog_draft', { text: { type: 'string' }, notification: { type: 'string' }, feedback_ids: { type: 'array' }, approved: { type: 'boolean' } }, ['text']),
    tool('sessions_count', { since: { type: 'string' }, until: { type: 'string' } }),
    tool('intents_list', { days: { type: 'integer' }, since: { type: 'string' }, until: { type: 'string' }, limit: { type: 'integer' } }),
    tool('missing_capabilities_list', { days: { type: 'integer' }, since: { type: 'string' }, until: { type: 'string' }, limit: { type: 'integer' } }),
    tool('report_missing_capability', { intent: { type: 'string' }, reason: { type: 'string' }, ...ctx }, ['intent']),
    tool('friction_list', { days: { type: 'integer' }, since: { type: 'string' }, until: { type: 'string' }, limit: { type: 'integer' } }),
    tool('list_projects', { ...ctx }),
  ];
}

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

/**
 * mode: 'legacy' (initialize + session id), 'stateless' (initialize accepted, no session needed),
 *       'sse' (legacy, answers as text/event-stream), 'modern' (no handshake, header-routed).
 * token: when set, requests need `Authorization: Bearer <token>`.
 */
export async function startMockApp({ mode = 'legacy', token = null, data = defaultData(), tools = defaultTools(), delayMs = 0, handlers = {} } = {}) {
  const sessions = new Set();
  const log = [];
  const toolHandlers = {
    feedback_list: ({ status, since } = {}) => ({
      items: data.feedback.filter((f) => (!status || status.includes(f.status ?? 'new') || f.status === 'resolved') && (!since || !(Date.parse(f.last_seen) < Date.parse(since)))),
    }),
    feedback_get: ({ id }) => data.feedback.find((f) => f.id === id) ?? null,
    feedback_set_status: ({ id, status }) => {
      const f = data.feedback.find((x) => x.id === id);
      if (f) f.status = status;
      return { ok: Boolean(f) };
    },
    reply_draft: ({ feedback_id: id, text }) => ({ ok: true, draft: { id, text } }),
    changelog_draft: (args) => {
      (data.changelog ??= []).push(args);
      return { ok: true, draft: { text: args.text } };
    },
    sessions_count: ({ since, until } = {}) => ({ count: sessionsIn(data.sessions, since, until) }),
    intents_list: (a) => ({ items: windowed(data.intents, a) }),
    missing_capabilities_list: (a) => ({ items: windowed(data.missing, a) }),
    report_missing_capability: ({ intent }) => {
      data.missing.push({ id: `m${data.missing.length + 1}`, source: 'mcp', area: 'mcp', kind: 'missing-capability', text: intent, count: 1, users: 1, first_seen: iso(0), last_seen: iso(0) });
      return { ok: true };
    },
    friction_list: (a) => ({ items: windowed(data.friction, a) }),
    list_projects: () => ({ items: [] }),
    ...handlers,
  };

  const server = createServer(async (req, res) => {
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (req.url === '/redirect') return reply(307, undefined, { location: '/mcp' });
    if (req.url !== '/mcp') return reply(404, { error: 'not here' });
    const authorized = !token || req.headers.authorization === `Bearer ${token}`;
    const raw = await readBody(req);
    let msg = {};
    try {
      msg = JSON.parse(raw || '{}');
    } catch {
      /* not JSON */
    }
    log.push({ method: req.method === 'DELETE' ? 'DELETE' : msg.method, tool: msg.params?.name, args: msg.params?.arguments, headers: { ...req.headers }, authorized });
    if (!authorized) return reply(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });

    if (req.method === 'DELETE') {
      sessions.delete(req.headers['mcp-session-id']);
      return reply(204);
    }
    if (req.method !== 'POST') return reply(405, { error: 'method not allowed' });

    const rpc = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const err = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    const send = (status, body, headers = {}) => {
      if (mode === 'sse' && status === 200) {
        res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'hello' } })}\n\n`);
        res.write(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
        return res.end();
      }
      return reply(status, body, headers);
    };

    if (mode === 'modern') {
      if (msg.method === 'initialize') return reply(404, err(-32601, 'Method not found'));
      if (req.headers['mcp-protocol-version'] !== '2026-07-28') return reply(400, err(-32022, 'Unsupported protocol version'));
      if (req.headers['mcp-method'] !== msg.method) return reply(400, err(-32020, 'header mismatch'));
    } else if (msg.method === 'initialize') {
      const headers = {};
      if (mode !== 'stateless') {
        const sid = randomUUID();
        sessions.add(sid);
        headers['mcp-session-id'] = sid;
      }
      return send(200, rpc({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'mock-app', version: '1.0.0' } }), headers);
    } else if (msg.method === 'notifications/initialized') {
      return reply(202);
    } else if (mode !== 'stateless') {
      const sid = req.headers['mcp-session-id'];
      if (!sid) return reply(400, err(-32000, 'Bad Request: missing session id'));
      if (!sessions.has(sid)) return reply(404, err(-32001, 'Session not found'));
    }

    const done = (result) => send(200, rpc(mode === 'modern' ? { resultType: 'complete', ...result } : result));
    if (msg.method === 'tools/list') return done({ tools });
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const fn = toolHandlers[name];
      if (!fn || !tools.some((t) => t.name === name)) return send(200, err(-32602, `Unknown tool: ${name}`));
      try {
        const value = await fn(msg.params?.arguments ?? {});
        return done({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false });
      } catch (e) {
        return done({ content: [{ type: 'text', text: String(e.message) }], isError: true });
      }
    }
    return send(200, err(-32601, `Method not found: ${msg.method}`));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    origin: `http://127.0.0.1:${port}`,
    port,
    data,
    log,
    sessions,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

/** A PostHog-like query endpoint: POST /api/projects/:id/query/ with a Bearer key. */
export async function startMockPosthog({ key = 'phx_test_key', rows = null, status = 200, respond = null } = {}) {
  const log = [];
  const defaultRows = [
    ['$rageclick', '/recipes', 12, 5, iso(4), iso(0, 3)],
    ['$dead_click', '/recipes', 7, 3, iso(6), iso(1)],
    ['$exception', '/reports', 3, 2, iso(2), iso(1)],
  ];
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    log.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end('{"detail":"Authentication credentials were not provided."}');
    }
    if (!/^\/api\/projects\/\d+\/query\/$/.test(req.url)) {
      res.writeHead(404);
      return res.end();
    }
    // `respond(query)` may answer a particular query (a window, the session count); null falls back to `rows`.
    const custom = respond ? respond(body ? JSON.parse(body).query?.query ?? '' : '') : null;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results: custom ?? rows ?? defaultRows }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { host: `http://127.0.0.1:${port}`, port, log, key, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
