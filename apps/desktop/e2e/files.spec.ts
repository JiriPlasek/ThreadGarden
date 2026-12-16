import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

/**
 * Files in a chat against the mock's sample project (`mock.sampleProject`):
 * a real folder on disk that `proj-47`'s chats run in. `session-47` edited
 * `src/greet.ts` and `src/util/math.ts`; only the greet.ts edit is on disk,
 * so only it shows in "Edited in this chat". Every test puts back what it changed
 * on disk: the mock is shared by the specs.
 */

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
  // The Activity panel is the default the other specs expect.
  await serviceCall('uiState.set', { key: 'activity.open', value: true });
});

/** Opens chat 47 and its Files panel. */
const openFiles = async (page: Page) => {
  await openApp(page);
  await (await chatRow(page, 'session-47')).click();
  await page.getByRole('button', { name: 'Files panel' }).click();
  const panel = page.getByRole('region', { name: 'Files' });
  await expect(panel.getByRole('treeitem', { name: 'src' })).toBeVisible();
  return panel;
};

const editor = (page: Page) => page.locator('[data-editor] .cm-content');

test('a file opens from the Files panel, is edited and saved, and its tab is remembered', async ({
  page,
}) => {
  const file = onDisk('src/index.ts');
  const before = await readFile(file, 'utf8');
  try {
    const panel = await openFiles(page);
    // Ignored entries show only with Show hidden.
    await expect(panel.getByRole('treeitem', { name: 'debug.log' })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Show hidden files' }).click();
    await expect(panel.getByRole('treeitem', { name: 'debug.log' })).toBeVisible();
    await panel.getByRole('button', { name: 'Hide ignored files' }).click();

    await panel.getByRole('treeitem', { name: 'src' }).click();
    await panel.getByRole('treeitem', { name: 'index.ts' }).click();
    await expect(editor(page)).toContainText("console.log(greet('world'));");
    const tabs = page.getByRole('tablist', { name: 'Chat and files' });
    await expect(tabs.getByRole('tab')).toHaveText(['Chat', 'index.ts']);

    await editor(page).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type("console.log('saved');\n");
    await expect(tabs.getByRole('tab', { name: 'index.ts, unsaved' })).toBeVisible();
    await page.keyboard.press('Control+s');
    await expect(tabs.getByRole('tab', { name: 'index.ts', exact: true })).toBeVisible();
    await expect.poll(() => readFile(file, 'utf8')).toContain("console.log('saved');");

    // The tabs come back after a reload.
    await page.waitForTimeout(500);
    await page.reload();
    await expect(tabs.getByRole('tab')).toHaveText(['Chat', 'index.ts']);
    await expect(editor(page)).toContainText("console.log('saved');");
  } finally {
    await writeFile(file, before);
  }
});

test('a change on disk reloads a tab without edits, and shows the bar over edits', async ({
  page,
}) => {
  const file = onDisk('README.md');
  const before = await readFile(file, 'utf8');
  try {
    const panel = await openFiles(page);
    await panel.getByRole('treeitem', { name: 'README.md' }).click();
    await expect(editor(page)).toContainText('A tiny project');

    await writeFile(file, '# Sample greeter\n\nChanged on disk.\n');
    await expect(editor(page)).toContainText('Changed on disk.');

    await editor(page).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('Mine.\n');
    await writeFile(file, '# Sample greeter\n\nChanged again.\n');
    const bar = page.getByRole('alert', { name: 'Changed on disk' });
    await expect(bar).toBeVisible();
    await expect(editor(page)).toContainText('Mine.');
    await bar.getByRole('button', { name: 'Reload' }).click();
    await expect(editor(page)).toContainText('Changed again.');
    await expect(bar).toHaveCount(0);
  } finally {
    await writeFile(file, before);
  }
});

test('a diff tab shows what the chat changed, in one column or side by side', async ({ page }) => {
  const panel = await openFiles(page);
  await expect(panel.getByRole('button', { name: /Edited in this chat/ })).toBeVisible();
  const compare = panel.getByRole('combobox', { name: 'Compare' });
  await expect(panel.getByRole('button', { name: 'Changes to src/greet.ts, edited' })).toHaveCount(
    1,
  );
  await compare.selectOption({ label: 'Since start' });
  await expect(panel.getByRole('button', { name: /Since this chat started/ })).toBeVisible();
  await compare.selectOption({ label: 'Chat edits' });
  await panel.getByRole('button', { name: 'Changes to src/greet.ts, edited' }).first().click();
  const tabs = page.getByRole('tablist', { name: 'Chat and files' });
  await expect(tabs.getByRole('tab', { name: 'Changes to greet.ts' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator('[data-diff] .cm-editor')).toBeVisible();
  await expect(page.locator('[data-diff] .cm-changedLine').first()).toBeVisible();

  await page.getByRole('button', { name: 'Side by side' }).click();
  await expect(page.locator('[data-diff] .cm-mergeView')).toBeVisible();

  await page.getByRole('button', { name: 'Open file' }).click();
  await expect(tabs.getByRole('tab', { name: 'greet.ts', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(editor(page)).toContainText('export const greet');
});

/**
 * The modifiers a page expects: the app's Mod follows `detectPlatform` (the test device's
 * Windows user agent makes it Ctrl even on a macOS runner), CodeMirror's own keys (undo,
 * End) follow `navigator.platform`, which stays the runner's.
 */
const mods = async (page: Page): Promise<{ app: string; editorKeys: string }> => {
  const [appMac, editorMac] = await page.evaluate(() => {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    return [
      /mac|iphone|ipad/i.test(nav.userAgentData?.platform || nav.platform),
      /Mac/.test(nav.platform),
    ];
  });
  return { app: appMac ? 'Meta' : 'Control', editorKeys: editorMac ? 'Meta' : 'Control' };
};

test("Save formats with the project's formatter (one undo step); Ctrl+K S saves without; Ctrl+K alone opens the switcher", async ({
  page,
}) => {
  const file = onDisk('src/index.ts');
  const before = await readFile(file, 'utf8');
  // A stand-in Prettier in the sample project: turns double quotes into single ones.
  const pkg = onDisk('node_modules/prettier');
  await mkdir(pkg, { recursive: true });
  await writeFile(
    path.join(pkg, 'package.json'),
    JSON.stringify({ name: 'prettier', bin: 'p.js' }),
  );
  await writeFile(
    path.join(pkg, 'p.js'),
    `let s = ''; process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => process.stdout.write(s.replace(/"/g, "'")));`,
  );
  await writeFile(onDisk('.prettierrc'), '{}');
  try {
    const panel = await openFiles(page);
    await panel.getByRole('treeitem', { name: 'src' }).click();
    await panel.getByRole('treeitem', { name: 'index.ts' }).click();
    await expect(editor(page)).toContainText("console.log(greet('world'));");
    const tabs = page.getByRole('tablist', { name: 'Chat and files' });

    await editor(page).click();
    const { app, editorKeys } = await mods(page);
    await page.keyboard.press(`${editorKeys}+End`);
    await page.keyboard.type('const q = "formatted";\n');
    await page.keyboard.press(`${app}+s`);
    await expect(tabs.getByRole('tab', { name: 'index.ts', exact: true })).toBeVisible();
    await expect.poll(() => readFile(file, 'utf8')).toContain("const q = 'formatted';");
    await expect(editor(page)).toContainText("const q = 'formatted';");

    // The format is one undo step: the typed text comes back.
    await page.keyboard.press(`${editorKeys}+z`);
    await expect(editor(page)).toContainText('const q = "formatted";');
    // Ctrl+K, then S: saved as it is, and no quick switcher.
    await page.keyboard.press(`${app}+k`);
    await page.keyboard.press('s');
    await expect.poll(() => readFile(file, 'utf8')).toContain('const q = "formatted";');
    await expect(editor(page)).toContainText('const q = "formatted";');
    await expect(page.getByRole('dialog', { name: 'Quick switcher' })).toHaveCount(0);

    // Ctrl+K alone, inside the editor: the quick switcher, after a moment.
    await page.keyboard.press(`${app}+k`);
    await expect(page.getByRole('dialog', { name: 'Quick switcher' })).toBeVisible();
    await page.keyboard.press('Escape');
    // Ctrl+K and a letter straight away: the letter is in the switcher's search, typing goes on.
    await editor(page).click();
    await page.keyboard.press(`${app}+k`);
    await page.keyboard.type('gr');
    await expect(page.getByRole('combobox', { name: 'Search chats' })).toHaveValue('gr');
    await page.keyboard.press('Escape');
  } finally {
    await writeFile(file, before);
    await rm(onDisk('.prettierrc'), { force: true });
    await rm(pkg, { recursive: true, force: true });
  }
});

/**
 * A line's own text, without the inline blame ("You · not committed yet") that
 * shows at the end of the cursor's line 150 ms after it changes.
 */
const lineText = (page: Page, n: number): Promise<string> =>
  page
    .locator('[data-editor] .cm-line')
    .nth(n)
    .evaluate((line) => {
      const copy = line.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('.cm-blame-inline').forEach((w) => w.remove());
      return copy.textContent ?? '';
    });

test("Ctrl+P opens a file to type in, and the editor takes VS Code's keys", async ({ page }) => {
  await openFiles(page);
  const mod = (await mods(page)).app;
  await page.keyboard.press(`${mod}+p`);
  const quick = page.getByRole('dialog', { name: 'Open a file' });
  await expect(quick).toBeVisible();
  // Closed and at once opened again (while it fades out).
  await page.keyboard.press('Escape');
  await page.keyboard.press(`${mod}+p`);
  await expect(quick).toBeVisible();
  await quick.getByRole('combobox', { name: 'Find a file by name' }).fill('math');
  await expect(quick.getByRole('option').first()).toHaveAttribute('data-path', 'src/util/math.ts');
  await page.keyboard.press('Enter');
  await expect(quick).toHaveCount(0);
  const tabs = page.getByRole('tablist', { name: 'Chat and files' });
  await expect(tabs.getByRole('tab', { name: 'math.ts', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  // Typing goes straight into the file.
  await expect(editor(page)).toBeFocused();

  // Ctrl+/ (⌘/ on a Mac) comments the line instead of opening the shortcuts help; Alt+↓ moves it.
  await page.keyboard.press(`${mod}+/`);
  await expect(editor(page)).toContainText('// export const add');
  await expect(page.getByRole('dialog', { name: /keyboard shortcuts/i })).toHaveCount(0);
  await page.keyboard.press('Alt+ArrowDown');
  await expect
    .poll(() => lineText(page, 1))
    .toBe('// export const add = (a: number, b: number): number => a + b;');
  // Moved back and uncommented, the file has no edits to ask about.
  await page.keyboard.press('Alt+ArrowUp');
  await page.keyboard.press(`${mod}+/`);
  await expect
    .poll(() => lineText(page, 0))
    .toBe('export const add = (a: number, b: number): number => a + b;');
  await expect(tabs.getByRole('tab', { name: 'math.ts', exact: true })).toBeVisible();
});

test("the side panel's edge drags, and a double-click puts it back", async ({ page }) => {
  try {
    const panel = await openFiles(page);
    const width = async () => (await panel.boundingBox())!.width;
    const before = await width();
    const handle = page.getByRole('separator', { name: 'Resize the side panel' });
    const box = (await handle.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 120, y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(width).toBeCloseTo(before + 120, -1);
    await handle.dblclick();
    await expect.poll(width).toBeCloseTo(before, -1);
  } finally {
    await serviceCall('uiState.set', { key: 'sidePanel.width', value: null });
  }
});

test("the menu's New file field stays when the mouse moves on over the closing menu", async ({
  page,
}) => {
  const panel = await openFiles(page);
  await panel.getByRole('treeitem', { name: 'src' }).click({ button: 'right' });
  const item = page.getByRole('menuitem', { name: /^New file/ });
  const box = (await item.boundingBox())!;
  await item.click();
  // The mouse goes on down over the items below, as the menu fades: none takes the focus.
  for (let k = 0; k < 10; k++) await page.mouse.move(box.x + 10 + k * 3, box.y + 20 + k * 8);
  const field = panel.getByRole('textbox', { name: 'Name of the new file' });
  await expect(field).toBeFocused();
  await page.waitForTimeout(500);
  await expect(field).toBeFocused();
  await field.press('Escape');
  await expect(field).toHaveCount(0);
});

test('a file is made from the header, renamed with its tab following, and deleted with its tab closing', async ({
  page,
}) => {
  const exists = (rel: string): Promise<boolean> =>
    stat(onDisk(rel)).then(
      () => true,
      () => false,
    );
  try {
    const panel = await openFiles(page);
    const tabs = page.getByRole('tablist', { name: 'Chat and files' });

    // New file, with a folder on the way.
    await panel.getByRole('button', { name: 'New file', exact: true }).click();
    const field = panel.getByRole('textbox', { name: 'Name of the new file' });
    await expect(field).toBeFocused();
    await field.fill('drafts/todo.md');
    await field.press('Enter');
    await expect(tabs.getByRole('tab', { name: 'todo.md' })).toBeVisible();
    await expect.poll(() => exists('drafts/todo.md')).toBe(true);
    await expect(panel.getByRole('treeitem', { name: 'todo.md' })).toBeVisible();

    // Renamed in place: the name is selected without its extension.
    await panel.getByRole('treeitem', { name: 'todo.md' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Rename/ }).click();
    const name = panel.getByRole('textbox', { name: 'New name for todo.md' });
    await expect(name).toBeFocused();
    await page.keyboard.type('done');
    await page.keyboard.press('Enter');
    await expect(tabs.getByRole('tab', { name: 'done.md' })).toBeVisible();
    await expect(tabs.getByRole('tab', { name: 'todo.md' })).toHaveCount(0);
    await expect.poll(() => exists('drafts/done.md')).toBe(true);
    expect(await exists('drafts/todo.md')).toBe(false);

    // Deleted after the confirm: to the mock's own trash, and its tab closes.
    await panel.getByRole('treeitem', { name: 'done.md' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Delete/ }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByText(/^Move done\.md to the (Recycle Bin|Trash)\?$/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(tabs.getByRole('tab', { name: 'done.md' })).toHaveCount(0);
    await expect(panel.getByRole('treeitem', { name: 'done.md' })).toHaveCount(0);
    expect(await exists('drafts/done.md')).toBe(false);
  } finally {
    await rm(onDisk('drafts'), { recursive: true, force: true });
  }
});
