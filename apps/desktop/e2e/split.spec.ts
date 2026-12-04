/**
 * Whole chats side by side from the top tab row (files-in-chat spec): pick a
 * second tab with Ctrl/Cmd+click, Side by side, drag the divider, and the
 * split (with the divider where it was left) comes back after a reload.
 *
 * `THREADGARDEN_E2E_SHOTS=<dir>` also saves screenshots there, in a dark and a light look.
 */
import { expect, test, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

const SHOTS = process.env.THREADGARDEN_E2E_SHOTS;

test.beforeEach(resetTabs);
test.afterEach(async () => {
  await resetTabs();
  await serviceCall('settings.set', { theme: 'system' });
});

const tab = (page: Page, sessionId: string) =>
  page.getByRole('tablist', { name: 'Open chats' }).locator(`[data-tab="${sessionId}"]`);

/** Two chats open, the second one shown; then both side by side. */
const twoSideBySide = async (page: Page): Promise<void> => {
  await (await chatRow(page, 'session-990')).click();
  await (await chatRow(page, 'session-991')).click();
  await expect(tab(page, 'session-991')).toHaveAttribute('aria-selected', 'true');
  await tab(page, 'session-990').click({ modifiers: ['ControlOrMeta'] });
  await expect(tab(page, 'session-990')).toHaveAttribute('data-picked', 'true');
  await page.getByRole('button', { name: 'Side by side' }).click();
  const panels = page.getByRole('tabpanel');
  await expect(panels).toHaveCount(2);
  for (const panel of await panels.all()) {
    await expect(panel.getByRole('textbox', { name: 'Message' })).toBeVisible();
  }
};

test('two chats side by side: drag the divider, a reload keeps it, Unsplit', async ({ page }) => {
  await openApp(page);
  await twoSideBySide(page);

  const divider = page.getByRole('separator', { name: 'Resize chats' });
  await expect(divider).toHaveAttribute('aria-valuenow', '50');
  const box = (await divider.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, y, { steps: 4 });
  await page.mouse.move(box.x + box.width / 2 + 120, y, { steps: 4 });
  await page.mouse.up();
  await expect(divider).not.toHaveAttribute('aria-valuenow', '50');
  const moved = Number(await divider.getAttribute('aria-valuenow'));
  expect(moved).toBeGreaterThan(55);

  // The left pane is wider by what the divider moved.
  const [left, right] = await page.getByRole('tabpanel').all();
  const lw = (await left!.boundingBox())!.width;
  const rw = (await right!.boundingBox())!.width;
  expect(lw).toBeGreaterThan(rw);

  // Typing in the right pane makes it the focused one: its tab is the selected tab.
  await right!.getByRole('textbox', { name: 'Message' }).click();
  await expect(tab(page, 'session-991')).toHaveAttribute('aria-selected', 'true');
  await expect(right!).toHaveAttribute('data-focused', 'true');
  // The window title follows the focused pane.
  await expect(page).toHaveTitle(/^Summary 991: .+ — Threadgarden$/);
  await left!.getByRole('textbox', { name: 'Message' }).click();
  await expect(page).toHaveTitle(/^Summary 990: .+ — Threadgarden$/);
  await right!.getByRole('textbox', { name: 'Message' }).click();

  await page.reload();
  await expect(page.getByRole('tabpanel')).toHaveCount(2);
  await expect(page.getByRole('separator', { name: 'Resize chats' })).toHaveAttribute(
    'aria-valuenow',
    String(moved),
  );
  await expect(page.getByRole('tabpanel').nth(1)).toHaveAttribute('data-focused', 'true');

  await page.getByRole('button', { name: 'Unsplit' }).click();
  await expect(page.getByRole('tabpanel')).toHaveCount(1);
  await expect(tab(page, 'session-991')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('separator', { name: 'Resize chats' })).toHaveCount(0);
});

test('too narrow: the focused chat alone; widening brings the other back as it was', async ({
  page,
}) => {
  await openApp(page);
  await twoSideBySide(page);
  const [left, right] = await page.getByRole('tabpanel').all();
  await left!.getByRole('textbox', { name: 'Message' }).fill('a draft in the left pane');
  await right!.getByRole('textbox', { name: 'Message' }).click();
  // 1400 px less the two columns leaves 838 px; 800 px leaves 238: too narrow for two.
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(page.getByText('Too narrow for side by side.')).toBeVisible();
  await expect(page.getByRole('tabpanel')).toHaveCount(1);
  await expect(page.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', /session-991$/);
  await expect(tab(page, 'session-990')).not.toHaveAttribute('data-shown', 'true');
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.getByRole('tabpanel')).toHaveCount(2);
  await expect(
    page.getByRole('tabpanel').first().getByRole('textbox', { name: 'Message' }),
  ).toHaveText('a draft in the left pane');
  // Each pane keeps at least its minimum width.
  for (const panel of await page.getByRole('tabpanel').all()) {
    expect((await panel.boundingBox())!.width).toBeGreaterThanOrEqual(279);
  }
  // The mock keeps drafts: leave none behind.
  await page.getByRole('tabpanel').first().getByRole('textbox', { name: 'Message' }).fill('');
});

test('closing a chat side by side leaves the other alone', async ({ page }) => {
  await openApp(page);
  await twoSideBySide(page);
  await tab(page, 'session-990').click({ button: 'middle' });
  await expect(page.getByRole('tabpanel')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Unsplit' })).toHaveCount(0);
});

test('screenshots of chats side by side', async ({ page }) => {
  test.skip(!SHOTS, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  for (const theme of ['dark', 'light'] as const) {
    await resetTabs();
    await serviceCall('settings.set', { theme });
    await page.setViewportSize({ width: 1400, height: 900 });
    await openApp(page);
    await (await chatRow(page, 'session-998')).click();
    await (await chatRow(page, 'session-990')).click();
    await (await chatRow(page, 'session-991')).click();
    await tab(page, 'session-990').click({ modifiers: ['ControlOrMeta'] });
    await page.screenshot({ path: `${SHOTS}/split-picked-${theme}.png`, animations: 'disabled' });
    await page.getByRole('button', { name: 'Side by side' }).click();
    await expect(page.getByRole('tabpanel')).toHaveCount(2);
    await page.getByRole('tabpanel').first().getByRole('textbox', { name: 'Message' }).click();
    await page.screenshot({ path: `${SHOTS}/split-two-${theme}.png`, animations: 'disabled' });
    // Three chats on a wide window, then too narrow for them.
    await page.setViewportSize({ width: 1800, height: 900 });
    await tab(page, 'session-998').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Side by side' }).click();
    await expect(page.getByRole('tabpanel')).toHaveCount(3);
    await page.screenshot({ path: `${SHOTS}/split-three-${theme}.png`, animations: 'disabled' });
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect(page.getByRole('status').filter({ hasText: 'Too narrow' })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/split-narrow-${theme}.png`, animations: 'disabled' });
  }
});
