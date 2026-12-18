import { expect, test } from '@playwright/test';
import { openApp, resetTabs } from './helpers';

test('ChatGPT in a browser opens the website separately and keeps earlier API chats on this PC', async ({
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

test('the native site follows the tab and yields to the quick switcher', async ({ page }) => {
  await resetTabs();
  await page.addInitScript(() => {
    // Keep the mock service, but record native child placement instead of loading a real site.
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      value: {
        invoke: async (command: string, args: { bounds: unknown }) => {
          if (command !== 'chatgpt_embed') throw new Error(command);
          document.documentElement.dataset.embed = JSON.stringify(args.bounds);
        },
      },
    });
  });
  await openApp(page);
  await page.getByRole('button', { name: 'ChatGPT', exact: true }).click();
  const slot = page.getByRole('region', { name: 'ChatGPT website' });
  await expect(slot).toBeVisible();
  await expect(page.getByText('Open ChatGPT window')).toHaveCount(0);
  const position = () => page.locator('html').getAttribute('data-embed');
  const aligned = async () => {
    const box = await slot.boundingBox();
    return !!box && (await position()) === JSON.stringify(box);
  };
  await expect.poll(aligned).toBe(true);
  await page.setViewportSize({ width: 720, height: 480 });
  await expect.poll(async () => (await slot.boundingBox())?.width).toBeGreaterThan(400);
  await expect.poll(aligned).toBe(true);
  const archive = page.getByText('Local history and previous API setup');
  await expect(archive.locator('..')).not.toHaveAttribute('open', '');
  await page.getByRole('button', { name: 'ChatGPT sign-in' }).click();
  await expect(page.getByText(/Sign in here to use your ChatGPT plan/)).toBeVisible();
  await expect.poll(position).toBe('null');
  await page.keyboard.press('Escape');
  await expect.poll(aligned).toBe(true);
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', { name: 'Quick switcher' });
  await expect(dialog).toBeVisible();
  await expect.poll(position).toBe('null');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect.poll(aligned).toBe(true);
  await page.keyboard.press('Control+w');
  await expect(slot).toHaveCount(0);
  await expect.poll(position).toBe('null');
});
