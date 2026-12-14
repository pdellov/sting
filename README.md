# Sting

Sting is a plugin for [Claude Code](https://code.claude.com) that holds a coding agent to the standard of a careful senior developer. It keeps a context layer in your repo, under `.sting/`: stories, the pitfalls and decisions of each feature, and a map that ties each feature to the code behind it. The agent is shown the relevant part before it starts a change, and it cannot finish while the tests for what it touched are failing.

> Status: **version 0.5.** Stories, tests, the gate, the guard and approvals (0.1), signals from your users with triage (0.2), fixes built on their own in a git worktree, a quarantine for flaky tests and a release routine (0.3), and **night mode** with a setup that works on any stack (0.4), are now joined by a setup that **proposes everything in one question and builds what you pick** (`/sting:init` connects a feedback system the app already has instead of building a second one, and reuses PostHog if it is there), **approvals for a whole batch of stories in one question**, a guard that **reads shell commands** (`sed -i`, redirections, `cp`, `mv`, `rm`, `playwright test -u`) as well as the editing tools, and a **faster gate default**: files that no area claims run only your critical stories, and the gate says so. It is young: the parts that talk to GitHub and to your own app have been tested against stand-ins, not yet against many real projects. Read [How far the guarantees go](#how-far-the-guarantees-go) before you trust it with anything unattended.

## What it does today

- **Context with every prompt.** When a prompt concerns part of your app, Sting adds that part's stories, pitfalls, decisions and the project conventions, and asks the agent to decide whether the request changes what users see.
- **Stories from the request.** If it does, the agent drafts user stories, each with its acceptance criteria (plus the cases that usually bite: nothing to show yet, failures, a button pressed twice, a session that times out, narrow screens), shows them in full and asks you to confirm in chat (all at once, up to 8 a question, or one by one), and only then saves them and generates their Playwright tests.
- **A gate when the agent stops.** The stories for the areas it changed run, the console must stay free of JavaScript errors, and screenshots must match their baselines. Changed files that no area in `.sting/context/map.md` claims run only your critical stories (`gate.critical_flows` and `critical: true`), and the gate says so; set `gate.unmapped: all` to run every story for them instead. While anything is red the agent cannot finish and has to fix the code. After three red runs in a row it may close, but you get a warning with the list of red tests and a proposed work item in `.sting/queue/`.
- **Tests the agent cannot quietly weaken.** A guard rejects agent edits to story tests, baselines and a story's `status` unless you approved that story, and the shell commands that would do the same (`sed -i`, `>`, `cp`, `mv`, `rm`, `playwright test -u`). An approval exists only if you answered Approve (or Approve all, for a question that covers several stories) in the chat, or typed the approve command yourself. Approvals are used up once, and lapse after 48 hours. The same guard protects the settings in `.sting/config.yml` that run commands, decide where a token goes or decide what may run unattended (the app's start command and URL, the gate settings, the signal endpoint, PostHog, `autonomy`, `nightly` and `verification`): changing them needs your approval too, by one question in the chat or by typing `/sting:approve config`, and it covers one turn. Work items are guarded as well: a hand edit cannot move an item past approval, and the fields Sting's scripts keep (branch, worktree, release, verification) are not editable by hand.
- **Signals from your users.** Three optional modules, built into your app (or, for feedback, connected to a feedback system the app already has) by skills that follow one documented contract (`docs/signal-contract.md`): a **feedback** button and dialog, **MCP intents** (what people's AI assistants wanted from your MCP server and could not do), and **navigation friction** (rage clicks, dead clicks and errors per page, from PostHog or a small in-app tracker). Sting reads them through MCP tools, or PostHog's query API, and `signals.mjs check` proves the app's side works.
- **A summary when a session starts**, with the top groups, what is waiting in the work queue, which fixes are being built, which pull requests wait for you, and what is in quarantine.
- **Triage.** `/sting:triage` groups the signals, ranks them (users affected, severity, how critical the area is, recency), proposes work, and, for what you approve, creates a story that is `awaiting-fix` with a test that fails today, plus an approved work item. For each approved fix it also asks whether Sting may build it on its own. `/sting:next` fixes the best remaining one in your session, promotes the story into the gate, and closes the item once the stories are green.
- **Fixes built on their own.** For a fix you approved *and* allowed to run unattended (a separate question, item by item), a background agent, `sting:fix-worker`, builds it in a git worktree of its own, on its own branch, while you keep working. It never touches your checkout. The gate runs in that worktree, with the app started there on a free port. The result is a pull request for you to review, or a branch if there is no remote. Sting never merges. A fix that grows past the limits you set is handed back to you as a feature, with the reason written down. See [Autonomous fixes](#autonomous-fixes).
- **Quarantine for flaky tests.** When a test goes red but turns green on a plain re-run, three times within 30 days by default, Sting puts it in `.sting/quarantine.md`, the gate skips it, and a work item is opened for it. It goes back into the gate only after five green runs in a row. See [Quarantine](#quarantine).
- **Night mode.** `/sting:schedule` sets up a GitHub Actions workflow that, each night, reads your signals, opens **one pull request of proposals** (merging it approves them) and builds up to a few of the fixes you allowed to run unattended, each in a pull request of its own. It never merges anything. See [Night mode](docs/night-mode.md).
- **Releases.** `/sting:release-test` runs the whole suite and writes a report for the release. After the release is out, `/sting:release-check` measures, per session, whether each fix reduced the problem it was made for, and marks it verified or reopens it. Nothing is published until you have approved its exact text: neither a changelog entry nor a notification. See [Releases](#releases-and-verification).

## Requirements

Node 18.17 or newer (developed and tested on Node 20), git, and `@playwright/test` with a Chromium build in the project you use it on (tested with Playwright 1.66; older versions are untested). The app itself can be written in any language that serves web pages: the tests run on Node, and `/sting:init` adds a minimal `package.json` for them if the project has none. Sting's own scripts have no dependencies. Night mode needs a GitHub repository. For pull requests, the [GitHub CLI](https://cli.github.com) (`gh`), signed in, is used if it is there; without it the branch is left for you to open.

## Try it

Load it from a clone, without installing:

```bash
claude --plugin-dir /path/to/sting
```

Or add the repo as a marketplace and install it:

```
/plugin marketplace add pdellov/sting
/plugin install sting@sting
```

A clone works too: `/plugin marketplace add /path/to/sting`. To stay on a release, pin it to its tag: `/plugin marketplace add pdellov/sting#<tag>` (`claude plugin tag` names it `sting--v<version>`).

For a team, install it at project scope (`claude plugin install sting@sting --scope project`): the entry is written to `.claude/settings.json` in the repository, you commit it, and the plugin is then enabled for everyone who works there. Each collaborator installs it once per clone, with the same command. Cloud sessions (claude.ai/code) take their plugins from your claude.ai account: switch it on at claude.ai/customize/plugins and open a new session; a plugin installed on your own computer at user or local scope does not reach them. A marketplace that is not an official one does not update itself by default; to receive updates, turn auto-update on for it in `/plugin` (Marketplaces tab).

Then, in your app, run `/sting:init` once. It detects your stack, asks for the start command, URL, test users (as the *names* of environment variables) and critical flows, maps the app, proposes baseline stories for your main flows, and, for each one you approve, writes its Playwright test, runs it, and stores the first reference screenshot. It then offers the optional parts in **one** question (Playwright if it is missing, feedback, navigation friction, MCP intents, night mode) and builds the ones you pick, reusing what the app already has: it connects an existing feedback system instead of building a second one, and reuses PostHog if the app has it. Nothing is installed or added without your yes.

From then on it is automatic: describe a change as usual.

## Commands and skills

| | |
| --- | --- |
| [`/sting:init`](docs/commands/init.md) | Set up Sting in this repo, on any stack |
| [`/sting:approve <id> [<id> ...]`](docs/commands/approve.md) | Approve by typing, if answering a question is not possible: stories, work items, `auto-<id>`, `publish-<id>-<code>`, or `config`. It must be the first line of your message, and if any word on it is not an approval id nothing at all is recorded |
| [`/sting:triage`](docs/commands/triage.md) | Fetch signals, rank them, propose work, record what you approve, and whether a fix may run on its own; pick up what a merged night-mode pull request approved |
| [`/sting:next`](docs/commands/next.md) | Work the best approved item, in this session, from failing test to done |
| [`/sting:status`](docs/commands/status.md) | Coverage, gate history, work queue, autonomous fixes, quarantine, releases, signal health |
| [`/sting:schedule`](docs/commands/schedule.md) | Set up night mode (and, with `--suite`, the pull-request check) on GitHub |
| [`/sting:release-test <version>`](docs/commands/release-test.md) | Run the whole suite and write the release report (`--prod-url` for read-only stories against production) |
| [`/sting:release-check`](docs/commands/release-check.md) | Record that a release went out; later, check whether its fixes worked; publish the news you approve |
| [`/sting:module-feedback`](docs/commands/module-feedback.md) | Build the feedback button and dialog into the app |
| [`/sting:module-mcp-intents`](docs/commands/module-mcp-intents.md) | Capture intents and missing capabilities on the app's MCP server |
| [`/sting:module-replay`](docs/commands/module-replay.md) | Navigation friction from PostHog or an in-app tracker |
| [`sting:write-stories`, `sting:bug-patterns`, `sting:story-to-test`](docs/commands/agent-skills.md) | Used by the agent: stories when a request changes what users see, the classic-bug criteria, and tests from stories |

Agents: `sting:fix-worker` builds one approved, autonomous fix in its own worktree; `sting:qa-reviewer` is the read-only second opinion it asks for before the pull request is opened.

## What lives where

```
.sting/
├─ config.yml          app commands, test users (env var names), gate, autonomy and verification settings
├─ stories/<area>/     one markdown file per story
├─ context/            map.md, conventions.md, pitfalls.md, decisions.md
├─ queue/              work items: proposed by the gate or by triage, then approved, built, released, verified, ...
├─ quarantine.md       flaky tests the gate no longer runs (written by Sting)
├─ releases/           one report per release, and the record Sting checks fixes against (written by Sting)
├─ baselines/          reference screenshots
└─ cache/              approvals, signals, counters, reports (git-ignored)
.github/workflows/     sting-nightly.yml (night mode) and optionally sting-release-suite.yml, written by /sting:schedule
tests/sting/           one Playwright spec per story, plus _sting.ts (installed by init)
.claude/worktrees/     one git worktree per fix being built on its own (kept out of git status by Sting)
```

`nightly.enabled` and `nightly.max_prs` switch night mode on and cap its pull requests per night. `gate.checks`, `gate.max_attempts`, `gate.critical_flows`, `gate.visual_tolerance`, `gate.console_ignore`, `gate.unmapped`, `gate.flaky_after`, `gate.retries` and `gate.flaky_window_days` in `config.yml` tune the gate; `autonomy` and `verification` tune what may run unattended and how a release is judged; `signals`, `modules` and `triage` hold the signal sources and the ranking weights. The generated file documents each one.

## Signals

1. Run a module skill (`/sting:module-feedback`, `/sting:module-mcp-intents`, `/sting:module-replay`). It asks a few questions, builds the module in your app's own stack, switches the source on in `config.yml` only when `signals.mjs check --enable <source>` has passed (the check runs before the switch, and changes nothing in the config), and tells you what to review.
2. Sting reads every module from **one endpoint**, `signals.source.url` (default: your app URL plus `/mcp`), with an admin token that you create and keep in an environment variable. `config.yml` holds only the variable's **name**. PostHog works the same way, with a personal API key that has the Query Read permission.
3. At the start of a session Sting fetches (within a few seconds, falling back to the last fetch) and tells you the figures. What users wrote is shown to the agent only inside the triage, wrapped and labelled as untrusted data, and is never copied into files: work items carry ids, counts and links.
4. Sting writes back only three things: the status of a feedback record, a reply **draft**, and, after a release check and your approval of the exact text, a changelog entry with an optional notification. A person sends replies.

## Autonomous fixes

1. In `/sting:triage` you approve a fix and then, as a separate question, whether Sting may build it without you watching (`autonomy: auto`, recorded only with your approval for that item). Only fixes qualify, not features or replies.
2. The story, its failing test, `.sting/config.yml` and `tests/sting/_sting.ts` must be **committed**: a worktree is a checkout of a commit, and Sting never commits for you. A fix whose files are not committed yet is not started; the session summary says which files hold it back.
3. At the start of a new session (not on resume, clear or compact), Sting tells Claude to start one `sting:fix-worker` in the background for each queued fix, up to `autonomy.max_parallel`, and to resume ones that were interrupted (a fix whose worker was active in the last 30 minutes counts as still running, possibly in another session, and is left alone). This is an instruction in the session context, not a guarantee: if Claude does not follow it, `/sting:next <item>` offers to start the worker.
4. The worker takes the item (`fix.mjs claim`), which creates the worktree `.claude/worktrees/sting-<item id>` and the branch `sting/<item id>`, links `node_modules` and whatever `autonomy.share` lists from your checkout, and confirms that the story's test is red for the reason described. It changes only application code, checks its size against `autonomy.small_fix_max_files` and `autonomy.small_fix_max_lines` as it goes, runs the gate in the worktree until it is green, records a pitfall, asks `sting:qa-reviewer` for a second opinion, and finishes.
5. Sting itself, not the worker, verifies the result: nothing off limits changed (tests, stories, baselines, settings, shared state), the change is still small and touches no dependency file, and the gate is green. Then it commits, makes the story an approved one in a second commit, pushes the branch and opens the pull request. **Merging the pull request is what approves the story**; nothing in Sting merges.
6. A fix that is estimated or grows past the limits is **reclassified as a feature**: it goes back to `proposed`, needs a new approval, and the reason is written into the item.
7. Stopping a run never throws work away. When a fix is abandoned (`fix.mjs abandon`) or handed back as a feature, whatever is in the worktree is saved as a commit on `sting/<item id>` before the folder is removed; if that commit cannot be made, the folder is left where it is and the message says so (a folder of an earlier run that is still there is never adopted: Sting asks you to remove it first). If the same fix is claimed again, the new run starts clean from your current commit, and an earlier branch that holds work is kept as `sting/<item id>-saved-<timestamp>`.

The state (queue, approvals, gate log, quarantine) stays in your main checkout. The app inside a worktree is started on a free port, passed to it in the `PORT` environment variable, so **your start command has to honour `PORT`** (most dev servers do), and the app must not depend on one fixed database or file that your own running copy is also using. What the app needs beyond `node_modules` (a `.env` file, say) is listed in `autonomy.share` and linked into the worktree.

Permissions: a plugin's agents cannot set their own permission mode, so your permission settings apply to them. A worker needs to run Sting's scripts, edit files under `.claude/worktrees/`, and use git and `gh`; allow those in your settings if you do not want a prompt for each (the exact rules depend on where the plugin is installed). A worker that is stopped before it finishes leaves its item `in-progress`, and the next session start resumes it.

## Quarantine

The gate runs each failed test once more (`gate.retries`, default 1). A test that goes red on the first run and green on the second is *flaky*, not red: the gate stays green, and the oscillation is recorded. After `gate.flaky_after` oscillations within `gate.flaky_window_days`, the test is added to `.sting/quarantine.md`, skipped from then on, and a work item is opened for it (proposed, never approved for you). A quarantined test guards nothing, so the session summary, `/sting:status` and the release report all say how many there are. `node scripts/quarantine.mjs list` shows them; once the cause is fixed, `quarantine.mjs release <story> "<test title>"` runs the test five times with no retries and takes it out of quarantine only if all five pass. The agent cannot edit the quarantine file.

## Releases and verification

- **`/sting:release-test <version>`** starts the app, runs every approved story, and writes `.sting/releases/<version>.md`: the stories grouped by area, with any console errors and visual differences found, the quarantined tests, and the stories still awaiting a fix (the known bugs of that release). With `--prod-url <url>` it runs only stories you marked `prod_safe: true`, against that URL, with no visual comparison, after you confirm. Sting cannot tell whether a story is really read-only; that flag is your claim.
- **`/sting:release-check <version> --released`** records that the release went out: work items that were `done` become `released`, and for those with signals Sting takes the "before" figure, how often the problem happened per 100 sessions in the 14 days before. If you give a time in the past (`--at`), only what was done by then is part of it; the rest waits for the next release. `--items` picks exactly which ones.
- **`/sting:release-check`** later compares that with the period since the release, as soon as `verification.min_sessions` sessions or more have gone by. If the rate fell by at least `verification.min_improvement`, the item is **verified**; if not, it is **reopened** and needs a new approval. Items without signals, and ones whose source cannot be measured, are verified by the release test instead, or by you, by hand.
- **Publishing** is separate. For a verified fix Sting writes a proposed changelog entry and, if feedback records are linked, a short notification. You see the exact text and approve it; only then does Sting call the app's `changelog_draft` tool with `approved: true`, and mark the linked feedback `resolved`. The approval is tied to the exact text (it carries a 20-character code computed from it, `publish-<item id>-<code>`), is used up by publishing, and a different text needs a new approval.

The measure needs three things from the app, all described in `docs/signal-contract.md`: `since` and `until` on the aggregate list tools, a `sessions_count` tool (or PostHog page views with session ids), and `approved` on `changelog_draft`. `signals.mjs check` says which are missing.

## Privacy

The modules are written to the contract's rules: store the least, normalise paths, no emails or names, screenshots only with consent and with private fields masked, retention limits, rate limits. Review the consent wording and the masking on your own sensitive pages; Sting cannot judge those for you.

## How far the guarantees go

Sting is a seatbelt against lazy mistakes, not a sandbox against a determined agent. The guard watches the file-editing tools (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) and, since 0.5, it reads the commands the agent sends to the shell (`Bash`).

**What a shell command can no longer do quietly.**
- Run Playwright with `-u` or `--update-snapshots`: it needs an open approval for every story whose test the run may touch (`--update-snapshots=none` and runs of your own tests outside `tests/sting/` are left alone).
- Write (`>`, `>>`, `tee`, `sed -i`, `cp`, `mv`, `rm`) a story's test under `tests/sting/` or its baseline under `.sting/baselines/`, or a story file: the same approval the editing tools need. `tests/sting/_sting.ts` is never writable, except by the `cp` of Sting's own template that `/sting:init` does.
- Write `.sting/config.yml`: it needs an open approval of `config` (with the Edit tool the guard can see what changes and asks only for the protected settings).
- Write `.sting/cache/` (the approvals and the gate's state), `.sting/queue/`, `.sting/releases/` or `.sting/quarantine.md`: never, Sting's own scripts and hooks write them.
- Remove or move a whole folder that holds any of those (`rm -rf tests`, `mv tests/sting ...`).

The guard follows `cd`, `&&`, `;`, pipes, quotes, heredocs, `bash -c`, `eval`, `$( )` and `*` patterns, and judges a relative path from where the command runs.

**What it does not cover.** Anything that writes a file without naming it in the command line the guard reads: a script or an interpreter (`python -c`, `node -e`, `perl -pi`), `find -exec`, `xargs`, `git checkout` or `git apply`, a path held in a variable, `npm run` scripts that update snapshots without saying so, or a program the agent writes and then runs; and anything you do yourself. A command the guard cannot read is let through. Sting's own tooling also refuses to update baselines without an open approval. Review the diff of `tests/sting/` and `.sting/baselines/` like any other change. This is also why every autonomous fix ends in a pull request that you review: the worker is held to what it cannot change by Sting's own checks at the end, not by a sandbox.

Night mode runs on GitHub's machines with the secrets **you** create for it (the workflow names them and never holds a value). Its fix workers run shell commands there, bounded by a budget and a time limit per run, with the built-in token limited to contents and pull requests (a personal access token is optional, and your choice), and anything under `.github/` is off limits to every autonomous fix. Turn on a required review for your default branch, so that the job's token cannot merge, and keep a personal token fine-grained, for this repository only, without the Workflows permission. Everything it opens is for a person to merge. See [Night mode](docs/night-mode.md) and [SECURITY.md](SECURITY.md).

The scripts make these kinds of network call: a probe of the app URL you configure (normally `localhost`), requests to the signal endpoint you configure, requests to PostHog if you choose it, and, for night mode or a fix you allowed to run on its own, `git push` and `gh` to your repository's own remote (with night mode on, a session start also asks that remote which `sting/` branches exist, for at most five seconds). Tokens come only from the environment variables named in `config.yml`, and a signal token or a PostHog key only from one whose name starts with `STING_` or `POSTHOG_`; a PostHog key is sent only to PostHog's cloud (`*.posthog.com`), to your own computer, or to the address you set yourself in `STING_POSTHOG_HOST`; a token is never sent over plain `http://` to a host other than localhost, and redirects are not followed. A repository you did not write chooses, in its own `.sting/config.yml`, the endpoint a token goes to, the shell commands `app.start` and `app.seed`, and the tests the gate runs: read that file before you open a session in a repository you cloned from someone else. The scripts run with your permissions, so read them before installing; they are plain Node in `scripts/`.

Text that end users write is untrusted input to an AI agent. Sting strips hidden characters, wraps it, labels it as data, keeps it out of the session summary and out of committed files, and removes emails, phone-like numbers and secrets from what the agent writes into work items, commit messages and pull requests. That lowers the risk of prompt injection; it does not remove it. Read what the agent proposes before you approve it.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
npm test                       # unit tests, no browser needed (mock MCP and PostHog servers run in-process)
cd test/e2e && npm install && npx playwright install chromium && cd ../..
npm run test:e2e               # real hooks, git and Playwright against a small fixture app (a fake gh stands in for GitHub)
claude plugin validate .
```

## License

MIT. See [LICENSE](LICENSE).
