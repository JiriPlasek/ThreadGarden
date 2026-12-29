import { expect, type Locator, type Page } from '@playwright/test';
import {
  FAKE_PLUG,
  FAKE_SWITCH_PASSWORD,
  FAKE_SWITCH_PORT,
  MOCK_PORT,
  MOCK_TOKEN,
  PHONE_MOCK_PORT,
  PHONE_MOCK_TOKEN,
  REMOTE_LOCAL_PORT,
  REMOTE_LOCAL_TOKEN,
  REMOTE_MOCK_PORT,
  REMOTE_PAIRING_CODE,
} from './env';

/** Chats in the mock's history: 1,000 generated sessions plus one big one. */
export const MOCK_CHATS = 1001;

/** Budget multiplier for slower machines (`THREADGARDEN_PERF_SLACK`, CI sets 3 — ruling R3). */
export const slack = Number(process.env.THREADGARDEN_PERF_SLACK ?? 1);

/** Opens the app and waits until the mock's whole history is indexed and listed. */
export const openApp = async (page: Page): Promise<void> => {
  await page.goto('/');
  const places = page.getByRole('navigation', { name: 'Places' });
  await expect(places.locator('[title="Active chats"]')).toHaveText(String(MOCK_CHATS), {
    timeout: 60_000,
  });
};

/**
 * Waits until a dialog has finished opening. Dialogs zoom in from 95%, so a
 * slow runner measuring one mid-zoom reads it, or what's inside, at the wrong
 * size.
 */
export const opened = async (dialog: Locator): Promise<void> => {
  await expect(dialog).toBeVisible();
  await dialog.evaluate(async (el) => {
    await Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished));
  });
};

/** The interface at 150 %, by its keys. */
export const enlarge = async (page: Page): Promise<void> => {
  for (let i = 0; i < 5; i++) await page.keyboard.press('ControlOrMeta+Equal');
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
    .toBe('25.5px');
};

/** One request to a mock service over its WebSocket, from the test process. */
const mockCall = async <T>(
  port: number,
  token: string,
  method: string,
  params: unknown,
): Promise<T> => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, [`threadgarden.${token}`]);
  try {
    return await new Promise<T>((resolve, reject) => {
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
      ws.onerror = () => reject(new Error(`${method}: WebSocket error`));
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data)) as { id?: number; result?: T; error?: unknown };
        if (m.id !== 1) return;
        if (m.error) reject(new Error(`${method}: ${JSON.stringify(m.error)}`));
        else resolve(m.result as T);
      };
    });
  } finally {
    ws.close();
  }
};

/** One request to the main mock service (This PC). */
export const serviceCall = <T>(method: string, params: unknown): Promise<T> =>
  mockCall<T>(MOCK_PORT, MOCK_TOKEN, method, params);

/** One request to the phone's mock (answering like the phone's core), as the phone's screens. */
export const phoneCall = <T>(method: string, params: unknown): Promise<T> =>
  mockCall<T>(PHONE_MOCK_PORT, PHONE_MOCK_TOKEN, method, params);

/** One request to the remote mock service (Ubuntu) as its own desktop: for its `mock.*` methods. */
export const remoteCall = <T>(method: string, params: unknown): Promise<T> =>
  mockCall<T>(REMOTE_LOCAL_PORT, REMOTE_LOCAL_TOKEN, method, params);

/**
 * Nothing unread: a spec that ends right after a chat's turn finished leaves
 * it unread ("Your turn", counted under Needs you) in the shared mock, as the
 * window closed before the chat counted as seen. A spec can also end while a
 * turn it started still runs (it saw what it waited for mid-turn): that turn
 * ends first (at most 15 s), or it would turn unread afterwards. `call` picks
 * the mock: This PC's by default, `remoteCall` for Ubuntu's.
 */
