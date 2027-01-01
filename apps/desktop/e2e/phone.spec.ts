import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { FAKE_PLUG, FAKE_SWITCH_PASSWORD, FAKE_SWITCH_PORT } from './env';
import { chatRow, markAllSeen, phoneCall, remoteCall } from './helpers';
import { createThreadDemo } from './thread-fixture';
import { RELAY_CLOSE, type ChatHeaderInfo, type Result } from '@threadgarden/protocol';

/**
 * The phone layout (phone plan, Task 12) at a phone's viewport with touch,
 * against the phone mock: no chats of its own, the remote mock "Ubuntu"
 * (20 chats in tg-cli) paired. Back is the browser's (the Android back
 * gesture goes back in the webview the same way).
 */

const MACHINE = 'Ubuntu';

test.beforeEach(async () => {
  // The phone's tabs (Recent chats) are kept by its core, here the phone mock.
  await phoneCall('uiState.set', { key: 'tabs', value: { open: [], active: null } });
  await markAllSeen(remoteCall);
});

const places = (page: Page): Locator => page.getByRole('navigation', { name: 'Places' });
const chatList = (page: Page): Locator => page.getByRole('region', { name: 'Chat list' });
const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message' });
const row = (page: Page, sessionId: string): Locator =>
  chatList(page).locator(`[role="option"][data-session-id="${sessionId}"]`);
const showThreads = (page: Page, sessionId: string): Locator =>
  row(page, sessionId)
    .locator('..')
    .getByRole('button', { name: /^Show threads in / });

/** Opens the app on the places, once the phone mock has paired with Ubuntu. */
const openPhone = async (page: Page): Promise<void> => {
  await page.goto('/');
  await expect(places(page).getByRole('group', { name: MACHINE })).toBeVisible({
    timeout: 60_000,
  });
};

/** From the places: the tg-cli project's chats. */
const openProject = async (page: Page): Promise<void> => {
  await places(page)
    .getByRole('group', { name: MACHINE })
    .getByRole('button', { name: /tg-cli/ })
    .tap();
  await expect(chatList(page)).toBeVisible();
};

/** From the places: chat `sessionId` of tg-cli. */
const openChat = async (page: Page, sessionId: string): Promise<void> => {
  await openProject(page);
  // The list draws only the rows in view: scroll to it, as chats other specs made sit above.
  await (await chatRow(page, sessionId)).tap();
  await expect(composer(page)).toBeVisible();
};

const titleOf = async (sessionId: string): Promise<string> => {
  const { items } = await remoteCall<{ items: { title: string }[] }>('sessions.summaries', {
    sessionIds: [sessionId],
  });
  return items[0]!.title;
};

const send = async (page: Page, text: string): Promise<void> => {
  await composer(page).fill(text);
  // The keyboard's Enter adds a line here: the button sends (or queues, while a turn runs).
  await page.getByRole('button', { name: /^(Send|Queue message)$/ }).tap();
};

test('a chat opens from a machine, and back returns to its list', async ({ page }) => {
  await openPhone(page);
  // One column at a time: the places only.
  await expect(chatList(page)).toHaveCount(0);
  await openChat(page, 'session-3');
  await expect(chatList(page)).toHaveCount(0);
  await expect(places(page)).toHaveCount(0);

  // The back gesture goes up one level at a time.
  await page.goBack();
  await expect(chatList(page)).toBeVisible();
  await expect(row(page, 'session-3')).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  await page.goBack();
  await expect(places(page)).toBeVisible();

  // So does the on-screen Back.
  await openChat(page, 'session-3');
  await page.getByRole('button', { name: 'Back to chats' }).tap();
  await expect(chatList(page)).toBeVisible();
  await page.getByRole('button', { name: 'Back to places' }).tap();
  await expect(places(page)).toBeVisible();
});

test('a reply goes to that machine', async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-4');
  const sent = Date.now() - 1_000;
  await send(page, 'Hello from the phone test');
  await expect(page.getByText('Hello from the phone test')).toBeVisible();
  await expect(page.getByText('This is the Threadgarden mock service answering.')).toBeVisible();
  // Ubuntu ran the turn: its own list has the chat active since it was sent.
  await expect
    .poll(async () => {
      const { items } = await remoteCall<{ items: { lastActivity: number }[] }>(
        'sessions.summaries',
        { sessionIds: ['session-4'] },
      );
      return items[0]?.lastActivity ?? 0;
    })
    .toBeGreaterThanOrEqual(sent);
});

test('a question from Claude can be answered by touch', async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-5');
  await send(page, 'Please ask me which way');
  const form = page.getByRole('form', { name: 'Question from Claude' });
  await expect(form).toBeVisible();
  await form.getByText('Rewrite', { exact: true }).tap();
  await form.getByRole('button', { name: 'Answer' }).tap();
  await expect(page.getByText(/Thanks\. Your answer:.*Rewrite/)).toBeVisible();
});

test('a permission already waiting on the laptop can be answered on a short screen', async ({
  page,
}) => {
  const sessionId = 'session-18';
  await remoteCall('chat.send', { sessionId, text: 'List the files, perm needed' });
  await expect
    .poll(async () => {
      const { items } = await remoteCall<{ items: { status: string }[] }>('sessions.summaries', {
        sessionIds: [sessionId],
      });
      return items[0]?.status;
    })
    .toBe('needsYou');
  await openPhone(page);
  await places(page)
    .getByRole('button', { name: /Needs you/ })
    .tap();
  await page.setViewportSize({ width: 640, height: 320 });
  await row(page, sessionId).tap();
  const dock = page.locator('[data-docked-request]');
  await expect(dock).toBeInViewport();
  const allow = dock.getByRole('button', { name: 'Allow', exact: true });
  // Only scroll the footer. Playwright's automatic scrolling can also move
  // overflow-hidden ancestors that a finger swipe on the phone cannot.
  await allow.evaluate((el) => {
    const footer = el.closest('[data-docked-request]')!.parentElement!;
    const button = el.getBoundingClientRect();
    const box = footer.getBoundingClientRect();
    footer.scrollTop += button.top - box.top - (box.height - button.height) / 2;
  });
  await expect(allow).toBeInViewport({ ratio: 1 });
  await allow.tap();
  await expect(
    page.getByText('There are three entries: README.md, package.json and src.'),
  ).toBeVisible();
});

