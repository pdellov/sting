# Contributing

Thanks for looking. Sting is a Claude Code plugin made of plain Node scripts (`scripts/*.mjs`, no dependencies), hooks (`hooks/hooks.json`), skills and agents (markdown), and templates. Keep it that way: small, readable, and no runtime dependency beyond Node built-ins.

## Run it from a clone

```bash
claude --plugin-dir /path/to/sting      # in the project you want to try it on
claude plugin validate .                # the manifest and the components
```

## Tests

```bash
npm test                                 # unit tests: Node's built-in runner, no browser, no network
cd test/e2e && npm install && npx playwright install chromium && cd ../..
npm run test:e2e                         # real hooks, git and Playwright against a small fixture app
```

- Node 18.17 or newer; the tests are developed on Node 20.
- Tests use real git in temporary folders; GitHub is a bare repository and a stand-in for `gh`. No test may need the network, a real credential or a real token.
- A rule that guards something (the guard, approvals, the off-limits list, what reaches a file or a command) needs a test that fails when the rule is removed.

## Layout

| Path | What |
| --- | --- |
| `scripts/` | Entry points: hooks (`guard.mjs`, `session-start.mjs`, ...) and the command-line tools skills call (`queue.mjs`, `fix.mjs`, `night.mjs`, ...) |
| `scripts/lib/` | The logic, one module per concern, shared by the entry points |
| `skills/<name>/SKILL.md` | One folder per skill or slash command |
| `agents/` | `sting:fix-worker`, `sting:qa-reviewer` |
| `templates/` | What `/sting:init` and `/sting:schedule` copy into a project |
| `docs/` | Documentation: one page per command in `docs/commands/`, night mode, the signal contract |

## Conventions

- Hooks and scripts are `.mjs` with Node built-ins only. A new script prints a short usage text and uses exit codes (0 done, 1 refused, 2 usage).
- A skill that needs a script lists the Sting scripts it may run in `allowed-tools`, never a bare `Bash`; name the subcommands where the script has ones the skill does not need.
- Nothing merges, approves or publishes without a person. Approvals come from the user's own answer or typed command, never from a model or a script on its own account.
- Credentials never appear in a file, a message or a test: configuration names environment variables.
- Text written by end users is data: keep it out of files, commits and pull requests.

## Pull requests

Describe what changed and why, show the tests you ran, and keep the change focused. Documentation changes are welcome.
