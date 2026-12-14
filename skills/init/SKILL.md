---
name: init
description: "Set up Sting in this repo: detect the stack, write .sting/config.yml, map the app, derive conventions, propose and (with the user's approval) create baseline stories with Playwright tests and reference screenshots. Run once per repo, on an existing app or a new one."
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" *)
---

# /sting:init

Set this app up so Sting can guard it, all in one session. Work through the steps in order, and keep the user informed with short progress lines. Ask only what you cannot detect.

Hard rules for the whole session:
- Credentials never go into any file or any message. The config holds only the **names** of environment variables.
- Stories and tests are created only after the user approves them (step 8). Never answer an approval question yourself.
- If a Sting guard blocks a write, there is no open approval for it. Do not work around it; tell the user.

## 0. Preconditions

1. Node is available (`node --version`: Sting's scripts and the Playwright tests run on it, whatever language the app is written in) and this folder is a git repository (`git rev-parse --is-inside-work-tree`). If it is not a git repo, say Sting needs one to tell what a session touched, and offer to run `git init`.
2. If `.sting/config.yml` already exists, Sting is already set up. Say so and offer only to fill gaps (missing map entries, missing stories, missing support file). Do not overwrite the config, stories or context without asking.

## 1. Detect the stack

Look, do not guess, and do not assume a language: the app may be JavaScript, Python, Ruby, PHP, Go, Java, .NET or anything else that serves a web page. Check the project's manifest and lock file (`package.json`, `pyproject.toml`, `requirements.txt`, `Gemfile`, `composer.json`, `go.mod`, `pom.xml`, `*.csproj`, ...), how it is started in development (scripts, `Makefile`, `Procfile`, `docker-compose.yml`, the framework's own command) and how it is seeded, how routes are declared (route files, a routes table, controllers, templates), how login works (a login page, an auth library, middleware), any existing Playwright setup (`playwright.config.*`, `e2e/`, `tests/`), whether the app already runs an MCP server, and the package manager.
Report what you found in five to eight lines, including the roles you can see in the code (admin, member, ...).

## 2. Ask for the configuration

