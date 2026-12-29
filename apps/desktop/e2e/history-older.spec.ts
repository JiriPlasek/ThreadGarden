/**
 * Reading back through a chat longer than what the SDK gives of it (compacted, or
 * very long). The mock's `session-big` has 3,000 earlier turns, in three parts.
 */
import { expect, test } from '@playwright/test';
import { chatRow, openApp, resetTabs } from './helpers';

test.beforeEach(resetTabs);

test('scrolling up goes on into the earlier parts of a long chat', async ({ page }) => {
  await openApp(page);
  await (await chatRow(page, 'session-big')).click();
  const list = page.getByRole('region', { name: 'Messages' });
  await expect(list.locator('[data-row]').first()).toBeVisible();
  // The turn right before what the SDK gives.
  await expect(async () => {
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(list.getByText('Earlier question 3000', { exact: true })).toBeAttached({
      timeout: 300,
    });
  }).toPass({ timeout: 60_000 });
});

test('Load whole chat loads a long chat to its first message', async ({ page }) => {
  await openApp(page);
  await (await chatRow(page, 'session-big')).click();
  const list = page.getByRole('region', { name: 'Messages' });
  await expect(list.locator('[data-row]').first()).toBeVisible();
  const whole = page.getByRole('button', { name: 'Load whole chat (1.1 GB)' });
  await expect(whole).toHaveCount(0); // not in the way at the end of the chat
  await list.hover();
  await page.mouse.wheel(0, -1500);
  await whole.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toContainText('a lot of memory');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/whole.png` });
  await whole.click();
  await expect(whole).toHaveCount(0);
  await expect(page.getByText('Loading the whole chat…')).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
  await expect(async () => {
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(list.getByText('Earlier question 1', { exact: true })).toBeVisible({
      timeout: 300,
    });
  }).toPass();
});
