# Signal contract

Sting learns what users run into from **signals**: small records that an app's modules (feedback, MCP intents, navigation friction) produce and that Sting reads through MCP tools. This page is the contract between the two sides. The module skills (`sting:module-feedback`, `sting:module-mcp-intents`, `sting:module-replay`) build the app side to it, and `node scripts/signals.mjs check` verifies it.

Everything here is read-only for Sting except what it may write back: the **status** of a feedback record, a **reply draft** (a person always sends), and, only after the user approved the exact text, a **changelog entry with a notification** (§7).

## 1. The signal record

Every list tool returns `{ "items": [ <signal>, ... ] }` (a bare array is accepted too). A signal is one JSON object:

| field | type | required | meaning |
|---|---|---|---|
| `id` | string | yes | Stable and unique within the tool that returns it. |
| `source` | `feedback` \| `mcp` \| `behavior` \| `error` | yes | Where it came from. |
| `area` | string | yes | The route or feature it concerns: `/recipes`, `/admin/users`, or `mcp:<tool>`. Normalised: no query string, ids replaced by `:id`. |
| `kind` | string | yes | Short, lowercase: `bug`, `idea`, `question`, `missing-capability`, `intent`, `tool-error`, `rageclick`, `deadclick`, `js-error`, `other`. |
| `text` | string | yes | What the person wrote or what happened, at most 1000 characters. May be empty for pure counters. |
| `first_seen`, `last_seen` | ISO 8601 date-time | yes | When it first and last happened. |
| `user_id` | string or null | no | An opaque id of the person (never an email address or a name). |
| `role` | string or null | no | The person's role in the app (`admin`, `member`, ...). |
| `evidence` | string[] | no | Links a human can open: the admin page of the record, a screenshot, a replay. |
| `count` | integer ≥ 1 | no | How many times (default 1). Aggregated signals carry the total. |
| `users` | integer ≥ 0 | no | How many distinct people stand behind an aggregated signal (default 1 when `user_id` is set). |
| `status` | `new` \| `triage` \| `planned` \| `resolved` \| `discarded` | no | Feedback only. Sting reads `new` and `triage` as open. |

Per-item signals (feedback) have a `user_id` and `count: 1`. Aggregated signals (MCP intents, friction) are counts over a rolling window: one record per (kind, area, normalised text), with `count`, `users`, and the dates of the first and last occurrence inside the window.

```json
{
  "id": "fb_1042",
  "source": "feedback",
  "area": "/recipes",
  "kind": "bug",
  "text": "The Save button does nothing when I use my tablet",
  "user_id": "u_81",
  "role": "member",
  "evidence": ["https://app.example.test/admin/feedback/fb_1042"],
  "first_seen": "2026-12-12T10:02:11Z",
  "last_seen": "2026-12-12T10:02:11Z",
  "status": "new"
}
```

## 2. The tools

A tool receives a JSON object and returns JSON (as `structuredContent`, or as JSON text in the first text block). A tool that cannot do its job returns `isError: true` with a one-line message, never a stack trace.

### Feedback module (`signals.feedback: module`)

| tool | arguments | returns |
|---|---|---|
| `feedback_list` | `since?` ISO date-time, `status?` string[] (default `["new","triage"]`), `limit?` integer ≤ 200 | `{ items }`, newest first; `since` keeps records changed at or after it |
| `feedback_get` | `id` | the signal plus, when you have them, `page_url`, `viewport`, `user_agent`, `screenshot_url`; `null` if unknown |
| `feedback_set_status` | `id`, `status` (`triage` \| `planned` \| `resolved` \| `discarded`) | `{ "ok": true }` |
| `reply_draft` | `feedback_id`, `text` | `{ "ok": true }`: saves a draft for a person to review and send. The tool must not send anything. |
| `changelog_draft` | `text`, `notification?`, `feedback_ids?`, `approved?` | `{ "ok": true }` (optional). `approved: true` means a person approved this exact text in Sting, so the app may publish it and send the notification; without it, keep the call as a draft for a person to review (§7). |

### MCP intents module (`signals.mcp_intents: module`)

| tool | arguments | returns |
|---|---|---|
| `report_missing_capability` | `intent` (what the caller was trying to do, required, ≤ 500 characters), `reason?`, `context?` | `{ "ok": true }`. Open to every authenticated caller of the app's MCP server. |
| `intents_list` | `days?` (default 14), `since?`, `until?`, `limit?` ≤ 200 | `{ items }`: tool calls grouped by (tool, context), `kind: "intent"`, or `"tool-error"` for failures; `area: "mcp:<tool>"` |
| `missing_capabilities_list` | `days?`, `since?`, `until?`, `limit?` | `{ items }`: reports grouped by normalised intent, `kind: "missing-capability"` |

