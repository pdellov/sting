---
name: init
description: "Set up Sting in this repo in one session: detect the stack and what the app already has, write .sting/config.yml, map the app, create baseline stories with Playwright tests and reference screenshots (with the user's approval), then propose the optional parts in one question (Playwright, feedback, navigation friction, MCP intents, night mode) and build the ones the user picks. Run once per repo, on an existing app or a new one."
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" *) Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/signals.mjs" *) Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/workflow.mjs" *) Bash(git remote get-url origin) Bash(git status --short *)
---

# /sting:init

Set this app up so Sting can guard it, all in one session: the checks, the context, the first stories, and the optional parts the user chooses (feedback, navigation friction, MCP intents, night mode), which Sting builds here too. Work through the steps in order, and keep the user informed with short progress lines. Ask only what you cannot detect.

Hard rules for the whole session:
- Credentials never go into any file or any message. The config holds only the **names** of environment variables.
- Stories and tests are created only after the user approves them (step 9). Never answer an approval question yourself.
- Nothing is installed or added to the app without the user's yes. Step 3 says what each part adds, and choosing it is the yes for that part; each part still says what it is about to run or add, and asks its own questions, before it does. What the user did not choose is not built, and nothing is built because an earlier part went well.
- If a Sting guard blocks a write, there is no open approval for it. Do not work around it; tell the user.

## 0. Preconditions

1. Node is available (`node --version`: Sting's scripts and the Playwright tests run on it, whatever language the app is written in) and this folder is a git repository (`git rev-parse --is-inside-work-tree`). If it is not a git repo, say Sting needs one to tell what a session touched, and offer to run `git init`.
2. If `.sting/config.yml` already exists, Sting is already set up. Say so and offer only to fill gaps (missing map entries, missing stories, missing support file, parts not yet set up). Do not overwrite the config, stories or context without asking.

## 1. Detect the stack and what the app already has

Look, do not guess, and do not assume a language: the app may be JavaScript, Python, Ruby, PHP, Go, Java, .NET or anything else that serves a web page. Check the project's manifest and lock file (`package.json`, `pyproject.toml`, `requirements.txt`, `Gemfile`, `composer.json`, `go.mod`, `pom.xml`, `*.csproj`, ...), how it is started in development (scripts, `Makefile`, `Procfile`, `docker-compose.yml`, the framework's own command) and how it is seeded, how routes are declared (route files, a routes table, controllers, templates), how login works (a login page, an auth library, middleware), and the package manager.

Also look for four things that decide what Sting can offer in step 3, and note the file or package that shows each:
- **Playwright**: `@playwright/test` in the manifest or `npx --no-install playwright --version`, a `playwright.config.*`, an `e2e/` or `tests/` folder; and whether a Chromium build is installed.
- **Analytics**: PostHog (`posthog-js` or `posthog-node` in the manifest, a `posthog.init` or its snippet in a layout, a PostHog host in the environment settings) and other tools (Google Analytics: `gtag` or a `G-…` id; Segment, Mixpanel, Amplitude, Plausible, Matomo, Hotjar, Clarity; Sentry for errors).
- **A feedback system the app already has**: a table or model named like `feedback`, `bug_report`, `idea`, `suggestion`, `ticket`, `review` or `complaint`; a widget or dialog ("Send feedback", "Report a bug"); an admin page that lists reports; a form endpoint; MCP tools that already expose such records.
- **An MCP server**: `@modelcontextprotocol/sdk`, `fastmcp`, the `mcp` Python package or similar, a `/mcp` route; and the names of its tools.

Report what you found in five to eight lines, including the roles you can see in the code (admin, member, ...) and, for each of those four, what exists or that nothing was found.

## 2. Ask for the configuration

