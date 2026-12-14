---
id: tasks-001
area: /tasks
origin: prompt
status: approved
critical: false
prod_safe: false
test: tests/sting/tasks-001.spec.ts
patterns: [loading-state, back-refresh]
created: 2026-12-13
---
As a member I want to add a task to my list.

## Criteria
- Empty title → error message, nothing added
- Double click on "Add" → a single task
- No tasks yet → an empty state explains how to add one
