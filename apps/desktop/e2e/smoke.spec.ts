import { expect, test } from '@playwright/test';
import { chatRow, markAllSeen, openApp, resetTabs, sectionHeader } from './helpers';

test.beforeEach(async () => {
  await resetTabs();
  // The badge must start at 0 whatever earlier specs left unread.
  await markAllSeen();
});

test('open app, needs-you badge shows, open chat, answer permission', async ({ page }) => {
  await openApp(page);
  const places = page.getByRole('navigation', { name: 'Places' });
  const list = page.getByRole('region', { name: 'Chat list' });
  const needsYou = places.locator('[title="Waiting for you"]');
  await expect(needsYou).toHaveCount(0);

  // Open a chat from the history and ask for something that needs a permission.
  const chat = list.locator('[role="option"][data-session-id="session-998"]');
  await chat.click();
  const tab = page.getByRole('tab', { selected: true });
  await expect(tab).toHaveAttribute('data-tab', 'session-998');
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill('Please list the files, perm needed');
  await composer.press('Enter');

  // The badge counts it; then look at another chat meanwhile.
  await expect(needsYou).toHaveText('1');
  // v1.2 §2: the waiting chat leads the list, in "Last hour"; the rest of the mock's history
  // (dated up to now since v1.3) follows by recency.
  await expect(list.locator('[role="option"]').first()).toHaveAttribute(
    'data-session-id',
    'session-998',
  );
  await expect(list.locator('[data-section-header="hour"]').first()).toContainText('Last hour');
  // Found by scrolling: the chats earlier specs touched can fill the drawn window above it.
  await expect(await sectionHeader(page, 'day')).toContainText('Last 24 hours');
  await (await chatRow(page, 'session-997')).click();
  await expect(page.getByRole('tab', { selected: true })).toHaveAttribute(
    'data-tab',
    'session-997',
  );

  // "Needs you" lists exactly that chat; opening it shows the request.
  await places.getByRole('button', { name: /Needs you/ }).click();
  const waiting = list.locator('[role="option"][data-session-id]');
  await expect(waiting).toHaveCount(1);
  await expect(waiting).toHaveAttribute('data-session-id', 'session-998');
  await waiting.click();
  await expect(page.getByRole('tab', { selected: true })).toHaveAttribute(
    'data-tab',
    'session-998',
  );
  const request = page.getByRole('group', { name: 'Permission request: Bash' });
  await expect(request).toBeVisible();
  await expect(request).toContainText('ls -la');

  // Allow it: the fake Claude Code runs the command and answers; nothing waits any more.
  await request.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(
    page.getByText('There are three entries: README.md, package.json and src.'),
  ).toBeVisible();
  await expect(needsYou).toHaveCount(0);
});
