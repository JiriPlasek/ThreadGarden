/**
 * A chat's own tabs in editor groups (editor groups spec §1), on the mock's
 * sample project (`mock.sampleProject`, chat "Summary 47"): a file tab dragged
 * right and back, the file edited while the chat keeps working, the keys,
 * both levels of groups back after a reload, and a file opened from the Files
 * panel going to the last file group. Every test puts back what it changed on
 * disk: the mock is shared by the specs.
 *
 * `THREADGARDEN_E2E_SHOTS=<dir>` also saves screenshots there, in a dark and a light look.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

const SHOTS = process.env.THREADGARDEN_E2E_SHOTS;

let project: { path: string; sessionIds: string[] };
const onDisk = (rel: string): string => path.join(project.path, ...rel.split('/'));

test.beforeAll(async () => {
  project = await serviceCall('mock.sampleProject', {});
});

const reset = async (): Promise<void> => {
  await resetTabs();
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await serviceCall('uiState.set', { key: 'files.open', value: false });
};

test.beforeEach(reset);

test.afterEach(async () => {
  await reset();
  // The Activity panel is the default the other specs expect.
  await serviceCall('uiState.set', { key: 'activity.open', value: true });
  await serviceCall('settings.set', { theme: 'system' });
});

/** Every row of a chat's tabs (one per group). */
const rows = (page: Page) => page.locator('[data-chat-tab-row]');
const tab = (page: Page, name: string) => rows(page).getByRole('tab', { name, exact: true });
/** The tab's element a drag starts from. */
const handle = (page: Page, name: string) =>
  rows(page)
    .locator('[data-drag-tab]')
    .filter({ has: page.getByRole('tab', { name, exact: true }) });
/** The chat's group holding tab `name` (the innermost group that has it). */
const groupOf = (page: Page, name: string) =>
  page
    .locator('[data-layout-group]')
    .filter({ has: tab(page, name) })
    .last();
const pane = (page: Page, name: string) => page.getByRole('tabpanel', { name, exact: true });
const editor = (page: Page) => pane(page, 'src/index.ts').locator('[data-editor] .cm-content');
const composer = (page: Page) => pane(page, 'Chat').getByRole('textbox', { name: 'Message' });
const dividers = (page: Page) => page.getByRole('separator', { name: 'Resize groups' });

type Point = { x: number; y: number };

const inContent = async (group: Locator, fx: number, fy: number): Promise<Point> => {
  const box = (await group.locator(':scope > [data-group-content]').boundingBox())!;
  return { x: box.x + box.width * fx, y: box.y + box.height * fy };
};

const endOfRow = async (group: Locator): Promise<Point> => {
  const last = (await group.locator('[data-drag-tab]').last().boundingBox())!;
  return { x: last.x + last.width + 8, y: last.y + last.height / 2 };
};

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

/** Chat 47 with src/index.ts open from the Files panel. */
const chatWithFile = async (page: Page): Promise<void> => {
  await openApp(page);
  await (await chatRow(page, 'session-47')).click();
  await page.getByRole('button', { name: 'Files panel' }).click();
  const files = page.getByRole('region', { name: 'Files' });
  await files.getByRole('treeitem', { name: 'src' }).click();
  await files.getByRole('treeitem', { name: 'index.ts' }).click();
  await expect(tab(page, 'index.ts')).toHaveAttribute('aria-selected', 'true');
};

/** ...and the file dragged to the right of the chat. */
const chatAndFile = async (page: Page): Promise<void> => {
  await chatWithFile(page);
  await drag(page, handle(page, 'index.ts'), await inContent(groupOf(page, 'Chat'), 0.92, 0.5));
  await expect(rows(page)).toHaveCount(2);
  await expect(pane(page, 'Chat')).toBeVisible();
  await expect(pane(page, 'src/index.ts')).toBeVisible();
};

