---
name: module-feedback
description: "Add a feedback module to the app: a button and dialog where users report bugs, ideas and questions, with consent, an optional screenshot that masks private fields, and rate limits; records are stored in the app and read by Sting through MCP tools. Run /sting:module-feedback once. It asks where the button goes and where records live, builds it in the app's own stack, and proves it with Sting's check."
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/signals.mjs" *) Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" *)
---

# /sting:module-feedback

Build the app side of the feedback signal source. Read `${CLAUDE_PLUGIN_ROOT}/docs/signal-contract.md` first: it defines the record and the MCP tools you must provide, and `signals.mjs check` verifies them.

Hard rules:
- Build in the **app's own stack and conventions** (`.sting/context/conventions.md`): its components, styling, translation mechanism, auth, database layer and migration tool. Add a dependency only when nothing in the project does the job, and say which one and why before adding it.
- The admin token is created by the user. Never generate, print or write it into a file or a message. Only the **name** of its environment variable goes into `.sting/config.yml` and the code reads it from the environment.
- Collect the least data (contract §4). No analytics, no third-party requests.
- User-written text is stored and shown as plain text, never as HTML.

## 0. Look first

`.sting/config.yml` must exist (else: `/sting:init`), and the app must start. If `signals.feedback` is already `module`, offer to run only the check and fill the gaps. Find out: how users sign in, the database layer and its migrations, whether the app already has an MCP server, how copy is translated, and which layout component wraps every page.

## 1. Ask

One `AskUserQuestion` call, recommended option first:
1. **Placement**: floating button at the bottom right / item in the header or user menu / link in the footer.
2. **Who can send**: signed-in users only / anyone (then rate-limit by address too, and say spam is a risk).
3. **Screenshots**: optional, off by default, with consent / none.
4. **Storage**: the app's own database (a table, through its migration tool) / a local file store (only for an app that has no database).

## 2. Build

**The widget**, on every page unless the user limits it, loaded so that a failure in it can never break the page:
- A trigger in the chosen place with an accessible name, usable by keyboard and on small screens. A dialog with focus kept inside, `Esc` to close, and focus returned to the trigger.
- Fields: kind (bug / idea / question), message (required, at most 1000 characters, with a counter). If screenshots are on: a separate, unchecked option "Attach a screenshot".
- **Consent**: a visible line saying exactly what is sent (message, page, browser size, your user id and role, the screenshot if attached) and why, with a required checkbox; sending is disabled until it is ticked. Link the privacy policy if the app has one.
- **Screenshot masking**: password, email, phone, card and `autocomplete="cc-*"` fields, and anything marked `data-sting-mask` or `data-private`, are hidden in the image; input values are never captured. Show the person the image before it is sent.
- States: sending (button disabled: no double submit), thanks, and an error that keeps the text and offers retry. Copy in the config's `language`, through the app's translation mechanism.
- What is sent: kind, message, the **normalised** path (no query string or hash, ids replaced by `:id`), window size, browser family, and, if signed in, the user id and role (not the email).

**The server**: an endpoint in the app's conventions that checks the session (if signed-in only), validates and cuts the input, **rate-limits** (for example 5 per hour per person) and stores `{ id, kind, text, area, user_id, role, status: "new", created_at, viewport, user_agent, screenshot_ref }`. Screenshots go to the app's file or blob storage, not the table, and are deleted after `modules.feedback.screenshot_retention_days` (30 unless the user says otherwise): add the cleanup job, or delete lazily on read and tell the user a scheduled job is better.

**Sting's tools**, exactly as the feedback section of contract §2 defines them (`feedback_list`, `feedback_get` and `feedback_set_status` are required; `reply_draft` and `changelog_draft` are recommended), admin-only through the token in an environment variable (suggest `STING_ADMIN_TOKEN`; unset means the tools are off). If the app has an MCP server, add them there; if not, mount the reference handler of contract §5 as a dedicated endpoint (`/mcp`). `reply_draft` stores a draft for a person and sends nothing.
Three details decide whether Sting can later tell that a fix worked, so build them in (contract §2 and §7): `feedback_list` honours `since` and the statuses `new`, `triage`, `planned` and `resolved`; `changelog_draft` takes `text`, an optional `notification`, `feedback_ids` and `approved`, and publishes or notifies **only when `approved` is true** (otherwise it keeps a draft for a person to review in the app); and, if the app records sessions or visits, a `sessions_count` tool (`since`, `until`, returns `{ "count": n }`), which all modules share, so add it once.

## 3. Configure Sting

Edit `.sting/config.yml`, keeping its comments: `signals.feedback: module`; `signals.source.url` if the endpoint is not `<app url>/mcp`; `signals.source.token_env: STING_ADMIN_TOKEN` (the name); and under `modules.feedback` the `placement`, `storage` and `screenshot_retention_days` you chose.

**Approval first.** The endpoint and the variable name decide where the admin token is sent, so Sting's guard refuses to change `signals.source.url` and `signals.source.token_env` (and, for PostHog, `signals.posthog`) without the user's approval. Ask with one `AskUserQuestion` whose text lists the exact values you are about to write (the URL, the variable **name**) and contains `[sting:approve config]`, with the options `Approve` / `Change` / `Reject`; or ask them to type `/sting:approve config`. Make the edit in the same turn, because the approval covers one turn and only the settings you described. `signals.feedback`, `signals.mcp_intents`, `signals.replay` and `modules.*` need no approval.

## 4. Guard it with stories

The module is a feature: run `sting:write-stories` for it (three to six criteria: the dialog opens and closes by keyboard; sending without consent is refused; a valid report shows the thanks and creates one record; a failed request keeps the text; a double click creates one record), then the usual approval and `sting:story-to-test`.

## 5. Prove it

1. Ask the user to put a token in the environment of **both** the shell that starts the app and the shell that runs Claude Code, for example `export STING_ADMIN_TOKEN=$(openssl rand -hex 32)` in each with the same value (they must copy the value between the two themselves; you never see it), and to restart both. Wait for them to say it is done.
2. `node "${CLAUDE_PLUGIN_ROOT}/scripts/signals.mjs" check` must end with `Result: OK`. Each problem line names the tool, record or field: fix and run again.
3. Send one real report through the widget (the story's test does this, or ask the user), then `node "${CLAUDE_PLUGIN_ROOT}/scripts/signals.mjs" fetch`: the record must show up under `feedback_list`.
4. A check warning about `sessions_count` or `since`/`until` means that fixes for these reports can only be checked by the release test, not by what users do afterwards. Say so, and add the missing piece if the user wants that measure.

## 6. Report

List the files you added or changed, the environment variable the user has to set (its name only), what they should review by hand (the consent wording, the screenshot masking on their own sensitive pages, the retention job), and that the next step is `/sting:triage` once reports arrive.
