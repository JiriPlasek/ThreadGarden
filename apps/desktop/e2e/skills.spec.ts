/**
 * The composer's Skills button, in a chat and in the New chat dialog (on the
 * phone: `phone.spec.ts`). `THREADGARDEN_E2E_SHOTS=<dir>` also saves the open
 * list there, in a light and a dark look.
 */
import { expect, test, type Page } from '@playwright/test';
import { chatRow, markAllSeen, openApp, opened, resetTabs, serviceCall } from './helpers';

const CHAT = 'session-982';
const SHOTS = process.env.THREADGARDEN_E2E_SHOTS;

const reset = async (): Promise<void> => {
  await resetTabs();
  await serviceCall('drafts.set', { key: CHAT, text: '' });
};
test.beforeEach(async () => {
  await reset();
  // A chat's process names its skills once it runs. Started here, not from the composer, which
  // asks first when the chat ended a moment ago (the test before, a retry).
  await serviceCall('chat.send', { sessionId: CHAT, text: 'hello' });
});
test.afterEach(async () => {
  await serviceCall('settings.set', { theme: 'system' });
  await markAllSeen();
  await serviceCall('chat.end', { sessionId: CHAT }).catch(() => undefined);
  await reset();
});

const search = (page: Page) => page.getByRole('combobox', { name: 'Search skills' });
const list = (page: Page) => page.getByRole('listbox', { name: 'Skills' });

test('a skill is searched, goes in front of the message unsent, and another replaces it', async ({
  page,
}) => {
  await openApp(page);
  await (await chatRow(page, CHAT)).click();
  const box = page.getByRole('textbox', { name: 'Message' });
  const button = page.locator('[data-composer]').getByRole('button', { name: 'Skills' });
  await expect(button).toBeVisible();

  await box.fill('for the next release ');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'screenshot.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=',
      'base64',
    ),
  });
  const preview = page.locator('[data-composer] img');
  await expect(preview.first()).toBeVisible();
  const images = await preview.count();

  await button.click();
  await expect(search(page)).toBeFocused();
  await expect(list(page).getByRole('option')).toHaveCount(7);
  await expect(list(page).getByRole('group', { name: 'office' })).toBeVisible();
  // Claude Code's own commands are not skills.
  await expect(list(page).getByText('compact', { exact: true })).toHaveCount(0);

  // Above the composer and in line with it: the message stays in view.
  const composer = (await page.locator('[data-composer]').boundingBox())!;
  const panel = (await page.getByRole('dialog', { name: 'Skills' }).boundingBox())!;
  expect(Math.abs(panel.x - composer.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(panel.width - composer.width)).toBeLessThanOrEqual(1);
  expect(panel.y + panel.height).toBeLessThanOrEqual(composer.y);

  // Any words, any order; the search field stays where it is as the list shrinks.
  const before = await search(page).boundingBox();
  await page.keyboard.type('spec plans');
  await expect(list(page).getByRole('option')).toHaveCount(1);
  expect(await search(page).boundingBox()).toEqual(before);
  await page.keyboard.press('Enter');
  await expect(search(page)).toHaveCount(0);
  await expect(box).toBeFocused();
  await expect(box).toContainText('/workflow:writing-plans for the next release');
  await expect(preview).toHaveCount(images);
  // The caret is at the end: typing goes on there.
  await page.keyboard.type(' please');
  await expect(box).toContainText(/please$/);

  await button.click();
  await list(page)
    .getByRole('option', { name: /changelog/ })
    .click();
  await expect(box).toContainText(/^\/changelog for the next release.*please$/);
  await expect(box).toBeFocused();

  // Esc only closes the list.
  await button.click();
  await expect(search(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search(page)).toHaveCount(0);
  await expect(box).toBeFocused();
  await expect(box).toContainText(/^\/changelog for the next release.*please$/);
});

test('the New chat dialog has it too, and Esc in it leaves the dialog open', async ({ page }) => {
  await openApp(page);
  await (await chatRow(page, CHAT)).click();
  await expect(
    page.locator('[data-composer]').getByRole('button', { name: 'Skills' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New chat', exact: true });
  await opened(dialog);
  const first = dialog.getByRole('textbox', { name: 'First message' });
  await dialog.getByRole('button', { name: 'Skills' }).click();
  await expect(search(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search(page)).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(first).toBeFocused();
  await dialog.getByRole('button', { name: 'Skills' }).click();
  await list(page)
    .getByRole('option', { name: /dataviz/ })
    .click();
  await expect(first).toHaveText(/^\/dataviz\s$/);
  await first.fill('');
});

test('screenshots of the open list', async ({ page }) => {
  test.skip(!SHOTS, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  for (const theme of ['light', 'dark'] as const) {
    await resetTabs();
    await serviceCall('settings.set', { theme });
    await openApp(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await (await chatRow(page, CHAT)).click();
    await page.locator('[data-composer]').getByRole('button', { name: 'Skills' }).click();
    await expect(search(page)).toBeFocused();
    await page.screenshot({ path: `${SHOTS}/skills-${theme}.png`, animations: 'disabled' });
  }
});