test('a file dragged right of the chat: edit it while the chat works; dragged back, one group', async ({
  page,
}) => {
  const file = onDisk('src/index.ts');
  const before = await readFile(file, 'utf8');
  try {
    // Wide enough for both groups beside the Files panel.
    await page.setViewportSize({ width: 1700, height: 900 });
    await chatWithFile(page);
    await drag(page, handle(page, 'index.ts'), await inContent(groupOf(page, 'Chat'), 0.92, 0.5), {
      release: false,
    });
    await expect(page.locator('[data-drop-preview="right"]')).toBeVisible();
    await page.mouse.up();
    await expect(rows(page)).toHaveCount(2);
    // The Files panel stays at the right of both groups.
    const filesBox = (await page.getByRole('region', { name: 'Files' }).boundingBox())!;
    for (const name of ['Chat', 'src/index.ts']) {
      const box = (await pane(page, name).boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(filesBox.x + 1);
    }
    await expect(pane(page, 'src/index.ts')).toHaveAttribute('data-focused', 'true');

    await editor(page).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type("console.log('in a group');\n");
    await expect(tab(page, 'index.ts, unsaved')).toBeVisible();

    // The chat keeps working: typing there focuses its group, the file keeps its edits.
    await composer(page).click();
    await page.keyboard.type('a draft beside the file');
    await expect(pane(page, 'Chat')).toHaveAttribute('data-focused', 'true');
    await expect(composer(page)).toHaveText('a draft beside the file');
    await composer(page).fill('');

    // Ctrl+S saves the focused group's file.
    await editor(page).click();
    await page.keyboard.press('Control+s');
    await expect(tab(page, 'index.ts')).toBeVisible();
    await expect.poll(() => readFile(file, 'utf8')).toContain("console.log('in a group');");

    // Dragged back into the chat's row: one group.
    await drag(page, handle(page, 'index.ts'), await endOfRow(groupOf(page, 'Chat')));
    await expect(rows(page)).toHaveCount(1);
    await expect(dividers(page)).toHaveCount(0);
    await expect(tab(page, 'index.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(editor(page)).toContainText("console.log('in a group');");
  } finally {
    await writeFile(file, before);
  }
});

test('Ctrl+\\ splits right, Ctrl+Alt+Left takes it back, Ctrl+Alt+Right makes a group', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1700, height: 900 });
  await chatWithFile(page);
  await editor(page).click();
  await page.keyboard.press('Control+\\');
  await expect(rows(page)).toHaveCount(2);
  await expect(pane(page, 'src/index.ts')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('Control+Alt+ArrowLeft');
  await expect(rows(page)).toHaveCount(1);
  await page.keyboard.press('Control+Alt+ArrowRight');
  await expect(rows(page)).toHaveCount(2);
  await page.keyboard.press('Control+1');
  await expect(pane(page, 'Chat')).toHaveAttribute('data-focused', 'true');
  await page.keyboard.press('Control+2');
  await expect(pane(page, 'src/index.ts')).toHaveAttribute('data-focused', 'true');
});

test('a reload keeps both levels: chats in groups, and the chat’s own groups', async ({ page }) => {
  await page.setViewportSize({ width: 2000, height: 900 });
  await serviceCall('uiState.set', { key: 'activity.open', value: false });
  await chatWithFile(page);
  await page.getByRole('button', { name: 'Files panel' }).click();
  await expect(page.getByRole('region', { name: 'Files' })).toHaveCount(0);
  await editor(page).click();
  await page.keyboard.press('Control+\\');
  await expect(rows(page)).toHaveCount(2);
  // Another chat to the right of chat 47.
  await (await chatRow(page, 'session-990')).click();
  const top = page.getByRole('tablist', { name: /^Open chats/ });
  await top.locator('[data-tab="session-990"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Split right' }).click();
  await expect(page.getByRole('tablist', { name: /^Open chats/ })).toHaveCount(2);
  await expect(page.getByRole('separator', { name: 'Resize chats' })).toHaveCount(1);
  await expect(dividers(page)).toHaveCount(1);

  await page.waitForTimeout(400);
  await page.reload();
  await expect(page.getByRole('tablist', { name: /^Open chats/ })).toHaveCount(2);
  await expect(rows(page)).toHaveCount(2);
  await expect(pane(page, 'Chat')).toBeVisible();
  await expect(pane(page, 'src/index.ts')).toBeVisible();
  await expect(dividers(page)).toHaveCount(1);
});

test('no room beside the Files panel: it is a drawer; a file from it opens in the file group', async ({
  page,
}) => {
  // 1300 px: the chat's column holds the two groups (560 px), not the narrowest panel beside them too.
  await page.setViewportSize({ width: 1300, height: 900 });
  await chatAndFile(page);
  await expect(page.getByRole('region', { name: 'Files' })).toHaveCount(0);
  await composer(page).click();
  await page.getByRole('button', { name: 'Files panel' }).click();
  const files = page.getByRole('region', { name: 'Files' });
  await files.getByRole('treeitem', { name: 'greet.ts' }).click();
  // The drawer closes; greet.ts opened beside index.ts, not over the chat.
  await expect(files).toHaveCount(0);
  await expect(pane(page, 'src/greet.ts')).toBeVisible();
  await expect(pane(page, 'Chat')).toBeVisible();
  await expect(groupOf(page, 'greet.ts').getByRole('tab', { name: 'index.ts' })).toBeVisible();
});

