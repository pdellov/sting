---
name: write-stories
description: "Turn a request that changes visible app behavior into user stories, each with its acceptance criteria, get the user's confirmation in chat, then save them in .sting/stories/ and generate Playwright tests. Use BEFORE writing code whenever a request adds or changes UI, copy, flows, validation, permissions or other user-visible behavior. Skip it for refactors, docs, config and backend-only changes."
argument-hint: "[what the user asked for]"
---

# Write stories

A story is the agreed description of one behavior. Its test is generated from it, and the Stop gate keeps that test passing.
Draft the stories, have the user confirm them, and only then save them and write tests.

The request: $ARGUMENTS
(If that is empty, use the user's latest prompt.)

## 0. Check the setup

`.sting/config.yml` must exist. If it does not, tell the user to run `/sting:init` first and stop.

## 1. See what already exists

1. Read `.sting/context/map.md` to find the area(s) the request touches. The area name is the `##` heading, for example `/tasks`.
2. List `.sting/stories/<area-slug>/` and read the stories there. The slug is the area without slashes, with other characters turned into dashes: `/admin/users` → `admin-users`.
3. Read that area's sections in `.sting/context/pitfalls.md` and `decisions.md`. Do not draft criteria that contradict a decision.

Then decide, for each behavior in the request:
- **New behavior** → a new story.
- **Change to a behavior an approved story already covers** → change that story (same id) rather than adding a second one. This is a *story change* and needs the user's approval like a new story does.
- **Already covered and unchanged** → nothing to write.
- **A story that is `awaiting-fix`** describes a problem users reported that is not fixed yet (it comes from `/sting:triage`). If the request is to fix that problem, it is the work of `/sting:next` and no new story is drafted; tell the user. If the request changes what the story says, that is a story change like any other.

## 2. Draft the stories

Follow the format of `${CLAUDE_PLUGIN_ROOT}/templates/story.md`.

- One story per user goal, not per button. A request usually yields one to three stories.
- Open with `As a <role> I want <goal>.` Use the roles the app really has.
- **3 to 8 criteria**, each observable in a browser with a single assertion, written as `<action or condition> → <result>`. No implementation details (no class names, function names, or libraries).
- Add the classic-bug criteria by invoking the `sting:bug-patterns` skill on your draft. Do not skip it, and do not let the total pass 8 criteria.
- `critical: true` only where a failure would be unacceptable (login, payment, data loss). `prod_safe: true` only for read-only stories.
- `origin: prompt`, `patterns:` from bug-patterns, `created:` today's date, `test: tests/sting/<id>.spec.ts`.
- Write in the `language` set in `.sting/config.yml`.
- **Id**: `<area-slug>-<nnn>`, where `nnn` is the highest existing number for that slug plus one, as three digits (`tasks-012`).
- **File**: `.sting/stories/<area-slug>/<id>.md`.

**Do not write any story file yet.** Stories are saved only after the user confirms them.

## 3. Show the drafts

In chat, show **every** story in full, before any question, so that the person sees exactly what they are about to approve: its id, area, the sentence, all its criteria as a list (say which came from bug patterns: those are the edge cases), and `critical` or `prod_safe` where set.
A **change** to a story that is already approved is labelled `CHANGE` and shows the difference: the criteria removed or reworded and the ones added, before and after. Changes go in the same batch as new stories.

## 4. Ask for confirmation

Use the `AskUserQuestion` tool. Hooks read the answer, so follow this exactly.

**One story** → one question:
- The question text ends with the marker `[sting:approve <id>]`, for example:
  `Save story tasks-012 and generate its test? [sting:approve tasks-012]`
- `header`: `Approve`; `multiSelect`: `false`; exactly these options, in this order:
  1. `Approve`: "Save the story and generate its Playwright test"
  2. `Change`: "I want to change the criteria first"
  3. `Reject`: "Do not save this story"

**Two or more stories drafted in the same turn** → ask **once**, after showing them all:
- The question text says what will be saved, and ends with one marker that names every id, for example:
  `Save these 3 stories and generate their tests? [sting:approve tasks-012 tasks-013 tasks-014]`
  With changes: `Save 2 new stories and 1 change (tasks-005), and generate their tests? [sting:approve tasks-005 tasks-012 tasks-013]`.
- `header`: `Approve`; `multiSelect`: `false`; exactly these options, in this order:
  1. `Approve all`: "Save all of them and generate their Playwright tests"
  2. `Choose one by one`: "I want to decide on each story separately"
  3. `Change`: "I want to change something first"
  4. `Reject all`: "Do not save any of them"
- **At most 8 stories per question.** With more, group them by area and ask one question per group (several questions in one call are fine, at most 4 per call). Sting records nothing for a question that names more than 8.

Only an answer of exactly `Approve` or `Approve all` counts as approval. Never mark a story approved on any other basis, and never answer the question yourself.

## 5. Act on the answers

- **Approve / Approve all** → the hook has recorded it (you will see a Sting message saying so). Write each approved story file with `status: approved`, then invoke the `sting:story-to-test` skill for each.
- **Choose one by one** → nothing was recorded. Ask again with one question per story, in the single-story form above (at most 4 per call), and act on each answer as it comes.
- **Change** → ask what to change in plain text, revise the drafts, show them again in full (step 3), and ask again with a new question.
- **Reject / Reject all** → do not save those stories, and carry on with the request without them.
- **Sting says it could not read the answer** → no approval was recorded. Do not write the stories or their tests. Ask the user to type `/sting:approve <the ids>` (all of them) and wait for it.
- **A write is rejected by the Sting guard** → there is no open approval for that story. Do not retry, rename files or use a shell to get around it. Tell the user what was blocked and why.

## 6. Build the feature

The generated tests fail until the feature exists. That is expected. Implement until they pass; the gate checks when you stop.
While doing so:
- Fix the application code, never the tests, the baselines or a story's `status`.
- When the page shows the intended state, create the visual baseline (see `sting:story-to-test`).
- If you later find the story itself was wrong, that is a story change: draft the new criteria and ask again (step 4). Approval is per change, and it ends when the story's tests next pass.