test('Needs you and Running list across machines', async ({ page }) => {
  // Use fresh chats so a retry never resumes an earlier permission prompt
  // or gets the warning about a recently changed transcript.
  const request = crypto.randomUUID();
  const server = crypto.randomUUID();
  const sessionIds = [request, server];
  try {
    for (const sessionId of sessionIds)
      await remoteCall('chat.create', { sessionId, cwd: '/home/owner/tg-cli', text: 'Hello' });
    await markAllSeen(remoteCall);
    await openPhone(page);
    // A permission request on Ubuntu waits for the owner.
    await openChat(page, request);
    await send(page, 'List the files, perm needed');
    await expect(page.getByRole('group', { name: 'Permission request: Bash' })).toBeVisible();
    // A background server on Ubuntu keeps running.
    await page.getByRole('button', { name: 'Back to chats' }).tap();
    await row(page, server).tap();
    await send(page, 'Start the dev server');
    await expect(page.getByText('npm run dev').first()).toBeVisible();
    // The tool appears mid-turn. Leaving now can make the final reply unread,
    // which legitimately puts the server in both Running and Needs you.
    await expect
      .poll(async () => {
        const { items } = await remoteCall<Result<'sessions.summaries'>>('sessions.summaries', {
          sessionIds: [server],
        });
        return items[0];
      })
      .toMatchObject({ status: 'idle', runningTasks: 1, unread: false });

    await page.goBack();
    await page.goBack();
    // Counted on the places (earlier specs may leave other requests waiting on Ubuntu).
    await expect(places(page).locator('[title="Waiting for you"]')).toHaveText(/^[1-9]\d*$/);
    await places(page)
      .getByRole('button', { name: /Needs you/ })
      .tap();
    await expect(row(page, request)).toBeVisible();
    await expect(row(page, server)).toHaveCount(0);
    await page.goBack();
    await places(page)
      .getByRole('button', { name: /Running/ })
      .tap();
    await expect(row(page, server)).toBeVisible();

    // Answer the request from the list, by touch.
    await page.goBack();
    await places(page)
      .getByRole('button', { name: /Needs you/ })
      .tap();
    await row(page, request).tap();
    await page
      .getByRole('group', { name: 'Permission request: Bash' })
      .getByRole('button', { name: 'Allow', exact: true })
      .tap();
    await expect(
      page.getByText('There are three entries: README.md, package.json and src.'),
    ).toBeVisible();
  } finally {
    await Promise.all(sessionIds.map((sessionId) => remoteCall('chat.end', { sessionId })));
    await remoteCall('chat.setBucket', { sessionIds, bucket: 'archived' });
  }
});

test('search finds a chat on a machine', async ({ page }) => {
  await openPhone(page);
  const title = await titleOf('session-8');
  await places(page)
    .getByRole('button', { name: /^Active/ })
    .tap();
  await chatList(page).getByRole('searchbox', { name: 'Search chats' }).fill(title);
  await expect(row(page, 'session-8')).toBeVisible();
  await row(page, 'session-8').tap();
  await expect(composer(page)).toBeVisible();
});

test('a new chat starts on the chosen machine', async ({ page }) => {
  await openPhone(page);
  await openProject(page);
  await page.getByRole('button', { name: 'New chat' }).tap();
  const dialog = page.getByRole('dialog', { name: 'New chat' });
  await expect(dialog.getByRole('combobox', { name: 'Machine' })).toHaveValue(/.+/);
  await expect(dialog.getByRole('combobox', { name: 'Machine' })).toContainText(MACHINE);
  await expect(dialog.getByRole('combobox', { name: 'Machine' })).not.toContainText('This PC');
  const before = await remoteCall<{ items: { sessionId: string }[] }>('sessions.list', {
    place: { kind: 'active' },
    limit: 200,
  });
  await dialog.getByRole('textbox', { name: 'Message' }).fill('Set up the phone test');
  await dialog.getByRole('button', { name: 'Send', exact: true }).tap();
  // The new chat is shown, on Ubuntu.
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Set up the phone test').first()).toBeVisible();
  await expect
    .poll(async () => {
      const after = await remoteCall<{ items: { sessionId: string }[] }>('sessions.list', {
        place: { kind: 'active' },
        limit: 200,
      });
      return after.items.length - before.items.length;
    })
    .toBe(1);
  // Back returns to the list it was started from.
  await page.goBack();
  await expect(chatList(page)).toBeVisible();
});

test('recent chats switch', async ({ page }) => {
  await openPhone(page);
  const nine = await titleOf('session-9');
  await openChat(page, 'session-9');
  await page.getByRole('button', { name: 'Back to chats' }).tap();
  await row(page, 'session-10').tap();
  await expect(composer(page)).toBeVisible();

  await page.getByRole('button', { name: 'Recent chats (2)' }).tap();
  const recent = page.getByRole('dialog', { name: 'Recent chats' });
  await recent.getByRole('button', { name: nine, exact: true }).tap();
  await expect(recent).toHaveCount(0);
  await expect(page.getByRole('heading', { name: nine })).toBeVisible();
  // Still one chat deep: Back returns to the list.
  await page.goBack();
  await expect(chatList(page)).toBeVisible();
});

