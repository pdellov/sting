# Security

## Reporting a vulnerability

Please report security problems privately, through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue for it. Include what you found, how to reproduce it, and which version (`plugin.json`) you used. You will get an answer here, in the report.

Only the latest release is supported.

## What Sting protects, and what it does not

Sting is a **seatbelt against lazy mistakes, not a sandbox against a determined agent.** Reports are welcome for anything that breaks what is *promised*, for example:

- the guard lets a file-editing tool, or a shell command it is meant to read (`>`, `tee`, `sed -i`, `cp`, `mv`, `rm`, `playwright test -u`), change a story's status, a test, a baseline or a protected setting without an approval it should require;
- an approval can be recorded without the user's own answer or typed command;
- text written by end users reaches a file, a commit, a pull request or the session summary unlabelled or with secrets and personal data it should have removed;
- a script sends a token to a host or scheme it should not, or follows a redirect; or a signal token or PostHog key is read from a variable that does not start with `STING_` or `POSTHOG_`, or a PostHog key is sent to a host that is neither PostHog's cloud, nor this computer, nor the person's own `STING_POSTHOG_HOST`;
- a value from a work item or a config file reaches a shell command or a path unchecked;
- the night-mode workflow or `scripts/workflow.mjs` writes a secret value, or lets an unchecked value into the generated file;
- an autonomous fix can change something that is off limits to it, or merge, approve or publish without a person.

Known limits that are documented and **not** vulnerabilities: the guard reads a shell command only for what the command line itself names (redirections, `tee`, `sed -i`, `cp`, `mv`, `rm`, and Playwright's `-u`), so a script, an interpreter, `find -exec`, `xargs`, `git`, a variable that holds a path or a program the agent writes and runs can still change files; a repository you cloned decides, in its own `.sting/config.yml`, where a `STING_*` or `POSTHOG_*` token is sent, which shell commands `app.start` and `app.seed` run and which tests the gate runs, so read that file before you open a session in someone else's repository; prompt injection through user-written text is reduced, not removed. See "How far the guarantees go" in the [README](README.md).

## Handling secrets

Sting's configuration holds only the **names** of environment variables. Never put a credential in `.sting/config.yml`, a story, a work item or an issue. The night-mode workflow names GitHub secrets and never contains a value; create them in your repository settings.
