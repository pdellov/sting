# /sting:init

Sets Sting up in a repository, in one session, on an existing app or a new one, in any stack that serves web pages.

**Run it:** once per repository. `/sting:init`

**What it does**
1. Detects the stack (language, how the app starts and is seeded, how routes are declared, how login works, any Playwright setup, an MCP server) and tells you what it found.
2. Asks for the start command and URL, the seed command, the folders a fix's worktree must share (`node_modules`, `.venv`, `.env`, ...), the test user of each role **as the name of an environment variable**, the critical flows and the language of stories.
3. Writes `.sting/config.yml`, installs Playwright if it is missing (asking first; an app without a `package.json` gets a minimal one only for the tests), copies `tests/sting/_sting.ts`, maps the app in `.sting/context/map.md` and derives conventions.
4. Proposes baseline stories for your main flows, shows them in full, and asks in batches of up to 8 (**Approve all**, **Choose one by one**, **Change**, **Reject all**). **Only the ones you approve** get a Playwright test, a run, and a first reference screenshot.
5. Recommends the signal modules and tells you about `/sting:schedule`; it builds none of them.

**Needs your approval:** every story, and the Playwright install.
**Never:** reads or writes a credential, overwrites an existing config, stories or context without asking.
**Needs on the machine:** Node (for Sting's scripts and the tests), git, a Chromium build for Playwright.

See also: [`/sting:module-feedback`](module-feedback.md), [`/sting:schedule`](schedule.md).
