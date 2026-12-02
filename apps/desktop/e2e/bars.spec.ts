/**
 * The top and bottom bars stay tidy with several running agents: the tabs, the
 * chat header's rows, the running-agents strip and the usage chips never spill
 * out of their boxes or overlap, at a narrow window and a normal one. The tab
 * strip and the running-agents list scroll by dragging and by the mouse wheel.
 */
import { expect, test, type Page } from '@playwright/test';
import { chatRow, markAllSeen, openApp, resetTabs, serviceCall } from './helpers';

/**
 * Chats no other spec uses, each with a dev server running, shared by the tests
 * here: few, as every chat touched moves up the chat list other specs read.
 */
const AGENTS = ['session-940', 'session-941', 'session-942', 'session-943'];

test.beforeEach(async () => {
  await markAllSeen();
  await resetTabs();
});
// Ends only these chats: other specs' live chats stay live (ending one makes its
// next message ask "Continue this chat here?").
test.afterAll(async () => {
  for (const sessionId of AGENTS) await serviceCall('chat.end', { sessionId });
  await markAllSeen();
  await resetTabs();
});

/** Opens each chat in a tab, starting its dev server unless an earlier test did. */
const startAgents = async (page: Page): Promise<void> => {
  const { items } = await serviceCall<{ items: { sessionId: string; runningTasks?: number }[] }>(
    'sessions.list',
    { place: { kind: 'running' }, limit: 200 },
  );
  const composer = page.getByRole('textbox', { name: 'Message' });
  for (const id of AGENTS) {
    await (await chatRow(page, id)).click();
    const tab = page.getByRole('tab', { selected: true });
    await expect(tab).toHaveAttribute('data-tab', id);
    if (!items.some((s) => s.sessionId === id && (s.runningTasks ?? 0) > 0)) {
      await composer.fill('Start the dev server');
      await composer.press('Enter');
    }
    await expect(tab).toContainText('1 running');
  }
  const strip = page.getByRole('list', { name: 'Running agents' });
  await expect
    .poll(() => strip.getByRole('listitem').filter({ hasText: 'running' }).count())
    .toBeGreaterThanOrEqual(AGENTS.length);
};

/** Long text where a title, a project or a machine name could be long. */
const lengthen = (page: Page) =>
  page.evaluate(() => {
    const long = (el: Element | null | undefined, text: string): void => {
      if (el) el.textContent = text;
    };
    const title = 'A very long chat title that keeps going well past any box it sits in';
    long(document.querySelector('[aria-label="Running agents"] li button span.truncate'), title);
    long(document.querySelector('[role="tab"] span.truncate'), title);
    long(document.querySelector('#chat-panel header h1'), title);
  });

