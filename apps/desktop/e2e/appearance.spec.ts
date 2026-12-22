/**
 * Appearance settings (spec v1.3 §6) in a real browser: a choice in the
 * Settings dialog changes the tokens at once, without a reload, and the
 * next start paints with it before the service answers.
 *
 * `THREADGARDEN_E2E_SHOTS=<dir>` also saves a screenshot of every look there, and of the
 * Settings galleries.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { DARK_STYLES, LIGHT_STYLES } from '@threadgarden/protocol';
import { chatRow, markAllSeen, openApp, opened, resetTabs, serviceCall } from './helpers';

const DEFAULTS = {
  theme: 'system',
  accent: 'graphite',
  darkStyle: 'default',
  lightStyle: 'default',
  uiFont: 'inter',
  codeFont: null,
};

const SHOTS = process.env.THREADGARDEN_E2E_SHOTS;

test.beforeEach(resetTabs);
// The mock service keeps settings between tests: leave the default look behind.
test.afterEach(async () => {
  await serviceCall('settings.set', DEFAULTS);
});

const token = (page: Page, name: string) =>
  page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);

/** A colour token as the browser computes it (the build minifies how it is written). */
const color = (page: Page, name: string) =>
  page.evaluate((n) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${n})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, name);

/** Picks an accent: the radio itself is visually hidden behind its swatch label. */
const pickAccent = async (dialog: Locator, name: string): Promise<void> => {
  await dialog.locator('label').filter({ hasText: name }).click();
  await expect(dialog.getByRole('radio', { name })).toBeChecked();
};

/** Picks a look from a gallery ("Light looks", "Dark looks"): a card whose radio is hidden too. */
const pickLook = async (dialog: Locator, gallery: string, name: string): Promise<void> => {
  const group = dialog.getByRole('radiogroup', { name: gallery });
  await group.locator('label').filter({ hasText: name }).click();
  await expect(group.getByRole('radio', { name })).toBeChecked();
};

/** Settings, open on Appearance (it opens on General). */
const openSettings = async (page: Page) => {
  await page
    .getByRole('navigation', { name: 'Places' })
    .getByRole('button', { name: 'Settings' })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await dialog.getByRole('tab', { name: 'Appearance' }).click();
  return dialog;
};

test('the default look has no appearance overrides', async ({ page }) => {
  await openApp(page);
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-accent', 'graphite');
  await expect(root).toHaveAttribute('data-light-style', 'default');
  expect(await color(page, '--primary')).toBe('oklch(0.205 0 0)');
  expect(await color(page, '--background')).toBe('oklch(1 0 0)');
  expect(await root.evaluate((el) => getComputedStyle(el).fontFamily)).toBe(
    '"Inter Variable", sans-serif',
  );
});

test('a saved accent and dark style apply at once and on the next start', async ({ page }) => {
  await openApp(page);
  const dialog = await openSettings(page);
  await dialog.getByLabel('Theme').selectOption('dark');
  await pickAccent(dialog, 'Teal');
  await pickLook(dialog, 'Dark looks', 'Midnight');
  await dialog.getByLabel('Code font').fill('Courier New');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();

  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(root).toHaveAttribute('data-accent', 'teal');
  await expect(root).toHaveAttribute('data-dark-style', 'midnight');
  expect(await color(page, '--background')).toBe('oklch(0 0 0)');
  expect(await color(page, '--primary')).toBe('oklch(0.76 0.12 188)');
  expect(await token(page, '--font-mono')).toMatch(/^"Courier New", ui-monospace/);

  // Next start: the attributes are on <html> before any app code runs.
  await page.goto('/');
  const early = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    accent: document.documentElement.dataset.accent,
  }));
  expect(early).toEqual({ theme: 'dark', accent: 'teal' });
});

