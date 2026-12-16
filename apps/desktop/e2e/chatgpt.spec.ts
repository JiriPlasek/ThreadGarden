import { expect, test } from '@playwright/test';
import { openApp, resetTabs } from './helpers';

test('ChatGPT opens the website separately and keeps earlier API chats on this PC', async ({
  page,
  context,
}) => {
  await resetTabs();
  await openApp(page);
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('threadgarden-chatgpt', 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('chats', { keyPath: 'id' });
          request.result.createObjectStore('turns');
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction(['chats', 'turns'], 'readwrite');
          tx.objectStore('chats').put({ id: 'a', title: 'Archived chat', updated: 1 });
          tx.objectStore('turns').put(
            { id: 't', prompt: 'Old prompt', text: 'Old response', images: [] },
            ['a', 0],
          );
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => reject(tx.error);
        };
      }),
  );
  await context.route('https://chatgpt.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>ChatGPT</title>' }),
  );
  await page.getByRole('button', { name: 'ChatGPT', exact: true }).click();
  await page.getByLabel('Local conversation').selectOption('a');
  await expect(page.getByText('Old response')).toBeVisible();
  const opened = context.waitForEvent('page');
  await page.getByRole('button', { name: 'Open in browser' }).click();
  const site = await opened;
  await expect(site).toHaveURL('https://chatgpt.com/');
  expect(await site.evaluate(() => window.opener === null)).toBe(true);
  await site.close();
  await expect(page.getByText('Old response')).toBeVisible();
});
