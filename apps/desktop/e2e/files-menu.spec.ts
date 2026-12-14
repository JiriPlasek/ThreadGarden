import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

/**
 * The Files tree's right-click menu (FileTreeMenu.svelte): the name field an
 * item opens keeps the focus while the menu fades out under the mouse, the
 * keyboard path loses no keystroke, and the menu stays usable afterwards.
 * Against the mock's sample project, as files.spec.ts; every test puts back
 * what it changed on disk.
 */

let project: { path: string; sessionIds: string[] };
const onDisk = (rel: string): string => path.join(project.path, ...rel.split('/'));
const exists = (rel: string): Promise<boolean> =>
  stat(onDisk(rel)).then(
    () => true,
    () => false,
  );

test.beforeAll(async () => {
  project = await serviceCall('mock.sampleProject', {});
});

test.beforeEach(async () => {
  await resetTabs();
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await serviceCall('uiState.set', { key: 'files.open', value: false });
});

test.afterEach(async () => {
  await serviceCall('uiState.set', { key: 'activity.open', value: true });
});

const openFiles = async (page: Page) => {
  await openApp(page);
  await (await chatRow(page, 'session-47')).click();
  await page.getByRole('button', { name: 'Files panel' }).click();
  const panel = page.getByRole('region', { name: 'Files' });
  await expect(panel.getByRole('treeitem', { name: 'src' })).toBeVisible();
  return panel;
};

/** Clicks a menu item, then sweeps the mouse on down over the fading menu. */
const clickAndSweep = async (page: Page, item: Locator) => {
  const box = (await item.boundingBox())!;
  await item.click();
  for (let k = 0; k < 12; k++) await page.mouse.move(box.x + 10 + k * 4, box.y + 10 + k * 7);
};

test('New folder from the menu: typing while the mouse crosses the fading menu makes it', async ({
  page,
}) => {
  try {
    const panel = await openFiles(page);
    await panel.getByRole('treeitem', { name: 'src' }).click({ button: 'right' });
    await clickAndSweep(page, page.getByRole('menuitem', { name: /^New folder/ }));
    const field = panel.getByRole('textbox', { name: 'Name of the new folder' });
    await expect(field).toBeFocused();
    await page.keyboard.type('menu-made');
    // The mouse moves again over where the menu was, mid-typing.
    await page.mouse.move(40, 40);
    await page.mouse.move(300, 300);
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('menu-made');
    await page.keyboard.press('Enter');
    await expect.poll(() => exists('src/menu-made')).toBe(true);
  } finally {
    await rm(onDisk('src/menu-made'), { recursive: true, force: true });
  }
});

test('Rename from the menu: the field stays with its name while the mouse crosses the menu', async ({
  page,
}) => {
  const panel = await openFiles(page);
  await panel.getByRole('treeitem', { name: 'README.md' }).click({ button: 'right' });
  await clickAndSweep(page, page.getByRole('menuitem', { name: /^Rename/ }));
  const field = panel.getByRole('textbox', { name: 'New name for README.md' });
  await expect(field).toBeFocused();
  await page.waitForTimeout(500);
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('README.md');
  await page.keyboard.press('Escape');
  await expect(field).toHaveCount(0);
  expect(await exists('README.md')).toBe(true);
});

