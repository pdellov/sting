---
name: release-test
description: "Run the whole Sting suite before a release and write the release report: every approved story grouped by area, with any console errors and visual differences found, the quarantined tests, and the known bugs still waiting for a fix. /sting:release-test <version> runs it against the local app; add --prod-url <url> to run only the stories marked prod_safe against production, read-only. The report goes to .sting/releases/<version>.md."
argument-hint: "<version> [--prod-url <url>]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/release.mjs" *) Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/queue.mjs" *)
---

# /sting:release-test

Test a release with everything Sting knows, and leave a report a person can read. This runs tests and writes one file; it does not deploy, tag or publish anything.

Hard rules:
- The result is the script's, not yours. Never describe a red run as green, and never decide that a failure "does not matter": say what failed and let the user decide.
- Do not edit a test, a baseline or a story to get a better result. If a visual difference is intended, that is a story change the user has to approve (see `sting:write-stories`).
- Against production only the stories the **user** marked `prod_safe` run, and only after they confirm (step 2).

## 1. Which release

The user's arguments: `$ARGUMENTS`. The first word is the release name (for example `1.4.0`: letters, digits and `. _ + -`). If there is none, ask which release this is, and suggest the `version` in `package.json` or the latest git tag if you can see one.

## 2. Against production? Only if asked

Add `--prod-url <url>` only if the arguments contain it. It switches the run to the stories marked `prod_safe: true`, against that URL, without the visual comparison (production data is not the data the baselines were taken with), and without counting flaky runs. Sting cannot check that a story is really read-only: a story that creates or deletes something must not carry the flag.
Before running it, tell the user in two lines which URL and which stories (search `.sting/stories` for `prod_safe: true` with the Grep tool to list them), and ask with `AskUserQuestion` (`Run it` / `Cancel`) whether these are safe to run against production. Do not run it without a yes.

## 3. Run it

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/release.mjs" test <version> [--prod-url <url>]
```

It starts the app (or uses the URL), runs every approved story and takes a few minutes. Exit code 0 is PASS and 1 is FAIL; any other failure to run is explained in its own message (a missing browser, a missing test file): say what it says.

## 4. Report

Show the summary it printed, then, from `node "${CLAUDE_PLUGIN_ROOT}/scripts/release.mjs" show <version>`, the parts that need a decision, briefly:
- **Problems**, by kind: console errors (the page threw), visual differences, failed criteria. For each, the story and what it says.
- **Quarantined tests**: they were not run, so they guard nothing in this release. Say how many and that each has a work item.
- **Known bugs**: stories awaiting a fix. These are not new, but they ship with this release.
- **Not run in production**: the approved stories that are not `prod_safe` (production runs only).

Then one line on what is next:
- FAIL: the failed stories have to be fixed (`/sting:next`), or the user decides to ship with them; either way the report stays in `.sting/releases/<version>.md`.
- PASS: when the release is really out, run `/sting:release-check <version> --released` to record it. That is what lets Sting measure, later, whether the fixes in it worked. Do not record a release that has not gone out.
