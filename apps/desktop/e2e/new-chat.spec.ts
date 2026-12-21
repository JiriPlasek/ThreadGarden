/**
 * The New chat dialog: its body scrolls under a fixed header, and the
 * composer's menus, which open upward from the first message, must not be
 * cut off by that body or hidden under the header.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp, opened } from './helpers';

/** True when nothing covers the middle of the top and bottom edges of `el`. */
const uncovered = (el: Locator): Promise<boolean> =>
  el.evaluate((node) => {
    const r = node.getBoundingClientRect();
    const x = r.left + r.width / 2;
    return [r.top + 2, r.bottom - 2].every((y) => {
      const hit = document.elementFromPoint(x, y);
      return !!hit && node.contains(hit);
    });
  });

const inViewport = async (page: Page, el: Locator): Promise<void> => {
  const box = (await el.boundingBox())!;
  const view = page.viewportSize()!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(view.height);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width);
};

test('the composer’s / and @ menus show in full in New chat, at any window size', async ({
  page,
}) => {
  await openApp(page);
  for (const [width, height] of [
    [1400, 900],
    [1000, 560],
    [800, 480],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New chat', exact: true });
    await opened(dialog);
    const first = dialog.getByRole('textbox', { name: 'First message' });
    await first.click();
    for (const [typed, name] of [
      ['/', 'Commands'],
      ['@', 'Files'],
    ] as const) {
      await first.pressSequentially(typed);
      const list = page.getByRole('listbox', { name });
      // The first row: the option Enter picks, or the mock's "No matching files".
      const option = list.locator('li').first();
      await expect(option).toBeVisible();
      // Measured once loaded: the row swapped in then is a new element.
      await expect(list.getByText(/^(Searching|Loading commands)…$/)).toHaveCount(0);
      // It must show, whole and on top.
      await inViewport(page, list);
      expect(await uncovered(list), `${name} at ${width}×${height}`).toBe(true);
      expect(await uncovered(option), `first of ${name} at ${width}×${height}`).toBe(true);
      // The keyboard still drives it from the message.
      await expect(first).toBeFocused();
      await first.press('Escape');
      await expect(list).toHaveCount(0);
      await expect(dialog).toBeVisible();
      await first.fill('');
    }
    // A click on an option counts as inside the dialog: it picks and the dialog stays.
    await first.pressSequentially('/');
    const commands = page.getByRole('listbox', { name: 'Commands' });
    await commands.getByRole('option').first().click();
    await expect(commands).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await first.fill('');
    await first.focus();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
});
