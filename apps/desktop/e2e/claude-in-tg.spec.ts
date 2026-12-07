import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

/**
 * Claude in Threadgarden against the mock's sample project: `session-47`'s
 * transcript has a `suggest_open` call for `src/greet.ts:4-7` and a reply with
 * paths in it (`sampleEdits`). Nothing opens until the user clicks.
 *
 * With THREADGARDEN_CIT_SHOTS=1 it also saves pictures of the card, the links
 * and the Add to chat badge, light and dark, under test-results/claude-in-tg/.
 */

const SHOTS = process.env.THREADGARDEN_CIT_SHOTS === '1';
const OUT = fileURLToPath(new URL('../test-results/claude-in-tg/', import.meta.url));

test.beforeEach(async () => {
  await resetTabs();
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await serviceCall('uiState.set', { key: 'files.open', value: false });
});

/**
 * Add to chat as the app reads the platform (`detectPlatform`): the device's Windows user
 * agent makes it Alt+K even on a macOS runner.
 */
const addToChat = async (page: Page): Promise<string> =>
  (await page.evaluate(() => {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    return /mac|iphone|ipad/i.test(nav.userAgentData?.platform || nav.platform);
  }))
    ? 'Meta+Alt+k'
    : 'Alt+k';
const editor = (page: Page) => page.locator('[data-editor] .cm-content');
const tabs = (page: Page) => page.getByRole('tablist', { name: 'Chat and files' });

const shot = async (page: Page, target: Locator, name: string): Promise<void> => {
  if (!SHOTS) return;
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await target.screenshot({ path: `${OUT}${name}-${scheme}.png`, animations: 'disabled' });
  }
  await page.emulateMedia({ colorScheme: 'light' });
};

const openChat = async (page: Page) => {
  await openApp(page);
  await (await chatRow(page, 'session-47')).click();
  const card = page.getByRole('button', { name: /Open src\/greet\.ts:4-7/ });
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeVisible();
  return card;
};

test('a suggestion card opens the file at its lines, only when clicked', async ({ page }) => {
  const card = await openChat(page);
  await expect(card).toContainText('Where the greeting is built');
  // Nothing opened by itself.
  await expect(tabs(page)).toHaveCount(0);
  await shot(page, card.locator('xpath=..'), 'card');

  await card.click();
  await expect(tabs(page).getByRole('tab', { name: 'greet.ts' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(editor(page)).toContainText('export const greet');
  // Lines 4–7 are selected, and the editor has the focus.
  await expect(page.locator('[data-editor] .cm-editor.cm-focused')).toBeVisible();
  await expect(page.locator('[data-editor] .cm-selectionBackground').first()).toBeVisible();
  await expect(page.locator('[data-file-tab]').getByText('Ln 7,', { exact: false })).toBeVisible();
});

test("paths in Claude's text open the file; a missing one says so", async ({ page }) => {
  await openChat(page);
  const reply = page.locator('.md', { hasText: 'The greeting is built in' });
  await expect(reply.getByRole('link', { name: 'src/greet.ts:4-7' })).toBeVisible();
  await shot(page, reply, 'links');

  await reply.getByRole('link', { name: 'src/index.ts' }).click();
  await expect(tabs(page).getByRole('tab', { name: 'index.ts' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(editor(page)).toContainText("console.log(greet('world'));");

  await tabs(page).getByRole('tab', { name: 'Chat' }).click();
  await reply.getByRole('link', { name: 'src/missing.ts' }).click();
  await expect(page.getByText("Can't find src/missing.ts in this chat's folder.")).toBeVisible();
  await expect(tabs(page).getByRole('tab')).toHaveText(['Chat', 'index.ts']);
});

test('Alt+K (⌥⌘K on macOS) adds the selected lines to the chat as a badge', async ({ page }) => {
  const card = await openChat(page);
  await card.click();
  await expect(page.locator('[data-editor] .cm-editor.cm-focused')).toBeVisible();
  const before = await editor(page).innerText();
  // The card left lines 4–7 selected.
  await page.keyboard.press(await addToChat(page));
  const composer = page.getByRole('textbox', { name: 'Message' });
  const chip = composer.locator('[data-kind="snippet"]');
  await expect(chip).toHaveText('[src/greet.ts:4-7]');
  await expect(composer).toBeFocused();
  await shot(
    page,
    composer.locator('xpath=ancestor::div[contains(@class, "rounded-lg")][1]'),
    'badge',
  );
  // Leave the draft empty for the specs after this one.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await expect(chip).toHaveCount(0);
  // In the composer the key types nothing either.
  await page.keyboard.press(await addToChat(page));
  await expect(composer).toHaveText('');
  // Nor into the file.
  await tabs(page).getByRole('tab', { name: 'greet.ts' }).click();
  await expect.poll(() => editor(page).innerText()).toBe(before);
});
