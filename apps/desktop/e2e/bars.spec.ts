/**
 * The top and bottom bars stay tidy with several running agents: the tabs, the
 * chat header's rows and what is on the bottom bar never spill out of their
 * boxes or overlap, at a narrow window and a normal one, with every item on the
 * bottom bar too. The tabs and the running agents scroll by dragging and by the
 * mouse wheel, and a drag on a tab, an agent or an item of the bottom bar moves it.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import pkg from '../package.json' with { type: 'json' };
import { MOCK_PORT, MOCK_TOKEN, REMOTE_MOCK_PORT, REMOTE_PAIRING_CODE } from './env';
import { chatRow, markAllSeen, openApp, pairUbuntu, resetTabs, serviceCall } from './helpers';

/**
 * Chats no other spec uses, each with a dev server running, shared by the tests
 * here: few, as every chat touched moves up the chat list other specs read.
 */
const AGENTS = ['session-940', 'session-941', 'session-942', 'session-943'];

/** `uiState` key of the agents' dragged order (`AGENTS_ORDER_KEY`); null: the automatic order. */
const ORDER = 'agents.order';

/** `uiState` key of the bottom bar's arrangement (`BOTTOM_BAR_KEY`); null: as at first. */
const BAR = 'bottomBar';
const arrange = (value: { left: string[]; right?: string[] } | null): Promise<unknown> =>
  serviceCall('uiState.set', { key: BAR, value });
/** As at first, and the running agents beside the machines. */
const WITH_AGENTS = { left: ['machines', 'agents'] };

test.beforeEach(async () => {
  await markAllSeen();
  await resetTabs();
  await serviceCall('uiState.set', { key: ORDER, value: null });
  await arrange(WITH_AGENTS);
});
// Ends only these chats: other specs' live chats stay live (ending one makes its
// next message ask "Continue this chat here?").
test.afterAll(async () => {
  for (const sessionId of AGENTS) await serviceCall('chat.end', { sessionId });
  await markAllSeen();
  await resetTabs();
  await serviceCall('uiState.set', { key: ORDER, value: null });
  await arrange(null);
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
      // A try after a failed one finds them just ended (`afterAll`), and is asked first.
      const goOn = page.getByRole('button', { name: 'Continue here' });
      await expect(tab.filter({ hasText: '1 running' }).or(goOn)).toBeVisible();
      if (await goOn.isVisible()) await goOn.click();
    }
    await expect(tab).toContainText('1 running');
  }
  const agents = page.getByRole('list', { name: 'Running agents' });
  await expect
    .poll(() => agents.getByRole('listitem').filter({ hasText: 'running' }).count())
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
    const holds = (
      what: string,
      el: Element | null,
      children = [...(el?.children ?? [])],
    ): void => {
      if (!el) return;
      const box = el.getBoundingClientRect();
      for (const child of children) {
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

    // Bottom: the bar, its items and what is in them. What gave way, and the samples the bar
    // measures by, lie unseen over the rest.
    const seen = (el: Element): boolean => getComputedStyle(el).visibility !== 'hidden';
    const seenIn = (el: Element | null): Element[] => [...(el?.children ?? [])].filter(seen);
    const footer = document.querySelector('footer');
    holds('bottom bar', footer, seenIn(footer));
    apart('bottom bar', seenIn(footer));
    for (const item of all('footer > [data-bar-item]').filter(seen)) {
      holds('bar item', item, seenIn(item));
      apart('bar item', seenIn(item));
    }
    for (const button of all('footer > [data-bar-item] > button').filter(seen)) {
      fits('bar button', button);
      holds('bar button', button);
      apart('bar button', [...button.children]);
    }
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
    // The panel of "⋯", while it is open: a row for each item that gave way.
    for (const row of all('[role="dialog"][aria-label="More on the bar"] > *')) {
      fits('row of "⋯"', row);
      apart('row of "⋯"', [...row.children]);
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
    await expect(details).toBeVisible();
    expect(await untidy(page)).toEqual([]);
    await lengthen(page);
    expect(await untidy(page)).toEqual([]);
  });
}

