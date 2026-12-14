---
id: fix-20260101-1
type: fix               # fix, feature or reply
status: proposed        # proposed -> approved -> in-progress -> (in-pr) -> done -> released -> verified; also postponed, discarded, merged, replied, reopened
autonomy: manual        # auto = a background worker builds this fix in its own worktree and opens a pull request; fixes only, and only with your approval, item by item
opportunity: bug        # bug, friction or evolution
area: /tasks
title: "Saving a task fails on small screens"
stories: [tasks-013]    # the story that proves it (reserved until the user approves)
signals: [feedback:fb_1042]   # records behind it; what users wrote stays in the cache, not here
group_keys: ["tasks|feedback-bug|bug"]
users: 2
count: 2
severity: 3             # 3 blocking error, 2 friction, 1 idea
score: 72               # 0 to 100, from users, severity, criticality, recency
estimate: null          # files and lines the change is expected to touch (over the autonomy limits, it is not built on its own)
evidence:
  - "https://app.example.test/admin/feedback/fb_1042"
signal: feedback:fb_1042   # what is measured to tell whether the fix worked; Sting adds the "before" figures when the release is recorded
pr: null
# Written by Sting, not by hand: branch, worktree, base_branch, base_sha, claimed_at (an autonomous fix),
# done_at, release, released_at, verified_at, verified_by, published_at, flaky_test
created: 2026-01-01
---
What is wrong, who it affects, and what "fixed" means, in a few plain sentences.

## Signals
- feedback:fb_1042 (feedback-bug, /tasks, last seen 2026-01-01)

## Proposed criteria
- Saving a task on a narrow screen → the task is stored and listed

Only `queue.mjs approve <id>` moves an item to approved, and only after the user's approval. The same goes for `autonomy: auto` (`queue.mjs autonomy <id> auto`) and for publishing a verified fix's text (`release.mjs publish <id>`).
