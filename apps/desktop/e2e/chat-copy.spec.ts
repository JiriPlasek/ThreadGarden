import { expect, test } from '@playwright/test';
import { chatRow, openApp, resetTabs } from './helpers';

test.beforeEach(resetTabs);

test("copying a reply gives its Markdown, without the code block's label and Copy button", async ({
  page,
}) => {
  await openApp(page);
  await (await chatRow(page, 'session-994')).click();
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('showcase the colours');
  await composer.press('Enter');
  const reply = page.locator('.md').filter({ hasText: 'Here is the greeting helper' });
  await expect(reply.locator('.code-block pre.shiki')).toBeVisible();

  // What the copy put on the clipboard, read from the copy event after the chat's handlers.
  await page.evaluate(() => {
    document.addEventListener('copy', (e) => {
      document.body.dataset.copied = e.clipboardData?.getData('text/plain') ?? '';
      document.body.dataset.copiedHtml = e.clipboardData?.getData('text/html') ?? '';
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

  const copied = await page.evaluate(() => document.body.dataset.copied);
  expect(copied).toContain('Here is the **greeting** helper, with a `name` fallback:');
  expect(copied).toContain("```ts\nimport { log } from './log';\n");
  expect(copied).toContain('};\n```\n\nI will update the file now.');
  expect(copied).not.toContain('Copy');
  const html = await page.evaluate(() => document.body.dataset.copiedHtml);
  expect(html).toContain('<strong>greeting</strong>');
  expect(html).not.toContain('Copy');
});