test('a long title keeps Recent chats on screen, and Close works', async ({ page }) => {
  // A made-up title far wider than the phone.
  const long =
    'A very long made-up chat title about the phone layout that never ends anywhere soon';
  await remoteCall('meta.update', { sessionId: 'session-14', customTitle: long });
  try {
    await openPhone(page);
    await openChat(page, 'session-14');
    await page.getByRole('button', { name: 'Back to chats' }).tap();
    await row(page, 'session-15').tap();
    await expect(composer(page)).toBeVisible();
    await page.getByRole('button', { name: 'Recent chats (2)' }).tap();
    const recent = page.getByRole('dialog', { name: 'Recent chats' });
    const close = recent.getByRole('button', { name: `Close ${long}` });
    await expect(close).toBeInViewport({ ratio: 1 });
    await close.tap();
    await expect(recent.getByRole('button', { name: long, exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Recent chats (1)' })).toBeVisible();
  } finally {
    await remoteCall('meta.update', { sessionId: 'session-14', customTitle: null });
  }
});

test('Back closes New chat and stays at the list; the same for Recent chats', async ({ page }) => {
  await openPhone(page);
  await openProject(page);
  await page.getByRole('button', { name: 'New chat' }).tap();
  const newChat = page.getByRole('dialog', { name: 'New chat' });
  await expect(newChat).toBeVisible();
  await page.goBack();
  await expect(newChat).toHaveCount(0);
  await expect(chatList(page)).toBeVisible();
  // Closed by its own X, its entry goes: Back then leaves the list.
  await page.getByRole('button', { name: 'New chat' }).tap();
  await expect(newChat).toBeVisible();
  await newChat.getByRole('button', { name: 'Close' }).tap();
  await expect(newChat).toHaveCount(0);
  await page.goBack();
  await expect(places(page)).toBeVisible();

  await openChat(page, 'session-3');
  await page.getByRole('button', { name: 'Back to chats' }).tap();
  await row(page, 'session-4').tap();
  await page.getByRole('button', { name: 'Recent chats (2)' }).tap();
  const recent = page.getByRole('dialog', { name: 'Recent chats' });
  await expect(recent).toBeVisible();
  await page.goBack();
  await expect(recent).toHaveCount(0);
  await expect(composer(page)).toBeVisible();
  await page.goBack();
  await expect(chatList(page)).toBeVisible();
});

test("the chat header fits the phone's width, before and after a turn", async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-12');
  const title = await titleOf('session-12');
  // The title is in the phone's bar; the header is one row of controls.
  await expect(page.getByRole('banner').first()).toContainText(title);
  const overflow = () =>
    page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      const header = document.querySelector('main header');
      if (!header) return ['no header'];
      return [...header.querySelectorAll<HTMLElement>('*')]
        .filter((el) => el.getBoundingClientRect().right > width + 0.5)
        .map((el) => `${el.tagName.toLowerCase()} ${el.getAttribute('aria-label') ?? ''}`);
    });
  expect(await overflow()).toEqual([]);
  // Each picker says what it is ("Model: …", "Mode: …").
  await expect(
    page.getByRole('combobox', { name: 'Permission mode' }).locator('option:checked'),
  ).toHaveText(/^Mode: /);
  // The pickers read as words, not a letter.
  for (const name of ['Model', 'Permission mode']) {
    const box = await page.getByRole('combobox', { name }).boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(80);
  }
  await send(page, 'Hello from the header test');
  await expect(page.getByText('This is the Threadgarden mock service answering.')).toBeVisible();
  // After a turn: usage, cost and the plan don't push it wider.
  await expect(page.getByRole('combobox', { name: 'Permission mode' })).toBeEnabled();
  expect(await overflow()).toEqual([]);
  // Activity, Copy resume command and End session are in the menu.
  await page.getByRole('button', { name: 'Chat state' }).tap();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: /activity/i })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Copy resume command' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'End session' })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('bypass permissions asks first on the phone, as on the desktop', async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-13');
  await send(page, 'Hello from the bypass test');
  await expect(page.getByText('This is the Threadgarden mock service answering.')).toBeVisible();
  const mode = page.getByRole('combobox', { name: 'Permission mode' });
  await expect(mode).toBeEnabled();
  await mode.selectOption('plan');
  await expect(mode).toHaveValue('plan');
  await mode.selectOption('bypassPermissions');
  const confirmation = page.getByRole('alertdialog', { name: 'Enable bypass permissions?' });
  await expect(confirmation).toBeVisible();
  await expect(mode).toHaveValue('plan');
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).tap();
  await expect(mode).toHaveValue('plan');
  await mode.selectOption('bypassPermissions');
  await confirmation.getByRole('button', { name: 'Enable bypass permissions', exact: true }).tap();
  await expect(confirmation).toBeHidden();
  // The machine's answer: the picker shows what the chat runs with.
  await expect(mode).toHaveValue('bypassPermissions');
  await expect(mode.locator('option:checked')).toHaveText('Mode: Bypass permissions');
  await mode.selectOption('default');
  await expect(mode).toHaveValue('default');
});

test('Settings shows nothing that needs a keyboard, and no tooltip stays after a tap', async ({
  page,
}) => {
  await openPhone(page);
  await page.getByRole('button', { name: 'Settings' }).tap();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings).toBeVisible();
  await expect(settings.getByText(/Enter sends/)).toHaveCount(0);
  await expect(settings.getByRole('button', { name: /Keyboard shortcuts/ })).toHaveCount(0);
  await expect(settings.getByText(/Ctrl\+|⌘/)).toHaveCount(0);
  // A list of pages: a row opens its page, with Back to the list.
  const list = settings.getByRole('list', { name: 'Settings categories' });
  await expect(list.getByRole('button')).toHaveText([
    'General',
    'Voice',
    'Notifications',
    'Appearance',
    'Machines',
    'This phone',
  ]);
  // The list fits its rows; a long page grows up to the screen.
  const listHeight = (await settings.boundingBox())!.height;
  const screen = page.viewportSize()!.height;
  expect(listHeight).toBeLessThan(screen * 0.75);
  await list.getByRole('button', { name: 'Appearance' }).tap();
  await expect(settings.getByLabel('Interface size')).toBeVisible();
  await expect(list).toHaveCount(0);
  await expect
    .poll(async () => (await settings.boundingBox())!.height)
    .toBeGreaterThan(screen * 0.85);
  expect((await settings.boundingBox())!.height).toBeLessThanOrEqual(screen);
  await settings.getByRole('button', { name: 'Back to settings' }).tap();
  await expect(list).toBeVisible();
  await expect(list.getByRole('button', { name: 'Appearance' })).toBeFocused();
  // Android's Back: from a page to the list, then from the list out of Settings.
  await list.getByRole('button', { name: 'Machines' }).tap();
  await expect(settings.getByRole('heading', { name: 'Machines' })).toBeAttached();
  await page.goBack();
  await expect(list).toBeVisible();
  await expect(settings).toBeVisible();
  await page.goBack();
  await expect(settings).toHaveCount(0);
  await expect(places(page)).toBeVisible();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
});

test('the Usage row shows the plan usage, and opens the Usage dialog on screen', async ({
  page,
}) => {
  await openPhone(page);
  // Below Running, in the desktop's Analytics place: Ubuntu's account and its 5-hour figure.
  const usage = places(page).getByRole('button', { name: /^Usage: Claude 5-hour limit / });
  await expect(usage).toBeVisible();
  await expect(usage).toContainText(/5h (\d+%|Limit reached)/);
  await usage.tap();
  const dialog = page.getByRole('dialog', { name: 'Usage' });
  await expect(dialog.getByRole('meter', { name: '5-hour limit used' })).toBeVisible();
  // The whole dialog sits inside the phone's screen, and scrolls rather than grow past it.
  const box = (await dialog.boundingBox())!;
  const view = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width);
  expect(box.y + box.height).toBeLessThanOrEqual(view.height);
  expect(await dialog.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(0);
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeInViewport();
  // A look, not a place: Back closes it onto the menu, and so does Close.
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(usage).toBeVisible();
  await expect(chatList(page)).toHaveCount(0);
  await usage.tap();
  await dialog.getByRole('button', { name: 'Close' }).tap();
  await expect(dialog).toHaveCount(0);
  await expect(usage).toBeVisible();
  await expect(chatList(page)).toHaveCount(0);
});

