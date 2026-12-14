---
name: story-to-test
description: "Turn an approved or awaiting-fix Sting story into a Playwright test in tests/sting/, run it, and (for approved stories) create its visual baseline. Use right after a story is approved, when a story's criteria changed and the user approved the change, or when triage created an awaiting-fix story. Never use it to make a failing test pass."
argument-hint: "<story-id>"
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" *)
---

# Story to test

Generate `tests/sting/<id>.spec.ts` from the approved story `$ARGUMENTS` (story files live in `.sting/stories/<area-slug>/<id>.md`).

## Before you start

- The story file must exist with `status: approved` or `status: awaiting-fix` (see below), and the user must have approved it (or its change). If the Sting guard rejects a write, there is no open approval: stop and ask the user, do not work around it.
- `tests/sting/_sting.ts` must exist. If it does not, tell the user to run `/sting:init`.
- Read `.sting/context/conventions.md` for selector and structure conventions, and any `tests/sting/_login.ts` helper.

## The test

One test per criterion, titled with the criterion's exact text (the gate reports failures by that title), plus one visual test.
Import everything from `./_sting`, never from `@playwright/test` directly: that is what turns on the console and visual checks.

```ts
// Story: .sting/stories/tasks/tasks-012.md
import { test, expect, expectScreen } from './_sting';
import { loginAs } from './_login'; // only when the area needs a signed-in user

test.describe('tasks-012 · /tasks', () => {
  test.beforeEach(async ({ page }) => {
    await loginAs(page, 'member');
    await page.goto('/tasks');
  });

  test('Empty title → error message, nothing added', async ({ page }) => {
    await page.getByRole('button', { name: 'Add' }).click();
    await expect(page.getByRole('alert')).toContainText('required');
    await expect(page.getByTestId('task')).toHaveCount(0);
  });

  test('visual: /tasks main state', async ({ page }) => {
    await expectScreen(page, 'main.png');
  });
});
```

Rules:
- Locators by role, label or text first, `data-testid` second. Never CSS classes or positions.
- No fixed sleeps. Wait on the assertion (`expect(...).toBeVisible()`) instead.
- No `test.skip`, `test.fixme`, `test.only` or `test.fail`: the gate treats skipped and focused tests as failures.
- No credentials in the test. Sign in through `testUser(role)` from `./_sting`, which reads the environment variable named in `.sting/config.yml`.
- Test data comes from the app's seed. Do not mock the network unless the criterion is about a failure.
- A criterion that makes the page log an error on purpose (a rejected request, say) needs `test.use({ stingConsoleAllow: [/the expected message/] })` so the console check does not flag it.
- Dynamic content that changes between runs (dates, counters): add `data-sting-mask` to the element so screenshots blank it, or assert it separately.
- One visual test per story, taken at the story's main state.
- Each test must pass on its own and in any order: it creates what it needs and does not rely on what another test left behind. A test that goes red and then green when the gate runs it again is counted as flaky; after `gate.flaky_after` such runs it is put in quarantine (`.sting/quarantine.md`), stops guarding anything, and a work item is opened for it. Stable tests are the point of the whole suite.

## Stories awaiting a fix (`status: awaiting-fix`)

`/sting:triage` creates these for a problem users reported: the story says how it **should** work, and the test is the proof that it does not yet.
- Same test file, same rules: one test per criterion, titled with its exact text, imported from `./_sting`. But **no visual test and no baseline**. They are added when the story is promoted to `approved`, after the fix (`/sting:next` does it).
- The test must fail **now, for the right reason**: the assertion that goes red is the one that states the bug. Run it and read the failure. A timeout on a selector that never existed, a typo or a missing login helper means the test is wrong, not the app: fix the test until the app is the reason it fails. If it passes, the problem is gone or cannot be reproduced: tell the user, and do not promote anything.
- A signal about an API or an MCP tool rather than a page needs no browser. Use Playwright's `request` fixture:
  ```ts
  test('Export with an empty range → 200 and an empty list', async ({ request }) => {
    const res = await request.get('/api/recipes/export?from=2026-01-01&to=2026-01-01');
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({ items: [] });
  });
  ```
  Authenticate the way the area's other tests do, never with a credential written in the file.
- The gate does not run `awaiting-fix` stories, so a known problem does not block unrelated work. Do not rename a failing story to `approved` to make the gate notice it.

## Run it

Run only this story. The tool starts the app if it is not running:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" --stories <id>
```

- A story for **new behavior** is red until the feature exists. That is expected: implement it, then run again.
- A story for **existing behavior** (written during `/sting:init`) should be green. If it is red, work out whether the test or the app is wrong, and tell the user which. Do not weaken the test to hide an app bug.

## Create the baseline

Only after the page shows the intended state, and only for a story the user approved:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/run-gate.mjs" --stories <id> --update-baselines
```

Then open the image it reports (under `.sting/baselines/<id>.spec.ts/`) and check that it really shows the intended state: right page, signed in, no error banner, no spinner. A wrong baseline makes the gate guard a bug.
Updating baselines is refused unless the story has an open approval, so a deliberate visual change needs the user's approval first.