export const markAllSeen = async (call: typeof serviceCall = serviceCall): Promise<void> => {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const running = await call<{ items: { status: string }[] }>('sessions.list', {
      place: { kind: 'running' },
      limit: 200,
    });
    if (!running.items.some((s) => s.status === 'working') || Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const { items } = await call<{ items: { sessionId: string }[] }>('sessions.list', {
    place: { kind: 'needsYou' },
    limit: 200,
  });
  for (const s of items) await call('chat.markSeen', { sessionId: s.sessionId });
};

/** No open tabs: the mock service keeps the tab layout between tests (`uiState`). */
export const resetTabs = async (): Promise<void> => {
  await serviceCall('uiState.set', { key: 'tabs', value: { open: [], active: null } });
};

/**
 * What must be true in the DOM for an interaction to count as done:
 * `selector` matches, and, when `keys` is given, the `data-key`s of the
 * elements matching `keysSelector` are exactly `keys`, in order.
 */
export type DoneWhen = { selector: string; keys?: string[]; keysSelector?: string };

type Armed = { trigger: 'click' | 'keydown'; done: DoneWhen | null };

/**
 * Prepares one in-page latency measurement. Starts at the `trigger` event's
 * own timestamp (when the browser created the click or key event), so the
 * test runner's messaging is not counted. It ends when the DOM reflects the
 * interaction (`done` holds after a mutation, checked in a MutationObserver
 * callback; `null`: once the `input` event's handlers and the microtasks they
 * queued have run), plus a forced style and layout pass, so rendering work
 * Svelte left to the browser is counted too. Waiting for the next frame is
 * not counted: that is the display's cadence, not the app's work.
 */
const arm = (page: Page, a: Armed) =>
  page.evaluate(({ trigger, done }) => {
    const w = window as unknown as { __threadgardenPerf?: Promise<number> };
    const holds = (d: DoneWhen): boolean => {
      if (!document.querySelector(d.selector)) return false;
      if (!d.keys) return true;
      const got = [...document.querySelectorAll(d.keysSelector ?? '[data-key]')].map((e) =>
        e.getAttribute('data-key'),
      );
      return got.length === d.keys.length && got.every((k, i) => k === d.keys![i]);
    };
    if (done && holds(done))
      throw new Error(`already done before the interaction: ${done.selector}`);
    w.__threadgardenPerf = new Promise<number>((resolve, reject) => {
      let t0: number | null = null;
      const finish = () => {
        void document.documentElement.offsetHeight; // style + layout
        resolve(performance.now() - t0!);
      };
      const timeout = setTimeout(() => reject(new Error('interaction never completed')), 10_000);
      window.addEventListener(
        trigger,
        (e) => {
          t0 = e.timeStamp;
          if (done) {
            const mo = new MutationObserver(() => {
              if (!holds(done)) return;
              mo.disconnect();
              clearTimeout(timeout);
              finish();
            });
            mo.observe(document.body, {
              subtree: true,
              childList: true,
              attributes: true,
              characterData: true,
            });
          } else {
            // After the input's own handlers (this window listener runs last)
            // and the microtasks they queued: Svelte flushes its updates in a
            // microtask queued before ours. Not a new task: Chrome may render
            // a frame first, and the wait for it is not the app's work.
            const settle = () => {
              void Promise.resolve()
                .then(() => undefined)
                .then(() => {
                  clearTimeout(timeout);
                  finish();
                });
            };
            window.addEventListener('input', settle, { once: true });
          }
        },
        { capture: true, once: true },
      );
    });
  }, a);

const result = (page: Page): Promise<number> =>
  page.evaluate(
    () => (window as unknown as { __threadgardenPerf: Promise<number> }).__threadgardenPerf,
  );

/** Milliseconds from a real click to `done` (see `arm`). */
export const timeClick = async (
  page: Page,
  click: () => Promise<void>,
  done: DoneWhen,
): Promise<number> => {
  await arm(page, { trigger: 'click', done });
  await click();
  return result(page);
};

/** Milliseconds from a real key press to `done`, or to the input settling when `done` is null. */
export const timeKey = async (
  page: Page,
  press: () => Promise<void>,
  done: DoneWhen | null,
): Promise<number> => {
  await arm(page, { trigger: 'keydown', done });
  await press();
  return result(page);
};

export const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

export const fmt = (xs: number[]): string => xs.map((x) => x.toFixed(1)).join(', ');

/**
 * `target` inside the chat list, scrolled into the DOM first: the list is virtual
 * (and has section headers), so anything further down is not rendered until the
 * list scrolls near it. Scrolls down a viewport at a time.
 */
const drawnInList = async (page: Page, target: Locator, what: string): Promise<Locator> => {
  const box = page.getByRole('region', { name: 'Chat list' }).getByRole('listbox');
  await expect(box).toBeVisible();
  // Find and scroll in one retry: the list can redraw in between, and the target then
  // leaves the drawn window again.
  await expect(async () => {
    if ((await target.count()) === 0) {
      await box.evaluate((el) => {
        // Past the end: start over, as a row that arrives late lands above where we scrolled to.
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) el.scrollTop = 0;
        else el.scrollTop += el.clientHeight * 0.8;
      });
      throw new Error(`${what} is not drawn`);
    }
    await target.scrollIntoViewIfNeeded({ timeout: 1_000 });
  }).toPass({ intervals: [50], timeout: 45_000 });
  return target;
};

