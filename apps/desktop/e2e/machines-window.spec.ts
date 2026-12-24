/**
 * The Machines window in a real browser: a machine's last day in it, the order
 * the machines are dragged into, and that all of it fits, from the smallest
 * window up. The mocks start with a made-up day behind them (`mock-load.ts`).
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { enlarge, openApp, opened, pairUbuntu, resetTabs, serviceCall } from './helpers';

/** `uiState` keys: the machines' order (`ORDER_KEY`; null: This PC first) and the interface size. */
const ORDER = 'machines.order';
const SCALE = 'interface.scale';

const reset = async (): Promise<void> => {
  await serviceCall('uiState.set', { key: ORDER, value: null });
  await serviceCall('uiState.set', { key: SCALE, value: 1 });
  const paired = await serviceCall<{ id: string }[]>('machines.list', {});
  for (const m of paired) await serviceCall('machines.remove', { machineId: m.id, revoke: true });
};
test.beforeEach(async () => {
  await resetTabs();
  await reset();
});
test.afterEach(reset);

const windowOf = (page: Page): Locator => page.getByRole('dialog', { name: 'Machines' });
const barMachines = (page: Page): Locator => page.locator('footer [data-bar-machine]');

test('a click on a machine in the bottom bar shows its last day', async ({ page }) => {
  await openApp(page);
  const chip = barMachines(page);
  await chip.click();
  const machines = windowOf(page);
  await opened(machines);
  await expect(
    machines.getByRole('option', { name: /^This PC: RAM \d+%, CPU \d+%$/ }),
  ).toHaveAttribute('aria-selected', 'true');
  const machine = machines.getByRole('region', { name: 'This PC' });
  const ram = machine.getByRole('heading', { name: /^RAM/ });
  await expect(ram).toHaveText(/^RAM\s+\d+%\s+[\d.]+ of 32 GB · highest 9\d% at \d\d:\d\d$/);
  await expect(machine.getByRole('heading', { name: /^CPU/ })).toHaveText(
    /^CPU\s+\d+%\s+of 16 cores · average \d+%$/,
  );
  // Broken where the machine was off.
  const lines = machine.locator('[data-load-graph="ram"] [data-line]');
  await expect(lines).toHaveCount(2);
  await expect(machine.locator('[data-load-graph="cpu"] [data-line]')).toHaveCount(2);

  // The pointer reads both graphs at one moment.
  const plot = (await machine.locator('[data-load-graph="ram"] [data-load-plot]').boundingBox())!;
  const pointAt = (minutesAgo: number): Promise<void> =>
    page.mouse.move(plot.x + plot.width * (1 - minutesAgo / 1440), plot.y + plot.height / 2);
  const tip = machine.locator('[data-load-tip]');
  await pointAt(120);
  await expect(machine.locator('[data-crosshair]')).toHaveCount(2);
  await expect(tip).toHaveText(/^\s*\d\d:\d\d\s*\d+%\s*RAM\s*\d+%\s*CPU\s*$/);
  // It was off from 300 to 210 minutes before the mock started, which is up to an hour ago.
  await pointAt(270);
  await expect(tip).toContainText('No readings');

  await machines.getByRole('radio', { name: 'Last hour' }).check({ force: true });
  await expect(lines).toHaveCount(1);
  await expect(ram).toHaveText(/ · highest [45]\d% at \d\d:\d\d$/);

  await page.keyboard.press('Escape');
  await expect(machines).toBeHidden();
  await expect(chip).toBeFocused();
});

test('the machines keep the order they were dragged into, on the bar too, after a reload', async ({
  page,
}) => {
  await openApp(page);
  const ubuntu = await pairUbuntu(page);
  const onBar = () =>
    barMachines(page).evaluateAll((els) => els.map((el) => el.getAttribute('data-bar-machine')));
  await expect(barMachines(page)).toHaveCount(2);
  const [thisPc] = await onBar();
  expect(await onBar()).toEqual([thisPc, ubuntu]);

  const machines = windowOf(page);
  const rows = machines.locator('[data-machine-row]');
  const inWindow = () =>
    rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-machine-row')));
  await barMachines(page).first().click();
  await opened(machines);
  expect(await inWindow()).toEqual([thisPc, ubuntu]);

  const from = (await rows.nth(1).locator('[data-grip]').boundingBox())!;
  const to = (await rows.nth(0).boundingBox())!;
  const x = from.x + from.width / 2;
  await page.mouse.move(x, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, to.y + to.height / 4, { steps: 8 });
  await expect(page.locator('[data-drag-ghost]')).toHaveText('Ubuntu');
  await expect.poll(inWindow).toEqual([ubuntu, thisPc]);
  await expect.poll(onBar).toEqual([ubuntu, thisPc]);
  await page.mouse.up();
  await expect(page.locator('[data-drag-ghost]')).toHaveCount(0);
  // The press ended as a drag: This PC is still the one on show.
  await expect(machines.getByRole('region', { name: 'This PC' })).toBeVisible();
  await expect
    .poll(async () => (await serviceCall<{ value: unknown }>('uiState.get', { key: ORDER })).value)
    .toEqual([ubuntu, thisPc]);

  await page.reload();
  await barMachines(page).first().click();
  await opened(machines);
  expect(await inWindow()).toEqual([ubuntu, thisPc]);
  await page.keyboard.press('Escape');
  await expect(machines).toBeHidden();
  // A browser has no keychain for Ubuntu's token, so it is locked now and off the bar. Removed and
  // paired again, it has its place back.
  await serviceCall('machines.remove', { machineId: ubuntu, revoke: true });
  await pairUbuntu(page);
  await expect.poll(onBar).toEqual([ubuntu, thisPc]);
});

