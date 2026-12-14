---
name: schedule
description: "Set up night mode: a GitHub Actions workflow that, on a schedule, reads the signals and opens one pull request with proposals (merging it approves them), then builds up to a few approved fixes in pull requests of their own. It never merges anything. Run /sting:schedule once, after /sting:init and at least one signal module. With --suite it sets up the check that runs every approved story on pull requests instead."
argument-hint: "[--suite]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/workflow.mjs" *) Bash(git remote get-url origin) Bash(git status --short *)
---

# /sting:schedule

Writes `.github/workflows/sting-nightly.yml` and, once the user approves it, switches `nightly.enabled` on in `.sting/config.yml`. Sting writes the file only: it does not commit, push or create secrets, and a secret value never passes through this chat.

Hard rules:
- Never ask for, print or write a secret. The workflow names secrets; the user creates them in GitHub (Settings → Secrets and variables → Actions, or `gh secret set NAME` typed by them).
- You never approve. The `nightly` settings are protected: change them only after the user's answer `Approve` to the question in step 3.

## 0. Check the setup

- `.sting/config.yml` must exist (else: `/sting:init`). The night run starts from a fresh clone of the repository, so what it needs must be **committed and pushed**: the config, `tests/sting/`, the stories and the queue. Run `git status --short .sting tests/sting` and tell the user what is not committed.
- `git remote get-url origin` must be a GitHub repository. If not, say so and stop. The project must sit at the root of that repository: if the workflow script says it is in a folder, tell the user night mode needs it at the root for now, and stop.
- If no signal source is switched on (`signals.feedback`, `signals.mcp_intents`, `signals.replay` in the config), the night has nothing to propose: say that, and that approved fixes are still built. Carry on only if the user wants that.
- The night run reads signals from `signals.source.url` (empty means the app URL plus `/mcp`) or from PostHog. If that address is local (the usual case), the job first brings the app up on GitHub's machine, using the start and seed commands of the config the way the gate does, and reads the signals from that copy. Check that `app.start` is set (without it triage would find a source problem every night; approved fixes are still built). Tell the user what that copy holds: the data `app.seed` creates, plus whatever the app's own environment points it at; if `app.start` needs environment variables (a database address, say), they go under `env:` in the workflow, as secrets. To read the real feedback of their users instead, `signals.source.url` can be set to a deployed address, with its token as a secret (a protected setting: it needs their approval, as in step 3).
- If the argument is `--suite`: ask only the first question of step 1 (the repository and the tag), then do steps 4 and 5.

## 1. Ask what Sting cannot know

In chat, in plain text (the answer is free text): which GitHub repository is Sting installed from (`owner/repository`), and which release tag or commit the night run should use (suggest the newest release tag, `sting--v<version>`, which `claude plugin tag` makes; a full 40-character commit is the strictest choice, since a tag can be moved by whoever owns the repository; never choose it yourself and never use a branch such as `main`). The workflow fetches that repository at exactly that tag or commit and loads it with `--plugin-dir`, and installs the Claude Code release written in the file, so that an update never changes what runs while the user sleeps. While that repository is private, the job needs a read token (secret `STING_REPO_TOKEN`).

Then one `AskUserQuestion` call with these questions (`multiSelect`: false):
- `Schedule`: "At what time should it run? (UTC, a few minutes past the hour: GitHub delays runs that start exactly on the hour)" → `01:17 UTC`, `04:17 UTC`, `07:17 UTC`. Turn the answer into cron fields, for example `17 4 * * *`.
- `Claude access`: "Which credential does the night run use?" → `API key (ANTHROPIC_API_KEY)` = `--auth api-key`, `Subscription token (CLAUDE_CODE_OAUTH_TOKEN, from claude setup-token)` = `--auth oauth`.
- `Limit`: "At most how many fix pull requests a night?" → `1`, `3`, `5`.

The install command is guessed from the lock file. If the project has no `package.json` (another stack) or the guess is wrong, ask which single command installs its dependencies and pass it as `--install "<command>"`.

## 2. Write the workflow

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workflow.mjs" night --repo <owner/sting> --ref <tag> --cron "<cron>" --auth <api-key|oauth> --write
```

If it says the file already exists and is different, show the user what differs, ask, and only then repeat with `--force`. Print what the script says about secrets and settings as it is.

## 3. Switch it on

Ask with `AskUserQuestion`, one question: "Turn night mode on? From the next scheduled run it will read signals, open one pull request with proposals (merging it approves them) and build up to <N> approved fixes that you allowed to run unattended, each in its own pull request. It never merges anything. [sting:approve config]". `header`: `Night mode`; options `Approve`, `Change`, `Reject`.

On `Approve`, set in `.sting/config.yml` (keep its comments): `nightly.enabled: true` and `nightly.max_prs: <N>`. If Sting could not read the answer, nothing was recorded: ask them to type `/sting:approve config`.

## 4. The pull-request check (only with `--suite`, or if the user asks for it)

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/workflow.mjs" suite --repo <owner/sting> --ref <tag> --branch <release branch> --write
```

It runs every approved story on each pull request to that branch and keeps the report as an artifact. A red suite fails the check; whether that blocks the merge is the branch protection rule the user sets.

## 5. Tell the user what is left to do

Short and in this order: create the secrets listed (by name); turn on Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests"; commit and push the workflow, the config and anything uncommitted; then run the workflow once by hand (Actions → Sting night mode → Run workflow) and look at the job's summary. Explain: `nightly.enabled: false` pauses it, and until a person merges, nothing it opened changes the code.
