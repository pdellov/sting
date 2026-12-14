---
name: module-replay
description: "Add navigation-friction signals (rage clicks, dead clicks, JavaScript errors per page) from PostHog, if the app already uses it, or from a small tracker built into the app. Run /sting:module-replay once and choose the source."
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/signals.mjs" *) Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" *)
---

# /sting:module-replay

People rarely report that a button did nothing; they click it again, harder, and leave. This module turns those clicks and errors into signals, per page. Read `${CLAUDE_PLUGIN_ROOT}/docs/signal-contract.md` first (the friction tool is in §2).

Hard rules:
- Never a credential in a file or a message. API keys and tokens are environment variables the user sets; only their **names** go into `.sting/config.yml`. Never ask the user to paste a key into the chat.
- Collect the least: page paths without query strings or hashes (ids replaced by `:id`), no text content, no input values, no stack traces with user data.
- Build in the app's own stack and conventions (`.sting/context/conventions.md`).

## 0. Look first and ask

If `signals.replay` is already set in `.sting/config.yml`, offer to run only the check. Look for PostHog in the project (`posthog-js` in `package.json`, a snippet in the layout). Then ask with `AskUserQuestion`, recommended first:
- **Source**: `PostHog` (recommended when the app already uses it, or when a PostHog server is connected in this session; Sting installs it if the app does not have it yet, and reads PostHog's own events) / `A tracker built into the app` (no third party; the data stays in your database) / `None`.

## A. PostHog

1. **Capture.** The app must send `$rageclick`, `$dead_click` and `$exception` events. If PostHog is not installed in the app, say so and offer to install it, and only with the user's yes, because it adds a dependency and code. PostHog's own setup wizard detects the framework and sets it up (take its current command from PostHog's documentation, show it to the user, run it only after their yes, and read its diff afterwards); or install it by hand following PostHog's documentation for this stack, using the documentation search of the PostHog server if one is connected in this session. The project token goes where the app keeps its other public settings (the framework's public environment variable), not hard-coded, and the personal API key of step 3 never goes into the app. Then, with the installed version's documentation open (not memory), switch on what is missing and tell the user what you changed. What PostHog's documentation says today, to check against that version's:
   - rage clicks (three clicks within 30 pixels and one second) are captured only while `autocapture` is on;
   - dead clicks: `capture_dead_clicks: true` in the init options, or the same switch in the project's settings;
   - exceptions: `capture_exceptions` in the init options, or exception autocapture in the project's Error tracking settings. Never send `$exception` by hand.
   Remind the user to review PostHog's own masking settings for their sensitive pages.
2. **Ask** for the region or host (`https://us.posthog.com`, `https://eu.posthog.com`; for a self-hosted PostHog the user also sets `STING_POSTHOG_HOST` to that address in their own shell, because Sting sends the key only to PostHog's cloud or to that address) and the numeric **project id** (it is in the PostHog URL after `/project/`).
3. **The key.** Tell the user to create a **personal API key** in PostHog (account settings → Personal API keys) with only the **Query Read** permission, and to set it as `POSTHOG_PERSONAL_API_KEY` in the shell that runs Claude Code. You never see it.
4. **Configure.** Edit `.sting/config.yml`, keeping its comments: `signals.replay: posthog`, and under `signals.posthog` the `host`, `project_id` and `api_key_env` (the name, `POSTHOG_PERSONAL_API_KEY`: it has to start with `POSTHOG_` or `STING_`).
   **Approval first.** The host and the variable name decide where the PostHog key is sent, so Sting's guard refuses to change `signals.posthog` (and `signals.source.url` / `token_env`) without the user's approval. Ask with one `AskUserQuestion` whose text lists the exact values you are about to write (host, project id, the variable **name**) and contains `[sting:approve config]`, with the options `Approve` / `Change` / `Reject`, or ask them to type `/sting:approve config`. Make the edit in the same turn: the approval covers one turn and only what you described.
5. **Prove it.** Nothing more is needed on the app side to tell later whether a fix worked: Sting asks PostHog for the same events over the weeks before and after a release, and counts sessions as the distinct session ids of page views. `node "${CLAUDE_PLUGIN_ROOT}/scripts/signals.mjs" check` must end with `Result: OK`. A warning that no `$dead_click` events were found means the capture option is not on, nobody has hit one yet, or the web SDK names the event differently (PostHog's pages name `$dead_click` only for Android): say which, and look at the event names the warning lists. Then `node "${CLAUDE_PLUGIN_ROOT}/scripts/signals.mjs" fetch --only posthog` lists what the last 14 days hold.

## B. A tracker built into the app

1. **Client** (about 80 lines, no dependencies, in the app's language), started once from the layout, only when the app's consent state allows analytics (if it has one) and the browser has not asked not to be tracked:
   - **Rage click**: three or more clicks within one second and 30 pixels of each other.
   - **Dead click**: a click on something that looks interactive (link, button, `[role=button]`, `cursor: pointer`) after which, for one second, nothing changed: no DOM mutation, no URL change, no network request. Say in a comment that this has false positives.
   - **JavaScript error**: `window` `error` and `unhandledrejection`; keep the first 200 characters of the message and the file name without its query string.
   - Each event is `{ kind, area, at, session_id }` (`session_id` random per tab and not stored; plus the app's user id when signed in), batched and sent with `navigator.sendBeacon` to a first-party endpoint. At most 30 events per session per minute.
2. **Server**: an endpoint (`/api/sting/friction`, or the app's convention) that validates, rate-limits and stores the events, and deletes them after 90 days.
3. **`friction_list`** (admin-only; `days` default 14, `limit` ≤ 200; also `since` included and `until` excluded, ISO date-times, which replace `days` when given, because Sting compares the weeks before and after a release): one record per (kind, area) in the window, with `kind` `rageclick`, `deadclick` or `js-error`, `source` `behavior` (clicks) or `error`, `count`, `users` (distinct signed-in users, or sessions for anonymous ones), first and last time, a stable `id`, and a `text` such as "12 rage clicks on /recipes in the last 14 days".
4. **Hosting and access.** If the app records sessions or visits, also add a `sessions_count` tool (`since`, `until`, returns `{ "count": n }`; contract §2), shared by all modules, so add it once. The tool goes on the same endpoint as the other modules (contract §3): add it to the app's MCP server, or serve it from the reference handler of contract §5, admin-only through the token in `STING_ADMIN_TOKEN` (unset means off). Ask the user to set a token in the environment of the shell that starts the app and the one that runs Claude Code, the same value in both (you never see it).
5. **Configure.** `.sting/config.yml`: `signals.replay: module`, `signals.source.url` if needed, `signals.source.token_env: STING_ADMIN_TOKEN`.
   **Approval first**, as in section A step 4: the endpoint and the variable name need the user's approval of `config` (`[sting:approve config]` in one `AskUserQuestion` that lists the values, or typed `/sting:approve config`), and the edit is made in the same turn.
6. **Prove it.** `signals.mjs check` must end with `Result: OK`. Then generate a rage click for real, with a short Playwright script that clicks a dead area of a page three times fast (or ask the user to do it in the browser), and run `node "${CLAUDE_PLUGIN_ROOT}/scripts/signals.mjs" fetch`: a `friction_list` record of kind `rageclick` for that page must appear.

## Report

Say how PostHog is read: Sting counts the events itself, with the key, so the figures are the same every time and also exist where no chat connection does (the summary at session start, the comparison before and after a release, night runs). If a PostHog server is also connected in the session, `/sting:triage` uses it to look at the recordings and findings of the worst pages, read only; nothing to configure.

List what you added or changed, the environment variables the user has to set (names only), and what they should review by hand: the consent condition, and the pages where even a path may be sensitive. The next step is `/sting:triage` once signals arrive.