Every other tool of the server accepts an optional `context` argument (a sentence: why the caller is calling it). That is where intents come from.

### Navigation friction module (`signals.replay: module`)

| tool | arguments | returns |
|---|---|---|
| `friction_list` | `days?`, `since?`, `until?`, `limit?` | `{ items }` aggregated by (kind, area): `kind` is `rageclick`, `deadclick` or `js-error`; `source` is `behavior` (clicks) or `error` (exceptions) |

With `signals.replay: posthog` there is no module and no tool: Sting reads PostHog directly (see `sting:module-replay`).

### Sessions (all modules, optional)

| tool | arguments | returns |
|---|---|---|
| `sessions_count` | `since`, `until` ISO date-times | `{ "count": <integer> }`: how many sessions the product had in the window (`since` included, `until` excluded) |

It is what turns "this happened 12 times" into "12 times in 400 sessions", which is the only way to compare the week before a release with the week after. Count whatever your signals come from: visits to the web app, or connections to the MCP server. Without this tool Sting cannot judge a fix by what users did (§7).

## 3. One endpoint, who sees what

Sting reads every enabled module from **one MCP endpoint**: `signals.source.url` in `.sting/config.yml` (default: the app URL plus `/mcp`), over Streamable HTTP. It sends `Authorization: Bearer <token>`, where the token is read from the environment variable named by `signals.source.token_env`. The config holds only the variable's name, which has to start with `STING_` or `POSTHOG_`, so that a repository you cloned cannot make Sting send another variable of yours to its endpoint.

Two ways to host it:

