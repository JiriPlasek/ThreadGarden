/**
 * Whole chats in editor groups (editor groups spec §1): a chat tab dragged to
 * each edge of a group and back into a tab row, a row and a column nested,
 * the groups (sizes and focus) back after a reload, a window too small for
 * them, and Esc in the middle of a drag. Each chat has its own side panel
 * (editor follow-ups spec §1).
 *
 * `THREADGARDEN_E2E_SHOTS=<dir>` also saves screenshots there, in a dark and a light look.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

const SHOTS = process.env.THREADGARDEN_E2E_SHOTS;

/** Each chat's panel and the last choice back to the defaults (the mock keeps `uiState`). */
const resetPanels = async (): Promise<void> => {
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await serviceCall('uiState.set', { key: 'files.open', value: false });
  await serviceCall('uiState.set', { key: 'activity.open', value: true });
};

test.beforeEach(async () => {
  await resetTabs();
  await resetPanels();
});
test.afterEach(async () => {
  await resetTabs();
  await resetPanels();
  await serviceCall('settings.set', { theme: 'system' });
});

/** Every top tab row (one per group). */
const rows = (page: Page) => page.getByRole('tablist', { name: /^Open chats/ });
const tab = (page: Page, sessionId: string) => rows(page).locator(`[data-tab="${sessionId}"]`);
/** The tab's element a drag starts from. */
const handle = (page: Page, sessionId: string) =>
  rows(page).locator(`[data-drag-tab$="/${sessionId}"]`);
/** The group holding chat `sessionId`'s tab. */
const groupOf = (page: Page, sessionId: string) =>
  page.locator('[data-layout-group]').filter({ has: tab(page, sessionId) });
/** The groups' chat panels (hidden ones too). */
const chatPanels = (page: Page) => page.locator('[role="tabpanel"][id^="chat-panel"]');

type Point = { x: number; y: number };

/** A point in the content (below the tab row) of `group`, in fractions across it. */
const inContent = async (group: Locator, fx: number, fy: number): Promise<Point> => {
  const box = (await group.locator(':scope > [data-group-content]').boundingBox())!;
  return { x: box.x + box.width * fx, y: box.y + box.height * fy };
};

/** The point just right of the last tab in `group`'s row. */
const endOfRow = async (group: Locator): Promise<Point> => {
  const last = (await group.locator('[data-drag-tab]').last().boundingBox())!;
  return { x: last.x + last.width + 8, y: last.y + last.height / 2 };
};