/** The chat list row of `sessionId`, scrolled into the DOM first (see `drawnInList`). */
export const chatRow = (page: Page, sessionId: string): Promise<Locator> =>
  drawnInList(
    page,
    page
      .getByRole('region', { name: 'Chat list' })
      .locator(`[role="option"][data-session-id="${sessionId}"]`),
    `chat list row ${sessionId}`,
  );

/**
 * The chat list's first section header of `kind` ("hour", "day", …), scrolled into
 * the DOM first: how many chats sit in the sections above it depends on what earlier
 * specs touched, so it may start outside the drawn window.
 */
export const sectionHeader = (page: Page, kind: string): Promise<Locator> =>
  drawnInList(
    page,
    page
      .getByRole('region', { name: 'Chat list' })
      .locator(`[data-section-header="${kind}"]`)
      .first(),
    `chat list section header ${kind}`,
  );

/**
 * Settings → Machines (open in `settings`): selects the machine `name` in the
 * list and, given one, opens its `tab` (Connection, Power, Updates, Chats or
 * Phone). Returns the machine's detail under the list.
 */
export const openMachine = async (
  settings: Locator,
  name: string,
  tab?: 'Connection' | 'Power' | 'Memory' | 'Updates' | 'Chats' | 'Phone',
): Promise<Locator> => {
  const option = settings
    .getByRole('listbox', { name: 'Machines' })
    .getByRole('option', { name, exact: true });
  await option.click();
  await expect(option).toHaveAttribute('aria-selected', 'true');
  const detail = settings.getByRole('group', { name, exact: true });
  if (tab) {
    const t = detail.getByRole('tab', { name: tab, exact: true });
    await t.click();
    await expect(t).toHaveAttribute('aria-selected', 'true');
  }
  return detail;
};

/**
 * Pairs the remote mock, "Ubuntu": Settings → Machines → Add machine… with its
 * code, and with `power` the fake switch's plug for it; returns its machine id.
 * Settings is closed again.
 */
export const pairUbuntu = async (page: Page, o: { power?: boolean } = {}): Promise<string> => {
  const places = page.getByRole('navigation', { name: 'Places' });
  await places.getByRole('button', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('tab', { name: 'Machines' }).click();
  await settings.getByRole('button', { name: 'Add machine…' }).click();
  const add = page.getByRole('dialog', { name: 'Add machine' });
  await add.getByLabel('Address').fill('127.0.0.1');
  await add.getByText('More').click();
  await add.getByLabel('Port').fill(String(REMOTE_MOCK_PORT));
  await add.getByLabel('Pairing code').fill(REMOTE_PAIRING_CODE);
  await add.getByRole('button', { name: 'Pair' }).click();
  await expect(add).toBeHidden();
  const entry = await openMachine(settings, 'Ubuntu');
  await expect(entry.getByText('On', { exact: true })).toBeVisible();
  if (o.power) {
    // Power control with the fake switch's plug, as power.spec.ts sets it up.
    await openMachine(settings, 'Ubuntu', 'Power');
    const power = entry.getByRole('group', { name: 'Power control' });
    await power.getByRole('button', { name: 'Set up power control…' }).click();
    const setup = page.getByRole('dialog', { name: 'Set up power control' });
    await setup.getByLabel('Address').fill(`127.0.0.1:${FAKE_SWITCH_PORT}`);
    await setup.getByLabel('Password').fill(FAKE_SWITCH_PASSWORD);
    await setup.getByRole('button', { name: 'Connect' }).click();
    await setup.getByRole('radio', { name: new RegExp(`^${FAKE_PLUG} — `) }).check();
    await setup.getByRole('button', { name: 'Next' }).click();
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toBeHidden();
    await expect(power.getByText(FAKE_PLUG, { exact: true })).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  const paired = await serviceCall<{ id: string; name: string }[]>('machines.list', {});
  return paired.find((m) => m.name === 'Ubuntu')!.id;
};
