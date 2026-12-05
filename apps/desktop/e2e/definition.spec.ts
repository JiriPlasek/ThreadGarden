import { expect, test, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

/**
 * Go to definition against the mock's sample project (a git repo without a
 * `typescript` package, so it is found by search): F12 on `greet` in
 * src/index.ts opens src/greet.ts at its definition, and Alt+← comes back.
 * The device's Windows user agent makes back Alt+← even on a macOS runner.
 */

test.beforeEach(async () => {
  await resetTabs();
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await serviceCall('uiState.set', { key: 'files.open', value: false });
});

const editor = (page: Page) => page.locator('[data-editor] .cm-content');
const tabs = (page: Page) => page.getByRole('tablist', { name: 'Chat and files' });
const details = (page: Page) =>
  page.locator('[data-file-tab]').getByRole('group', { name: 'File details' });

test('F12 opens the definition at its line and column, and Alt+← goes back', async ({ page }) => {
  await openApp(page);
  await (await chatRow(page, 'session-47')).click();
  const reply = page.locator('.md', { hasText: 'The greeting is built in' });
  await reply.getByRole('link', { name: 'src/index.ts' }).click();
  await expect(editor(page)).toContainText("console.log(greet('world'));");

  // The cursor on `greet` in "console.log(greet('world'));" (line 3).
  await editor(page).locator('.cm-line', { hasText: 'console.log' }).click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 13; i++) await page.keyboard.press('ArrowRight');
  await expect(details(page)).toContainText('Ln 3, Col 14');

  await page.keyboard.press('F12');
  await expect(tabs(page).getByRole('tab', { name: 'greet.ts' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(details(page)).toContainText('Ln 4, Col 14');

  await page.keyboard.press('Alt+ArrowLeft');
  await expect(tabs(page).getByRole('tab', { name: 'index.ts' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(details(page)).toContainText('Ln 3, Col 14');
});