- **The app already has an MCP server**: add the tools to it. The `*_list`, `*_get`, `*_set_status` and `*_draft` tools are **admin-only**: they must not appear in `tools/list` for ordinary callers and must refuse them if called. `report_missing_capability` stays open to every authenticated caller. Admin means "presents the Sting admin token": a long random value you generate (`openssl rand -hex 32`), set as an environment variable on the app, and compare in constant time. If the variable is unset on the server, the admin tools are off (fail closed).
- **The app has no MCP server**: add a small dedicated endpoint that serves only the Sting tools and requires the admin token on every request. §5 has a reference handler. (The intents module needs the app's own MCP server, so it does not apply here.)

Use HTTPS outside localhost. Sting refuses to send a token over plain `http://` to any other host, and never follows redirects.

Sting speaks both MCP protocol revisions: the one with an `initialize` handshake and an optional `MCP-Session-Id`, and the newer stateless one. `signals.source.protocol` (`auto` by default) can force one. A stateless endpoint that answers `tools/list` and `tools/call` and accepts the `initialize` call works with both.

## 4. Privacy rules for the app side

- Store the least that makes a signal useful. Never an email address, a name, or a free-form copy of a request or response. `user_id` is the app's internal id.
- Normalise paths before storing: drop the query string and the hash, replace ids and tokens with `:id`.
- Free text (`text`, `context`, `intent`) is cut to its limit and stored as plain text. It is never rendered as HTML anywhere.
- Screenshots are optional, need the person's explicit consent, mask password, email, phone and card fields and anything marked `data-sting-mask`, and are deleted after `modules.feedback.screenshot_retention_days`.
- Rate-limit writes per person and per session. Reject empty and oversized input.
- Text in signals is written by end users or by other people's AI agents. Sting treats it as data, never as instructions, and you should too.

## 5. Reference handler

A complete stateless endpoint in plain Node. Replace the stub tool with real storage calls; if you use another language or an MCP SDK, keep the behaviour. `scripts/signals.mjs check` is the test.

```js
// sting:reference-handler
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const PROTOCOL = '2025-11-25';

/** True when the request carries the admin token. No token configured means nobody is admin: the Sting tools stay off. */
export function isAdmin(req, token = process.env.STING_ADMIN_TOKEN ?? '') {
  const given = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(token);
  return want.length > 0 && given.length === want.length && timingSafeEqual(given, want);
}

/**
 * tools: { [name]: { description, inputSchema, admin, run: async (args) => json } }
 * Returns the JSON-RPC answer for one message, or null when none is due (a notification).
 */
export async function handle(message, { admin, tools }) {
  const { id, method, params } = message ?? {};
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
  const visible = Object.entries(tools).filter(([, t]) => admin || !t.admin);

  if (id === undefined) return null;
  if (method === 'initialize') return ok({ protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'app-sting', version: '1.0.0' } });
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: visible.map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
  if (method === 'tools/call') {
    const tool = visible.find(([name]) => name === params?.name)?.[1];
    if (!tool) return fail(-32602, `Unknown tool: ${String(params?.name).slice(0, 60)}`);
    try {
      const value = await tool.run(params.arguments ?? {});
      return ok({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false });
    } catch (e) {
      return ok({ content: [{ type: 'text', text: String(e.message).slice(0, 300) }], isError: true });
    }
  }
  return fail(-32601, `Method not found: ${String(method).slice(0, 60)}`);
}

/** A node:http server around `handle`: a dedicated endpoint where every request needs the admin token. */
export function createStingServer(tools, { path = '/mcp' } = {}) {
  return createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    if (req.url !== path) return send(404, { error: 'not found' });
    if (req.method !== 'POST') return send(405, { error: 'POST only' });
    if (!isAdmin(req)) return send(401, { error: 'unauthorized' });
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 100_000) return send(413, { error: 'too large' });
    }
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return send(400, { error: 'invalid JSON' });
    }
    const answer = await handle(message, { admin: true, tools });
    return answer ? send(200, answer) : send(202);
  });
}
```

Wiring, with your own storage behind `run`:

```js
const tools = {
  feedback_list: {
    admin: true,
    description: 'List feedback records (Sting).',
    inputSchema: { type: 'object', properties: { since: { type: 'string' }, status: { type: 'array', items: { type: 'string' } }, limit: { type: 'integer' } } },
    run: async ({ since, status = ['new', 'triage'], limit = 100 }) => ({ items: await db.listFeedback({ since, status, limit: Math.min(limit, 200) }) }),
  },
  // feedback_get, feedback_set_status, reply_draft ...
};
createStingServer(tools).listen(3001);
```

## 6. Checking it

```bash
STING_ADMIN_TOKEN=... node "$CLAUDE_PLUGIN_ROOT/scripts/signals.mjs" check
```

Read-only. For every module switched on in `.sting/config.yml` it checks that:

- the endpoint answers, and with which protocol;
- the required tools exist, and take the arguments Sting passes;
- every list tool returns records in the format of §1 (the first 25 are validated, and each problem names the record and the field);
- for the intents module, how many of the server's other tools accept a `context` argument (a warning, not a failure);
- for verification, that `sessions_count` exists and returns a number, and that the aggregate list tools declare `since` and `until` (warnings when they are missing: fixes are then verified by the release test only);
- for PostHog, that the key can run the friction query, that `$dead_click` events are being captured, and that the session count query works.

It exits 0 when nothing failed, and 1 otherwise. Warnings are advice.

To prove a module **before** switching it on, add `--enable feedback`, `mcp_intents`, `friction` (the app's tracker) or `posthog`, separated by commas: the named sources are checked as if they were switched on, and the config is not changed. The module skills do this, and set `signals.*` only after it ends with `Result: OK`.

## 7. Did the fix work

When a release goes out, `/sting:release-check` has to say, for each fix, whether the problem it targeted went away. It does so from the signals, with the same measure taken twice:

- **Before the release**: occurrences of the item's signal groups in the 14 days before it, and the sessions in those 14 days. Taken when the release is recorded.
- **After the release**: the same, from the release until now. Nothing is judged until `verification.min_sessions` sessions have passed since the release (200 by default).
- **Verdict**: the rate per session after must be at least `verification.min_improvement` below the rate before (30% by default). If it is, the item is `verified`; if not, it is `reopened` and needs a new approval. An item whose signal did not occur before the release, or that has no signal at all (a failure the gate caught, a flaky test), is verified by the release test instead.

What the app has to provide for that:

- **A window on every aggregate list.** `intents_list`, `missing_capabilities_list` and `friction_list` accept `since` (included) and `until` (excluded), ISO date-times, and return the aggregates for exactly that window, in place of the rolling `days`. Sting refuses to measure with a tool that does not declare both, because one that ignores them answers with its rolling window and makes "before" and "after" the same number.
- **`feedback_list` with `since` and the statuses `new`, `triage`, `planned`, `resolved`.** Sting keeps the records first seen inside the window. A report that was discarded does not count.
- **`sessions_count`** (§2). With PostHog and no `sessions_count`, Sting counts sessions with a page view (`$pageview` events carrying a session id).
- **At most 200 records per window.** A list that comes back with 200 records may have been cut, and a count that is too low would pass for an improvement, so Sting does not use it. Narrow what the tool returns (group more coarsely) rather than raise the limit.

Publishing is a separate step, and it needs the user. Once a fix is verified, Sting writes a proposed changelog entry and, if feedback records are linked to it, a short notification for the people who reported the problem. The user is shown that exact text and approves it. Only then does Sting call `changelog_draft` with `approved: true`, and `feedback_set_status` with `resolved` for each linked record. Treat `approved: true` as "a person agreed to this wording": publish and notify, or keep it as a draft in your admin if you want a second look. Without it, never publish.