Ask with `AskUserQuestion`, offering what you detected as the first option (the user can always choose "Other" and type). Ask:
- the **start command** and **URL** (for example `npm run dev` on `http://localhost:3000`, or `python manage.py runserver $PORT`, or `bin/rails server -p $PORT`). Say that Sting starts the app on a free port of its own, passed in the `PORT` environment variable, when it runs the gate for a fix built in a separate worktree, so the start command (or the app's dev server) should honour `PORT` (most frameworks do); an app that ignores it only works for fixes the user runs by hand;
- the **seed command** for test data, or none;
- the folders a fix's separate git worktree must share with this checkout so the app can run there (installed dependencies and local settings that are not committed: `node_modules`, `.venv`, `vendor`, `.env`, ...). Offer what you saw as untracked and set them as `autonomy.share` in the config;
- the **test user** for each role as the name of an environment variable (suggest `STING_ADMIN`, `STING_MEMBER`, ...). Explain that each variable holds `username:password`, that they must set it in their shell before the gate runs, and that you will never read the value;
- the **critical flows** (suggest `login` when there is one);
- the **language** for stories and context: detect it from the README and the UI copy, and offer it alongside English (the default).

Then write `.sting/config.yml` from `${CLAUDE_PLUGIN_ROOT}/templates/config.yml` with those answers, keeping its comments. Leave every `signals:` value and `nightly.enabled` as the template has them: a part is switched on only at the end of its own steps (step 10).

## 3. Propose what to set up, in one question

Ask **once**: one `AskUserQuestion` call that holds two questions, both `multiSelect: true`. (A question takes at most four options, so the parts are split in two groups, and each group ends with `None for now`.) Offer only what makes sense after step 1, put the best fit first and mark it `(Recommended)`. Each option's description says what it does and what it adds to the app. This is not an approval question: it carries no `[sting:approve ...]` marker.

**Question 1, header `Tooling`:**
- `Playwright + Chromium`, only if step 1 found Playwright or a browser missing (recommended then, because without it nothing can be tested): "Runs the stories. Adds @playwright/test as a dev dependency (an app that is not written in Node gets a minimal package.json for the tests only, after you say yes) and downloads a Chromium build, and creates tests/sting/. Nothing in the app's own code changes."
- `Night mode`: "Off by default (/sting:schedule). A GitHub workflow that, on a schedule, opens one pull request of proposals and builds the fixes you approved in pull requests of their own. It never merges. Adds .github/workflows/sting-nightly.yml, and nothing is switched on until you say so. Needs the repository on GitHub."
- `None for now`

**Question 2, header `Signals`:** what Sting learns from the app's users. Each part adds code to the app.
- If step 1 found a feedback system, `Connect your feedback system`: "Found <what, and where>. Adds only an adapter that lets Sting read its records through the tools of docs/signal-contract.md: read only first, then status and reply drafts where its model allows. No second system and no new table; it says which parts of the contract the system cannot provide." Otherwise `Feedback module`: "A feedback button and dialog in the app, a table for the reports, and admin-only MCP tools that Sting reads. Adds a component, a migration and an endpoint."
- `Navigation friction`: "Rage clicks, dead clicks and errors per page." Then, by what step 1 found: with PostHog in the app, "Reuses the PostHog already in the app: nothing to install, and a read-only key for Sting."; with other analytics only, "A small tracker in the app: no second analytics vendor, adds a table and a snippet."; with none, "Installs PostHog (posthog-js and its init code) or adds a small tracker in the app; you choose when it starts." In every case: "You confirm the source when it starts."
- `MCP intents`, only if step 1 found an MCP server: "Records what people's AI assistants wanted from your MCP server and could not do. Adds a table and a few lines to the server."
- `None for now`

Put first what costs the user least: connecting an existing feedback system, reusing PostHog. If they pick `None for now` together with other options, ask which they meant. If they pick nothing, go on without any part and give the commands to add them later in the summary.

## 4. Playwright

Sting needs a recent `@playwright/test` in this project (it is tested with 1.66) and a Chromium build.
- Check: `npx --no-install playwright --version`. If it is there, there is nothing to do.
- If it is missing and the user chose it in step 3: say the exact commands you are about to run, and run them: install `@playwright/test` as a dev dependency with the project's package manager, then `npx playwright install chromium`.
- If the project has no `package.json` (the app is written in another language), the tests still need Node: say so, and with the user's yes add a minimal root `package.json` (`"private": true`, `@playwright/test` as its only devDependency), install it, add `node_modules/` to `.gitignore`, and note that anyone running the tests needs `npm install` once. The app itself is not touched.
- If it is missing and the user did not choose it, nothing can be tested here. Do steps 5 to 7 (the context is useful anyway), skip steps 8 to 10 (stories, tests and the parts are all proved by tests), say so, and put `/sting:init` in the summary as the way to carry on: it fills the gaps.

## 5. Install the support files

```bash
mkdir -p tests/sting
cp "${CLAUDE_PLUGIN_ROOT}/templates/_sting.ts" tests/sting/_sting.ts
```

Use `cp` and not a file-writing tool: `_sting.ts` is protected from agent edits on purpose, since it holds the console and visual checks.
Add `.sting/cache/` to `.gitignore` if it is not there (create the file if needed). Everything else under `.sting/` and `tests/sting/` is committed. (Fixes built on their own get their git worktrees under `.claude/worktrees/`; Sting keeps that folder out of `git status` by itself, through `.git/info/exclude`, so nothing else needs adding.)

## 6. Map the app

Write `.sting/context/map.md`, following `${CLAUDE_PLUGIN_ROOT}/templates/context/map.md`: one `##` section per main page, route or feature, with `- name:`, `- files:` (comma-separated paths or globs of the files that implement it) and `- keywords:`. Cover the 5 to 15 areas that matter, from the real routes you found, whatever the framework calls them. Do not list the template's `/example`.
Also give shared code its own area, for example `## shared` with the layout, global styles and common components, so that changes to those files are tied to something. (Changed files that no area claims run only the critical stories, and the gate says so; `gate.unmapped: all` in the config runs every story for them instead, which is safer but slower.)

## 7. Derive the conventions

Write `.sting/context/conventions.md` from what the code really does: UI components and patterns, naming, how the front end calls the back end and the shape of errors, and where tests live. Keep it short and concrete, because it is added to prompts.
Create `.sting/context/pitfalls.md` and `.sting/context/decisions.md` from the templates. Add a decision only if the code or README states one; do not invent history.

## 8. Propose baseline stories

For each main flow (not every page), draft one story describing how it works **today**: `origin: init`, `status` to be `approved` once confirmed. Include the sign-in flow with `critical: true` when there is one.
Apply `sting:bug-patterns` to each draft, but keep init stories to 6 criteria or fewer so the first suite stays fast. Follow the story format and the id scheme in the `sting:write-stories` skill (`<area-slug>-<nnn>`, file `.sting/stories/<area-slug>/<id>.md`).
Show the drafts in chat, grouped by area.

## 9. Get approval, in batches

Show every draft in full in the chat first, grouped by area (step 8). Then ask with `AskUserQuestion`, using the exact protocol of the `sting:write-stories` skill (step 4): one question for up to 8 stories, with one marker `[sting:approve <id> <id> ...]` that names them all, and the options `Approve all` / `Choose one by one` / `Change` / `Reject all`. With more than 8 stories, ask one question per group of areas (several questions in one call, at most 4 per call). `Choose one by one` falls back to one question per story, as in that skill. Revise any draft the user asks to change, and show it again.
If Sting reports it could not read an answer, ask the user to type `/sting:approve <ids>` instead.

For the approved stories only:
1. Write the story files with `status: approved`.
2. If the app has sign-in, write `tests/sting/_login.ts` exporting `loginAs(page, role)`, built on `testUser(role)` from `./_sting` and this app's real login form. (The guard only allows this once an approval is open, which is why it comes after the approvals.)
3. Generate each test with the `sting:story-to-test` skill.
4. Run them all:
   `node "${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" --stories <id>,<id>,...`
   Fix test problems (selectors, timing). If a test fails because the **app** is actually broken, do not bend the test: tell the user which story and why, and ask whether to fix the app now or leave that story out for now.
5. When they are green, save the first reference screenshots:
   `node "${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" --stories <id>,<id>,... --update-baselines`
   Look at each image it reports under `.sting/baselines/` and confirm it shows the real page in the intended state (signed in, no error, no spinner). Then run the stories once more without `--update-baselines`: they must be green.

## 10. Build the parts the user chose

For each part chosen in step 3, in this order (**feedback, then navigation friction, then MCP intents, then night mode**), say which one you are starting, then read its skill file and follow it from its first step, exactly as if the user had run its command. Those skills can only be started by the user, so you read the file instead of invoking it:

| Part | File to read | Its command |
| --- | --- | --- |
| Feedback | `${CLAUDE_PLUGIN_ROOT}/skills/module-feedback/SKILL.md` | `/sting:module-feedback` |
| Navigation friction | `${CLAUDE_PLUGIN_ROOT}/skills/module-replay/SKILL.md` | `/sting:module-replay` |
| MCP intents | `${CLAUDE_PLUGIN_ROOT}/skills/module-mcp-intents/SKILL.md` | `/sting:module-mcp-intents` |
| Night mode | `${CLAUDE_PLUGIN_ROOT}/skills/schedule/SKILL.md` | `/sting:schedule` |

- The choice in step 3 starts a part. It does not replace the part's own questions, or its yes before it installs a dependency or edits the app: keep every one of them. Do not ask again what steps 1 and 3 already settled (that the app has a feedback system and the user chose to connect it, that PostHog is in the app, where the MCP server is).
- A source is switched on in the config (`signals.feedback`, `signals.mcp_intents`, `signals.replay`) only after `node "${CLAUDE_PLUGIN_ROOT}/scripts/signals.mjs" check --enable <source>` ends with `Result: OK`: the skills say how. If a part cannot get there in this session (the check fails, or the admin token or API key is not yet in the environment of the shell that runs Claude Code, which takes a restart of it), **report it, leave that source off and go on to the next part**. Do not retry in a loop and do not bend the check. Say what is missing, and that the part's own command picks up at the proof.
- The stories of a part are approved the way step 9 does it: shown in full, then one batch question.
- When a part ends, say in one line what was built or connected, and whether its source is on.

## 11. Summary

Finish with **one** summary, in this order:
- **Installed**: what you added to the project or the app (packages, files, tables, components, the workflow). **Connected**: existing things Sting now reads through an adapter, and which parts of the contract they cannot provide.
- **Switched on**, and **built but still off** with the one thing each is waiting for (for example the admin token in both shells, then the part's own command).
- **Skipped**, each with the command that adds it later: `/sting:module-feedback`, `/sting:module-replay`, `/sting:module-mcp-intents`, `/sting:schedule`; and `/sting:init` for Playwright and the stories if they were skipped.
- Approved stories (count, and which are critical), tests green, baselines saved.
- The areas in the map and any code you could not map.
- The environment variables the user still has to set (names only).
- What to commit: `.sting/` (except `cache/`), `tests/sting/`, `.gitignore`, and the files the parts above added. Night mode needs all of it committed and pushed before its first run.
- The optional check that runs every approved story on each pull request (a GitHub workflow): `/sting:schedule --suite`, once the repository is on GitHub.
- How it works from now on: Sting adds context to prompts, asks for stories when a request changes what users see, and the gate runs whenever Claude is about to stop. With a source on, a summary of signals appears at session start and `/sting:triage` turns signals into work (it asks, for each approved fix, whether Sting may build it on its own, ending in a pull request). `/sting:status` shows where things stand; around a release `/sting:release-test` and `/sting:release-check` test it and later check whether the fixes worked.