test('Settings keeps its title and buttons on screen, and Back undoes a look being tried', async ({
  page,
}) => {
  await openPhone(page);
  await page.getByRole('button', { name: 'Settings' }).tap();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings).toBeVisible();
  await settings.getByRole('button', { name: 'Appearance' }).tap();
  const body = settings.locator('#settings-panel-appearance');
  await body.evaluate((el) => (el.scrollTop = (el.scrollHeight - el.clientHeight) / 2));
  await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(settings.getByRole('button', { name: 'Back to settings' })).toBeInViewport();
  await expect(settings.getByRole('button', { name: 'Close' })).toBeInViewport();
  await expect(settings.getByRole('button', { name: 'Save', exact: true })).toBeInViewport();

  const root = page.locator('html');
  const before = await root.getAttribute('data-light-style');
  const look = before === 'sakura' ? 'Matcha' : 'Sakura';
  const gallery = settings.getByRole('radiogroup', { name: 'Light looks' });
  await gallery.locator('label').filter({ hasText: look }).tap();
  await expect(root).toHaveAttribute('data-light-style', look.toLowerCase());
  // Back to the list still shows the look; Back again leaves Settings without it.
  await page.goBack();
  await expect(settings.getByRole('list', { name: 'Settings categories' })).toBeVisible();
  await expect(root).toHaveAttribute('data-light-style', look.toLowerCase());
  await page.goBack();
  await expect(settings).toHaveCount(0);
  await expect(root).toHaveAttribute('data-light-style', before!);
});

test('pictures of Settings on the phone', async ({ page }) => {
  const shots = process.env.THREADGARDEN_E2E_SHOTS;
  test.skip(!shots, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  await page.setViewportSize({ width: 360, height: 780 });
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await openPhone(page);
    await page.getByRole('button', { name: 'Settings' }).tap();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await expect(settings.getByRole('list', { name: 'Settings categories' })).toBeVisible();
    await page.screenshot({
      path: `${shots}/phone-settings-list-${scheme}.png`,
      animations: 'disabled',
    });
    for (const name of ['Appearance', 'Machines', 'This phone']) {
      await settings.getByRole('button', { name }).tap();
      await expect(settings.getByRole('button', { name: 'Back to settings' })).toBeVisible();
      const file = name.toLowerCase().replace(' ', '-');
      await page.screenshot({
        path: `${shots}/phone-settings-${file}-${scheme}.png`,
        animations: 'disabled',
      });
      await settings.getByRole('button', { name: 'Back to settings' }).tap();
    }
    await settings.getByRole('button', { name: 'Cancel' }).tap();
    await expect(settings).toHaveCount(0);
  }
});

test("the keyboard doesn't cover the composer", async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-11');
  // The page resizes for the keyboard (Chrome on Android), and follows the visual viewport.
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
    'content',
    /interactive-widget=resizes-content/,
  );
  await composer(page).tap();
  // A keyboard taking half the screen: Playwright can't show one, the viewport shrinks instead.
  await page.setViewportSize({ width: 412, height: 450 });
  await expect(composer(page)).toBeInViewport();
  const box = await composer(page).boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(450);
  await expect(composer(page)).toBeFocused();
});

test("the shell keeps clear of Android's system bars", async ({ page }) => {
  await openPhone(page);
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
    'content',
    /viewport-fit=cover/,
  );
  const shell = page.locator('[data-phone-shell]');
  // Nothing to keep clear of in a browser.
  await expect(shell).toHaveCSS('padding-top', '0px');
  // A webview under the bars says how tall they are (here as the variables a native side sets).
  await page.evaluate(() => {
    const root = document.documentElement.style;
    root.setProperty('--sat', '32px');
    root.setProperty('--sab', '24px');
  });
  await expect(shell).toHaveCSS('padding-top', '32px');
  await expect(shell).toHaveCSS('padding-bottom', '24px');
  // The places start below the status bar, and the composer sits above the gesture bar.
  const top = await places(page).boundingBox();
  expect(top!.y).toBeGreaterThanOrEqual(32);
  await openChat(page, 'session-13');
  const box = await composer(page).boundingBox();
  const height = page.viewportSize()!.height;
  expect(box!.y + box!.height).toBeLessThanOrEqual(height - 24);
});

/**
 * Every visible control under the phone's rule that is smaller than 44 px either way. A
 * chat's one-line rows are exempt (`data-chat-line`, layout.css).
 */
const smallTargets = (page: Page) =>
  page.evaluate(() => {
    const selector = [
      'button',
      'select',
      '[role="button"]',
      '[role="tab"]',
      '[role="option"]',
      'textarea',
      'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="file"])',
    ].join(',');
    return [...document.querySelectorAll<HTMLElement>(selector)]
      .filter((el) => !el.matches('[data-chat-line] > button'))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden';
      })
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width < 43.5 || r.height < 43.5;
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        const name = el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? '';
        return `${el.tagName.toLowerCase()} "${name}" ${Math.round(r.width)}×${Math.round(r.height)}`;
      });
  });

test('targets are at least 44 px', async ({ page }) => {
  await openPhone(page);
  expect(await smallTargets(page)).toEqual([]);
  await openProject(page);
  expect(await smallTargets(page)).toEqual([]);
  await row(page, 'session-12').tap();
  await expect(composer(page)).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
});

test("a chat's one-line rows are close together, and open by touch", async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-1');
  const messages = page.getByRole('region', { name: 'Messages', exact: true });
  await expect(messages.getByRole('button', { name: /^Copy/ }).last()).toBeVisible();
  await page.screenshot({ path: 'test-results/chat-rows-phone.png' });

  // A tool call's row is as tall as on the desktop, and all of it is the button.
  const line = messages
    .locator('[data-row]')
    .filter({ has: page.getByRole('button', { name: /\bEdit\b/ }) })
    .last();
  const call = line.getByRole('button').first();
  const height = (await line.boundingBox())!.height;
  expect(height).toBeLessThanOrEqual(32);
  expect((await call.boundingBox())!.height).toBeGreaterThanOrEqual(height - 1);
  // The rest of the chat keeps its full-size targets.
  expect(await smallTargets(page)).toEqual([]);

  await expect(call).toHaveAttribute('aria-expanded', 'false');
  await call.tap();
  await expect(call).toHaveAttribute('aria-expanded', 'true');
});

test('an image can be attached through the picker', async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-13');
  // The system's picker (a file input for images); dropping files is the desktop's.
  const input = page.locator('input[type="file"]');
  await expect(input).toHaveAttribute('accept', 'image/*');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach images' }).tap();
  // A 1×1 PNG, made up for the test.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  await (await chooser).setFiles({ name: 'photo.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByRole('img', { name: 'Attached image 1' })).toBeVisible();
});