test('a named theme applies at once, follows System, and paints on the next start', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await openApp(page);
  const dialog = await openSettings(page);
  await dialog.getByLabel('Theme').selectOption('system');
  await pickLook(dialog, 'Dark looks', 'Tokyo Night');
  await pickLook(dialog, 'Light looks', 'Solarized Light');
  await expect(
    dialog.getByText("Graphite keeps a theme's own colour.", { exact: false }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();

  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-dark-style', 'tokyo-night');
  await expect(root).toHaveAttribute('data-theme', 'dark');
  // Tokyo Night's background and blue.
  expect(await color(page, '--background')).toBe('rgb(26, 27, 38)');
  expect(await color(page, '--primary')).toBe('rgb(122, 162, 247)');

  // System switches to the chosen light theme: Solarized's paper and yellow.
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveAttribute('data-theme', 'light');
  expect(await color(page, '--background')).toBe('rgb(253, 246, 227)');
  expect(await color(page, '--primary')).toBe('rgb(181, 137, 0)');

  // Next start: app.html's own script puts the named styles on <html>, with no app code loaded.
  await page.route('**/*.js', (route) => route.abort());
  await page.goto('/');
  const early = await page.evaluate(() => ({
    dark: document.documentElement.dataset.darkStyle,
    light: document.documentElement.dataset.lightStyle,
  }));
  expect(early).toEqual({ dark: 'tokyo-night', light: 'solarized-light' });
});
test('a look shows on the whole app at once, until Cancel; Save keeps it', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await openApp(page);
  const root = page.locator('html');
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const pickDracula = async () => {
    await openSettings(page);
    await opened(settings);
    await settings.getByLabel('Theme').selectOption('dark');
    await pickLook(settings, 'Dark looks', 'Dracula');
    // Before Save: the app behind the dialog has it.
    await expect(root).toHaveAttribute('data-theme', 'dark');
    await expect(root).toHaveAttribute('data-dark-style', 'dracula');
    expect(await color(page, '--background')).toBe('rgb(40, 42, 54)');
  };
  const savedLook = async () => {
    await expect(root).toHaveAttribute('data-theme', 'light');
    await expect(root).toHaveAttribute('data-dark-style', 'default');
    expect(await color(page, '--background')).toBe('oklch(1 0 0)');
  };

  await pickDracula();
  await settings.getByRole('button', { name: 'Cancel' }).click();
  await expect(settings).toBeHidden();
  await savedLook();

  // Cancel from another category: still the saved look.
  await pickDracula();
  await settings.getByRole('tab', { name: 'General' }).click();
  await expect(root).toHaveAttribute('data-dark-style', 'dracula');
  await settings.getByRole('button', { name: 'Cancel' }).click();
  await expect(settings).toBeHidden();
  await savedLook();

  await pickDracula();
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await savedLook();

  // A click outside, on the overlay beside the dialog.
  await pickDracula();
  await page.mouse.click(10, 450);
  await expect(settings).toBeHidden();
  await savedLook();

  // Nothing was saved, so a reload has the saved look too.
  await page.reload();
  await savedLook();

  await pickDracula();
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(settings).toBeHidden();
  await expect(root).toHaveAttribute('data-dark-style', 'dracula');
  await page.reload();
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(root).toHaveAttribute('data-dark-style', 'dracula');
  expect(await color(page, '--background')).toBe('rgb(40, 42, 54)');
});

test('the keyboard shortcuts open over Settings, which keeps the look being tried', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await openApp(page);
  const root = page.locator('html');
  const settings = await openSettings(page);
  await opened(settings);
  await settings.getByLabel('Theme').selectOption('dark');
  await pickLook(settings, 'Dark looks', 'Dracula');
  await settings.getByRole('tab', { name: 'Editor' }).click();
  await settings
    .getByRole('tabpanel', { name: 'Editor' })
    .getByRole('button', { name: /Keyboard shortcuts/ })
    .click();
  const shortcuts = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(shortcuts).toBeVisible();
  await expect(root).toHaveAttribute('data-dark-style', 'dracula');
  // Escape closes the shortcuts only; Settings is still there, still trying the look.
  await page.keyboard.press('Escape');
  await expect(shortcuts).toBeHidden();
  await expect(settings).toBeVisible();
  await expect(root).toHaveAttribute('data-dark-style', 'dracula');
  // The footer's button too.
  await settings
    .getByRole('button', { name: /Keyboard shortcuts/ })
    .last()
    .click();
  await expect(shortcuts).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcuts).toBeHidden();
  await settings.getByRole('button', { name: 'Cancel' }).click();
  await expect(settings).toBeHidden();
  await expect(root).toHaveAttribute('data-dark-style', 'default');
});

/** The dialog's top and bottom rows stay where they are while its middle scrolls. */
const expectStickyEnds = async (page: Page, dialog: Locator): Promise<void> => {
  const title = dialog.getByRole('heading', { name: 'Settings' });
  const close = dialog.getByRole('button', { name: 'Close' });
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  // The category's panel (Machines has a machine's tab panel inside its own).
  const body = dialog.getByRole('tabpanel').and(dialog.locator('[id^="settings-panel-"]'));
  const before = { title: await title.boundingBox(), save: await save.boundingBox() };
  // The middle scrolls (more than fits), the dialog itself doesn't.
  expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await body.evaluate((el) => (el.scrollTop = (el.scrollHeight - el.clientHeight) / 2));
  await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await dialog.evaluate((d) => d.scrollTop)).toBe(0);
  for (const control of [title, close, save]) await expect(control).toBeInViewport();
  expect((await title.boundingBox())!.y).toBe(before.title!.y);
  expect((await save.boundingBox())!.y).toBe(before.save!.y);
  // Below the header and above the footer, never under them.
  const box = (await dialog.boundingBox())!;
  expect(before.save!.y + before.save!.height).toBeLessThanOrEqual(box.y + box.height);
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
};

