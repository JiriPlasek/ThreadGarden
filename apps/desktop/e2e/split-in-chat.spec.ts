/**
 * A chat's own tabs side by side (files-in-chat spec, "Side by side"), on the
 * mock's sample project (`mock.sampleProject`, chat "Summary 47"): the chat
 * and a file next to each other, the file edited while the chat pane keeps
 * working, the split (with its divider) back after a reload, and paused while
 * chats are side by side in the top row. Every test puts back what it changed
 * on disk: the mock is shared by the specs.
 *
 * `THREADGARDEN_E2E_SHOTS=<dir>` also saves screenshots there, in a dark and a
 * light look, and at a narrow width.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

const SHOTS = process.env.THREADGARDEN_E2E_SHOTS;

let project: { path: string; sessionIds: string[] };
const onDisk = (rel: string): string => path.join(project.path, ...rel.split('/'));

test.beforeAll(async () => {
  project = await serviceCall('mock.sampleProject', {});
});

test.beforeEach(async () => {
  await resetTabs();
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await serviceCall('uiState.set', { key: 'files.open', value: false });
});

test.afterEach(async () => {
  await resetTabs();
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  // The Activity panel is the default the other specs expect.
  await serviceCall('uiState.set', { key: 'activity.open', value: true });
  await serviceCall('settings.set', { theme: 'system' });
});

const row = (page: Page) => page.locator('[data-chat-tab-row]');
const tab = (page: Page, name: string) => row(page).getByRole('tab', { name, exact: true });
const pane = (page: Page, name: string) => page.getByRole('tabpanel', { name, exact: true });
const editor = (page: Page) => pane(page, 'src/index.ts').locator('[data-editor] .cm-content');
const composer = (page: Page) => pane(page, 'Chat').getByRole('textbox', { name: 'Message' });

/** Chat 47 with src/index.ts open, then the chat and the file side by side. */
const chatAndFile = async (page: Page): Promise<void> => {
  await openApp(page);
  await (await chatRow(page, 'session-47')).click();
  await page.getByRole('button', { name: 'Files panel' }).click();
  const files = page.getByRole('region', { name: 'Files' });
  await files.getByRole('treeitem', { name: 'src' }).click();
  await files.getByRole('treeitem', { name: 'index.ts' }).click();
  await expect(tab(page, 'index.ts')).toHaveAttribute('aria-selected', 'true');
  await tab(page, 'Chat').click({ modifiers: ['ControlOrMeta'] });
  await expect(tab(page, 'Chat')).toHaveAttribute('data-picked', 'true');
  await row(page).getByRole('button', { name: 'Side by side' }).click();
  await expect(pane(page, 'Chat')).toBeVisible();
  await expect(pane(page, 'src/index.ts')).toBeVisible();
};

