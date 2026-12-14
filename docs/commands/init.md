# /sting:init

Sets Sting up in a repository, in one session, on an existing app or a new one, in any stack that serves web pages.

**Run it:** once per repository. `/sting:init`

**What it does**
1. Detects the stack (language, how the app starts and is seeded, how routes are declared, how login works) and what the app already has: Playwright, analytics (PostHog or another tool), a feedback system, an MCP server. It tells you what it found.
2. Asks for the start command and URL, the seed command, the folders a fix's worktree must share (`node_modules`, `.venv`, `.env`, ...), the test user of each role **as the name of an environment variable**, the critical flows and the language of stories, and writes `.sting/config.yml`.
3. **Proposes everything in one question** (two multiple-choice lists, each with "None for now"; every option says what it adds to the app): Playwright + Chromium (if missing), night mode (off by default), a feedback module, navigation friction, and MCP intents (if the app has an MCP server). It looks before it offers: if the app already has a feedback system the option is *connect it* (an adapter, no second system), and if PostHog is already in the app, friction *reuses* it and installs nothing.
4. Installs what you chose, copies `tests/sting/_sting.ts`, maps the app in `.sting/context/map.md` (shared code, such as the layout and the global styles, gets an area of its own) and derives conventions. Changed files that no area claims run only your critical stories, and the gate says so; `gate.unmapped: all` in the config runs every approved story for them instead.
5. Proposes baseline stories for your main flows, shows them in full, and asks in batches of up to 8 (**Approve all**, **Choose one by one**, **Change**, **Reject all**). **Only the ones you approve** get a Playwright test, a run, and a first reference screenshot.
6. Builds each part you chose, in this order: feedback, navigation friction, MCP intents, night mode, by following that part's own skill, so each part asks its own questions and says what it will add before it adds it. A source is switched on in the config only after Sting's check (`signals.mjs check --enable ...`) passes. If a part cannot be finished in the session (for example the admin token is not yet in the environment of the shell that runs Claude Code), init says so, leaves that source off and carries on with the next part.
7. Ends with one summary: what was installed, what was connected, what is built but still off, and what was skipped with the command that adds it later.

**Needs your approval:** every story, and every part you choose (each says what it installs or adds before it does).
**Never:** reads or writes a credential, overwrites an existing config, stories or context without asking, or builds a part you did not choose.
**Needs on the machine:** Node (for Sting's scripts and the tests), git, a Chromium build for Playwright (init installs it if you choose that).

See also: [`/sting:module-feedback`](module-feedback.md), [`/sting:module-replay`](module-replay.md), [`/sting:module-mcp-intents`](module-mcp-intents.md), [`/sting:schedule`](schedule.md).
