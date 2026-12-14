// A minimal MCP client over Streamable HTTP, on Node's built-in fetch. Sting uses it to read the
// signals a project's modules expose as MCP tools (see docs/signal-contract.md).
//
// Two protocol eras exist and both are spoken here:
//   legacy  (revision 2025-11-25 and earlier): `initialize`, `notifications/initialized`, an optional
//           `MCP-Session-Id` header, then requests.
//   modern  (revision 2026-07-28): no handshake and no session; every request carries the protocol
//           version, the method (and tool name) in headers, and its client info in `params._meta`.
// `protocol: auto` tries legacy first and switches to modern when the server's answer to `initialize`
// shows it only speaks the newer one.

export const LEGACY_VERSION = '2025-11-25';
export const MODERN_VERSION = '2026-07-28';
const CLIENT_INFO = { name: 'sting', version: '0.3.0' };
const MAX_BODY = 2 * 1024 * 1024;
const FALLBACK_CODES = new Set([-32601, -32022, -32020]);

export class McpError extends Error {
  /** kind: config | network | timeout | auth | http | protocol | tool */
  constructor(message, { kind = 'protocol', status = null, code = null, fallback = false } = {}) {
    super(message);
    this.name = 'McpError';
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.fallback = fallback;
  }
}

// 127.x.y.z as an address, not as the start of a name: `127.0.0.1.example.org` is somebody's host.
export const isLocalHostname = (h) => h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(h);

/** The URL, parsed and checked. A bearer token is never sent over plain http to a non-local host. */
export function checkEndpoint(urlString, hasToken) {
  let u;
  try {
    u = new URL(String(urlString));
  } catch {
    throw new McpError(`not a valid URL: ${String(urlString).slice(0, 80)}`, { kind: 'config' });
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new McpError(`unsupported URL scheme ${u.protocol}`, { kind: 'config' });
  if (u.protocol === 'http:' && hasToken && !isLocalHostname(u.hostname)) {
    throw new McpError(`refusing to send a token over plain http to ${u.hostname}: use https`, { kind: 'config' });
  }
  return u;
}

const shortUrl = (u) => `${u.origin}${u.pathname}`;

function wrapFetchError(e, url) {
  if (e instanceof McpError) return e;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return new McpError(`timed out talking to ${shortUrl(url)}`, { kind: 'timeout' });
  const code = e?.cause?.code ?? e?.code;
  return new McpError(`cannot reach ${shortUrl(url)}${code ? ` (${code})` : ''}`, { kind: 'network' });
}

async function readCapped(res, max = MAX_BODY) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) throw new McpError('the response is too large', { kind: 'protocol' });
      out += decoder.decode(value, { stream: true });
    }
    return out + decoder.decode();
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
}

async function httpError(res) {
  const text = await readCapped(res, 4096).catch(() => '');
  let rpc = null;
  try {
    rpc = JSON.parse(text)?.error ?? null;
  } catch {
    /* not JSON */
  }
  const code = typeof rpc?.code === 'number' ? rpc.code : null;
  if (res.status === 401 || res.status === 403) return new McpError(`the server rejected the credentials (HTTP ${res.status})`, { kind: 'auth', status: res.status });
  const detail = rpc?.message ? `: ${String(rpc.message).slice(0, 200)}` : '';
  const fallback = [404, 405, 501].includes(res.status) || FALLBACK_CODES.has(code) || /unsupported protocol version/i.test(text);
  return new McpError(`HTTP ${res.status}${detail}`, { kind: 'http', status: res.status, code, fallback });
}

function rpcError(err) {
  const code = typeof err?.code === 'number' ? err.code : null;
  return new McpError(String(err?.message ?? 'JSON-RPC error').slice(0, 300), { kind: 'protocol', code, fallback: FALLBACK_CODES.has(code) });
}

async function readSse(res, id) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let total = 0;
  const take = (raw) => {
    const data = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) return null;
    try {
      const msg = JSON.parse(data);
      return msg?.id === id && ('result' in msg || 'error' in msg) ? msg : null;
    } catch {
      return null;
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BODY) throw new McpError('the response is too large', { kind: 'protocol' });
      buf += decoder.decode(value, { stream: true });
      for (let at = buf.search(/\r?\n\r?\n/); at !== -1; at = buf.search(/\r?\n\r?\n/)) {
        const msg = take(buf.slice(0, at));
        buf = buf.slice(at).replace(/^\r?\n\r?\n/, '');
        if (msg) return msg;
      }
    }
    const last = take(buf + decoder.decode());
    if (last) return last;
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
  throw new McpError('the server closed the stream without answering', { kind: 'protocol' });
}

