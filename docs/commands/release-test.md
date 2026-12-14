# /sting:release-test

Runs the whole suite before a release and writes the release report.

**Run it:** `/sting:release-test <version> [--prod-url <url>]`

**What it does:** starts the app, runs every approved story, and writes `.sting/releases/<version>.md`: the stories by area, console errors and visual differences, the quarantined tests (which guard nothing), and the stories still awaiting a fix (the known bugs that ship). With `--prod-url` it runs only stories you marked `prod_safe: true`, against that URL, with no visual comparison, after you confirm. Sting cannot tell whether a story is really read-only: the flag is your claim.

**Never:** edits a test, a baseline or a story to get a better result. A red suite exits non-zero, so the same command can be a CI check (see [night mode](../night-mode.md#the-pull-request-check)).