test('the running agents and the tabs scroll by drag and by wheel', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1000, height: 700 });
  await openApp(page);
  await startAgents(page);
  // A chat with no agent is the active tab: a click on any chip or other tab changes it.
  const quiet = 'session-939';
  await (await chatRow(page, quiet)).click();
  const active = page.getByRole('tab', { selected: true });
  await expect(active).toHaveAttribute('data-tab', quiet);

  const agents = page.getByRole('list', { name: 'Running agents' });
  const tablist = page.getByRole('tablist', { name: 'Open chats' });
  for (const [name, list] of [
    ['agents', agents],
    ['tabs', tablist],
  ] as const) {
    const scroll = () => list.evaluate((el) => el.scrollLeft);
    const room = await list.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(room, `${name} overflows`).toBeGreaterThan(40);
    await list.evaluate((el) => (el.scrollLeft = 0));
    // Chips reorder in place; tabs are dragged between editor groups (`[data-drag-tab]`).
    const first = list
      .locator(name === 'agents' ? '[data-reorder-key]' : '[data-drag-tab]')
      .first();
    const box = (await first.boundingBox())!;
    const y = box.y + box.height / 2;

    if (name === 'agents') {
      // A drag on the space between two chips scrolls them.
      const next = (await list.locator('[data-reorder-key]').nth(1).boundingBox())!;
      const x = (box.x + box.width + next.x) / 2;
      const hit = await page.evaluate(
        ([px, py]) => document.elementFromPoint(px!, py!)?.getAttribute('aria-label'),
        [x, y],
      );
      expect(hit, 'the press lands between the chips').toBe('Running agents');
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x - 30, y, { steps: 3 });
      await page.mouse.move(x - 120, y, { steps: 5 });
      await page.mouse.up();
      await expect.poll(scroll, `${name} drags`).toBeGreaterThan(20);
    } else {
      // A tab held at the side of the tabs scrolls them until released.
      const side = (await list.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(side.x + side.width - 4, y, { steps: 10 });
      await expect(page.locator('[data-drag-ghost]')).toHaveCount(1);
      await expect
        .poll(scroll, `${name} scrolls while a tab is held at its side`)
        .toBeGreaterThan(20);
      // Esc drops the drag: the tab stays where it was.
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await expect(page.locator('[data-drag-ghost]')).toHaveCount(0);
    }
    // Neither opened the chat it started on.
    await expect(active).toHaveAttribute('data-tab', quiet);

    // The mouse wheel scrolls it sideways.
    const before = await scroll();
    await page.mouse.move(box.x + 10, y);
    await page.mouse.wheel(0, -400);
    await expect.poll(scroll, `${name} wheels`).toBeLessThan(before);
  }

  // A plain click still opens a chat.
  const first = agents.getByRole('button').first();
  await first.evaluate((el) => el.scrollIntoView({ inline: 'nearest' }));
  await first.click();
  await expect(active).not.toHaveAttribute('data-tab', quiet);
});

/**
 * Text for screen readers only is `absolute`. The names of the machine icons on
 * chips scrolled out of the strip, and the reason in a machine's heading far down
 * the places, once stretched the page: page scrollbars around the whole window.
 */
test('what is scrolled out of sight never makes the page scroll', async ({ page }) => {
  test.setTimeout(120_000);
  // The icons only show with a second machine. Paired outside the UI, it has no token
  // there: its heading says why it is off ("Pair again").
  const { machine } = await serviceCall<{ machine: { id: string } }>('machines.pair', {
    address: '127.0.0.1',
    port: REMOTE_MOCK_PORT,
    code: REMOTE_PAIRING_CODE,
    deviceName: 'e2e',
  });
  try {
    await page.setViewportSize({ width: 1000, height: 700 });
    await openApp(page);
    await startAgents(page);
    // An open chat hides the places in a window this narrow.
    await page.getByRole('button', { name: 'Show places' }).click();

    // Both have content past the window's edges.
    const strip = page.getByRole('list', { name: 'Running agents' });
    await expect(strip.locator('[data-machine-icon]').nth(AGENTS.length - 1)).toBeAttached();
    expect(await strip.evaluate((el) => el.scrollWidth)).toBeGreaterThan(1000);
    const heading = page
      .getByRole('navigation', { name: 'Places' })
      .getByRole('group', { name: 'Ubuntu' });
    await expect(heading.getByText('(Pair again)')).toBeAttached();
    expect((await heading.boundingBox())!.y).toBeGreaterThan(700);

    const size = await page.evaluate(() => {
      const { scrollWidth, scrollHeight } = document.documentElement;
      return { width: scrollWidth, height: scrollHeight };
    });
    expect(size).toEqual({ width: 1000, height: 700 });
  } finally {
    await serviceCall('machines.remove', { machineId: machine.id, revoke: true });
  }
});