/** What a tool returned: its structured content, else its text parsed as JSON, else the text. */
export function toolValue(result) {
  if (result?.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  const text = (Array.isArray(result?.content) ? result.content : []).filter((c) => c?.type === 'text').map((c) => String(c.text ?? '')).join('\n');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export class McpClient {
  #url;
  #token;
  #protocol;
  #deadline;
  #fetch;
  #nextId = 1;
  #sid = null;
  #version = LEGACY_VERSION;
  #mode = null;

  constructor({ url, token = '', protocol = 'auto', timeoutMs = 4000, fetchImpl = globalThis.fetch }) {
    this.#url = checkEndpoint(url, Boolean(token));
    this.#token = token;
    this.#protocol = protocol;
    this.#deadline = Date.now() + timeoutMs;
    this.#fetch = fetchImpl;
  }

  get mode() {
    return this.#mode;
  }

  get endpoint() {
    return shortUrl(this.#url);
  }

  async #post(body, extra = {}) {
    const ms = this.#deadline - Date.now();
    if (ms <= 0) throw new McpError(`timed out talking to ${shortUrl(this.#url)}`, { kind: 'timeout' });
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra };
    if (this.#token) headers.authorization = `Bearer ${this.#token}`;
    let res;
    try {
      res = await this.#fetch(this.#url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(ms) });
    } catch (e) {
      throw wrapFetchError(e, this.#url);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.();
      throw new McpError(`the endpoint redirects (HTTP ${res.status}); set signals.source.url to the final URL`, { kind: 'http', status: res.status });
    }
    return res;
  }

  async #answer(res, id) {
    try {
      if (res.status === 202 || res.status === 204) return null;
      if (!res.ok) throw await httpError(res);
      const type = (res.headers.get('content-type') ?? '').toLowerCase();
      if (type.includes('text/event-stream')) return await readSse(res, id);
      const text = await readCapped(res);
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new McpError('the server did not answer with JSON-RPC', { kind: 'protocol' });
      }
      const msg = Array.isArray(json) ? json.find((m) => m?.id === id) : json;
      if (!msg || typeof msg !== 'object') throw new McpError('no JSON-RPC answer in the response', { kind: 'protocol' });
      return msg;
    } catch (e) {
      throw wrapFetchError(e, this.#url);
    }
  }

  #legacyHeaders() {
    return { 'mcp-protocol-version': this.#version, ...(this.#sid ? { 'mcp-session-id': this.#sid } : {}) };
  }

  async #connectLegacy() {
    this.#sid = null;
    this.#version = LEGACY_VERSION;
    const id = this.#nextId++;
    const res = await this.#post({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: CLIENT_INFO } });
    const sid = res.headers.get('mcp-session-id');
    const msg = await this.#answer(res, id);
    if (!msg) throw new McpError('empty answer to initialize', { kind: 'protocol' });
    if (msg.error) throw rpcError(msg.error);
    if (typeof msg.result?.protocolVersion === 'string') this.#version = msg.result.protocolVersion;
    this.#sid = sid;
    const note = await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' }, this.#legacyHeaders());
    if (!note.ok && note.status !== 202) throw wrapFetchError(await httpError(note), this.#url);
    await note.body?.cancel?.();
    this.#mode = 'legacy';
  }

  async #ensureConnected() {
    if (this.#mode) return;
    if (this.#protocol === 'modern') {
      this.#mode = 'modern';
      return;
    }
    try {
      await this.#connectLegacy();
    } catch (e) {
      if (this.#protocol === 'auto' && e instanceof McpError && e.fallback) this.#mode = 'modern';
      else throw e;
    }
  }

  async #requestLegacy(method, params, canRetry = true) {
    const id = this.#nextId++;
    const res = await this.#post({ jsonrpc: '2.0', id, method, params }, this.#legacyHeaders());
    if (res.status === 404 && this.#sid && canRetry) {
      await res.body?.cancel?.();
      await this.#connectLegacy(); // the server dropped the session: start a new one, once
      return this.#requestLegacy(method, params, false);
    }
    return this.#answer(res, id);
  }

  async #requestModern(method, params) {
    const id = this.#nextId++;
    const meta = {
      'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
      'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const headers = { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': method, ...(method === 'tools/call' ? { 'mcp-name': String(params.name) } : {}) };
    const res = await this.#post({ jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } }, headers);
    return this.#answer(res, id);
  }

  async request(method, params = {}) {
    await this.#ensureConnected();
    const msg = this.#mode === 'modern' ? await this.#requestModern(method, params) : await this.#requestLegacy(method, params);
    if (!msg) throw new McpError(`empty answer to ${method}`, { kind: 'protocol' });
    if (msg.error) throw rpcError(msg.error);
    if (msg.result?.resultType === 'input_required') throw new McpError(`${method}: the server asks for more input, which Sting cannot give`, { kind: 'protocol' });
    return msg.result ?? {};
  }

  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < 10; page += 1) {
      const result = await this.request('tools/list', cursor ? { cursor } : {});
      tools.push(...(Array.isArray(result.tools) ? result.tools : []));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(name, args = {}) {
    const result = await this.request('tools/call', { name, arguments: args });
    const value = toolValue(result);
    if (result.isError) throw new McpError(String(typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 300), { kind: 'tool' });
    return value;
  }

  /** Politely end a legacy session; never slows the caller down by more than half a second. */
  async close() {
    if (this.#mode !== 'legacy' || !this.#sid) return;
    const headers = { ...this.#legacyHeaders() };
    if (this.#token) headers.authorization = `Bearer ${this.#token}`;
    const bye = this.#fetch(this.#url, { method: 'DELETE', headers, redirect: 'manual', signal: AbortSignal.timeout(500) })
      .then((r) => r.body?.cancel?.())
      .catch(() => {});
    await Promise.race([bye, new Promise((r) => setTimeout(r, 500).unref?.())]);
  }
}

/** One-line, user-facing description of anything thrown while talking to a source. */
export const describeError = (e) => (e instanceof McpError ? e.message : String(e?.message ?? e).slice(0, 200));
