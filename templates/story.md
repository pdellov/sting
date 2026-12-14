---
id: tasks-001
area: /tasks
origin: prompt          # where it came from: prompt, behavior, feedback, mcp or init
# status is one of: proposed, approved, awaiting-fix (a known bug, kept out of the gate) or retired
status: approved
critical: false         # true = always runs in the gate
prod_safe: false        # true = read-only, may run against production
test: tests/sting/tasks-001.spec.ts
patterns: [loading-state, back-refresh]
work_item: null         # the queue item this story came from, when triage created it
created: 2026-01-01
---
As a member I want to add a task to my list.

## Criteria
- Empty title → error message, nothing added
- Double click on "Add" → a single task
- No tasks yet → an empty state explains how to add one
