import { expect, test } from '@playwright/test';
import { openApp, resetTabs, serviceCall } from './helpers';

test.beforeEach(resetTabs);

test('Start without a message opens the chat with nothing sent and keeps what was typed', async ({
  page,
}) => {
  let id: string | undefined;
  try {
    await openApp(page);
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New chat', exact: true });
    // The mock's sample project, a real folder: a chat with no message starts only in one that exists.
    await dialog
      .getByRole('combobox', { name: 'Folder', exact: true })
      .selectOption({ label: 'proj-47' });
    await dialog.getByRole('textbox', { name: 'First message' }).fill('Not yet');
    await dialog.getByRole('button', { name: 'Start without a message', exact: true }).click();
    await expect(dialog).toBeHidden();
    id = (await page.getByRole('tab', { selected: true }).getAttribute('data-tab')) ?? undefined;
    expect(id).toBeTruthy();

    // Nothing was sent: what was typed waits in the chat's own composer.
    const composer = page.getByRole('textbox', { name: 'Message' });
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText('Not yet');
    const items = async () =>
      (await serviceCall<{ items: unknown[] }>('chat.open', { sessionId: id, tail: 20 })).items;
    expect(await items()).toEqual([]);

    // The first message written in the chat starts the conversation.
    await composer.fill('First words in the empty chat');
    await composer.press('Enter');
    await expect(composer).toHaveText('');
    // Sent, and the chat is named after it (tab, list and header show the name too).
    await expect(
      page.getByText('First words in the empty chat', { exact: true }).last(),
    ).toBeVisible();
    await expect(page.getByRole('tab', { selected: true })).toContainText(
      'First words in the empty chat',
    );
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    await expect.poll(async () => (await items()).length).toBeGreaterThan(1);
  } finally {
    if (id) {
      await serviceCall('chat.end', { sessionId: id });
      await serviceCall('chat.setBucket', { sessionIds: [id], bucket: 'archived' });
    }
    await resetTabs();
  }
});