/** Drags `from` to `to` with the mouse, in steps (as a hand would). */
const drag = async (page: Page, from: Locator, to: Point, o: { release?: boolean } = {}) => {
  const box = (await from.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 6, y + 6, { steps: 2 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  if (o.release !== false) await page.mouse.up();
};

const EDGES = {
  right: [0.92, 0.5],
  left: [0.08, 0.5],
  bottom: [0.5, 0.92],
  top: [0.5, 0.08],
} as const;

/** Chats 990 and 991 open (991 in front). */
const twoChats = async (page: Page): Promise<void> => {
  await openApp(page);
  await (await chatRow(page, 'session-990')).click();
  await (await chatRow(page, 'session-991')).click();
  await expect(tab(page, 'session-991')).toHaveAttribute('aria-selected', 'true');
};

test('a chat tab dragged to each edge makes a group there, and back into the row ends it', async ({
  page,
}) => {
  await twoChats(page);
  for (const [edge, [fx, fy]] of Object.entries(EDGES)) {
    await drag(
      page,
      handle(page, 'session-990'),
      await inContent(groupOf(page, 'session-991'), fx, fy),
      {
        release: false,
      },
    );
    // While dragging: the half it would take is shown, and the tab follows the pointer.
    await expect(page.locator(`[data-drop-preview="${edge}"]`)).toBeVisible();
    await expect(page.locator('[data-drag-ghost]')).toBeVisible();
    await page.mouse.up();
    await expect(rows(page)).toHaveCount(2);
    await expect(page.locator('[data-drag-ghost]')).toHaveCount(0);
    const moved = (await groupOf(page, 'session-990').boundingBox())!;
    const stayed = (await groupOf(page, 'session-991').boundingBox())!;
    if (edge === 'right') expect(moved.x).toBeGreaterThan(stayed.x + stayed.width / 2);
    if (edge === 'left') expect(moved.x + moved.width).toBeLessThan(stayed.x + stayed.width / 2);
    if (edge === 'bottom') expect(moved.y).toBeGreaterThan(stayed.y + stayed.height / 2);
    if (edge === 'top') expect(moved.y + moved.height).toBeLessThan(stayed.y + stayed.height / 2);
    // Both chats on screen, the dragged one focused.
    await expect(chatPanels(page)).toHaveCount(2);
    await expect(tab(page, 'session-990')).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveTitle(/^Summary 990: .+ — Threadgarden$/);

    // Back into the other group's row, after its tab: one group again.
    await drag(page, handle(page, 'session-990'), await endOfRow(groupOf(page, 'session-991')), {
      release: false,
    });
    await expect(page.locator('[data-drop-mark]')).toBeVisible();
    await page.mouse.up();
    await expect(rows(page)).toHaveCount(1);
    await expect(page.getByRole('separator', { name: 'Resize chats' })).toHaveCount(0);
    expect(
      await rows(page)
        .locator('[data-tab]')
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-tab'))),
    ).toEqual(['session-991', 'session-990']);
  }
});

test('Esc in the middle of a drag, or a release outside any group, changes nothing', async ({
  page,
}) => {
  await twoChats(page);
  await drag(
    page,
    handle(page, 'session-990'),
    await inContent(groupOf(page, 'session-991'), 0.92, 0.5),
    {
      release: false,
    },
  );
  await expect(page.locator('[data-drop-preview="right"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-drag-ghost]')).toHaveCount(0);
  await page.mouse.up();
  await expect(rows(page)).toHaveCount(1);
  await expect(tab(page, 'session-991')).toHaveAttribute('aria-selected', 'true');

  // Released over the chat list: nothing either.
  const list = (await (await chatRow(page, 'session-990')).boundingBox())!;
  await drag(page, handle(page, 'session-990'), { x: list.x + 40, y: list.y + 10 });
  await expect(rows(page)).toHaveCount(1);
  await expect(page.locator('html')).not.toHaveAttribute('data-tab-dragging', '');
});

test('a row and a column nested; a reload keeps the groups, their sizes and the focus', async ({
  page,
}) => {
  await twoChats(page);
  await (await chatRow(page, 'session-998')).click();
  // 990 to the right, then 998 below it.
  await tab(page, 'session-990').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Split right' }).click();
  await expect(rows(page)).toHaveCount(2);
  await drag(
    page,
    handle(page, 'session-998'),
    await inContent(groupOf(page, 'session-990'), 0.5, 0.92),
  );
  await expect(rows(page)).toHaveCount(3);
  const left = (await groupOf(page, 'session-991').boundingBox())!;
  const top = (await groupOf(page, 'session-990').boundingBox())!;
  const bottom = (await groupOf(page, 'session-998').boundingBox())!;
  expect(top.x).toBeGreaterThan(left.x + left.width / 2);
  expect(Math.abs(bottom.x - top.x)).toBeLessThan(2);
  expect(bottom.y).toBeGreaterThan(top.y + top.height / 2);
  // Left takes the full height.
  expect(left.height).toBeGreaterThan(top.height * 1.5);

  // Two dividers: the row's (vertical) and the column's (horizontal). Move the row's.
  const dividers = page.getByRole('separator', { name: 'Resize chats' });
  await expect(dividers).toHaveCount(2);
  const rowDivider = dividers.and(page.locator('[aria-orientation="vertical"]'));
  await expect(rowDivider).toHaveAttribute('aria-valuenow', '50');
  const box = (await rowDivider.boundingBox())!;
  // A quarter down: its middle is where the column's divider meets it.
  const y = box.y + box.height / 4;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, y, { steps: 4 });
  await page.mouse.move(box.x + box.width / 2 + 80, y, { steps: 4 });
  await page.mouse.up();
  await expect(rowDivider).not.toHaveAttribute('aria-valuenow', '50');
  const moved = await rowDivider.getAttribute('aria-valuenow');
  expect(Number(moved)).toBeGreaterThan(55);

  // The top right chat focused (typing in it).
  await groupOf(page, 'session-990').getByRole('textbox', { name: 'Message' }).click();
  await expect(page).toHaveTitle(/^Summary 990: .+ — Threadgarden$/);

  await page.waitForTimeout(400);
  await page.reload();
  await expect(rows(page)).toHaveCount(3);
  await expect(rowDivider).toHaveAttribute('aria-valuenow', moved!);
  await expect(groupOf(page, 'session-990')).toHaveAttribute('data-focused', 'true');
  await expect(page).toHaveTitle(/^Summary 990: .+ — Threadgarden$/);
  // A click in another group focuses it, and the title follows.
  await groupOf(page, 'session-998').getByRole('tab').first().click();
  await expect(groupOf(page, 'session-998')).toHaveAttribute('data-focused', 'true');
  await expect(page).toHaveTitle(/^Summary 998: .+ — Threadgarden$/);
});

test('too small for every group: the focused chat alone; widening brings the others back', async ({
  page,
}) => {
  await twoChats(page);
  await tab(page, 'session-990').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Split right' }).click();
  await expect(chatPanels(page)).toHaveCount(2);
  const left = groupOf(page, 'session-991');
  await left.getByRole('textbox', { name: 'Message' }).fill('a draft in the left group');
  await groupOf(page, 'session-990').getByRole('textbox', { name: 'Message' }).click();
  // 1400 px less the two columns leaves 838 px; 800 px leaves 238: too narrow for two.
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(page.getByRole('status').filter({ hasText: 'Not enough room' })).toBeVisible();
  await expect(chatPanels(page).filter({ visible: true })).toHaveCount(1);
  await expect(page.getByRole('separator', { name: 'Resize chats' })).toHaveCount(0);
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(chatPanels(page).filter({ visible: true })).toHaveCount(2);
  await expect(left.getByRole('textbox', { name: 'Message' })).toHaveText(
    'a draft in the left group',
  );
  for (const p of await chatPanels(page).all()) {
    expect((await p.boundingBox())!.width).toBeGreaterThanOrEqual(279);
  }
  // The mock keeps drafts: leave none behind.
  await left.getByRole('textbox', { name: 'Message' }).fill('');
});

test('screenshots of chats in groups', async ({ page }) => {
  test.skip(!SHOTS, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  for (const theme of ['dark', 'light'] as const) {
    await resetTabs();
    await serviceCall('settings.set', { theme });
    await page.setViewportSize({ width: 1600, height: 900 });
    await twoChats(page);
    await (await chatRow(page, 'session-998')).click();
    await tab(page, 'session-990').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Split right' }).click();
    await expect(rows(page)).toHaveCount(2);
    // In the middle of a drag: 998 over the bottom of 990's group.
    await drag(
      page,
      handle(page, 'session-998'),
      await inContent(groupOf(page, 'session-990'), 0.5, 0.85),
      {
        release: false,
      },
    );
    await expect(page.locator('[data-drop-preview="bottom"]')).toBeVisible();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${SHOTS}/groups-drag-${theme}.png` });
    await page.mouse.up();
    await expect(rows(page)).toHaveCount(3);
    await groupOf(page, 'session-991').getByRole('textbox', { name: 'Message' }).click();
    await page.screenshot({ path: `${SHOTS}/groups-three-${theme}.png`, animations: 'disabled' });
    await page.setViewportSize({ width: 900, height: 900 });
    await expect(page.getByRole('status').filter({ hasText: 'Not enough room' })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/groups-narrow-${theme}.png`, animations: 'disabled' });
  }
});

