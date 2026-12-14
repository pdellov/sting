// Story: .sting/stories/tasks/tasks-001.md
import { test, expect, expectScreen } from './_sting';

test.describe('tasks-001 · /tasks', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/tasks');
  });

  test('Empty title → error message, nothing added', async ({ page }) => {
    await page.getByRole('button', { name: 'Add' }).click();
    await expect(page.getByRole('alert')).toHaveText('Task title is required');
    await expect(page.getByTestId('task')).toHaveCount(0);
  });

  test('Double click on "Add" → a single task', async ({ page }) => {
    await page.getByLabel('Task').fill('Write report');
    await page.getByRole('button', { name: 'Add' }).dblclick();
    await expect(page.getByTestId('task')).toHaveCount(1);
  });

  test('No tasks yet → an empty state explains how to add one', async ({ page }) => {
    await expect(page.getByText('No tasks yet')).toBeVisible();
  });

  test('visual: /tasks main state', async ({ page }) => {
    await expectScreen(page, 'main.png');
  });
});
