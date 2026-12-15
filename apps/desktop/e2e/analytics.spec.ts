import { expect, test } from '@playwright/test';
import { openApp, resetTabs, serviceCall } from './helpers';

test.beforeEach(async () => {
  await resetTabs();
});

test('Analytics: open from the places column, read a chart, filter to a project (v1.3 §4)', async ({
  page,
}) => {
  await openApp(page);
  const places = page.getByRole('navigation', { name: 'Places' });
  await places.getByRole('button', { name: 'Analytics' }).click();
  await expect(page.getByRole('tab', { name: 'Analytics', selected: true })).toBeVisible();

  // The mock's history is dated up to now: the last 30 days have chats.
  const view = page.getByRole('region', { name: 'Analytics' });
  const chats = view.locator('dt', { hasText: /^Chats$/ }).locator('+ dd');
  await expect(chats).not.toHaveText('0');
  for (const name of [
    'Activity',
    'Output tokens by model',
    'Estimated cost by model',
    'Top projects',
    'When you work',
  ]) {
    await expect(view.getByRole('figure', { name })).toBeVisible();
  }

  await expect(view.getByRole('combobox', { name: 'Machine' })).toHaveValue('');
  const usage = view.getByRole('region', { name: 'Usage by chat' });
  await expect(usage.getByRole('table')).toBeVisible();
  await usage.getByRole('combobox').selectOption('tokens');
  await usage.getByRole('searchbox').fill('no matching test chat 23456789');
  await expect(usage.getByText('No matching chats.')).toBeVisible();
  await usage.getByRole('searchbox').clear();
  await expect(usage.getByRole('table')).toBeVisible();

  // Keyboard: the activity chart reads out a day.
  const activity = view.getByRole('group', { name: /Messages and chats started per day/ });
  await activity.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(view.getByRole('figure', { name: 'Activity' }).locator('[aria-live]')).toContainText(
    /Messages \d/,
  );

  // The table view of the tools chart.
  const tools = view.getByRole('figure', { name: 'Tools used' });
  await tools.getByRole('button', { name: 'Show data' }).click();
  await expect(tools.getByRole('rowheader', { name: 'Read' })).toBeVisible();

  // A project bar filters everything to that project.
  const projects = view.getByRole('figure', { name: 'Top projects' });
  const bars = projects.getByRole('list', { name: 'Projects by messages' }).getByRole('button');
  const first = bars.first();
  const name = (await first.getAttribute('aria-label'))!.split(':')[0]!;
  await first.click();
  await expect(view.getByRole('combobox', { name: 'Project' })).toHaveValue(/proj-\d+/);
  await expect(bars).toHaveCount(1);
  await expect(
    view.getByRole('button', { name: new RegExp(`^${name}.*show all projects`) }),
  ).toBeVisible();

  // Ctrl/Cmd+W closes it like a chat tab.
  await page.keyboard.press('ControlOrMeta+w');
  await expect(page.getByRole('tab', { name: 'Analytics' })).toHaveCount(0);
});

test.describe('by topic', () => {
  const turnOff = () => serviceCall('analytics.setTopics', { enabled: false });
  test.beforeEach(turnOff);
  // The mock is shared: no sorting goes on behind the specs after this one.
  test.afterEach(turnOff);

  test('asks first, sorts in the background, adds up, and stops when turned off', async ({
    page,
  }) => {
    await openApp(page);
    await page
      .getByRole('navigation', { name: 'Places' })
      .getByRole('button', { name: 'Analytics' })
      .click();
    const view = page.getByRole('region', { name: 'Analytics' });
    const card = view.getByRole('figure', { name: 'Estimated cost by topic' });
    const start = card.getByRole('button', { name: 'Group by topic' });
    await expect(start).toBeVisible();
    await expect(card).toContainText("uses a little of your plan's usage");
    await expect(card.getByRole('table')).toHaveCount(0);

    await start.click();
    // The total grows by the chats that changed in the last minute, as each settles.
    const progress = card.getByText(/^Sorted [\d,]+ of [\d,]+ chats$/);
    await expect(progress).toBeVisible();
    const sorted = async (): Promise<number> =>
      Number((await progress.textContent())!.match(/Sorted ([\d,]+)/)![1]!.replace(',', ''));
    await expect.poll(sorted).toBeGreaterThanOrEqual(20);
    await expect(card.getByRole('rowheader', { name: 'New features' })).toBeVisible();
    // What is left comes last, and every chat of the range is in one row.
    await expect(card.getByRole('rowheader').last()).toHaveText('Not sorted yet');
    const [inRows, inTile] = await view.evaluate((el) => {
      const number = (e: Element | null) => Number(e?.textContent?.trim().replace(/,/g, ''));
      const rows = [...el.querySelectorAll('[data-chart="an-by-topic"] tbody tr')];
      const tile = [...el.querySelectorAll('dt')].find((d) => d.textContent === 'Chats');
      return [
        rows.reduce((n, r) => n + number(r.querySelector('td:last-child')), 0),
        number(tile!.nextElementSibling),
      ];
    });
    expect(inRows).toBeGreaterThan(0);
    expect(inRows).toBe(inTile);

    // A narrow pane beside the lists: the bars go, and nothing sticks out of the card.
    await page.setViewportSize({ width: 960, height: 900 });
    await expect(card.getByRole('button', { name: 'Turn off' })).toBeVisible();
    expect(await card.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 1400, height: 900 });

    const before = await sorted();
    await card.getByRole('button', { name: 'Turn off' }).click();
    await expect(start).toBeVisible();
    // What was sorted is kept for the next time.
    await start.click();
    await expect.poll(sorted).toBeGreaterThanOrEqual(before);
  });
});
