# /sting:next

Carries one approved work item from failing test to done, in your session.

**Run it:** `/sting:next` for the best approved item that is not left to a background worker, or `/sting:next <item-id>`.

**What it does:** brings the queue up to date with the pull requests that autonomous fixes (or night mode) opened; starts the item; checks that its test fails for the right reason; fixes the **application code**; turns the story green and approved; marks the item done. If the item is a fix you allowed to run on its own, it offers to start the background worker now or to do it here instead. An item approved by merging a night-mode pull request has no story yet: it sends you to `/sting:triage` first.

**Never:** edits a test, a baseline or a story's status to get a green result; commits, pushes or opens a pull request unless you ask.
**Done is not released:** nothing is called resolved until a release went out and `/sting:release-check` verified it.