test('a tab drags to a new place and keeps it after a reload', async ({ page }) => {
  const ids = ['session-936', 'session-937', 'session-938'] as const;
  await serviceCall('uiState.set', { key: 'tabs', value: { open: ids, active: ids[2] } });
  await openApp(page);
  const order = () =>
    page.getByRole('tab').evaluateAll((els) => els.map((el) => el.getAttribute('data-tab')));
  await expect.poll(order).toEqual(ids);
  const active = page.getByRole('tab', { selected: true });
  await expect(active).toHaveAttribute('data-tab', ids[2]);

  // The first tab, dragged past the middle of the last one, goes after it (a mark shows where).
  const from = (await page.locator(`[role="tab"][data-tab="${ids[0]}"]`).boundingBox())!;
  const to = (await page.locator(`[data-drag-tab$="/${ids[2]}"]`).boundingBox())!;
  const y = from.y + from.height / 2;
  await page.mouse.move(from.x + from.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width * 0.75, y, { steps: 10 });
  await expect(page.locator('[data-drop-mark]')).toBeVisible();
  await page.mouse.up();
  await expect.poll(order).toEqual([ids[1], ids[2], ids[0]]);
  // The dragged tab comes to the front, as in VS Code.
  await expect(active).toHaveAttribute('data-tab', ids[0]);
  await expect
    .poll(async () => {
      const { value } = await serviceCall<{ value: { open: string[] } }>('uiState.get', {
        key: 'tabs',
      });
      return value.open.map((k) => k.split('/').pop());
    })
    .toEqual([ids[1], ids[2], ids[0]]);

  await openApp(page);
  await expect.poll(order).toEqual([ids[1], ids[2], ids[0]]);
});

test('a running agent drags to a new place among them and keeps it after a reload', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openApp(page);
  await startAgents(page);
  const quiet = 'session-939';
  await (await chatRow(page, quiet)).click();
  const active = page.getByRole('tab', { selected: true });
  await expect(active).toHaveAttribute('data-tab', quiet);
  // Turns that are still finishing would re-sort the agents under the drag.
  await markAllSeen();

  const agents = page.getByRole('list', { name: 'Running agents' });
  const chips = agents.locator('[data-reorder-key]');
  const keys = () =>
    chips.evaluateAll((els) => els.map((el) => el.getAttribute('data-reorder-key')));
  await agents.evaluate((el) => (el.scrollLeft = 0));
  const [a, b] = await keys();
  const from = (await chips.nth(0).boundingBox())!;
  const to = (await chips.nth(1).boundingBox())!;
  const y = from.y + from.height / 2;
  await page.mouse.move(from.x + from.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width * 0.75, y, { steps: 10 });
  await expect.poll(async () => (await keys()).slice(0, 2)).toEqual([b, a]);
  await page.mouse.up();
  await expect(active).toHaveAttribute('data-tab', quiet);
  // What is saved is all of them as shown.
  const shown = await keys();
  await expect
    .poll(async () => (await serviceCall<{ value: unknown }>('uiState.get', { key: ORDER })).value)
    .toEqual(shown);

  await openApp(page);
  await expect.poll(async () => (await keys()).slice(0, 2)).toEqual([b, a]);
});

