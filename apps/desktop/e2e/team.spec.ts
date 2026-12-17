import { expect, test } from '@playwright/test';
import { chatRow, markAllSeen, openApp, resetTabs, serviceCall } from './helpers';

test('a paired chat takes turns with both agents, then switches back with both replies visible', async ({
  page,
}) => {
  const { path: cwd } = await serviceCall<{ path: string }>('mock.sampleProject', {});
  const sessionId = crypto.randomUUID();
  const key = 'experimental.agentTeam';
  await resetTabs();
  await serviceCall('mock.agentTeam', { enabled: true });
  try {
    await openApp(page);
    await serviceCall('chat.create', { sessionId, cwd, text: 'Read the project folder' });
    await markAllSeen();
    await (await chatRow(page, sessionId)).click();
    await expect(page.getByRole('region', { name: 'Agent team' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('tab', { name: 'Agents' }).click();
    await settings.getByRole('checkbox', { name: /Claude and Codex together/ }).check();
    await settings.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(settings).toHaveCount(0);

    const team = page.getByRole('region', { name: 'Agent team' });
    const pair = page.getByRole('button', { name: 'Pair Claude and Codex by switching agents' });
    await pair.click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Switch to Codex' }).click();
    const mode = team.getByRole('combobox', { name: 'Team' });
    await mode.selectOption('both');
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('Check the workspace together.');
    await composer.press('Enter');
    const confirm = page.getByRole('alertdialog', { name: 'Continue this chat here?' });
    const reply = page.getByText('Codex completed its team turn.', { exact: true }).last();
    await expect(confirm.or(reply)).toBeVisible();
    if (await confirm.isVisible())
      await confirm.getByRole('button', { name: 'Continue here' }).click();
    await expect(reply).toBeVisible();
    const second = page.getByText('Claude completed its team turn.', { exact: true }).last();
    await expect(second).toBeVisible();
    await expect(mode).toBeVisible();
    await mode.selectOption('smart');
    await expect(team.getByRole('button', { name: 'Team settings' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect(team.getByRole('combobox', { name: 'Codex model' })).toHaveCount(0);
    await expect(page.locator('[role="option"][data-active] [data-provider]')).toHaveCount(2);
    await composer.fill('Split the implementation and tests.');
    await composer.press('Enter');
    await expect(page.getByText('Claude completed its team turn.', { exact: true })).toHaveCount(2);
    await expect(page.getByText('Codex completed its team turn.', { exact: true })).toHaveCount(2);
    await expect(mode).toBeVisible();
    await expect(page.getByText(/\[Threadgarden team ·/)).toHaveCount(0);
    await page.getByRole('button', { name: 'Switch agent' }).click();
    await expect(page.getByRole('button', { name: 'Switch agent' })).toHaveAttribute(
      'title',
      'Switch to Codex in this chat',
    );
    await expect(reply).toBeVisible();
    await expect(second).toBeVisible();
    await mode.selectOption('both');
    await team.getByRole('button', { name: 'Team settings' }).click();
    const model = team.getByRole('combobox', { name: 'Codex model' });
    const effort = team.getByRole('combobox', { name: 'Codex effort' });
    await model.selectOption('codex:fast');
    await effort.selectOption('high');
    await expect(model).toHaveValue('codex:fast');
    await expect(effort).toHaveValue('high');
    const active = await serviceCall<{ summary: { agentPair: { peerId: string } } }>('chat.open', {
      sessionId,
      tail: 1,
    });
    await expect
      .poll(async () => {
        const other = await serviceCall<{ header: unknown }>('chat.open', {
          sessionId: active.summary.agentPair.peerId,
          tail: 1,
        });
        return other.header;
      })
      .toMatchObject({ model: 'codex:fast', effort: 'high' });
    await composer.fill('/goal Check the workspace together.');
    await composer.press('Enter');
    await expect(team.getByText('Shared goal complete')).toBeVisible();
    await expect(page.getByText(/Checked the shared goal/)).toHaveCount(2);
  } finally {
    await serviceCall('chat.teamStop', { sessionId });
    const { items } = await serviceCall<{ items: { agentPair?: { peerId: string } }[] }>(
      'sessions.summaries',
      { sessionIds: [sessionId] },
    );
    const peer = items[0]?.agentPair?.peerId;
    const ids = peer ? [sessionId, peer] : [sessionId];
    for (const id of ids) await serviceCall('chat.end', { sessionId: id });
    await serviceCall('chat.setBucket', { sessionIds: ids, bucket: 'archived' });
    await serviceCall('mock.agentTeam', { enabled: false });
    await serviceCall('uiState.set', { key, value: false });
    await resetTabs();
    await markAllSeen();
  }
});

test('New chat starts a Claude + Codex team with its settings', async ({ page }) => {
  const key = 'experimental.agentTeam';
  await resetTabs();
  await serviceCall('mock.agentTeam', { enabled: true });
  await serviceCall('uiState.set', { key, value: true });
  let lead: string | undefined;
  try {
    await openApp(page);
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New chat', exact: true });
    // The radio itself is visually hidden; its label is what a person clicks.
    await dialog.locator('label').filter({ hasText: 'Claude + Codex' }).click();
    await expect(dialog.getByRole('radio', { name: 'Claude + Codex' })).toBeChecked();
    await dialog.getByRole('combobox', { name: 'Team mode' }).selectOption('both');
    await dialog.getByRole('button', { name: /Team settings/ }).click();
    await dialog.getByRole('combobox', { name: 'Max rounds' }).selectOption('1');
    const first = dialog.getByRole('textbox', { name: 'First message' });
    await first.fill('Check the workspace together.');
    await first.press('Enter');
    await expect(dialog).toBeHidden();
    lead = (await page.getByRole('tab', { selected: true }).getAttribute('data-tab')) ?? undefined;
    expect(lead).toBeTruthy();
    await expect(
      page.getByText('Claude completed its team turn.', { exact: true }).last(),
    ).toBeVisible();
    await expect(
      page.getByText('Codex completed its team turn.', { exact: true }).last(),
    ).toBeVisible();
    const team = page.getByRole('region', { name: 'Agent team' });
    await expect(team.getByRole('combobox', { name: 'Team' })).toHaveValue('both');
    await expect(page.getByText(/\[Threadgarden team ·/)).toHaveCount(0);
  } finally {
    if (lead) {
      await serviceCall('chat.teamStop', { sessionId: lead });
      const { items } = await serviceCall<{ items: { agentPair?: { peerId: string } }[] }>(
        'sessions.summaries',
        { sessionIds: [lead] },
      );
      const peer = items[0]?.agentPair?.peerId;
      const ids = peer ? [lead, peer] : [lead];
      for (const id of ids) await serviceCall('chat.end', { sessionId: id });
      await serviceCall('chat.setBucket', { sessionIds: ids, bucket: 'archived' });
    }
    await serviceCall('mock.agentTeam', { enabled: false });
    await serviceCall('uiState.set', { key, value: false });
    await resetTabs();
    await markAllSeen();
  }
});
