import { expect, test, type Page } from '@playwright/test';
import { DARK_STYLES, LIGHT_STYLES } from '@threadgarden/protocol';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

/** Tab colours: given in a tab's right-click menu, kept over a reload and a closed tab. */

const CHATS = ['session-151', 'session-152', 'session-153'] as const;
const clearColors = () => serviceCall('uiState.set', { key: 'tabs.colors', value: {} });

test.beforeEach(async () => {
  await resetTabs();
  await clearColors();
});
test.afterEach(async () => {
  await resetTabs();
  await clearColors();
});

/** The tab itself, title and × with it (its inner button is the `tab`). */
const tabOf = (page: Page, id: string) =>
  page.locator('[data-drag-tab]').filter({ has: page.locator(`[data-tab="${id}"]`) });
const background = (page: Page, id: string) =>
  tabOf(page, id).evaluate((el) => getComputedStyle(el).backgroundColor);

test('a right-click colours a tab; the colour survives a reload and closing the tab', async ({
  page,
}) => {
  await openApp(page);
  for (const id of CHATS) {
    await (await chatRow(page, id)).click();
    await expect(tabOf(page, id)).toBeVisible();
  }
  const plain = await background(page, CHATS[0]);
  await tabOf(page, CHATS[0]).click({ button: 'right' });
  await page.getByRole('menuitemradio', { name: 'Violet' }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(tabOf(page, CHATS[0])).toHaveAttribute('data-tab-color', 'violet');
  await page.mouse.move(0, 0);
  expect(await background(page, CHATS[0])).not.toBe(plain);
  expect(await background(page, CHATS[1])).toBe(plain);
  await expect
    .poll(async () =>
      Object.values(
        (await serviceCall<{ value: object }>('uiState.get', { key: 'tabs.colors' })).value,
      ),
    )
    .toEqual(['violet']);

  await page.reload();
  await expect(tabOf(page, CHATS[0])).toHaveAttribute('data-tab-color', 'violet');

  await tabOf(page, CHATS[0]).click({ button: 'middle' });
  await expect(tabOf(page, CHATS[0])).toHaveCount(0);
  await (await chatRow(page, CHATS[0])).click();
  await expect(tabOf(page, CHATS[0])).toHaveAttribute('data-tab-color', 'violet');
});

test('a coloured tab keeps its title readable in every look', async ({ page }) => {
  await openApp(page);
  for (const id of CHATS.slice(0, 2)) {
    await (await chatRow(page, id)).click();
    await expect(tabOf(page, id)).toBeVisible();
  }
  let colors: string[][] = [];
  // One coloured tab in front and one behind; the other colours are set in place below.
  for (const id of CHATS.slice(0, 2)) {
    await tabOf(page, id).click({ button: 'right' });
    colors = await page
      .locator('[data-swatch]')
      .evaluateAll((all) =>
        all.map((el) => [el.getAttribute('data-swatch')!, getComputedStyle(el).backgroundColor]),
      );
    await page.getByRole('menuitemradio', { name: 'Blue' }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
  }
  expect(colors).toHaveLength(8);
  await page.mouse.move(0, 400);
  const looks = [
    ...DARK_STYLES.map((style) => ({ theme: 'dark', style })),
    ...LIGHT_STYLES.map((style) => ({ theme: 'light', style })),
  ];
  const measured = await page.evaluate(
    ({ looks, colors }) => {
      const root = document.documentElement;
      const still = document.createElement('style');
      still.textContent = '* { transition: none !important }';
      document.head.append(still);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      /** The relative luminance of `layers` painted over each other. */
      const luminance = (layers: string[]): number => {
        ctx.clearRect(0, 0, 1, 1);
        for (const c of layers) {
          ctx.fillStyle = c;
          ctx.fillRect(0, 0, 1, 1);
        }
        const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => {
          const x = v / 255;
          return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const out: { what: string; ratio: number }[] = [];
      const tabs = [...document.querySelectorAll<HTMLElement>('[data-tab-color]')];
      for (const { theme, style } of looks) {
        root.dataset.theme = theme;
        root.setAttribute(`data-${theme}-style`, style);
        for (const [name, color] of colors) {
          for (const tab of tabs) {
            tab.style.setProperty('--tab-color', color!);
            const behind: string[] = [];
            for (let el: HTMLElement | null = tab; el; el = el.parentElement)
              behind.unshift(getComputedStyle(el).backgroundColor);
            const title = tab.querySelector('[role="tab"]')!;
            const bg = luminance(behind);
            const fg = luminance([...behind, getComputedStyle(title).color]);
            const active = title.getAttribute('aria-selected') === 'true';
            out.push({
              what: `${theme} ${style}, ${name}, ${active ? 'active' : 'behind'}`,
              ratio: (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05),
            });
          }
        }
      }
      return out;
    },
    { looks, colors },
  );
  expect(measured).toHaveLength(looks.length * 8 * 2);
  // WCAG AA for small text.
  expect(
    measured.filter((m) => m.ratio < 4.5).map((m) => `${m.what}: ${m.ratio.toFixed(2)}`),
  ).toEqual([]);
});