test.describe('the bottom bar with everything on it', () => {
  /** A chat of the mock's sample project, a git repository with a `dev` script. */
  const IN_GIT = 'session-947';
  const EVERYTHING = {
    left: ['machines', 'agentCounts', 'agents', 'connection', 'power', 'git'],
    right: ['scheduled', 'spend', 'forecast', 'updates', 'processes', 'limits', 'stopAll'],
  };
  const SCALE = 'interface.scale';

  /** The bar as at first again, and nothing left of what `fill` made. */
  const empty = async (): Promise<void> => {
    await serviceCall('uiState.set', { key: SCALE, value: 1 });
    const { items } = await serviceCall<{ items: { id: string }[] }>('scheduled.list', {});
    for (const { id } of items) await serviceCall('scheduled.cancel', { id });
    const { runs } = await serviceCall<{ runs: { runId: string }[] }>('processes.all', {});
    for (const { runId } of runs) await serviceCall('processes.stop', { runId });
    await expect
      .poll(async () => {
        const now = await serviceCall<{ runs: { state: string }[] }>('processes.all', {});
        return now.runs.filter((r) => r.state !== 'ended').length;
      })
      .toBe(0);
    for (const { runId } of runs) await serviceCall('processes.dismiss', { runId });
    const machines = await serviceCall<{ id: string }[]>('machines.list', {});
    for (const m of machines)
      await serviceCall('machines.remove', { machineId: m.id, revoke: true });
  };
  test.beforeEach(empty);
  test.afterEach(empty);

  /** Something to show in every item but Updates: Ubuntu on a plug, a process, a message for later. */
  const fill = async (page: Page): Promise<void> => {
    await pairUbuntu(page, { power: true });
    await serviceCall('processes.start', {
      sessionId: IN_GIT,
      folder: '',
      entry: { kind: 'script', file: 'package.json', name: 'dev' },
      cols: 80,
      rows: 24,
    });
    await serviceCall('scheduled.create', {
      sessionId: IN_GIT,
      text: 'Good morning, please carry on with the list',
      sendAt: Date.now() + 14 * 3_600_000,
    });
  };

  const inWindow = async (page: Page, el: Locator): Promise<void> => {
    const box = (await el.boundingBox())!;
    const { width, height } = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
  };

  const enlarge = async (page: Page): Promise<void> => {
    for (let i = 0; i < 5; i++) await page.keyboard.press('ControlOrMeta+Equal');
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
      .toBe('25.5px');
  };

  /**
   * Tidy, "Stop all work" within reach, and all that gave way in "⋯", which fits
   * too. `bottom`: only the bottom bar (enlarged in a small window, a chat's
   * header has no room for its last button).
   */
  const check = async (page: Page, bar: Locator, o: { bottom?: boolean } = {}): Promise<void> => {
    const faults = async (): Promise<string[]> =>
      (await untidy(page)).filter((line) => !o.bottom || !line.startsWith('header row'));
    expect(await faults()).toEqual([]);
    expect(await bar.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    await inWindow(page, bar.getByRole('button', { name: 'Stop all work' }));
    const away = await bar
      .locator(':scope > [data-bar-item][data-folded]')
      .evaluateAll((els) => els.filter((el) => el.childElementCount > 0).length);
    const more = bar.getByRole('button', { name: /^More on the bar/ });
    await expect(more).toHaveCount(away > 0 ? 1 : 0);
    if (away === 0) return;
    await more.click();
    const panel = page.getByRole('dialog', { name: 'More on the bar' });
    await expect(panel).toBeVisible();
    await inWindow(page, panel);
    expect(await faults()).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
  };

  test('it stays tidy at 1000 and 1400 px, and both at 150 %', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1400, height: 900 });
    await arrange(EVERYTHING);
    await openApp(page);
    await fill(page);
    await startAgents(page);
    await (await chatRow(page, IN_GIT)).click();
    const bar = page.locator('footer');
    // All of it is in the page, also what gave way.
    await expect(bar.locator('[data-bar-machine]')).toHaveCount(2);
    for (const item of [...EVERYTHING.left, ...EVERYTHING.right].filter((i) => i !== 'updates'))
      await expect(bar.locator(`[data-bar-item="${item}"] > *`), item).not.toHaveCount(0);
    await page.screenshot({ path: 'test-results/bar-full-1400.png' });
    await check(page, bar);

    await page.setViewportSize({ width: 1000, height: 700 });
    await page.screenshot({ path: 'test-results/bar-full-1000.png' });
    await check(page, bar);

    await page.setViewportSize({ width: 1400, height: 900 });
    await enlarge(page);
    await page.screenshot({ path: 'test-results/bar-full-150.png' });
    await check(page, bar);

    await page.setViewportSize({ width: 1000, height: 700 });
    await page.screenshot({ path: 'test-results/bar-full-1000-150.png' });
    await check(page, bar, { bottom: true });
  });

  test('an update fits in "⋯", also once its download failed', async ({ page }) => {
    // Stand in for the desktop shell: it finds an update, and can't download it.
    await page.addInitScript(
      ({ port, token, version }) => {
        Object.assign(window, {
          isTauri: true,
          __TAURI_INTERNALS__: {
            transformCallback: () => 1,
            unregisterCallback: () => {},
            metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
            invoke: async (cmd: string) => {
              if (cmd === 'service_connection')
                return { port, token, serviceVersion: version, appVersion: version };
              if (cmd === 'install_kind') return 'windows';
              if (cmd === 'plugin:updater|check')
                return { rid: 1, currentVersion: version, version: '99.0.0' };
              if (cmd === 'plugin:updater|download') throw new Error('not found');
              if (cmd === 'plugin:event|listen') return 1;
              return null;
            },
          },
        });
      },
      { port: MOCK_PORT, token: MOCK_TOKEN, version: pkg.version },
    );
    await arrange(EVERYTHING);
    await openApp(page);
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await page
      .getByRole('navigation', { name: 'Places' })
      .getByRole('button', { name: 'Settings' })
      .click();
    await settings.getByRole('tab', { name: 'Updates' }).click();
    await settings.getByRole('button', { name: 'Check for updates' }).click();
    await expect(settings.getByText('Threadgarden 99.0.0 is available.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settings).toBeHidden();

    // The smallest window there is, with the interface enlarged.
    await page.setViewportSize({ width: 720, height: 480 });
    await enlarge(page);
    const bar = page.locator('footer');
    await expect(bar.locator('[data-bar-item="updates"][data-folded] > *')).toHaveCount(1);
    await check(page, bar, { bottom: true });

    await bar.getByRole('button', { name: /^More on the bar/ }).click();
    const panel = page.getByRole('dialog', { name: 'More on the bar' });
    await panel.getByRole('button', { name: 'Restart to update' }).click();
    // It asks first when it would stop a chat (other specs leave some running); the panel makes way.
    const failed = bar.locator('[data-bar-item="updates"] [role="alert"]');
    const go = page.getByRole('button', { name: 'Update and restart' });
    await expect(go.or(failed)).toHaveCount(1);
    if (await go.isVisible()) await go.click();
    await expect(failed).toHaveCount(1);
    await expect(panel).toHaveCount(0);
    await check(page, bar, { bottom: true });
    await bar.getByRole('button', { name: /^More on the bar/ }).click();
    await page.screenshot({ path: 'test-results/bar-more-update.png' });
    await expect(panel.getByRole('button', { name: 'Dismiss update notice' })).toBeInViewport({
      ratio: 1,
    });
  });
});