test("Turn on works from the machine's menu", async ({ page }) => {
  // The phone's core turns machines on since Task 8; the phone mock refuses
  // what the core refuses (its contract table), so before that this skips.
  const refused = await phoneCall('power.turnOn', { machineId: 'none' }).then(
    () => false,
    (e: unknown) => String(e).includes('METHOD_NOT_FOUND'),
  );
  test.skip(refused, "The phone's core can't turn machines on yet (Task 8 not merged)");
  const ubuntu = await remoteCall<{ id: string }>('machine.get', {});
  try {
    await openPhone(page);
    // Its plug details, entered on the phone.
    const group = places(page).getByRole('group', { name: MACHINE });
    await group.getByRole('button', { name: `Power for ${MACHINE}` }).tap();
    await page.getByRole('menuitem', { name: 'Plug details…' }).tap();
    const plug = page.getByRole('dialog', { name: `Plug for ${MACHINE}` });
    await plug.getByLabel('Bridge address').fill(`127.0.0.1:${FAKE_SWITCH_PORT}`);
    await plug.getByLabel('Plug name').fill(FAKE_PLUG);
    await plug.getByLabel('Password').fill(FAKE_SWITCH_PASSWORD);
    await plug.getByRole('button', { name: 'Save' }).tap();
    await expect(plug).toHaveCount(0);

    // Ubuntu goes off; Turn on brings it back through its plug.
    await remoteCall('mock.goAway', {});
    await expect(group.getByText('Off')).toBeVisible({ timeout: 30_000 });
    await group.getByRole('button', { name: `Power for ${MACHINE}` }).tap();
    await page.getByRole('menuitem', { name: 'Turn on' }).tap();
    await expect(group.getByText('On', { exact: true })).toBeVisible({ timeout: 30_000 });
  } finally {
    await remoteCall('mock.comeBack', {}).catch(() => {});
    await phoneCall('power.configure', { machineId: ubuntu.id, config: null }).catch(() => {});
  }
});

test("the update notice opens the release's APK", async ({ page }) => {
  await openPhone(page);
  const notice = page.getByRole('status').filter({ hasText: /is available/ });
  await expect(notice).toContainText(/Threadgarden \d+\.\d+\.\d+ is available/);
  // The browser stands in for Android's: the APK's address opens there.
  const opened = page.waitForEvent('popup');
  await notice.getByRole('button', { name: 'Download' }).tap();
  expect((await opened).url()).toMatch(
    /^https:\/\/github\.com\/JiriPlasek\/ThreadGarden\/releases\/download\/v.+\/threadgarden-.+\.apk$/,
  );
});

test('a chat row keeps its title and time beside both badges and a long token count', async ({
  page,
}) => {
  // The widest row: 2 running, a scheduled message and "999.9K" (999,949 rounds no
  // higher), made up on the way from Ubuntu's relay so nothing runs or gets sent.
  const scheduled = {
    id: 'phone-row-scheduled',
    sessionId: 'session-3',
    text: 'Carry on later',
    imageCount: 0,
    sendAt: Date.now() + 3_600_000,
    createdAt: Date.now(),
    state: 'pending',
    afterLimitReset: false,
    rescheduled: false,
  };
  await page.routeWebSocket(/127\.0\.0\.1/, (socket) => {
    const server = socket.connectToServer();
    const methods = new Map<unknown, string>();
    socket.onMessage((data) => {
      if (typeof data === 'string') {
        const request = JSON.parse(data);
        if (request.id !== undefined) methods.set(request.id, request.method);
      }
      server.send(data);
    });
    server.onMessage((data) => {
      if (typeof data !== 'string') {
        socket.send(data);
        return;
      }
      const frame = JSON.parse(data);
      const method = methods.get(frame.id);
      if (method === 'scheduled.list' && Array.isArray(frame.result?.items)) {
        frame.result.items = [...frame.result.items, scheduled];
      } else if (frame.event === 'scheduled.changed' && Array.isArray(frame.data?.items)) {
        frame.data.items = [...frame.data.items, scheduled];
      } else if (Array.isArray(frame.result?.items)) {
        frame.result.items = frame.result.items.map((item: { sessionId?: string }) =>
          item.sessionId === 'session-3'
            ? { ...item, runningTasks: 2, totalTokens: 999_949 }
            : item,
        );
      } else {
        socket.send(data);
        return;
      }
      socket.send(JSON.stringify(frame));
    });
  });
  await openPhone(page);
  await openProject(page);
  // Scrolled to: chats other specs made sit above it.
  const chat = await chatRow(page, 'session-3');
  const volume = chat.getByRole('img', { name: '999.9K tokens' });
  await expect(volume).toHaveText('999.9K');
  const badge = chat.getByRole('img', { name: /^1 scheduled message/ });
  const running = chat.getByText('2 running', { exact: true });
  const time = chat.locator('time');
  const title = chat.getByText(await titleOf('session-3'), { exact: true });
  for (const part of [badge, running, volume, time, title]) await expect(part).toBeVisible();
  await expect(time).not.toHaveText('');

  // In order on one line, all inside the screen: badges, count, time.
  const box = async (l: Locator) => (await l.boundingBox())!;
  const titleBox = await box(title);
  const badgeBox = await box(badge);
  const runningBox = await box(running);
  const countBox = await box(volume);
  const timeBox = await box(time);
  expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(badgeBox.x);
  expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(runningBox.x);
  expect(runningBox.x + runningBox.width).toBeLessThan(countBox.x);
  expect(countBox.x + countBox.width).toBeLessThan(timeBox.x);
  expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  // The title gives way (truncated) but still shows a few letters.
  const natural = await title.evaluate((e) => e.scrollWidth);
  expect(titleBox.width).toBeGreaterThanOrEqual(Math.min(40, natural - 1));
  await page.screenshot({ path: 'test-results/chat-volume-phone.png' });
});

test('timeline is available on the phone and opens turn details', async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-3');
  const picker = page.getByRole('group', { name: 'Chat view', exact: true });
  await picker.getByRole('button', { name: 'Timeline', exact: true }).tap();
  const timeline = page.getByRole('region', { name: 'Chat timeline' });
  await expect(timeline).toBeVisible();
  await expect(composer(page)).toBeHidden();
  await expect(timeline.getByRole('group', { name: 'Color meanings' })).toBeVisible();
  const turn = timeline.getByRole('button', { name: /^Turn:/ }).first();
  await expect(turn).toBeVisible();
  await page.screenshot({ path: 'test-results/timeline-phone.png' });
  await turn.tap();
  const details = page.getByRole('complementary', { name: 'Timeline details' });
  await expect(details).toBeVisible();
  await details.getByRole('button', { name: 'Close timeline details' }).tap();
  await picker.getByRole('button', { name: 'Chat', exact: true }).tap();
  await expect(composer(page)).toBeVisible();
});

