// Sting support file for tests/sting/. Installed by /sting:init from the plugin; do not edit it by hand.
// Sting's guard blocks agent edits to this file. It gives every story test two things:
//   - the console check: a test fails if the page throws or calls console.error while it runs
//   - expectScreen(): visual regression against .sting/baselines/
// Import everything from here instead of from '@playwright/test':
//   import { test, expect, expectScreen, testUser } from './_sting';
import { test as base, expect, type Page } from '@playwright/test';

const checks = new Set((process.env.STING_CHECKS ?? 'stories,console,visual').split(',').map((s) => s.trim()));

// Chromium logs failed network requests as console errors ("Failed to load resource: ..."). Those are not
// JavaScript errors; real failures show up in the story's own assertions.
const BUILTIN_IGNORE = [/Failed to load resource/i];
const configIgnore: RegExp[] = (JSON.parse(process.env.STING_CONSOLE_IGNORE ?? '[]') as string[]).map((p) => new RegExp(p, 'i'));

type StingFixtures = {
  /** Console messages this test is expected to produce, e.g. test.use({ stingConsoleAllow: [/Quota exceeded/] }). */
  stingConsoleAllow: RegExp[];
  _stingConsole: void;
};

export const test = base.extend<StingFixtures>({
  stingConsoleAllow: [[], { option: true }],
  _stingConsole: [
    async ({ page, context, stingConsoleAllow }, use) => {
      const seen: string[] = [];
      const watch = (p: Page) => p.on('pageerror', (e) => seen.push(`uncaught exception: ${e.message}`));
      watch(page);
      context.on('page', watch);
      context.on('console', (m) => {
        if (m.type() === 'error') seen.push(`console.error: ${m.text()}`);
      });

      await use();

      if (!checks.has('console')) return;
      const allowed = [...BUILTIN_IGNORE, ...configIgnore, ...stingConsoleAllow];
      const errors = seen.filter((m) => !allowed.some((re) => re.test(m)));
      if (errors.length) {
        const shown = errors.slice(0, 5).map((e) => `  - ${e}`).join('\n');
        throw new Error(`[sting:console] ${errors.length} JavaScript error(s) while this test ran:\n${shown}`);
      }
    },
    { auto: true },
  ],
});

export { expect };

/**
 * Screenshot of the page compared with the story's baseline. Animations are frozen and the caret hidden;
 * add data-sting-mask to any element with changing content (dates, counters) to blank it out.
 */
export async function expectScreen(page: Page, name: string, options: Record<string, unknown> = {}) {
  await expect(page).toHaveScreenshot(name, {
    animations: 'disabled',
    caret: 'hide',
    mask: [page.locator('[data-sting-mask]')],
    ...options,
  });
}

/**
 * Credentials for a role from the environment variable named in .sting/config.yml (app.test_users).
 * The variable holds "username:password". Credentials never live in the repo.
 */
export function testUser(role: string): { username: string; password: string } {
  const map = JSON.parse(process.env.STING_TEST_USERS ?? '{}') as Record<string, string>;
  const envName = map[role];
  if (!envName) throw new Error(`[sting] no test user for role "${role}": add it under app.test_users in .sting/config.yml`);
  const raw = process.env[envName];
  if (!raw) throw new Error(`[sting] environment variable ${envName} is not set (test user "${role}"); it should hold "username:password"`);
  const at = raw.indexOf(':');
  if (at < 1) throw new Error(`[sting] ${envName} should look like "username:password"`);
  return { username: raw.slice(0, at), password: raw.slice(at + 1) };
}
