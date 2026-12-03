/**
 * The message list in a real browser with real scrollbars (Playwright hides
 * them by default; the Windows webview does not). A row wider than the list
 * (a tool call with a long path, say) used to give the list a horizontal
 * scrollbar only while that row was rendered. The scrollbar changes how far
 * the list can scroll, so following the bottom could flip the row in and out
 * of the rendered window forever: effect_update_depth_exceeded, "Something
 * went wrong" (spec §8b).
 */
import { expect, test, type Locator } from '@playwright/test';
import { chatRow, markAllSeen, openApp, resetTabs } from './helpers';

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
test.beforeEach(resetTabs);

type Geometry = {
  /** Thickness of a horizontal scrollbar. */
  bar: number;
  scrollTop: number;
  max: number;
  /** From the top of the view to the next row's top. */
  gap: number;
  /** The first rendered row (overscan included). */
  first: string;
};

const geometry = (list: Locator): Promise<Geometry> =>
  list.evaluate((el) => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;top:-999px;width:99px;height:99px;overflow:scroll';
    document.body.append(probe);
    const bar = probe.offsetHeight - probe.clientHeight;
    probe.remove();
    const rows = [...el.querySelectorAll<HTMLElement>('[data-row]')].map((r) => ({
      key: r.dataset.row!,
      top: Number(r.dataset.top),
    }));
    const next = rows.find((r) => r.top > el.scrollTop);
    return {
      bar,
      scrollTop: el.scrollTop,
      max: el.scrollHeight - el.clientHeight,
      gap: next ? next.top - el.scrollTop : 0,
      first: rows[0]!.key,
    };
  });

/** Waits until the list has stopped moving (rows measured, at the bottom). */
const settled = async (list: Locator): Promise<Geometry> => {
  let last = await geometry(list);
  await expect
    .poll(async () => {
      const now = await geometry(list);
      const same = now.scrollTop === last.scrollTop && now.max === last.max;
      last = now;
      return same && now.scrollTop === now.max;
    })
    .toBe(true);
  return last;
};

test('a row wider than the list does not make following the bottom loop', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));

  await openApp(page);
  await (await chatRow(page, 'session-big')).click();
  const list = page.getByRole('region', { name: 'Messages' });
  await expect(list.locator('[data-row]').first()).toBeVisible();
  // Rows of 40 px make the geometry below exact (the mock's messages are ~2,000 px each).
  await page.addStyleTag({
    content: '[data-viewport] [data-row] { height: 40px; overflow: hidden; }',
  });
  const before = await settled(list);
  // Overlay scrollbars (macOS) take no room: there was nothing to loop on there.
  test.skip(before.bar < 2, 'needs scrollbars that take room (Windows, Linux)');

  // The first rendered row becomes wider than the list (which used to show a horizontal
  // scrollbar for it).
  await page.addStyleTag({ content: `[data-row="${before.first}"] { min-width: 3000px; }` });
  // The window gets a little shorter (as when the composer grows), so the list re-reads
  // its height (under that scrollbar, it used to) and follows the bottom again. Chosen so
  // a row's top then sits less than a scrollbar's thickness below the top of the view:
  // there the wide row used to drop out of the rendered window, and with it the scrollbar.
  const size = page.viewportSize()!;
  await page.setViewportSize({
    width: size.width,
    height: size.height - Math.round(before.gap - before.bar / 2),
  });

  // The resize reaches the list's ResizeObserver within a frame or two.
  for (let i = 0; i < 5; i++) {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
  }
  expect(errors.filter((e) => /effect_update_depth_exceeded/.test(e))).toEqual([]);
  await expect(page.getByRole('alert').filter({ hasText: 'Something went wrong' })).toHaveCount(0);
  await settled(list);
});

type Held = { hold: boolean; held: { data: string; deliver: () => void }[] };

test('a scroll is kept when the queue changes before its scroll event', async ({ page }) => {
  // The service's messages wait while `hold` is set, so one can land between a scroll
  // and its scroll event (which the browser sends with the next frame).
  await page.addInitScript(() => {
    const w = window as unknown as Held;
    w.hold = false;
    w.held = [];
    const handler = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage')!;
    Object.defineProperty(WebSocket.prototype, 'onmessage', {
      ...handler,
      set(this: WebSocket, fn: ((e: MessageEvent) => void) | null) {
        handler.set!.call(
          this,
          fn &&
            ((e: MessageEvent) => {
              if (w.hold) w.held.push({ data: String(e.data), deliver: () => fn.call(this, e) });
              else fn.call(this, e);
            }),
        );
      },
    });
  });
  await openApp(page);
  await (await chatRow(page, 'session-big')).click();
  const list = page.getByRole('region', { name: 'Messages' });
  await settled(list);
  const box = page.getByRole('textbox', { name: 'Message' });
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  // A first turn, so Threadgarden runs the chat (it may ask first: its transcript is
  // minutes old at most) and the list settles before the part that counts.
  await box.fill('hello');
  await box.press('Enter');
  const ask = page.getByRole('alertdialog', { name: 'Continue this chat here?' });
  await expect(ask.or(stop)).toBeVisible();
  if (await ask.isVisible()) await ask.getByRole('button', { name: 'Continue here' }).click();
  await expect(box).toHaveText('');
  await expect(stop).toHaveCount(0);
  await settled(list);
  await box.fill('the first message');
  await box.press('Enter');
  await expect(box).toHaveText('');
  // Sent while the reply streams: it waits in the queue.
  const second = 'the second message';
  await box.fill(second);
  await box.press('Enter');
  await expect(list.getByRole('group', { name: 'Queued message' })).toContainText(second);
  await page.evaluate(() => {
    (window as unknown as Held).hold = true;
  });
  // Up from the bottom, so the list stops following new output: 3,500 px, so the rows
  // there are drawn and measured (a row's height is known once drawn), then back to
  // 3,000 px.
  const frames = () =>
    page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  await list.evaluate((el) => {
    el.scrollTop -= 3500;
  });
  await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
  await frames();
  await list.evaluate((el) => {
    el.scrollTop += 500;
  });
  await frames();
  // Until the service says the second message left the queue (Claude read it).
  await expect
    .poll(() =>
      page.evaluate(
        (second) =>
          (window as unknown as Held).held.some(
            (m) => m.data.includes('"chat.status"') && !m.data.includes(second),
          ),
        second,
      ),
    )
    .toBe(true);
  // Up another 500 px, and the held messages arrive before that scroll's event. Where
  // the row at the top then sits is what must stay (rows above it may change, and
  // scrollTop with them).
  const top = await list.evaluate((el) => {
    el.scrollTop -= 500;
    const view = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll<HTMLElement>('[data-row]')].find(
      (r) => r.getBoundingClientRect().bottom > view,
    )!;
    const at = { key: row.dataset.row!, y: row.getBoundingClientRect().top - view };
    const w = window as unknown as Held;
    w.hold = false;
    for (const m of w.held.splice(0)) m.deliver();
    return at;
  });
  await frames();
  const y = await list.evaluate((el, key) => {
    const row = el.querySelector(`[data-row="${CSS.escape(key)}"]`);
    return row && row.getBoundingClientRect().top - el.getBoundingClientRect().top;
  }, top.key);
  expect(y).not.toBeNull();
  expect(Math.abs(y! - top.y)).toBeLessThan(2);
  await expect(stop).toHaveCount(0);
  await markAllSeen();
});