test('the Settings header and buttons stay put while the middle scrolls', async ({ page }) => {
  await openApp(page);
  const dialog = await openSettings(page);
  await opened(dialog);
  await expectStickyEnds(page, dialog);
  // A narrow window too.
  await page.setViewportSize({ width: 412, height: 800 });
  // Measured once it has settled at the new width (a margin each side).
  await expect.poll(async () => (await dialog.boundingBox())!.width).toBeLessThanOrEqual(412 - 32);
  await expectStickyEnds(page, dialog);
  // The buttons keep their order for Tab.
  await dialog.getByRole('button', { name: 'Cancel' }).focus();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeFocused();
});

test('picking a look or an accent leaves the Settings header and buttons where they are', async ({
  page,
}) => {
  // A tall window: the hidden radio of a card once sat far below the dialog's middle,
  // and focusing it scrolled the whole dialog, footer and all, up by hundreds of pixels.
  await page.setViewportSize({ width: 1240, height: 1400 });
  await openApp(page);
  const dialog = await openSettings(page);
  await opened(dialog);
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  const title = dialog.getByRole('heading', { name: 'Settings' });
  const before = { title: (await title.boundingBox())!.y, save: (await save.boundingBox())!.y };
  for (const name of ['Dracula', 'Sakura', 'Teal']) {
    await dialog.getByText(name, { exact: true }).first().click();
    expect(await dialog.evaluate((d) => d.scrollTop)).toBe(0);
    expect((await title.boundingBox())!.y).toBe(before.title);
    expect((await save.boundingBox())!.y).toBe(before.save);
  }
  // Once more with the middle scrolled, and by keyboard.
  // The category's panel (Machines has a machine's tab panel inside its own).
  const body = dialog.getByRole('tabpanel').and(dialog.locator('[id^="settings-panel-"]'));
  await body.evaluate((el) => (el.scrollTop = (el.scrollHeight - el.clientHeight) / 2));
  await dialog.getByText('Nord', { exact: true }).first().click();
  await page.keyboard.press('ArrowRight');
  expect(await dialog.evaluate((d) => d.scrollTop)).toBe(0);
  expect((await save.boundingBox())!.y).toBe(before.save);
});

test('pictures of the Settings dialog scrolled to its middle', async ({ page }) => {
  test.skip(!SHOTS, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  await openApp(page);
  const dialog = await openSettings(page);
  await opened(dialog);
  // The category's panel (Machines has a machine's tab panel inside its own).
  const body = dialog.getByRole('tabpanel').and(dialog.locator('[id^="settings-panel-"]'));
  const middle = () =>
    body.evaluate((el) => (el.scrollTop = (el.scrollHeight - el.clientHeight) / 2));
  await middle();
  await page.screenshot({ path: `${SHOTS}/settings-sticky.png`, animations: 'disabled' });
  await page.setViewportSize({ width: 412, height: 800 });
  await middle();
  await page.screenshot({ path: `${SHOTS}/settings-sticky-narrow.png`, animations: 'disabled' });
});

test('pictures of Settings in categories', async ({ page }) => {
  test.skip(!SHOTS, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  for (const theme of ['dark', 'light'] as const) {
    await serviceCall('settings.set', { ...DEFAULTS, theme });
    for (const width of [1280, 600]) {
      await page.setViewportSize({ width, height: 800 });
      await openApp(page);
      await page
        .getByRole('navigation', { name: 'Places' })
        .getByRole('button', { name: 'Settings' })
        .click();
      const dialog = page.getByRole('dialog', { name: 'Settings' });
      await opened(dialog);
      // An unsaved change shows its dot.
      await dialog.getByRole('checkbox', { name: /Enter sends/ }).click();
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: `${SHOTS}/settings-general-${theme}-${width}.png`,
        animations: 'disabled',
      });
      await dialog.getByRole('tab', { name: 'Appearance' }).click();
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: `${SHOTS}/settings-appearance-${theme}-${width}.png`,
        animations: 'disabled',
      });
      await dialog.getByRole('tab', { name: 'Machines' }).click();
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: `${SHOTS}/settings-machines-${theme}-${width}.png`,
        animations: 'disabled',
      });
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toBeHidden();
    }
  }
});