test("the phone layout opens the MCP servers dialog from the chat's menu", async ({ page }) => {
  await remoteCall('mock.mcpReset', {});
  await openPhone(page);
  await openChat(page, 'session-16');
  await send(page, 'Hello from the MCP test');
  await expect(page.getByText('This is the Threadgarden mock service answering.')).toBeVisible();
  await page.getByRole('button', { name: 'Chat state' }).tap();
  await page.getByRole('menuitem', { name: 'MCP servers…' }).tap();
  const dialog = page.getByRole('dialog', { name: 'MCP servers (this chat)' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('mcp-row').filter({ hasText: 'github' })).toContainText(
    'Connected',
  );
  await expect(dialog.getByTestId('mcp-row').filter({ hasText: 'mock-etoro' })).toContainText(
    'Not approved',
  );
  await expect(dialog.getByRole('button', { name: '+ Add server' })).toBeVisible();
  // Fits the screen.
  const box = await dialog.boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(412);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('signs in a paired machine from the phone', async ({ page }) => {
  // Ubuntu's mock starts with its sign-in expired (claude-login.spec.ts covers the rest);
  // session-2 is its chat that fails on login, opened here without sending.
  await remoteCall('mock.claudeLoginReset', {});
  try {
    await openPhone(page);
    await openChat(page, 'session-2');
    await send(page, '/login');

    const dialog = page.getByRole('dialog', { name: `Sign in to Claude (${MACHINE})` });
    await expect(dialog.getByTestId('claude-sign-in-link')).toHaveText(
      'https://claude.ai/oauth/authorize?mock=1',
    );
    // Fits the screen.
    const box = await dialog.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(412);
    await dialog.getByLabel('Paste the code claude.ai shows you').fill('MOCK-CODE');
    await dialog.getByRole('button', { name: 'Sign in', exact: true }).tap();
    await expect(dialog.getByRole('status')).toHaveText('Signed in as other@example.com.');
    await expect(dialog).toBeHidden();
    await expect
      .poll(
        async () =>
          (await remoteCall<{ account: { email?: string } | null }>('claude.account', {})).account
            ?.email,
      )
      .toBe('other@example.com');
  } finally {
    await remoteCall('mock.claudeLoginReset', {});
    await remoteCall('chat.end', { sessionId: 'session-2' }).catch(() => undefined);
  }
});

test('turns view fits the phone and hides the composer', async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-3');
  const picker = page.getByRole('group', { name: 'Chat view', exact: true });
  await picker.getByRole('button', { name: 'Turns', exact: true }).tap();
  await expect(composer(page)).toBeHidden();
  await expect(
    page
      .getByRole('region', { name: 'Messages', exact: true })
      .locator('[data-concise-turn]')
      .first(),
  ).toBeVisible();
  const bounds = await picker.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: 'test-results/concise-phone.png' });
  await picker.getByRole('button', { name: 'Chat', exact: true }).tap();
  await expect(composer(page)).toBeVisible();
});

test("a finished task's name and time both fit the phone in Turns", async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-3');
  await send(page, 'Let an agent explore the code');
  const picker = page.getByRole('group', { name: 'Chat view', exact: true });
  await picker.getByRole('button', { name: 'Turns', exact: true }).tap();
  const row = page
    .locator('[data-concise-task] summary')
    .filter({ hasText: 'Explore the project structure' })
    .last();
  await expect(row.locator('time')).toBeVisible({ timeout: 20_000 });
  // The longest form, as for a task of another year.
  await row.locator('time').evaluate((t) => (t.textContent = 'Wednesday, Dec 31, 2025, 10:09 PM'));
  const fits = await row.evaluate((el) => {
    const name = el.querySelector('[data-task-name]')!;
    return {
      nameCut: name.scrollWidth - name.clientWidth,
      past:
        el.querySelector('time')!.getBoundingClientRect().right - el.getBoundingClientRect().right,
    };
  });
  expect(fits.nameCut).toBeLessThanOrEqual(0);
  expect(fits.past).toBeLessThanOrEqual(0);
  await page.screenshot({ path: 'test-results/concise-task-phone.png' });
});

