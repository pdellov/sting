# Skills the agent uses

These are not typed by you. The agent uses them when it fits, and the commands above use them too.

- **`sting:write-stories`**: when a request adds or changes what users see (UI, copy, flows, validation, permissions), it drafts user stories with acceptance criteria before any code, shows every one in full in the chat, and asks you once (**Approve all**, **Choose one by one**, **Change**, **Reject all**; up to 8 stories a question; a single story gets **Approve** / **Change** / **Reject**), then saves them in `.sting/stories/` and generates their Playwright tests. A change to a story you already approved is labelled CHANGE and shows what differs. Skipped for refactors, docs, config and backend-only changes.
- **`sting:bug-patterns`**: adds the classic-bug criteria to a draft story, from four families (states of the interface, repeated actions, access and sessions, small screens and formats), and says how to record a pitfall once a bug is confirmed.
- **`sting:story-to-test`**: turns an approved (or awaiting-fix) story into a Playwright test in `tests/sting/`, runs it, and for an approved story creates its visual baseline. It never makes a failing test pass.

Agents: **`sting:fix-worker`** builds one approved, unattended fix in its own git worktree and ends in a pull request; **`sting:qa-reviewer`** is the read-only second opinion it asks for before the pull request is opened.