/**
 * Chats 97 and 47 of the sample project side by side (47 split off to the
 * right), in a 1920 px window (or `width`).
 */
const twoSplits = async (page: Page, width = 1920): Promise<{ left: Locator; right: Locator }> => {
  await page.setViewportSize({ width, height: 900 });
  await openApp(page);
  await (await chatRow(page, 'session-97')).click();
  await (await chatRow(page, 'session-47')).click();
  await tab(page, 'session-47').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Split right' }).click();
  await expect(chatPanels(page)).toHaveCount(2);
  return { left: groupOf(page, 'session-97'), right: groupOf(page, 'session-47') };
};
const filesIn = (group: Locator) => group.getByRole('region', { name: 'Files' });
const activityIn = (group: Locator) => group.getByRole('region', { name: 'Activity' });

/** Activity docked in the left chat, Files in the right one, at 1920 px. */
const dockedSplits = async (page: Page): Promise<{ left: Locator; right: Locator }> => {
  const { left, right } = await twoSplits(page);
  await left.getByRole('button', { name: 'Activity panel' }).click();
  await right.getByRole('button', { name: 'Files panel' }).click();
  await expect(filesIn(right).getByRole('treeitem', { name: 'src' })).toBeVisible();
  await expect(activityIn(left)).toBeVisible();
  // Docked beside the chat, not a drawer over it.
  await expect(activityIn(left)).not.toHaveAttribute('data-overlay');
  await expect(filesIn(right)).not.toHaveAttribute('data-overlay');
  return { left, right };
};

