---
name: bug-patterns
description: "Add classic-bug criteria to a draft Sting story, from four families: states of the interface, repeated actions, access and sessions, small screens and formats. Used by sting:write-stories and /sting:init on every draft, and handy when reviewing a feature for forgotten cases. Also says how to record a pitfall once a bug is confirmed."
argument-hint: "[draft story]"
---

# Bug patterns

Classic bugs slip through because nobody writes the boring cases down. For the draft story, pick the families that apply and add one criterion for each relevant case.
Only add what applies; a criterion that cannot fail wastes gate time. Keep the story at **8 criteria or fewer**: if more are needed, the story is probably two stories.

Draft story: $ARGUMENTS

## Families

### Interface states: `empty-state`, `loading-state`, `error-state`, `long-data`
Applies to anything that shows data from somewhere.
- Nothing yet → an empty state that says what to do next, not a blank area.
- Slow response → a loading indicator, and the controls cannot be used twice meanwhile.
- The request fails → an error the user can read, with a way to retry, and no half-saved data.
- Very long names, many rows or missing optional fields → the layout holds and nothing overflows or shows "undefined".

### Repeated actions: `double-submit`, `back-refresh`
Applies to forms, buttons that create or change something, multi-step flows.
- Double click on the submit button → a single result, not two.
- Browser back, or refresh in the middle of the flow → no duplicate, no lost or stale data.

### Access and sessions: `roles`, `expired-session`, `direct-url`
Applies to anything behind login or limited by role.
- Each role that should not see or use this → blocked, with a clear message, and the data is not in the page.
- Session expires while the user is on the page → they sign in again and land back where they were, with what they typed kept.
- Opening the URL directly without access → redirect or a 403 page, never the content.

### Small screens and formats: `small-viewport`, `formats`
Applies to anything a person reads or types.
- A 375 px wide screen → everything is reachable and usable, no horizontal scrolling.
- Dates, currencies and numbers → shown in the user's format; a different time zone or language does not shift the value.

## Output

Return the extra criteria in the same `<action or condition> → <result>` form as the story, and the list of `patterns:` tags used (the kebab-case names above), for example `patterns: [loading-state, back-refresh]`. Do not duplicate a criterion the story already has.

## After a confirmed bug

When a bug is confirmed and fixed, add one line to `.sting/context/pitfalls.md` under that area's `##` heading (create the heading if needed):

`- <what went wrong> → <what to do instead> (<date>)`

From then on that line is shown to the agent in every prompt that touches the area, so the mistake is not repeated.
