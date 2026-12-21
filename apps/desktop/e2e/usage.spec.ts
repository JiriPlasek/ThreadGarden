import { expect, test, type Page } from '@playwright/test';
import { chatRow, markAllSeen, openApp, resetTabs, serviceCall } from './helpers';

/*
 * v1.3 B: the per-account usage chip and a chat refused by the (mock) usage
 * limit, which continues by itself at the reset. The mock stays refused for two
 * minutes after "limit": each test resets it (`mock.limitReset`) and leaves
 * nothing scheduled behind.
 */
const reset = async (): Promise<void> => {
  const { items } = await serviceCall<{ items: { id: string }[] }>('scheduled.list', {});
  for (const s of items) await serviceCall('scheduled.cancel', { id: s.id });
  await serviceCall('mock.limitReset', {});
};

test.beforeEach(async () => {
  await resetTabs();
  await markAllSeen();
});
test.afterEach(reset);

/** The reset is at most two minutes away, so it can be past midnight. */
const CONTINUES = /^Usage limit reached — continues (at|tomorrow) \d\d:\d\d$/;
const RESETS = /^Usage limit reached — resets (at|tomorrow) \d\d:\d\d$/;

const refuse = async (page: Page, sessionId: string): Promise<void> => {
  await (await chatRow(page, sessionId)).click();
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Use up the limit');
  await composer.press('Enter');
  await expect(page.getByText(CONTINUES)).toBeVisible();
};

test('Usage stacks the graph on small screens and scrolls inside the dialog', async ({ page }) => {
  await openApp(page);
  await page
    .getByRole('button', { name: /^Usage: .*5-hour limit/ })
    .first()
    .click();
  const dialog = page.getByRole('dialog', { name: 'Usage' });
  const account = dialog.locator('section:has([data-weekly-graph])').first();
  const graph = account.locator('[data-weekly-graph]');
  await expect(graph).toBeVisible();
  const meters = account.getByRole('list', { name: 'Usage limits' });
  const wide = (await meters.boundingBox())!;
  expect((await graph.boundingBox())!.x).toBeGreaterThanOrEqual(wide.x + wide.width);

  await page.setViewportSize({ width: 412, height: 360 });
  // An unbroken machine name should wrap without widening the account.
  const heading = account.getByRole('heading', { level: 3 });
  await heading.evaluate((h) => {
    h.textContent = `wobbletron-Q42-Turbo-X9-${'x'.repeat(80)}`;
  });
  const body = dialog.locator('[data-slot="dialog-body"]');
  await expect.poll(() => body.evaluate((d) => d.scrollWidth - d.clientWidth)).toBe(0);
  expect(await dialog.evaluate((d) => d.scrollWidth - d.clientWidth)).toBe(0);
  expect(await heading.evaluate((h) => h.scrollWidth - h.clientWidth)).toBe(0);
  const narrow = (await meters.boundingBox())!;
  expect((await graph.boundingBox())!.y).toBeGreaterThanOrEqual(narrow.y + narrow.height);
  await body.evaluate((d) => (d.scrollTop = d.scrollHeight));
  expect(await body.evaluate((d) => d.scrollTop)).toBeGreaterThan(0);
  expect(await dialog.evaluate((d) => d.scrollHeight - d.clientHeight)).toBe(0);
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
});

test('usage meter, Usage dialog, limit notice and "Send when the limit resets"', async ({
  page,
}) => {
  await openApp(page);
  const meter = page.getByRole('button', { name: /^Usage: .*5-hour limit/ }).first();
  await expect(meter).toContainText('%');
  await meter.click();
  const dialog = page.getByRole('dialog', { name: 'Usage' });
  await expect(dialog.getByRole('meter', { name: '5-hour limit used' }).first()).toBeVisible();
  await expect(dialog.getByRole('meter', { name: 'Weekly limit used' }).first()).toBeVisible();
  expect(await dialog.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(0);
  await page.keyboard.press('Escape');

  await refuse(page, 'session-996');
  await expect(meter).toContainText('Limit reached');

  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Carry on once it resets');
  await page.getByRole('button', { name: 'Send when the limit resets' }).click();
  const scheduled = page.getByRole('region', { name: 'Scheduled messages' });
  await expect(scheduled).toContainText('Carry on once it resets');
  await expect(scheduled).toContainText('(limit reset)');
  // Your own message for the reset takes the automatic one's place.
  await expect(page.getByText(RESETS)).toBeVisible();
  await expect(
    page.getByRole('tab', { selected: true }).getByRole('img', { name: /1 scheduled message/ }),
  ).toBeVisible();
  await scheduled.getByRole('button', { name: 'Cancel scheduled message' }).click();
  await expect(scheduled).toHaveCount(0);
});

test('a chat the limit cut off continues by itself, unless cancelled', async ({ page }) => {
  await openApp(page);
  await refuse(page, 'session-995');
  // It is not a message of yours: nothing in the scheduled list.
  await expect(page.getByRole('region', { name: 'Scheduled messages' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Cancel continuing' }).click();
  await expect(page.getByText(RESETS)).toBeVisible();
  await page.getByRole('button', { name: 'Continue at reset' }).click();
  await expect(page.getByText(CONTINUES)).toBeVisible();

  // The reset, without the wait.
  await serviceCall('mock.limitReset', {});
  const { items } = await serviceCall<{
    items: { id: string; sessionId: string; auto?: boolean }[];
  }>('scheduled.list', {});
  const auto = items.find((s) => s.sessionId === 'session-995' && s.auto);
  await serviceCall('scheduled.sendNow', { id: auto!.id });
  await expect(page.getByText('Continue from where you left off.')).toBeVisible();
  await expect(page.getByText(CONTINUES)).toHaveCount(0);
  await expect(page.getByText(RESETS)).toHaveCount(0);
});

test('the setting turns continuing off and takes back what waits', async ({ page }) => {
  await openApp(page);
  await refuse(page, 'session-994');
  const setTo = async (on: boolean): Promise<void> => {
    await page.getByRole('button', { name: 'Settings' }).click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('tab', { name: 'Agents' }).click();
    const box = settings.getByRole('checkbox', { name: 'Continue chats after a usage limit' });
    await expect(box).toBeChecked({ checked: !on });
    await box.setChecked(on);
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(settings).toHaveCount(0);
  };
  try {
    await setTo(false);
    await expect(page.getByText(RESETS)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue at reset' })).toHaveCount(0);
    await setTo(true);
  } finally {
    await serviceCall('settings.set', { autoResume: true });
  }
});

test('pictures of the limit notice', async ({ page }) => {
  const shots = process.env.THREADGARDEN_E2E_SHOTS;
  test.skip(!shots, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  await openApp(page);
  await refuse(page, 'session-993');
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const shoot = (name: string) =>
      page.screenshot({ path: `${shots}/${name}-${scheme}.png`, animations: 'disabled' });
    await expect(page.getByText(CONTINUES)).toBeVisible();
    await shoot('notice');
    await page.getByRole('button', { name: 'Cancel continuing' }).click();
    await expect(page.getByText(RESETS)).toBeVisible();
    await shoot('notice-cancelled');
    await page.getByRole('button', { name: 'Continue at reset' }).click();
    await page.getByRole('button', { name: 'Settings' }).click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('tab', { name: 'Agents' }).click();
    await settings
      .getByRole('checkbox', { name: 'Continue chats after a usage limit' })
      .scrollIntoViewIfNeeded();
    await shoot('setting');
    await settings.getByRole('button', { name: 'Cancel' }).click();
    await expect(settings).toHaveCount(0);
  }
});
