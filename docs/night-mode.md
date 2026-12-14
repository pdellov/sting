# Night mode

Night mode lets Sting work while nobody is at the keyboard, on GitHub, and hand you pull requests in the morning. It is a scheduled GitHub Actions workflow, set up by `/sting:schedule`. Nothing runs on a schedule before you set it up, and **nothing it opens is merged by Sting**: a person merges.

## What happens each night

1. **Plan.** `scripts/night.mjs plan` decides what the night does. It stops at once if `nightly.enabled` is `false` in `.sting/config.yml`. Otherwise it picks the approved fixes that you allowed to run unattended, best first, at most `nightly.max_prs`, and leaves alone any fix that was already built (its branch is on the remote, a pull request from it exists, or its story is already approved).
2. **Triage, proposals only.** If the signals come from your app at a local address (the default), the job first brings the app up using the start and seed commands of `.sting/config.yml`, as the gate does, and shuts it down afterwards. Then Claude runs `/sting:triage --night`: it reads the signals and writes proposals into `.sting/queue/`. Nobody is there to ask, so it approves nothing, writes no story and builds nothing.
3. **One proposals pull request.** `night.mjs propose-pr` commits only those proposal files to a branch `sting/proposals-<date>-<time>` and opens **one** pull request. If an earlier proposals pull request is still open, the night skips triage instead of proposing the same things again.
4. **Fixes.** For each planned fix, a `sting:fix-worker` session builds it exactly as it would on your machine (own worktree, own branch, gate green, off-limits checks, reviewer) and ends in its own pull request, or hands the fix back as a feature. Whatever a run leaves without a pull request (work in progress, a fix the worker gave up, a handed-back fix) is pushed as a branch, because the CI machine and its copy of the queue disappear when the job ends, and the branch is how the next night knows the fix was tried. If that work changes something a fix must never touch (see below), none of it is pushed: only an empty branch, as the mark, and the summary says why. Delete the branch to let a night build the fix again.
5. **Summary.** The job's summary page lists the proposals pull request and what happened to each fix.

## What you do in the morning