/**
 * Every way the window could be untidy, as readable lines (none: tidy): it or
 * something in it sticks out, two things lie over each other, or something
 * can't be brought into sight.
 */
const untidy = (machines: Locator): Promise<string[]> =>
  machines.evaluate((root): string[] => {
    const out: string[] = [];
    type Box = { left: number; top: number; right: number; bottom: number };
    const cut = (a: Box, b: Box): Box => ({
      left: Math.max(a.left, b.left),
      top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right),
      bottom: Math.min(a.bottom, b.bottom),
    });
    const within = (a: Box, b: Box): boolean =>
      a.left >= b.left - 1 &&
      a.right <= b.right + 1 &&
      a.top >= b.top - 1 &&
      a.bottom <= b.bottom + 1;
    const app: Box = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    if (!within(root.getBoundingClientRect(), app)) out.push('the window sticks out of the app');

    /** Where `el` shows what is in it: the window and the panes that scroll cut it off. */
    const frame = (el: Element): Box => {
      let box = app;
      for (let e: Element | null = el; e && root.contains(e); e = e.parentElement)
        if (getComputedStyle(e).overflowY !== 'visible') box = cut(box, e.getBoundingClientRect());
      return box;
    };

    /** Each piece of text, with a box for every line of it, and each button. */
    const things: { name: string; el: Element; boxes: () => Box[] }[] = [];
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) {
      const el = texts.currentNode.parentElement!;
      const name = texts.currentNode.textContent!.trim();
      if (!name || el.closest('.sr-only')) continue;
      const range = document.createRange();
      range.selectNodeContents(texts.currentNode);
      things.push({ name, el, boxes: () => [...range.getClientRects()] });
    }
    for (const el of root.querySelectorAll('button'))
      things.push({
        name: `the button ${el.textContent.trim()}`,
        el,
        boxes: () => [el.getBoundingClientRect()],
      });

    const shown = things.map((t) => ({ ...t, seen: t.boxes().map((b) => cut(b, frame(t.el))) }));
    shown.forEach((a, i) => {
      for (const b of shown.slice(i + 1)) {
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const over = a.seen.some((p) =>
          b.seen.some((q) => {
            const both = cut(p, q);
            return both.right - both.left > 1 && both.bottom - both.top > 1;
          }),
        );
        if (over) out.push(`"${a.name}" and "${b.name}" lie over each other`);
      }
    });

    for (const pane of [root, ...root.querySelectorAll('*:not(.sr-only)')]) {
      const { overflowX, overflowY } = getComputedStyle(pane);
      const what = `"${pane.textContent.trim().slice(0, 30)}…"`;
      if (overflowX === 'auto' && pane.scrollWidth > pane.clientWidth + 1)
        out.push(`${what} scrolls sideways`);
      // A script could scroll it, nobody else.
      if (/hidden|clip/.test(overflowY) && pane.scrollHeight > pane.clientHeight + 1)
        out.push(`${what} is cut off`);
    }

    for (const { name, el, boxes } of things) {
      el.scrollIntoView({ block: 'center' });
      for (const box of boxes()) {
        const hit = document.elementFromPoint(
          (box.left + box.right) / 2,
          (box.top + box.bottom) / 2,
        );
        if (!within(box, frame(el)) || !el.contains(hit)) out.push(`"${name}" is never seen whole`);
      }
    }
    for (const plot of root.querySelectorAll('[data-load-plot]')) {
      plot.scrollIntoView({ block: 'center' });
      const box = plot.getBoundingClientRect();
      if (!within(box, frame(plot))) out.push('a graph is never seen whole');
      if (box.width < 250 || box.height < 90)
        out.push(`a graph has only ${Math.round(box.width)}×${Math.round(box.height)} px`);
    }
    return out;
  });

for (const { width, height, percent } of [
  { width: 1000, height: 700, percent: 100 },
  // The smallest the app's window gets.
  { width: 720, height: 480, percent: 100 },
  { width: 1000, height: 700, percent: 150 },
  { width: 720, height: 480, percent: 150 },
])
  test(`the window fits at ${width}×${height} and ${percent} %`, async ({ page }) => {
    await openApp(page);
    await pairUbuntu(page);
    await page.setViewportSize({ width, height });
    if (percent === 150) await enlarge(page);
    // The bar may have no room for a machine there: by its command.
    await page.keyboard.press('ControlOrMeta+k');
    await page.keyboard.type('machines');
    await page.getByRole('option', { name: 'Machines', exact: true }).click();
    const machines = windowOf(page);
    await opened(machines);
    await machines.getByRole('option', { name: /^Ubuntu: RAM \d+%, CPU \d+%$/ }).click();
    const machine = machines.getByRole('region', { name: 'Ubuntu' });
    await expect(machine.locator('[data-line]')).toHaveCount(4);
    await expect(machine.locator('[data-machine-facts]')).toHaveText(/Ping\s*\d+ ms/);
    await page.screenshot({ path: `test-results/machines-${width}-${percent}.png` });
    expect(await untidy(machines)).toEqual([]);
  });