test('the chat is made once: its composer and draft survive moving between groups', async ({
  page,
}) => {
  await chatWithFile(page);
  await tab(page, 'Chat').click();
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.click();
  await page.keyboard.type('kept');
  await box.evaluate((el) => (el.dataset.mark = 'same'));
  // The chat to the right of the file, then back.
  await drag(page, handle(page, 'Chat'), await inContent(groupOf(page, 'Chat'), 0.92, 0.5));
  await expect(rows(page)).toHaveCount(2);
  await expect(composer(page)).toHaveAttribute('data-mark', 'same');
  await expect(composer(page)).toHaveText('kept');
  await drag(page, handle(page, 'Chat'), await endOfRow(groupOf(page, 'index.ts')));
  await expect(rows(page)).toHaveCount(1);
  await expect(box).toHaveAttribute('data-mark', 'same');
  await expect(box).toHaveText('kept');
  // The mock keeps drafts: leave none behind.
  await box.fill('');
});

test('Ctrl+W closes the focused group’s file; one group left', async ({ page }) => {
  await chatAndFile(page);
  await editor(page).click();
  await page.keyboard.press('Control+w');
  await expect(tab(page, 'index.ts')).toHaveCount(0);
  await expect(dividers(page)).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
});

test('screenshots of groups at both levels', async ({ page }) => {
  test.skip(!SHOTS, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  for (const theme of ['dark', 'light'] as const) {
    await reset();
    await serviceCall('uiState.set', { key: 'activity.open', value: false });
    await serviceCall('settings.set', { theme });
    await page.setViewportSize({ width: 1900, height: 950 });
    await chatWithFile(page);
    await page.getByRole('button', { name: 'Files panel' }).click();
    await editor(page).click();
    await page.keyboard.press('Control+\\');
    await expect(rows(page)).toHaveCount(2);
    await (await chatRow(page, 'session-990')).click();
    const top = page.getByRole('tablist', { name: /^Open chats/ });
    await top.locator('[data-tab="session-990"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Split right' }).click();
    await expect(page.getByRole('separator', { name: 'Resize chats' })).toHaveCount(1);
    await composer(page).click();
    await page.screenshot({
      path: `${SHOTS}/groups-two-levels-${theme}.png`,
      animations: 'disabled',
    });
    // A file tab dragged over the bottom of the chat's group.
    await drag(page, handle(page, 'index.ts'), await inContent(groupOf(page, 'Chat'), 0.5, 0.85), {
      release: false,
    });
    await expect(page.locator('[data-drop-preview="bottom"]')).toBeVisible();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${SHOTS}/groups-in-chat-drag-${theme}.png` });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    // Narrower: the Files panel is a drawer; a chat tab dragged over chat 47 shows under it.
    await page.setViewportSize({ width: 1400, height: 950 });
    await page
      .getByRole('tabpanel', { name: /^Summary 47/ })
      .getByRole('button', { name: 'Files panel' })
      .click();
    await expect(page.getByRole('region', { name: 'Files' })).toBeVisible();
    const top47 = page
      .locator('[data-layout-group]')
      .filter({ has: page.locator('[data-tab="session-47"]') });
    await drag(
      page,
      top.locator('[data-drag-tab$="/session-990"]'),
      await inContent(top47, 0.9, 0.5),
      {
        release: false,
      },
    );
    await expect(page.locator('[data-drop-preview="right"]')).toBeVisible();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${SHOTS}/groups-drawer-drag-${theme}.png` });
    await page.keyboard.press('Escape');
    await page.mouse.up();
  }
});

test('at its 280 px minimum, the chat’s group keeps Send inside the composer', async ({ page }) => {
  for (const theme of ['dark', 'light'] as const) {
    await reset();
    await serviceCall('settings.set', { theme });
    await page.setViewportSize({ width: 1500, height: 850 });
    await chatAndFile(page);
    // The divider pushed as far left as it goes: the chat's group at its minimum.
    const box = (await dividers(page).boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(0, y, { steps: 8 });
    await page.mouse.up();
    const chat = pane(page, 'Chat');
    await expect.poll(async () => Math.round((await chat.boundingBox())!.width)).toBe(280);
    // The sample chat's cache has expired: its notice sits next to Send.
    await expect(chat.getByRole('status').filter({ hasText: 'Cache expired' })).toBeVisible();
    const inner = (await chat.locator('[data-composer]').boundingBox())!;
    const send = (await chat.getByRole('button', { name: 'Send', exact: true }).boundingBox())!;
    expect(send.x).toBeGreaterThanOrEqual(inner.x);
    expect(send.x + send.width).toBeLessThanOrEqual(inner.x + inner.width);
    if (SHOTS) {
      await page.screenshot({ path: `${SHOTS}/composer-280-${theme}.png`, animations: 'disabled' });
    }
  }
});