/** Every look, built-in styles included: one picture each, named by its value. */
const LOOKS = [
  ...LIGHT_STYLES.map((style) => ({ theme: 'light' as const, style })),
  ...DARK_STYLES.map((style) => ({ theme: 'dark' as const, style })),
];
const shotName = (l: (typeof LOOKS)[number]): string =>
  l.style === 'default' ? `default-${l.theme}` : l.style;

/** Sends `text` in the chat `sessionId` (opened as a tab) and waits for `done`. */
const chatIn = async (page: Page, sessionId: string, text: string, done: Locator) => {
  await (await chatRow(page, sessionId)).click();
  const composer = page.getByRole('textbox', { name: 'Message' });
  await composer.fill(text);
  await composer.press('Enter');
  await expect(done).toBeVisible();
};

test('screenshots of every look', async ({ page }) => {
  test.skip(!SHOTS, 'set THREADGARDEN_E2E_SHOTS to a directory to take them');
  test.setTimeout(600_000);
  await markAllSeen();
  await openApp(page);
  // A realistic window: four tabs, each a live chat in the running agents bar (one runs a
  // server, one waits for a permission), the last with a code block and an edit.
  await chatIn(page, 'session-990', 'start the dev server', page.getByText(/npm run dev/).first());
  await chatIn(
    page,
    'session-991',
    'Please list the files, perm needed',
    page.getByRole('group', { name: 'Permission request: Bash' }),
  );
  await chatIn(
    page,
    'session-992',
    'hello',
    page.getByText(/^This is the Threadgarden mock service answering/),
  );
  await chatIn(
    page,
    'session-993',
    'showcase the colours',
    page.getByText('Done: greet now trims the name and has a fallback.'),
  );
  const edit = page.getByRole('button', { name: /Edit .*greet\.ts/ });
  for (const l of LOOKS) {
    await serviceCall('settings.set', {
      ...DEFAULTS,
      theme: l.theme,
      [l.theme === 'light' ? 'lightStyle' : 'darkStyle']: l.style,
    });
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', l.theme);
    await edit.click();
    await expect(page.locator('[data-diff="add"]').first()).toBeVisible();
    await expect(page.locator('.md .code-block pre.shiki')).toBeVisible();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: `${SHOTS}/${shotName(l)}.png`, animations: 'disabled' });
  }
  await serviceCall('settings.set', { ...DEFAULTS, theme: 'dark', accent: 'violet' });
  await openApp(page);
  const dialog = await openSettings(page);
  await opened(dialog);
  await dialog.getByRole('radiogroup', { name: 'Dark looks' }).scrollIntoViewIfNeeded();
  await dialog.screenshot({ path: `${SHOTS}/settings-appearance.png`, animations: 'disabled' });
  await page.setViewportSize({ width: 412, height: 800 });
  await dialog.getByRole('radiogroup', { name: 'Light looks' }).scrollIntoViewIfNeeded();
  await dialog.screenshot({
    path: `${SHOTS}/settings-appearance-narrow.png`,
    animations: 'disabled',
  });
});

test('the Settings dialog is wide, and does not scroll sideways', async ({ page }) => {
  await openApp(page);
  const dialog = await openSettings(page);
  // Measured only once it has zoomed in fully.
  await opened(dialog);
  const box = await dialog.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(900);
  // The category's panel (Machines has a machine's tab panel inside its own).
  const body = dialog.getByRole('tabpanel').and(dialog.locator('[id^="settings-panel-"]'));
  const sideways = async () =>
    Math.max(
      await dialog.evaluate((d) => d.scrollWidth - d.clientWidth),
      await body.evaluate((d) => d.scrollWidth - d.clientWidth),
    );
  expect(await sideways()).toBe(0);
  // A small window: the dialog keeps within it, still without scrolling sideways.
  await page.setViewportSize({ width: 560, height: 700 });
  expect((await dialog.boundingBox())!.width).toBeLessThanOrEqual(560);
  expect(await sideways()).toBe(0);

  // At 600 px the categories are icons, named for the mouse and screen readers; each one
  // opens, and none scrolls sideways.
  await page.setViewportSize({ width: 600, height: 800 });
  const tabs = dialog.getByRole('tab');
  await expect(tabs).toHaveCount(10);
  await expect(dialog.getByRole('tab', { name: 'General' })).toHaveAttribute('title', 'General');
  const label = dialog.locator('#settings-tab-general-label');
  expect((await label.boundingBox())!.width).toBeLessThanOrEqual(1);
  for (const name of [
    'General',
    'Agents',
    'Editor',
    'Voice',
    'Notifications',
    'Appearance',
    'Bottom bar',
    'Machines',
    'Updates',
    'About',
  ]) {
    await dialog.getByRole('tab', { name }).click();
    await expect(dialog.getByRole('tabpanel', { name })).toBeVisible();
    expect(await sideways(), name).toBe(0);
  }
});