Ask with `AskUserQuestion`, offering what you detected as the first option (the user can always choose "Other" and type). Ask:
- the **start command** and **URL** (for example `npm run dev` on `http://localhost:3000`, or `python manage.py runserver $PORT`, or `bin/rails server -p $PORT`). Say that Sting starts the app on a free port of its own, passed in the `PORT` environment variable, when it runs the gate for a fix built in a separate worktree, so the start command (or the app's dev server) should honour `PORT` (most frameworks do); an app that ignores it only works for fixes the user runs by hand;
- the **seed command** for test data, or none;
- the folders a fix's separate git worktree must share with this checkout so the app can run there (installed dependencies and local settings that are not committed: `node_modules`, `.venv`, `vendor`, `.env`, ...). Offer what you saw as untracked and set them as `autonomy.share` in the config;
- the **test user** for each role as the name of an environment variable (suggest `STING_ADMIN`, `STING_MEMBER`, ...). Explain that each variable holds `username:password`, that they must set it in their shell before the gate runs, and that you will never read the value;
- the **critical flows** (suggest `login` when there is one);
- the **language** for stories and context: detect it from the README and the UI copy, and offer it alongside English (the default).

Then write `.sting/config.yml` from `${CLAUDE_PLUGIN_ROOT}/templates/config.yml` with those answers, keeping its comments.

## 3. Playwright

Sting needs a recent `@playwright/test` in this project (it is tested with 1.66) and a Chromium build.
- Check: `npx --no-install playwright --version`.
- If it is missing, say what you are about to run and ask before running it: install `@playwright/test` as a dev dependency with the project's package manager, then `npx playwright install chromium`.
- If the project has no `package.json` (the app is written in another language), the tests still need Node: say so, and with the user's yes add a minimal root `package.json` (`"private": true`, `@playwright/test` as its only devDependency), install it, add `node_modules/` to `.gitignore`, and note that anyone running the tests needs `npm install` once. The app itself is not touched.

## 4. Install the support files

```bash
mkdir -p tests/sting
cp "${CLAUDE_PLUGIN_ROOT}/templates/_sting.ts" tests/sting/_sting.ts
```

Use `cp` and not a file-writing tool: `_sting.ts` is protected from agent edits on purpose, since it holds the console and visual checks.
Add `.sting/cache/` to `.gitignore` if it is not there (create the file if needed). Everything else under `.sting/` and `tests/sting/` is committed. (Fixes built on their own get their git worktrees under `.claude/worktrees/`; Sting keeps that folder out of `git status` by itself, through `.git/info/exclude`, so nothing else needs adding.)

## 5. Map the app

Write `.sting/context/map.md`, following `${CLAUDE_PLUGIN_ROOT}/templates/context/map.md`: one `##` section per main page, route or feature, with `- name:`, `- files:` (comma-separated paths or globs of the files that implement it) and `- keywords:`. Cover the 5 to 15 areas that matter, from the real routes you found, whatever the framework calls them. Do not list the template's `/example`.
Also give shared code its own area, for example `## shared` with the layout, global styles and common components, so that changes to those files are tied to something. (Changed files that no area claims make the gate run every story, which is safe but slow.)

## 6. Derive the conventions

Write `.sting/context/conventions.md` from what the code really does: UI components and patterns, naming, how the front end calls the back end and the shape of errors, and where tests live. Keep it short and concrete, because it is added to prompts.
Create `.sting/context/pitfalls.md` and `.sting/context/decisions.md` from the templates. Add a decision only if the code or README states one; do not invent history.

## 7. Propose baseline stories

For each main flow (not every page), draft one story describing how it works **today**: `origin: init`, `status` to be `approved` once confirmed. Include the sign-in flow with `critical: true` when there is one.
Apply `sting:bug-patterns` to each draft, but keep init stories to 6 criteria or fewer so the first suite stays fast. Follow the story format and the id scheme in the `sting:write-stories` skill (`<area-slug>-<nnn>`, file `.sting/stories/<area-slug>/<id>.md`).
Show the drafts in chat, grouped by area.

## 8. Get approval, in batches

Show every draft in full in the chat first, grouped by area (step 7). Then ask with `AskUserQuestion`, using the exact protocol of the `sting:write-stories` skill (step 4): one question for up to 8 stories, with one marker `[sting:approve <id> <id> ...]` that names them all, and the options `Approve all` / `Choose one by one` / `Change` / `Reject all`. With more than 8 stories, ask one question per group of areas (several questions in one call, at most 4 per call). `Choose one by one` falls back to one question per story, as in that skill. Revise any draft the user asks to change, and show it again.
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

## 9. Propose the signal modules

Sting can learn what users run into, through three optional modules. Based on what you found in step 1, recommend, do not build:
- **Feedback** (`/sting:module-feedback`): a button and dialog in the app where users report bugs and ideas. Suitable for almost any app.
- **MCP intents** (`/sting:module-mcp-intents`): records what people's AI assistants wanted from the app's MCP server and could not do. Offer it only if step 1 found an MCP server.
- **Navigation friction** (`/sting:module-replay`): rage clicks, dead clicks and errors per page, from PostHog (recommend it if `posthog-js` is already in the project or a PostHog server is connected here; if the app does not have it, the module installs it with the user's yes) or from a small tracker in the app.

Ask with `AskUserQuestion` (`multiSelect: true`, a "None for now" option) which ones they want. **Do not build any of them here, and do not set any `signals:` value in the config**: each module skill switches its source on only after its check passes, so Sting never tries to read a source that does not exist yet. Just give the user the commands to run, one per chosen module, in the summary. Say that nothing else for signals needs doing now: from then on a summary appears at session start, `/sting:triage` turns signals into work (and asks, for each approved fix, whether Sting may build it on its own, ending in a pull request), `/sting:status` shows where things stand, and around a release `/sting:release-test` and `/sting:release-check` test it and later check whether the fixes worked. If they want Sting to work while they sleep, `/sting:schedule` sets up night mode on GitHub: one pull request of proposals a night (merging it approves them) and fixes built in pull requests of their own.

## 10. Summary

Finish with a short summary:
- approved stories (count, and which are critical), tests green, baselines saved;
- the areas in the map and any code you could not map;
- the environment variables the user still has to set, if any;
- what to commit: `.sting/` (except `cache/`), `tests/sting/`, `.gitignore`;
- the optional check that runs every approved story on each pull request (a GitHub workflow): `/sting:schedule --suite`, once the repository is on GitHub;
- the module commands to run next, if they chose any;
- how it works from now on: Sting adds context to prompts, asks for stories when a request changes what users see, and the gate runs whenever Claude is about to stop.
