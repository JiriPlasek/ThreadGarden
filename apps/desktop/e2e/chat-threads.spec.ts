import { expect, test } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';
import { createThreadDemo } from './thread-fixture';

test('a coordinator gets approval before working, then exposes waiting, queued and reviewable threads', async ({
  page,
}) => {
  await resetTabs();
  await openApp(page);
  const { sessionId, list, cleanup } = await createThreadDemo();
  try {
    const row = await chatRow(page, sessionId);
    await row.click();
    const card = page.getByRole('group', { name: 'Thread plan' });
    await card.getByRole('button', { name: 'Ask for changes' }).click();
    await card.getByLabel('Changes to the plan').fill('Revisit the order.');
    await card.getByRole('button', { name: 'Send feedback' }).click();
    await expect(card).toHaveCount(0);
    expect(await list()).toEqual([]);
    await serviceCall('chat.send', { sessionId, text: 'Thread demo' });
    await page.setViewportSize({ width: 900, height: 600 });
    const checkbox = card.getByRole('checkbox', { name: /Queued work/ });
    await checkbox.press('Space');
    await expect(card.getByRole('button', { name: 'Start 2 threads' })).toBeVisible();
    await checkbox.press('Space');
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const mode = card.getByLabel('Permissions for all threads');
    await expect(mode).toHaveValue('auto');
    await mode.selectOption('default');
    await card.getByLabel('Effort for thread 1').selectOption('high');
    await card.getByLabel('Effort for thread 2').selectOption('low');
    await card.getByLabel('Effort for thread 3').selectOption('medium');
    expect(await list()).toEqual([]);
    await card.getByRole('button', { name: 'Start 3 threads' }).press('Enter');
    await expect
      .poll(async () => (await list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
    await page.setViewportSize({ width: 1400, height: 900 });
    const [review, waiting, queued] = await list();
    expect([review?.effort, waiting?.effort, queued?.effort]).toEqual(['high', 'low', 'medium']);
    const overview = page.getByRole('region', { name: 'Thread overview' });
    await expect(overview).toContainText('1 needs you · 1 ready · 1 queued');
    await expect(overview.getByRole('button', { name: /Codex.*Check parser/ })).toBeVisible();
    await expect(overview.getByRole('button', { name: /Claude.*Queued work/ })).toBeDisabled();
    const chats = page.getByRole('region', { name: 'Chat list' });
    const nested = (id: string) => chats.locator(`[role="option"][data-session-id="${id}"]`);
    await expect(nested(queued!.sessionId)).toHaveAttribute('aria-disabled', 'true');
    const group = row.locator('..');
    await group.getByRole('button', { name: /Hide threads in/ }).click();
    await expect(nested(waiting!.sessionId)).toHaveCount(0);
    await group.getByRole('button', { name: /Show threads in/ }).click();
    await expect(nested(review!.sessionId)).toContainText('Review docs');
    const box = chats.getByRole('listbox');
    await box.evaluate((el) => (el.scrollTop = el.clientHeight * 4));
    await expect(nested(waiting!.sessionId)).toHaveCount(0);
    await box.evaluate((el) => (el.scrollTop = 0));
    await expect(nested(waiting!.sessionId)).toBeVisible();
    const places = page.getByRole('navigation', { name: 'Places' });
    await places.getByRole('button', { name: /^Needs you/ }).click();
    await expect(chats.getByRole('heading', { name: 'Needs you' })).toBeVisible();
    await expect(nested(waiting!.sessionId)).toBeVisible();
    await expect(nested(queued!.sessionId)).toHaveCount(0);
    await places.getByRole('button', { name: /^Active/ }).click();
    await page.getByRole('button', { name: 'Threads panel' }).click();
    const panel = page.locator('[data-threads-panel]');
    await panel
      .getByRole('listitem')
      .filter({ hasText: 'Review docs' })
      .getByRole('button', { name: 'Review', exact: true })
      .click();
    const diff = page.getByRole('dialog', { name: /Review · Review docs/ });
    await diff.getByRole('button', { name: /release.txt/ }).click();
    await expect(diff.locator('pre')).toContainText('+Demo release notes.');
    await page.keyboard.press('Escape');
    await panel.getByRole('button', { name: 'Stop all' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Stop all' }).click();
    await expect
      .poll(async () => (await list()).map((t) => t.state))
      .toEqual(['done', 'stopped', 'stopped']);
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Archive' }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Archive', exact: true })
      .click();
    await page.getByRole('button', { name: 'End and archive' }).click();
    await expect(row).toHaveCount(0);
  } finally {
    await cleanup();
    await resetTabs();
  }
});

test('sidebar, overview and panel open threads beside the coordinator’s files', async ({
  page,
}) => {
  await resetTabs();
  await serviceCall('uiState.set', { key: 'files.open', value: false });
  await openApp(page);
  const { sessionId, list, cleanup } = await createThreadDemo();
  try {
    await (await chatRow(page, sessionId)).click();
    await page.getByRole('button', { name: 'Start 3 threads' }).click();
    await expect
      .poll(async () => (await list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
    const [, waiting] = await list();
    const top = page.getByRole('tablist', { name: 'Open chats' });
    const tabs = page.getByRole('tablist', { name: 'Chat and files' });
    const chat = tabs.getByRole('tab', { name: 'Chat', exact: true });
    const file = tabs.getByRole('tab', { name: 'README.md' });
    const parser = tabs.getByRole('tab', { name: /Check parser/ });
    const docs = tabs.getByRole('tab', { name: /Review docs/ });
    const question = page.getByRole('form', { name: 'Question from Codex' });
    const inCoordinator = async () => {
      await expect(top.getByRole('tab')).toHaveCount(1);
      await expect(top.locator(`[data-tab="${sessionId}"]`)).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(file).toBeVisible();
    };

    await page.getByRole('button', { name: 'Files panel' }).click();
    await page
      .getByRole('region', { name: 'Files' })
      .getByRole('treeitem', { name: 'README.md' })
      .click();
    await expect(file).toHaveAttribute('aria-selected', 'true');
    await (await chatRow(page, waiting!.sessionId)).click();
    await expect(parser).toHaveAttribute('aria-selected', 'true');
    await expect(question).toBeVisible();
    await inCoordinator();

    await chat.click();
    await expect(chat).toHaveAttribute('aria-selected', 'true');
    await expect(question).toBeHidden();
    const overview = page.getByRole('region', { name: 'Thread overview' });
    await overview.getByRole('button', { name: /Review docs/ }).click();
    await expect(docs).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('region', { name: 'Messages', exact: true })).toContainText(
      'Write the demo release notes.',
    );
    await inCoordinator();
    await file.click();
    await expect(page.locator('[data-editor] .cm-content')).toContainText('A tiny project');
    await chat.click();

    await page.getByRole('button', { name: 'Threads panel' }).click();
    await page.locator('[data-threads-panel]').getByRole('button', { name: 'Answer' }).click();
    await expect(parser).toHaveAttribute('aria-selected', 'true');
    await expect(question).toBeVisible();
    await expect(tabs.getByRole('tab')).toHaveCount(4);
    await inCoordinator();
    await tabs.getByRole('button', { name: /Close .*Check parser/ }).click();
    await expect(parser).toHaveCount(0);
    await expect(docs).toBeVisible();
    await inCoordinator();
  } finally {
    await cleanup();
    await resetTabs();
    await serviceCall('uiState.set', { key: 'files.open', value: false });
    await serviceCall('uiState.set', { key: 'activity.open', value: true });
  }
});

test('a nested thread shows its own running count without opening the child', async ({ page }) => {
  await resetTabs();
  await openApp(page);
  const { sessionId, list, cleanup } = await createThreadDemo();
  try {
    const coordinator = await chatRow(page, sessionId);
    await coordinator.click();
    await page.getByRole('button', { name: 'Start 3 threads' }).click();
    await expect
      .poll(async () => (await list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
    const [docs] = await list();
    const child = await chatRow(page, docs!.sessionId);
    const task = { sessionId: docs!.sessionId };
    try {
      await serviceCall('chat.send', { ...task, text: 'Start the dev server' });
      await expect(child.getByText('1 running')).toBeVisible();
      await expect(coordinator.getByText('1 running')).toHaveCount(0);
    } finally {
      await serviceCall('chat.end', task);
    }
    await expect(child.getByText('1 running')).toHaveCount(0);
  } finally {
    await cleanup();
    await resetTabs();
  }
});

test('a stopped queue entry can be archived and restored with another thread still waiting', async ({
  page,
}) => {
  await resetTabs();
  await openApp(page);
  const { sessionId, list, cleanup } = await createThreadDemo();
  try {
    await (await chatRow(page, sessionId)).click();
    await page.getByRole('button', { name: 'Start 3 threads' }).click();
    await expect
      .poll(async () => (await list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
    const [, waiting, queued] = await list();
    const overview = page.getByRole('region', { name: 'Thread overview' });
    await overview.getByRole('button', { name: 'Collapse thread overview' }).click();
    await expect(overview.getByRole('list')).toHaveCount(0);
    await expect(overview).toContainText('1 queued');
    await overview.getByRole('button', { name: 'Threads panel' }).click();
    const panel = page.locator('[data-threads-panel]');
    const task = panel.locator(`[data-session-id="${queued!.sessionId}"]`);
    await task.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(task.getByRole('button', { name: 'Archive' })).toBeVisible();
    await panel.getByRole('button', { name: 'Hide threads' }).click();
    await expect(overview).toContainText('1 stopped');
    const stopped = await chatRow(page, queued!.sessionId);
    await stopped.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
    await expect(stopped).toHaveCount(0);
    await expect(overview).not.toContainText('stopped');
    await expect(overview).toContainText('1 needs you');
    await expect(overview.getByRole('list')).toHaveCount(0);
    await overview.getByRole('button', { name: 'Expand thread overview' }).click();
    await expect(overview.getByRole('listitem')).toHaveCount(2);
    await overview.getByRole('button', { name: 'Threads panel' }).click();
    await panel.getByText('Archived before starting · 1').click();
    await task.getByRole('button', { name: 'Restore' }).click();
    await expect(stopped).toBeVisible();
    await task.getByRole('button', { name: 'Archive' }).click();
    await expect(stopped).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Answer' })).toBeVisible();
    expect(await list()).toMatchObject([
      { state: 'ready' },
      { sessionId: waiting!.sessionId, state: 'needsYou' },
      { state: 'stopped', archived: true },
    ]);
  } finally {
    await cleanup();
    await resetTabs();
  }
});

test('the coordinator timeline shows real thread turns and opens the selected child tab', async ({
  page,
}) => {
  await resetTabs();
  await openApp(page);
  const { sessionId, list, cleanup } = await createThreadDemo();
  try {
    await (await chatRow(page, sessionId)).click();
    await page.getByRole('button', { name: 'Start 3 threads' }).click();
    await expect
      .poll(async () => (await list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
    const [docs, waiting, queued] = await list();
    await page
      .getByRole('group', { name: 'Chat view', exact: true })
      .getByRole('button', { name: 'Timeline', exact: true })
      .click();
    const timeline = page.getByRole('region', { name: 'Chat timeline' });
    await expect(timeline.locator(`[data-thread-lane="${docs!.sessionId}"]`)).toContainText(
      'Review docs',
    );
    await expect(timeline.locator(`[data-thread-lane="${waiting!.sessionId}"]`)).toContainText(
      'Check parser',
    );
    await expect(timeline.locator(`[data-thread-lane="${queued!.sessionId}"]`)).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('coordinator-timeline.png') });
    await timeline.locator(`[data-thread-turn="${docs!.sessionId}"]`).first().click();
    const details = page.getByRole('complementary', { name: 'Timeline details' });
    await details.getByRole('button', { name: 'Open thread' }).click();
    await expect(page.getByRole('tab', { name: /Review docs/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByRole('region', { name: 'Messages', exact: true })).toContainText(
      'Write the demo release notes.',
    );
  } finally {
    await cleanup();
    await resetTabs();
  }
});

test('one live coordinator can start plans automatically until the owner revokes the grant', async ({
  page,
}) => {
  await resetTabs();
  await openApp(page);
  const { sessionId, list, cleanup } = await createThreadDemo(serviceCall, 'Hello');
  try {
    await (await chatRow(page, sessionId)).click();
    const card = page.getByRole('group', { name: 'Thread plan' });
    await expect(card).toHaveCount(0);
    await page.getByRole('button', { name: 'Chat state', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Allow automatic threads…' }).click();
    const grant = page.getByRole('alertdialog');
    await grant.getByLabel('Claude effort').selectOption('medium');
    await grant.getByLabel('Codex effort').selectOption('high');
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Allow automatic threads' })
      .click();
    const off = page.getByRole('button', { name: 'Turn off automatic threads' });
    await expect(off).toBeVisible();
    await serviceCall('chat.send', { sessionId, text: 'Thread demo' });
    await expect
      .poll(async () => (await list()).map((t) => t.state))
      .toEqual(['ready', 'needsYou', 'queued']);
    expect((await list()).map((t) => t.effort)).toEqual(['medium', 'high', 'medium']);
    await expect(card).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Thread overview' })).toContainText(
      '1 needs you',
    );
    await off.click();
    await expect(off).toHaveCount(0);
    await serviceCall('chat.send', { sessionId, text: 'Thread demo' });
    await expect(card).toBeVisible();
    expect(await list()).toHaveLength(3);
  } finally {
    await cleanup();
    await resetTabs();
  }
});

test('the list and counts stay flat for a service without coordinator support', async ({
  page,
}) => {
  const calls: string[] = [];
  let hidden = false;
  await page.routeWebSocket(/127\.0\.0\.1/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((data) => {
      if (typeof data === 'string') {
        const { method, params } = JSON.parse(data);
        if (method === 'sessions.list' || method === 'places.counts')
          calls.push(params?.nest === undefined ? method : 'nested');
      }
      server.send(data);
    });
    server.onMessage((data) => {
      if (typeof data === 'string') {
        const reply = JSON.parse(data);
        const caps = reply.result?.machine?.capabilities as string[] | undefined;
        if (caps?.includes('chat-threads')) {
          hidden = true;
          reply.result.machine.capabilities = caps.filter((c) => c !== 'chat-threads');
          socket.send(JSON.stringify(reply));
          return;
        }
      }
      socket.send(data);
    });
  });
  await openApp(page);
  expect(hidden).toBe(true);
  await expect
    .poll(() => calls)
    .toEqual(expect.arrayContaining(['sessions.list', 'places.counts']));
  expect(calls).not.toContain('nested');
});
