import { expect, test } from '@playwright/test';
import { chatRow, markAllSeen, openApp, resetTabs, serviceCall } from './helpers';

test('Codex completes /compa and distinguishes native skills from slash commands', async ({
  page,
}) => {
  const { path: cwd } = await serviceCall<{ path: string }>('mock.sampleProject', {});
  const sessionId = `codex-${crypto.randomUUID()}`;
  await resetTabs();
  await serviceCall('mock.agentTeam', { enabled: true });
  try {
    await openApp(page);
    await serviceCall('chat.create', {
      sessionId,
      cwd,
      model: 'codex:mock',
      text: 'Check this folder',
    });
    await (await chatRow(page, sessionId)).click();
    const composer = page.getByRole('textbox', { name: 'Message' });
    await composer.fill('/compa');
    const list = page.getByRole('listbox', { name: 'Commands' });
    await expect(list.getByRole('option')).toHaveCount(1);
    await expect(list).toContainText('/compact');
    await composer.press('Tab');
    await expect(composer).toHaveText('/compact');
    await composer.fill('/');
    await expect(list).toContainText('/review');
    await expect(list).not.toContainText('Claude');
    await composer.fill('$test');
    await list.getByRole('option', { name: /test-skill/ }).click();
    await expect(composer).toHaveText('$test-skill');
    await composer.fill('/status');
    await composer.press('Enter');
    await expect(page.getByRole('status', { name: 'Command notice' })).toContainText(sessionId);
  } finally {
    await markAllSeen();
    await serviceCall('chat.end', { sessionId });
    await serviceCall('chat.setBucket', { sessionIds: [sessionId], bucket: 'archived' });
    await serviceCall('mock.agentTeam', { enabled: false });
    await resetTabs();
  }
});