test('at 1920 px two chats side by side dock their panels, and Send stays in view', async ({
  page,
}) => {
  const { left, right } = await dockedSplits(page);
  for (const group of [left, right]) {
    const send = group.getByRole('button', { name: /^Send/ }).first();
    const box = (await send.boundingBox())!;
    const pane = (await group.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(pane.x + pane.width);
  }
});

test('at 1500 px two chats side by side get their panels as drawers', async ({ page }) => {
  const { left, right } = await twoSplits(page, 1500);
  // Drawers open on request only.
  await expect(activityIn(left)).toHaveCount(0);
  await expect(activityIn(right)).toHaveCount(0);
  await right.getByRole('button', { name: 'Files panel' }).click();
  await expect(filesIn(right)).toHaveAttribute('data-overlay', 'true');
  await expect(filesIn(left)).toHaveCount(0);
});

test('each chat has its own side panel: Files in one never opens in the other, after a reload too', async ({
  page,
}) => {
  const { left, right } = await twoSplits(page);
  await left.getByRole('button', { name: 'Activity panel' }).click();
  await expect(activityIn(left)).toBeVisible();
  await right.getByRole('button', { name: 'Activity panel' }).click();
  await expect(activityIn(right)).toBeVisible();
  await right.getByRole('button', { name: 'Files panel' }).click();
  await expect(filesIn(right).getByRole('treeitem', { name: 'src' })).toBeVisible();
  await expect(activityIn(left)).toBeVisible();
  await expect(filesIn(left)).toHaveCount(0);

  // Ctrl+Shift+E acts on the focused chat only (the left one, once clicked).
  await left.getByRole('textbox', { name: 'Message' }).click();
  await page.keyboard.press('Control+Shift+E');
  await expect(filesIn(left)).toBeVisible();
  await expect(filesIn(right)).toBeVisible();
  await page.keyboard.press('Control+Shift+E');
  await expect(filesIn(left)).toHaveCount(0);
  await expect(activityIn(left)).toHaveCount(0);
  await expect(filesIn(right)).toBeVisible();

  await page.waitForTimeout(400);
  await page.reload();
  await expect(chatPanels(page)).toHaveCount(2);
  await expect(filesIn(right).getByRole('treeitem', { name: 'src' })).toBeVisible();
  await expect(filesIn(left)).toHaveCount(0);
  await expect(activityIn(left)).toHaveCount(0);
});

test('screenshots of a side panel per chat', async ({ page }) => {
  test.skip(!SHOTS, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  for (const theme of ['dark', 'light'] as const) {
    await resetTabs();
    await resetPanels();
    await serviceCall('settings.set', { theme });
    const { right } = await dockedSplits(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await filesIn(right).getByRole('treeitem', { name: 'src' }).click();
    await expect(filesIn(right).getByRole('treeitem', { name: 'greet.ts' })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/panel-per-chat-${theme}.png`, animations: 'disabled' });
  }
});