test('the chat and a file side by side: edit the file while the chat works; a reload keeps it', async ({
  page,
}) => {
  const file = onDisk('src/index.ts');
  const before = await readFile(file, 'utf8');
  try {
    // Wide enough for both panes beside the Files panel.
    await page.setViewportSize({ width: 1700, height: 900 });
    await chatAndFile(page);
    // The Files panel stays at the right of both panes.
    const files = page.getByRole('region', { name: 'Files' });
    const filesBox = (await files.boundingBox())!;
    for (const name of ['Chat', 'src/index.ts']) {
      const box = (await pane(page, name).boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(filesBox.x + 1);
    }
    await expect(pane(page, 'src/index.ts')).toHaveAttribute('data-focused', 'true');

    // Edit in the file pane.
    await editor(page).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type("console.log('side by side');\n");
    await expect(tab(page, 'index.ts, unsaved')).toBeVisible();

    // The chat pane keeps working: typing there focuses it, the file keeps its edits.
    await composer(page).click();
    await page.keyboard.type('a draft beside the file');
    await expect(pane(page, 'Chat')).toHaveAttribute('data-focused', 'true');
    await expect(tab(page, 'Chat')).toHaveAttribute('aria-selected', 'true');
    await expect(composer(page)).toHaveText('a draft beside the file');
    await expect(tab(page, 'index.ts, unsaved')).toBeVisible();
    // The mock keeps drafts: leave none behind.
    await composer(page).fill('');
    // Its messages scroll with the wheel.
    const list = pane(page, 'Chat').getByRole('region', { name: 'Messages' });
    const top = () => list.evaluate((el) => el.scrollTop);
    const max = await list.evaluate((el) => el.scrollHeight - el.clientHeight);
    if (max > 0) {
      const was = await top();
      await list.hover();
      await page.mouse.wheel(0, was > 0 ? -300 : 300);
      await expect.poll(top).not.toBe(was);
    }
    // Activity shows at the right of the whole split, in the Files panel's place.
    await page.getByRole('button', { name: 'Activity panel' }).click();
    await expect(page.getByRole('region', { name: 'Files' })).toHaveCount(0);
    await expect(pane(page, 'Chat')).toBeVisible();
    await expect(pane(page, 'src/index.ts')).toBeVisible();

    // Ctrl+S saves the focused pane's file: back in the editor.
    await editor(page).click();
    await page.keyboard.press('Control+s');
    await expect(tab(page, 'index.ts')).toBeVisible();
    await expect.poll(() => readFile(file, 'utf8')).toContain("console.log('side by side');");

    // Drag the divider; a reload keeps the split, its widths and its focused pane.
    const divider = page.getByRole('separator', { name: 'Resize tabs' });
    await expect(divider).toHaveAttribute('aria-valuenow', '50');
    const box = (await divider.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 40, y, { steps: 4 });
    await page.mouse.move(box.x + box.width / 2 - 80, y, { steps: 4 });
    await page.mouse.up();
    await expect(divider).not.toHaveAttribute('aria-valuenow', '50');
    const moved = Number(await divider.getAttribute('aria-valuenow'));
    expect(moved).toBeLessThan(50);

    await page.waitForTimeout(500);
    await page.reload();
    await expect(pane(page, 'Chat')).toBeVisible();
    await expect(pane(page, 'src/index.ts')).toBeVisible();
    await expect(page.getByRole('separator', { name: 'Resize tabs' })).toHaveAttribute(
      'aria-valuenow',
      String(moved),
    );
    await expect(pane(page, 'src/index.ts')).toHaveAttribute('data-focused', 'true');
    await expect(editor(page)).toContainText("console.log('side by side');");

    await row(page).getByRole('button', { name: 'Unsplit' }).click();
    await expect(page.getByRole('separator', { name: 'Resize tabs' })).toHaveCount(0);
    await expect(tab(page, 'index.ts')).toHaveAttribute('aria-selected', 'true');
  } finally {
    await writeFile(file, before);
  }
});

test('no room for the panes beside the Files panel: it is a drawer, and a file opens in the focused pane', async ({
  page,
}) => {
  // 1400 px: the chat's column holds the two panes, not the panel beside them too.
  await chatAndFile(page);
  await expect(page.getByRole('region', { name: 'Files' })).toHaveCount(0);
  await expect(page.getByText('Too narrow for side by side.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Files panel' }).click();
  const files = page.getByRole('region', { name: 'Files' });
  await files.getByRole('treeitem', { name: 'greet.ts' }).click();
  // The drawer closes; greet.ts took the focused pane (index.ts's), index.ts stays open.
  await expect(files).toHaveCount(0);
  await expect(pane(page, 'src/greet.ts')).toHaveAttribute('data-focused', 'true');
  await expect(pane(page, 'Chat')).toBeVisible();
  await expect(tab(page, 'index.ts')).toBeVisible();
});

test('the chat is made once: its composer and draft survive Side by side and Unsplit', async ({
  page,
}) => {
  await chatAndFile(page);
  await row(page).getByRole('button', { name: 'Unsplit' }).click();
  await tab(page, 'Chat').click();
  const box = page.getByRole('textbox', { name: 'Message' });
  await box.click();
  await page.keyboard.type('kept');
  await box.evaluate((el) => (el.dataset.mark = 'same'));
  await tab(page, 'index.ts').click({ modifiers: ['ControlOrMeta'] });
  await row(page).getByRole('button', { name: 'Side by side' }).click();
  await expect(composer(page)).toHaveAttribute('data-mark', 'same');
  await expect(composer(page)).toHaveText('kept');
  await composer(page).click();
  await row(page).getByRole('button', { name: 'Unsplit' }).click();
  await expect(page.getByRole('separator', { name: 'Resize tabs' })).toHaveCount(0);
  await expect(box).toHaveAttribute('data-mark', 'same');
  await expect(box).toHaveText('kept');
  // The mock keeps drafts: leave none behind.
  await box.fill('');
});

test('Ctrl+W closes the focused file pane; one pane left is no split', async ({ page }) => {
  await chatAndFile(page);
  await editor(page).click();
  await page.keyboard.press('Control+w');
  await expect(tab(page, 'index.ts')).toHaveCount(0);
  await expect(page.getByRole('separator', { name: 'Resize tabs' })).toHaveCount(0);
  // The chat is still open, alone.
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
});

test('paused while chats are side by side, and back after', async ({ page }) => {
  await chatAndFile(page);
  await (await chatRow(page, 'session-990')).click();
  const top = page.getByRole('tablist', { name: 'Open chats' });
  await top.locator('[data-tab="session-47"]').click({ modifiers: ['ControlOrMeta'] });
  await page.getByRole('button', { name: 'Side by side' }).click();
  await expect(page.getByRole('separator', { name: 'Resize chats' })).toBeVisible();
  // Chat 47 shows one of its tabs at a time.
  await expect(page.getByRole('separator', { name: 'Resize tabs' })).toHaveCount(0);
  await expect(row(page).getByRole('button', { name: 'Unsplit' })).toHaveCount(0);
  await tab(page, 'Chat').click();
  await expect(tab(page, 'Chat')).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('button', { name: 'Unsplit' }).click();
  await expect(page.getByRole('separator', { name: 'Resize chats' })).toHaveCount(0);
  await top.locator('[data-tab="session-47"]').click();
  await expect(page.getByRole('separator', { name: 'Resize tabs' })).toBeVisible();
  await expect(pane(page, 'Chat')).toHaveAttribute('data-focused', 'true');
});

test('screenshots of a chat and a file side by side', async ({ page }) => {
  test.skip(!SHOTS, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  for (const theme of ['dark', 'light'] as const) {
    await resetTabs();
    await serviceCall('uiState.set', { key: 'workspaces', value: {} });
    await serviceCall('uiState.set', { key: 'files.open', value: false });
    await serviceCall('settings.set', { theme });
    await page.setViewportSize({ width: 1700, height: 950 });
    await chatAndFile(page);
    await page.screenshot({ path: `${SHOTS}/chat-split-${theme}.png`, animations: 'disabled' });
    // greet.ts opens in the focused pane (index.ts's); then index.ts is picked as a third.
    await page
      .getByRole('region', { name: 'Files' })
      .getByRole('treeitem', { name: 'greet.ts' })
      .click();
    await expect(pane(page, 'src/greet.ts')).toBeVisible();
    await tab(page, 'index.ts').click({ modifiers: ['ControlOrMeta'] });
    await expect(tab(page, 'index.ts')).toHaveAttribute('data-picked', 'true');
    await page.screenshot({
      path: `${SHOTS}/chat-split-picked-${theme}.png`,
      animations: 'disabled',
    });
    await row(page).getByRole('button', { name: 'Side by side' }).click();
    await expect(page.getByRole('separator', { name: 'Resize tabs' })).toHaveCount(2);
    await page.screenshot({
      path: `${SHOTS}/chat-split-three-${theme}.png`,
      animations: 'disabled',
    });
    await page.setViewportSize({ width: 1100, height: 950 });
    await expect(page.getByRole('status').filter({ hasText: 'Too narrow' })).toBeVisible();
    await page.screenshot({
      path: `${SHOTS}/chat-split-narrow-${theme}.png`,
      animations: 'disabled',
    });
  }
});
