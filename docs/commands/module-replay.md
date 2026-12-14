# /sting:module-replay

Adds **navigation friction** signals: rage clicks, dead clicks and JavaScript errors per page.

**Run it:** once, and choose the source: **PostHog** (recommended when the app already uses it; if it does not, the skill offers to install it, with PostHog's own installer or by hand, after your yes. Sting reads PostHog's own events with a personal API key that has the Query Read permission, so that the figures are the same every time and also exist where no chat connection does: session start, the check before and after a release, night runs), **a small tracker built into the app** (no third party; the data stays in your database), or none. The check must pass before the source is switched on.
**Also:** if a PostHog MCP server is connected in your session, `/sting:triage` uses it, read only, to look at the recordings and findings of the three worst pages and writes what it saw into the proposal. Nothing to configure.
**Never:** a key in a file or the chat: only the **name** of the environment variable goes into `.sting/config.yml` (it starts with `POSTHOG_` or `STING_`), and Sting sends the key only to PostHog's cloud, or to the self-hosted address you set yourself in `STING_POSTHOG_HOST`.
