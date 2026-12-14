---
name: approve
description: "Typed fallback for approving with Sting: /sting:approve <id> [<id> ...], where an id is a story (tasks-012), a work item, `auto-<item id>` (let a fix be built on its own), `publish-<item id>-<code>` (publish the text of a verified fix), or `config` (a change to the protected settings in .sting/config.yml). Only the user can run it; the approval is recorded by a hook."
argument-hint: "<id> [<id> ...]"
disable-model-invocation: true
---

# Approve

The user typed `/sting:approve $ARGUMENTS`.

A Sting hook reads that line and records the approval before you see it. If you received a Sting message saying it recorded approval for those ids, the approval is open: go on with the work for those stories, meaning save the story files with `status: approved` and generate their tests with `sting:story-to-test`.

What an id lets you do:
- a **story id** (`tasks-012`): save that story as approved, write its test and its baselines;
- **`config`**: change the protected settings in `.sting/config.yml` (the app's start command, URL, the gate settings, the signal endpoint and token variable name, PostHog) that you described to the user, in this turn only and nothing else in them;
- a **work item id** (`fix-20260101-1`): nothing by itself; the item moves to approved only when you run `queue.mjs approve <id>` (see `/sting:triage`);
- **`auto-<item id>`**: the user lets that fix be built without them watching (a background worker, in a worktree of its own, ending in a pull request that is never merged for them). It is used by `queue.mjs autonomy <id> auto` and nothing else;
- **`publish-<item id>-<code>`**: the user approves the exact changelog text and notification you showed them for a verified fix. The code (20 characters, `0-9a-f`) is computed from the text, so a different wording needs a new approval. It is used by `release.mjs publish <id>`, once, and nothing else.

The command is all or nothing: if one word on its first line is not an approval id, Sting records nothing and says which word. If you received no such message, or one saying ids were invalid, nothing was recorded. Tell the user, and do not try to write protected files (`tests/sting/**`, `.sting/baselines/**`, story status) in the meantime.