- **Proposals pull request.** (The night numbers its proposals from 100, and their stories from 500, so that they never collide with what you create on your machine the same day.) It lists each proposal with its criteria. **Merging it approves every proposal in it** (delete a proposal's file from the branch to leave it out; closing it approves nothing, and the next night proposes the same signals again unless you set them aside with `/sting:triage` and *Discard*). The merge approves the items and the story ids reserved for them, as manual work: it never lets a fix run unattended. Then pull, and run `/sting:triage`: it asks GitHub (`fix.mjs sync`), sees the merge, and writes each story and its failing test from the criteria you merged. For each fix it asks, as always, whether Sting may build it on its own. Commit and push the story and its test: the next night can only build what is on the remote.
- **Fix pull requests.** Review them like any other. Merging one approves its story; `/sting:status` or `/sting:next` brings the queue up to date.

Only a **person** merging counts: a pull request merged by a bot approves nothing. Sting learns of a merge by asking GitHub through `gh`, which has to be installed and signed in on your machine; without it, `/sting:triage` still lists the proposals and asks you about them in the chat as usual.

## Set it up

Run `/sting:schedule` in a project that has `/sting:init` done and at least one signal module. The project has to be at the root of its repository (GitHub reads workflows only from there, and the run starts there); `/sting:schedule` says so if it is in a folder. It asks where Sting is installed from, when to run, which Claude credential to use and how many fix pull requests per night, writes `.github/workflows/sting-nightly.yml`, and switches `nightly.enabled` on after you approve. Then, yourself:

1. Create the repository **secrets** it lists, by name (Settings → Secrets and variables → Actions): the Claude credential (`ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`), the test-user variables named in `app.test_users`, and the signal token named in `signals.source.token_env` (or PostHog's key). The workflow file names secrets and never holds a value.
2. Turn on Settings → Actions → General → **Allow GitHub Actions to create and approve pull requests**.
3. Commit and push the workflow, `.sting/` and `tests/sting/`.
4. Run it once by hand (Actions → Sting night mode → Run workflow) and read the job summary.

Signals are read from the endpoint in `signals.source.url` (empty means your app URL plus `/mcp`) or from PostHog. With the default, local address the job starts the app on GitHub's machine first, so `app.start` must be set, and that copy sees only what its environment gives it: the data `app.seed` creates, or a database you point it at with secrets (add them under `env:` of the triage and build steps in the workflow). To read your users' real feedback, set `signals.source.url` to a deployed address (a staging or production endpoint) and put its token in the secret named by `signals.source.token_env`.

Optional secrets: `STING_GH_TOKEN`, a personal access token, so that pull requests opened by the night run start your other workflows (the built-in token's pull requests do not); `STING_REPO_TOKEN`, read access to the Sting repository while that repository is private.

To pause night mode set `nightly.enabled: false` (it is protected: changing it needs your approval, like the other settings that decide what runs unattended). To stop it, delete the workflow file.

## The pull-request check

`/sting:schedule --suite` writes a second workflow, `sting-release-suite.yml`, that runs every approved story on each pull request to your release branch and keeps the report as an artifact. A red suite fails the check; whether that blocks the merge is your branch protection rule. It is independent of night mode.

## What it can and cannot do

- **Pinned.** The workflow fetches Sting at the release tag or full commit you gave (`--ref` is required: nothing picks `main` for you) and loads it with `claude --plugin-dir`, and it installs the Claude Code release written in the file (`CLAUDE_CODE_VERSION`), so that an update of either never changes what runs while you sleep. A tag can be moved by whoever owns the Sting repository; a full commit cannot. Your own dependencies come from your lock file and the Playwright browser is downloaded, as in any CI run. (This differs from `claude plugin install`; it is deliberate.)
- **Bounded.** a time limit on the job and on each Claude run (20 minutes for triage, 40 per fix) and `--max-budget-usd` on each (5 for triage, 10 per fix), all editable in the file, at most `nightly.max_prs` fix pull requests, one proposals pull request, and one job at a time (`concurrency`).
- **Narrow permissions.** The job has `contents: write` and `pull-requests: write` and nothing else. A fix's worker may run shell commands on the CI machine (that is what building a fix takes), which is why it runs there and not on your computer, why its secrets are limited to the ones you create, and why `.github/` is off limits to every autonomous fix: a fix cannot change a workflow that runs with your secrets. Each step gets only the secrets it needs (the steps that install dependencies get none). Nothing in the job merges, but its token could: turn on a required review for your default branch (branch protection), and if you use `STING_GH_TOKEN`, make it a fine-grained token for this repository alone, without the Workflows permission.
- **Still reviewed.** The worker is held to the same limits as on your machine (nothing off limits changed, still small, no dependency file, gate green, text that came from users kept out), and then a person reads the pull request.
- **Signal text is untrusted.** What users write is shown to the model only inside the triage, labelled as data; a proposal's pull request description is built by Sting from the item file (ids, counts, the title and the criteria the model wrote, cleaned of markup, emails and secrets), never from raw user text. Read the criteria before you merge: they are what the story and its test will be written from.

## When something is wrong

| You see | Likely cause |
| --- | --- |
| The job stops after "Plan the night" | `nightly.enabled` is `false`, or the config is not on the default branch |
| "The proposals are on branch … but no pull request was opened" | The repository setting in step 2 above is off, or the token cannot create pull requests |
| Triage is skipped | An earlier proposals pull request is still open, or no signal source is switched on |
| Triage reports "SOURCE PROBLEM" | The app could not start on GitHub's machine (read the Triage step's log: `app.start` needs there the environment it has on yours, as secrets), the endpoint is not reachable, or its token secret is missing |
| A fix is "left alone" | Its branch is already on the remote, it has a pull request, its story is not committed, or it is over tonight's limit |
| The Claude step fails at once | The Claude credential secret is missing or expired |
| Tests cannot sign in | A test-user secret named in `app.test_users` is missing |
| Nothing happens on schedule | In a public repository, GitHub disables scheduled workflows after 60 days without activity; re-enable it and run it once by hand |