/** Every way the bars could be untidy, as readable lines (none: tidy). */
const untidy = (page: Page) =>
  page.evaluate((): string[] => {
    const out: string[] = [];
    const label = (el: Element): string =>
      el.getAttribute('aria-label') ??
      el.getAttribute('data-chat-key') ??
      (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
    const shown = (r: DOMRect): boolean => r.width > 0 && r.height > 0;
    /** Its content takes no more width than it has. */
    const fits = (what: string, el: Element | null): void => {
      if (!(el instanceof HTMLElement)) return;
      if (el.scrollWidth > el.clientWidth + 1)
        out.push(`${what} "${label(el)}" overflows: ${el.scrollWidth} > ${el.clientWidth}`);
    };
    /** Its children sit inside its box. */
    const holds = (what: string, el: Element | null): void => {
      if (!el) return;
      const box = el.getBoundingClientRect();
      for (const child of el.children) {
        const r = child.getBoundingClientRect();
        if (!shown(r)) continue;
        if (r.left < box.left - 1 || r.right > box.right + 1)
          out.push(`${what} "${label(el)}": "${label(child)}" sticks out`);
      }
    };
    /** No two siblings overlap (a row that wraps puts some on a line of their own). */
    const apart = (what: string, els: Element[]): void => {
      const boxes = els
        .map((e) => [e, e.getBoundingClientRect()] as const)
        .filter(([, r]) => shown(r));
      boxes.forEach(([a, ra], i) => {
        for (const [b, rb] of boxes.slice(i + 1)) {
          const across = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
          const down = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
          if (across > 1 && down > 1) out.push(`${what}: "${label(a)}" and "${label(b)}" overlap`);
        }
      });
    };
    const all = (selector: string): Element[] => [...document.querySelectorAll(selector)];

    // Top: the tabs and the buttons beside them.
    const tablist = document.querySelector('[role="tablist"]');
    const tabsBar = tablist?.parentElement ?? null;
    fits('tabs bar', tabsBar);
    holds('tabs bar', tabsBar);
    apart('tabs bar', tabsBar ? [...tabsBar.children] : []);
    const tabs = tablist ? [...tablist.children] : [];
    apart('tabs', tabs);
    for (const tab of tabs) {
      fits('tab', tab);
      holds('tab', tab);
    }
    for (const tab of all('[role="tab"]')) {
      fits('tab button', tab);
      holds('tab button', tab);
    }

    // The chat header's rows.
    for (const row of all('#chat-panel header > div')) {
      fits('header row', row);
      holds('header row', row);
      apart('header row', [...row.children]);
    }

    // Bottom: the strip, its chips and the usage chips.
    const footer = document.querySelector('footer');
    fits('strip', footer);
    holds('strip', footer);
    apart('strip', footer ? [...footer.children] : []);
    const items = all('[aria-label="Running agents"] > li');
    apart('agent chips', items);
    for (const chip of all('[aria-label="Running agents"] > li > button')) {
      fits('agent chip', chip);
      holds('agent chip', chip);
    }
    const usage = all('footer button[aria-label^="Usage"]');
    apart('usage chips', usage);
    for (const chip of usage) {
      fits('usage chip', chip);
      holds('usage chip', chip);
    }
    return out;
  });

for (const size of [
  { width: 1000, height: 700 },
  { width: 1400, height: 900 },
]) {
  test(`the bars stay tidy at ${size.width}×${size.height}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(size);
    await openApp(page);
    await startAgents(page);
    await expect(page.locator('footer button[aria-label^="Usage"]').first()).toBeVisible();
    await page.screenshot({ path: `test-results/bars-${size.width}.png` });
    // A narrow header (here at 1000 px) hides the auth label and the version; an icon carries them.
    const details = page.locator('#chat-panel header').getByRole('img', {
      name: /^Account and version: .*subscription · claude /,
    });
    if (size.width === 1000) await expect(details).toBeVisible();
    else await expect(details).toBeHidden();
    expect(await untidy(page)).toEqual([]);
    await lengthen(page);
    expect(await untidy(page)).toEqual([]);
  });
}

test('the running-agents strip and the tabs scroll by drag and by wheel', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1000, height: 700 });
  await openApp(page);
  await startAgents(page);
  // A chat with no agent is the active tab: a click on any chip or other tab changes it.
  const quiet = 'session-939';
  await (await chatRow(page, quiet)).click();
  const active = page.getByRole('tab', { selected: true });
  await expect(active).toHaveAttribute('data-tab', quiet);

  for (const [name, list, item] of [
    [
      'strip',
      page.getByRole('list', { name: 'Running agents' }),
      page.getByRole('list', { name: 'Running agents' }).getByRole('button').first(),
    ],
    ['tabs', page.getByRole('tablist', { name: 'Open chats' }), page.getByRole('tab').first()],
  ] as const) {
    const scroll = () => list.evaluate((el) => el.scrollLeft);
    const room = await list.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(room, `${name} overflows`).toBeGreaterThan(40);
    await list.evaluate((el) => (el.scrollLeft = 0));

    // A drag scrolls, and does not open the chat it started on.
    const box = (await item.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 30, box.y + box.height / 2, { steps: 3 });
    await page.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect.poll(scroll, `${name} drags`).toBeGreaterThan(20);
    await expect(active).toHaveAttribute('data-tab', quiet);

    // The mouse wheel scrolls it sideways.
    const before = await scroll();
    await page.mouse.move(box.x + 10, box.y + box.height / 2);
    await page.mouse.wheel(0, -400);
    await expect.poll(scroll, `${name} wheels`).toBeLessThan(before);
  }

  // A plain click still opens a chat.
  const first = page.getByRole('list', { name: 'Running agents' }).getByRole('button').first();
  await first.evaluate((el) => el.scrollIntoView({ inline: 'nearest' }));
  await first.click();
  await expect(active).not.toHaveAttribute('data-tab', quiet);
});
