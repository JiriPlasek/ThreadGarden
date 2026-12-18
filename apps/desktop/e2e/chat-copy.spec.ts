import { expect, test, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

test.beforeEach(resetTabs);
test.afterEach(async () => {
  await serviceCall('uiState.set', { key: 'chat.copyMarkdown', value: true });
});

/** Sends a prompt whose reply has a code block; returns the reply. */
const showcase = async (page: Page) => {
  await openApp(page);
  await (await chatRow(page, 'session-994')).click();
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('showcase the colours');
  await composer.press('Enter');
  // The newest reply: an earlier test may have asked the same chat already.
  const reply = page.locator('.md').filter({ hasText: 'Here is the greeting helper' }).last();
  await expect(page.locator('.md.streaming')).toHaveCount(0);
  await expect(reply.locator('.code-block pre.shiki')).toBeVisible();
  return reply;
};

/** Selects the whole reply and copies it; returns what the chat's handlers put on the clipboard. */
const copyReply = async (page: Page, reply: ReturnType<Page['locator']>) => {
  // Read from the copy event after the chat's handlers.
  await page.evaluate(() => {
    document.addEventListener('copy', (e) => {
      document.body.dataset.copied = e.clipboardData?.getData('text/plain') ?? '';
      document.body.dataset.copiedHtml = e.clipboardData?.getData('text/html') ?? '';
      document.body.dataset.copyHandled = String(e.defaultPrevented);
    });
    (document.activeElement as HTMLElement | null)?.blur();
  });
  await reply.evaluate((md) => {
    const range = document.createRange();
    range.selectNodeContents(md);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
  });
  await page.keyboard.press('ControlOrMeta+C');
  return page.evaluate(() => ({
    text: document.body.dataset.copied ?? '',
    html: document.body.dataset.copiedHtml ?? '',
    handled: document.body.dataset.copyHandled === 'true',
  }));
};

test("copying a reply gives its Markdown, without the code block's label and Copy button", async ({
  page,
}) => {
  const reply = await showcase(page);
  const copied = await copyReply(page, reply);
  expect(copied.text).toContain('Here is the **greeting** helper, with a `name` fallback:');
  expect(copied.text).toContain("```ts\nimport { log } from './log';\n");
  expect(copied.text).toContain('};\n```\n\nI will update the file now.');
  expect(copied.text).not.toContain('Copy');
  expect(copied.html).toContain('<strong>greeting</strong>');
  expect(copied.html).not.toContain('Copy');
});

test('with "Copy replies as Markdown" off, the browser copies the reply itself', async ({
  page,
}) => {
  const reply = await showcase(page);
  await page
    .getByRole('navigation', { name: 'Places' })
    .getByRole('button', { name: 'Settings' })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  const box = dialog.getByRole('checkbox', { name: 'Copy replies as Markdown' });
  await expect(box).toBeChecked();
  await box.uncheck();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();

  const copied = await copyReply(page, reply);
  expect(copied).toEqual({ text: '', html: '', handled: false });
});