test('the keyboard path: Shift+F10, arrows, Enter, then typing at once loses no keystroke', async ({
  page,
}) => {
  try {
    const panel = await openFiles(page);
    const src = panel.getByRole('treeitem', { name: 'src' });
    await src.click();
    await expect(src).toBeFocused();
    await page.keyboard.press('Shift+F10');
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    const target = menu.getByRole('menuitem', { name: /^New file/ });
    // Arrows down to New file, whichever item the menu focused first.
    for (let k = 0; k < 12; k++) {
      if (await target.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press('ArrowDown');
    }
    await expect(target).toBeFocused();
    await page.keyboard.press('Enter');
    // No wait: type straight on.
    await page.keyboard.type('kb-quick.md', { delay: 0 });
    const field = panel.getByRole('textbox', { name: 'Name of the new file' });
    await expect(field).toHaveValue('kb-quick.md');
    await page.keyboard.press('Enter');
    await expect.poll(() => exists('src/kb-quick.md')).toBe(true);
  } finally {
    await rm(onDisk('src/kb-quick.md'), { force: true });
  }
});

test('typing right after clicking New file loses no keystroke', async ({ page }) => {
  try {
    const panel = await openFiles(page);
    await panel.getByRole('treeitem', { name: 'src' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^New file/ }).click();
    await page.keyboard.type('click-quick.md', { delay: 0 });
    const field = panel.getByRole('textbox', { name: 'Name of the new file' });
    await expect(field).toHaveValue('click-quick.md');
    await page.keyboard.press('Enter');
    await expect.poll(() => exists('src/click-quick.md')).toBe(true);
  } finally {
    await rm(onDisk('src/click-quick.md'), { force: true });
  }
});

test('Escape closes the menu, gives the row the focus, and the menu opens again usable', async ({
  page,
}) => {
  const panel = await openFiles(page);
  const readme = panel.getByRole('treeitem', { name: 'README.md' });
  await readme.click({ button: 'right' });
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(readme).toBeFocused();

  // A choice, then the menu again: its items take the hover and the keys.
  await readme.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Rename/ }).click();
  const field = panel.getByRole('textbox', { name: 'New name for README.md' });
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field).toHaveCount(0);

  await readme.click({ button: 'right' });
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  expect(await menu.evaluate((el) => el.closest('[inert]') === null)).toBe(true);
  const rename = page.getByRole('menuitem', { name: /^Rename/ });
  await rename.hover();
  await expect(rename).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
});

test('a second right-click while the menu fades opens a usable menu for the new row', async ({
  page,
}) => {
  const panel = await openFiles(page);
  const readme = panel.getByRole('treeitem', { name: 'README.md' });
  const src = panel.getByRole('treeitem', { name: 'src' });
  await readme.click({ button: 'right' });
  await expect(page.getByRole('menu')).toBeVisible();
  // Right-click another row at once: the first menu is still on its way out.
  await src.click({ button: 'right' });
  const menu = page.getByRole('menu');
  await expect(menu).toHaveCount(1);
  await expect(menu).toBeVisible();
  expect(await menu.evaluate((el) => el.closest('[inert]') === null)).toBe(true);
  // It is src's menu: New folder goes into src.
  const item = menu.getByRole('menuitem', { name: /^New folder/ });
  await item.hover();
  await expect(item).toBeFocused();
  await item.click();
  const field = panel.getByRole('textbox', { name: 'Name of the new folder' });
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field).toHaveCount(0);
});

test('Copy path and Open from the menu; Delete asks first and Cancel keeps the file', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const rel = 'src/menu-doomed.txt';
  await writeFile(onDisk(rel), 'bye\n');
  try {
    const panel = await openFiles(page);
    await panel.getByRole('treeitem', { name: 'src' }).click();
    const row = panel.getByRole('treeitem', { name: 'menu-doomed.txt' });
    await expect(row).toBeVisible();

    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Copy relative path/ }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(row).toBeFocused();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(rel);

    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Open$/ }).click();
    const tabs = page.getByRole('tablist', { name: 'Chat and files' });
    await expect(tabs.getByRole('tab', { name: 'menu-doomed.txt' })).toBeVisible();

    await row.click({ button: 'right' });
    await clickAndSweep(page, page.getByRole('menuitem', { name: /^Delete/ }));
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await readFile(onDisk(rel), 'utf8')).toBe('bye\n');

    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Delete/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect.poll(() => exists(rel)).toBe(false);
  } finally {
    await rm(onDisk(rel), { force: true });
  }
});