test('the phone layout runs a command and stops it with the button', async ({ page }) => {
  await openPhone(page);
  await openChat(page, 'session-15');
  await send(page, 'Hello from the shell test');
  await expect(page.getByText('This is the Threadgarden mock service answering.')).toBeVisible();
  await send(page, '! sleep 60');
  const block = page.locator('[data-shell-block]');
  await expect(block).toBeVisible();
  await expect(block).toContainText('Running ·');
  // Fits the screen.
  const box = await block.boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(412);
  // Tapped until it takes: a tap on the button while the chat still scrolls can miss it.
  const stop = block.getByRole('button', { name: 'Stop' });
  await expect(async () => {
    if (await stop.isEnabled().catch(() => false)) await stop.tap({ timeout: 2_000 });
    await expect(block).toContainText(/Stopping…|Stopped ·/, { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(block).toContainText('Stopped ·');
  await expect(block.getByRole('button', { name: 'Stop' })).toHaveCount(0);
});

/** Holds a finger on `target` for `ms` (Playwright's touchscreen only taps). */
const longPress = async (page: Page, target: Locator, ms = 700): Promise<void> => {
  const box = (await target.boundingBox())!;
  const point = { x: box.x + Math.min(40, box.width / 2), y: box.y + box.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await page.waitForTimeout(ms);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
};

test('a long press on a file opens its actions; Back closes them, and Rename renames', async ({
  page,
}) => {
  // A real folder on this disk for a new chat on Ubuntu (the remote mock runs here).
  const dir = await mkdtemp(path.join(tmpdir(), 'tg-phone-files-'));
  let sessionId = '';
  try {
    await writeFile(path.join(dir, 'notes.md'), '# Notes\n');
    ({ sessionId } = await remoteCall<{ sessionId: string }>('chat.create', {
      cwd: dir,
      text: 'Look at the notes',
    }));
    await page.setViewportSize({ width: 360, height: 780 });
    await openPhone(page);
    await places(page)
      .getByRole('group', { name: MACHINE })
      .getByRole('button', { name: new RegExp(path.basename(dir)) })
      .tap();
    await (await chatRow(page, sessionId)).tap();
    await expect(composer(page)).toBeVisible();
    await page.getByRole('button', { name: 'Chat state' }).tap();
    await page.getByRole('menuitem', { name: 'Show files' }).tap();
    const files = page.getByRole('dialog', { name: 'Files' });
    const notes = files.getByRole('treeitem', { name: 'notes.md' });
    await expect(notes).toBeVisible();
    // The header's menu has let go of the page (it holds pointer events while it closes).
    await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none');

    await longPress(page, notes);
    const sheet = page.getByRole('dialog', { name: 'notes.md' });
    await expect(sheet.getByRole('menuitem', { name: 'Rename…' })).toBeVisible();
    await expect(sheet.getByRole('menuitem', { name: /^Reveal/ })).toHaveCount(0);
    const shots = process.env.THREADGARDEN_E2E_SHOTS;
    if (shots) await page.screenshot({ path: `${shots}/phone-file-actions.png` });
    // Back closes the sheet first; the files stay.
    await page.goBack();
    await expect(sheet).toHaveCount(0);
    await expect(notes).toBeVisible();

    await longPress(page, notes);
    await sheet.getByRole('menuitem', { name: 'Rename…' }).tap();
    const name = files.getByRole('textbox', { name: 'New name for notes.md' });
    await expect(name).toBeFocused();
    await name.fill('ideas.md');
    await name.press('Enter');
    await expect(files.getByRole('treeitem', { name: 'ideas.md' })).toBeVisible();
    await expect
      .poll(() =>
        stat(path.join(dir, 'ideas.md')).then(
          () => true,
          () => false,
        ),
      )
      .toBe(true);
  } finally {
    await remoteCall('chat.end', { sessionId }).catch(() => undefined);
    // On Windows the folder stays busy while Ubuntu's watch on it lets go; it is
    // in the temp folder, so one that is still busy is left there.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(
      () => undefined,
    );
  }
});

test('the Skills list works by touch on a narrow phone', async ({ page }) => {
  // The chat's process names its skills once it runs.
  await remoteCall('chat.send', { sessionId: 'session-17', text: 'hello' });
  await page.setViewportSize({ width: 360, height: 780 });
  await openPhone(page);
  await openChat(page, 'session-17');
  const button = page.getByRole('button', { name: 'Skills' });
  await expect(button).toBeVisible();
  await composer(page).fill('for the next release');
  await button.tap();
  const search = page.getByRole('combobox', { name: 'Search skills' });
  await expect(search).toBeFocused();
  const panel = page.getByRole('dialog', { name: 'Skills' });
  const inside = async (): Promise<void> => {
    const box = (await panel.boundingBox())!;
    const height = page.viewportSize()!.height;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
  };
  await inside();
  const option = panel.getByRole('option', { name: /changelog/ });
  // Tall enough for a finger.
  expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  const shots = process.env.THREADGARDEN_E2E_SHOTS;
  if (shots) {
    await page.screenshot({ path: `${shots}/skills-phone.png`, animations: 'disabled' });
  }
  // The on-screen keyboard takes the lower part of the page.
  await page.setViewportSize({ width: 360, height: 440 });
  await expect(async () => inside()).toPass();
  await expect(search).toBeInViewport();
  if (shots) {
    await page.screenshot({ path: `${shots}/skills-phone-keyboard.png`, animations: 'disabled' });
  }
  await option.tap();
  await expect(panel).toHaveCount(0);
  await expect(composer(page)).toHaveValue('/changelog for the next release');
  await expect(composer(page)).toBeFocused();
  await composer(page).fill('');
  await remoteCall('chat.end', { sessionId: 'session-17' });
});

test('a chat the limit cut off says when it continues, with Cancel and the setting', async ({
  page,
}) => {
  const continues = /^Usage limit reached — continues (at|tomorrow) \d\d:\d\d$/;
  const resets = /^Usage limit reached — resets (at|tomorrow) \d\d:\d\d$/;
  const shots = process.env.THREADGARDEN_E2E_SHOTS;
  const shoot = async (name: string): Promise<void> => {
    if (!shots) return;
    for (const scheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.screenshot({ path: `${shots}/${name}-${scheme}.png`, animations: 'disabled' });
    }
  };
  try {
    await openPhone(page);
    await openChat(page, 'session-12');
    await send(page, 'Use up the limit');
    await expect(page.getByText(continues)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel continuing' })).toBeInViewport();
    await shoot('phone-notice');
    await page.getByRole('button', { name: 'Cancel continuing' }).tap();
    await expect(page.getByText(resets)).toBeVisible();
    await shoot('phone-notice-cancelled');
    await page.getByRole('button', { name: 'Continue at reset' }).tap();
    await expect(page.getByText(continues)).toBeVisible();

    // Ubuntu's own setting, on its card: off takes back what waits.
    await page.goBack();
    await page.goBack();
    await page.getByRole('button', { name: 'Settings' }).tap();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('button', { name: 'Machines' }).tap();
    await settings
      .getByRole('list', { name: 'Machines' })
      .getByRole('button', { name: MACHINE, exact: true })
      .tap();
    const box = settings.getByRole('checkbox', { name: 'Continue chats after a usage limit' });
    await expect(box).toBeChecked();
    await box.scrollIntoViewIfNeeded();
    await shoot('phone-setting');
    await box.tap();
    await expect(box).not.toBeChecked();
    await expect
      .poll(async () => {
        const { items } = await remoteCall<{ items: { sessionId: string }[] }>(
          'scheduled.list',
          {},
        );
        return items.filter((s) => s.sessionId === 'session-12').length;
      })
      .toBe(0);
  } finally {
    await remoteCall('settings.set', { autoResume: false });
    await remoteCall('mock.limitReset', {});
    await remoteCall('settings.set', { autoResume: true });
  }
});

const openThreadPlan = async (page: Page, sessionId: string): Promise<Locator> => {
  await openPhone(page);
  await places(page)
    .getByRole('button', { name: /^Active/ })
    .tap();
  await (await chatRow(page, sessionId)).tap();
  const card = page.getByRole('group', { name: 'Thread plan' });
  await expect(card).toBeVisible();
  return card;
};

test('automatic threads granted by phone can be revoked from the paired desktop', async ({
  page,
}) => {
  const demo = await createThreadDemo(remoteCall, 'Hello');
  const { sessionId } = demo;
  try {
    await page.setViewportSize({ width: 360, height: 780 });
    await openPhone(page);
    await places(page)
      .getByRole('button', { name: /^Active/ })
      .tap();
    await (await chatRow(page, sessionId)).tap();
    await page.getByRole('button', { name: 'Chat state', exact: true }).tap();
    await page.getByRole('menuitem', { name: 'Allow automatic threads…' }).tap();
    const grant = page.getByRole('alertdialog');
    await grant.getByLabel('Codex effort').selectOption('high');
    expect(await grant.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await grant.getByRole('button', { name: 'Allow automatic threads' }).tap();
    const off = page.getByRole('button', { name: 'Turn off automatic threads' });
    await expect(off).toBeInViewport();
    await remoteCall('chat.send', { sessionId, text: 'Thread demo' });
    await expect
      .poll(async () => (await demo.list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
    expect((await demo.list())[1]?.effort).toBe('high');
    await expect(page.getByRole('group', { name: 'Thread plan' })).toHaveCount(0);
    const { header } = await remoteCall<{ header: ChatHeaderInfo }>('chat.open', {
      sessionId,
      tail: 1,
    });
    await remoteCall('chatThreads.setAutoStart', {
      sessionId,
      enabled: false,
      revision: header.threadStart!.revision,
    });
    await expect(off).toHaveCount(0);
  } finally {
    await demo.cleanup();
  }
});

test('coordinator threads open by touch, with Back through review, a child and the original search', async ({
  page,
}) => {
  const demo = await createThreadDemo(remoteCall);
  const { sessionId } = demo;
  try {
    await page.setViewportSize({ width: 360, height: 780 });
    const card = await openThreadPlan(page, sessionId);
    await expect(card.getByRole('combobox', { name: 'Permissions for all threads' })).toHaveValue(
      'auto',
    );
    const { requestId } = await demo.pending();
    await card.getByLabel('Effort for thread 2').selectOption('high');
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await card.getByRole('button', { name: 'Start 3 threads' }).tap();
    await expect(card).toBeHidden();
    // A second device still displaying the same request cannot undo the decision.
    await expect(
      remoteCall('chat.respond', { sessionId, requestId, decision: 'deny' }),
    ).rejects.toThrow('NOT_FOUND');
    await expect
      .poll(async () => (await demo.list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
    expect((await demo.list())[1]?.effort).toBe('high');
    await expect(page.getByRole('region', { name: 'Thread overview' })).toContainText(
      '1 needs you',
    );
    const panel = page.getByRole('button', { name: 'Threads panel' });
    await panel.tap();
    const sheet = page.getByRole('dialog', { name: 'Threads', exact: true });
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'Stop all' }).tap();
    const confirm = page.getByRole('alertdialog', { name: 'Stop all threads?' });
    await expect(confirm).toBeVisible();
    await page.goBack();
    await expect(confirm).toBeHidden();
    await expect(sheet).toBeVisible();
    await page.goBack();
    await expect(sheet).toBeHidden();
    await expect(panel).toBeVisible();
    await page.getByRole('button', { name: 'Back to chats' }).tap();

    const list = chatList(page);
    const search = list.getByRole('searchbox', { name: 'Search chats' });
    await search.fill('Check parser');
    await expect(row(page, sessionId)).toBeVisible();
    await showThreads(page, sessionId).tap();
    const group = page.locator('[data-threads-panel]');
    const docs = group.getByRole('listitem').filter({ hasText: 'Review docs' });
    const child = group.getByRole('listitem').filter({ hasText: 'Check parser' });
    await expect(group.getByText('Queued work')).toBeVisible();
    await expect(child.getByRole('button', { name: 'Answer' })).toBeVisible();
    await expect(group.getByText(/Ready for review/)).toBeVisible();
    await docs.getByRole('button', { name: 'Review' }).tap();
    const review = page.getByRole('dialog', { name: /Review · Review docs/ });
    await expect(review).toBeVisible();
    await review.getByRole('button', { name: /release.txt/ }).tap();
    await expect(review.locator('pre')).toContainText('+Demo release notes.');
    await expect.poll(async () => (await demo.list())[0]?.state).toBe('done');
    await page.goBack();
    await expect(review).toBeHidden();
    await child.getByRole('button', { name: 'Answer' }).tap();
    await expect(page.getByRole('button', { name: 'Back to threads' })).toBeVisible();
    await page.goBack();
    await expect(child).toBeVisible();
    await page.getByRole('button', { name: 'Back to chats' }).tap();
    await expect(search).toHaveValue('Check parser');
    await expect(row(page, sessionId)).toBeVisible();
    await page.goBack();
    await expect(places(page)).toBeVisible();
  } finally {
    await demo.cleanup();
  }
});

test('coordinator threads settle on both devices when the desktop approves first', async ({
  page,
}) => {
  const demo = await createThreadDemo(remoteCall);
  const { sessionId } = demo;
  try {
    // Hold the phone's submission on its way to the service, just long enough for
    // the same user to pick only the first task on their desktop.
    let sendPhone: (() => void) | undefined;
    let staleReply: string | undefined;
    await page.routeWebSocket(/127\.0\.0\.1/, (socket) => {
      const server = socket.connectToServer();
      let heldId: number | undefined;
      socket.onMessage((data) => {
        if (typeof data === 'string') {
          const request = JSON.parse(data);
          if (request.method === 'chat.respond' && request.params?.sessionId === sessionId) {
            heldId = request.id;
            sendPhone = () => server.send(data);
            return;
          }
        }
        server.send(data);
      });
      server.onMessage((data) => {
        if (typeof data === 'string' && heldId !== undefined) {
          const message = JSON.parse(data);
          if (message.id === heldId) staleReply = message.error?.code;
        }
        socket.send(data);
      });
    });
    const card = await openThreadPlan(page, sessionId);
    const { requestId, input } = await demo.pending();
    await card.getByRole('button', { name: 'Start 3 threads' }).tap();
    await expect.poll(() => !!sendPhone).toBe(true);
    await remoteCall('chat.respond', {
      sessionId,
      requestId,
      decision: 'allow',
      updatedInput: { threads: input.threads.slice(0, 1), permissionMode: 'auto' },
    });
    sendPhone!();
    await expect.poll(() => staleReply).toBe('NOT_FOUND');
    await expect(card).toBeHidden();
    await expect(page.getByText('Plan approved', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Threads panel' }).tap();
    const group = page.locator('[data-threads-panel]');
    await expect(group.getByText(input.threads[0]!.title)).toBeVisible();
    await expect(group.getByRole('listitem')).toHaveCount(1);
    expect(await demo.list()).toMatchObject([
      { title: input.threads[0]!.title, worktree: 'present' },
    ]);
  } finally {
    await demo.cleanup();
  }
});

test('Back works in a thread group after the paired machine disconnects', async ({ page }) => {
  const demo = await createThreadDemo(remoteCall);
  try {
    let disconnect: (() => Promise<void>) | undefined;
    let offline = false;
    await page.routeWebSocket(/\/relay\?machine=/, async (socket) => {
      if (offline) return socket.close({ code: RELAY_CLOSE.unreachable });
      const server = socket.connectToServer();
      disconnect = async () => {
        offline = true;
        await Promise.all([socket.close({ code: RELAY_CLOSE.unreachable }), server.close()]);
      };
    });
    const card = await openThreadPlan(page, demo.sessionId);
    await card.getByRole('button', { name: 'Start 3 threads' }).tap();
    await expect
      .poll(async () => (await demo.list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
    await page.getByRole('button', { name: 'Back to chats' }).tap();
    await showThreads(page, demo.sessionId).tap();
    await expect(page.getByRole('button', { name: 'Answer' })).toBeVisible();
    await disconnect!();
    await expect(
      page.getByText(/Reconnect to manage these threads|Threads will be available when/),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Answer', disabled: false })).toHaveCount(0);
    await page.getByRole('button', { name: 'Back to chats' }).tap();
    await expect(chatList(page)).toBeVisible();
    await expect
      .poll(async () => (await demo.list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
  } finally {
    await demo.cleanup();
  }
});
