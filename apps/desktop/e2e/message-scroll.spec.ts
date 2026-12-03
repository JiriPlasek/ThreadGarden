/**
 * Scrolling the message list while a chat runs. A scroll's event comes with the
 * next frame, and the service's messages can land before it; they must not undo
 * the scroll.
 *
 * Before `usage.spec.ts` (files run in name order, but `message-list.spec.ts`
 * runs after the others with its own browser): the mock refuses every turn for
 * two minutes after that spec, and this one needs turns that stream.
 */
import { expect, test, type Locator } from '@playwright/test';
import { chatRow, markAllSeen, openApp, resetTabs } from './helpers';

test.beforeEach(resetTabs);

/** Waits until the list sits at the bottom and has stopped moving. */
const settled = async (list: Locator): Promise<void> => {
  const at = () =>
    list.evaluate((el) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));
  let last = await at();
  await expect
    .poll(async () => {
      const now = await at();
      const same = now.top === last.top && now.max === last.max;
      last = now;
      return same && now.top === now.max;
    })
    .toBe(true);
};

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