test('an item of the bottom bar drags to the other side and is still there after a reload', async ({
  page,
}) => {
  await arrange(null);
  await openApp(page);
  const bar = page.locator('footer');
  /** What is on the bar from the left, the free space as "|". */
  const items = () =>
    bar
      .locator(':scope > [data-bar-item], :scope > [data-bar-space]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-bar-item') ?? '|'));
  const before = ['machines', '|', 'updates', 'processes', 'limits', 'stopAll'];
  await expect.poll(items).toEqual(before);
  const usage = bar.locator('button[aria-label^="Usage"]').first();
  await expect(usage).toBeVisible();

  const from = (await usage.boundingBox())!;
  const space = (await bar.locator('[data-bar-space]').boundingBox())!;
  const y = from.y + from.height / 2;
  await page.mouse.move(from.x + from.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(space.x + space.width / 4, y, { steps: 10 });
  const after = ['machines', 'limits', '|', 'updates', 'processes', 'stopAll'];
  await expect.poll(items).toEqual(after);
  await page.mouse.up();
  // The press ended as a drag: it opens nothing.
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (await serviceCall<{ value: { left?: string[] } | null }>('uiState.get', { key: BAR }))
          .value?.left,
    )
    .toEqual(['machines', 'limits']);

  await openApp(page);
  await expect.poll(items).toEqual(after);
});
