import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { CHAT_CREATE_EMPTY_CAPABILITY } from '@threadgarden/protocol';
import { expect, it, vi } from 'vitest';
import NewChatDialog from '../../src/lib/components/NewChatDialog.svelte';
import { here, LOCAL, M1, project, setup, setupTwoMachines } from '../layout/harness';
import { fill } from '../interaction/helpers';

vi.setConfig({ testTimeout: 20_000 });

const opus = {
  value: 'opus',
  displayName: 'Opus',
  description: '',
  isDefault: true,
  supportedEffortLevels: ['low', 'high', 'max'],
};
const haiku = { value: 'haiku', displayName: 'Haiku', description: '' };

const open = async () => {
  const env = await setup((s) => {
    s.handlers['projects.list'] = () => [project('p1', 'alpha')];
    s.handlers['chat.models'] = () => [opus, haiku];
    s.handlers['chat.commands'] = () => [];
    s.handlers['files.suggest'] = () => [];
    s.handlers['chat.create'] = () => ({ sessionId: 'picked' });
  });
  await env.app.places.refresh();
  env.app.interaction.openNewChat('/work/alpha', LOCAL);
  render(NewChatDialog, { context: env.context });
  const field = (await screen.findByRole('textbox', { name: /message/i })) as HTMLDivElement;
  return { ...env, field };
};
const effortSelect = () => screen.findByRole('combobox', { name: 'Effort' });

it('offers the chosen model’s effort levels and starts the chat with the one picked', async () => {
  const { server, field } = await open();
  const effort = (await effortSelect()) as HTMLSelectElement;
  expect(
    within(effort)
      .getAllByRole('option')
      .map((o) => o.textContent),
  ).toEqual(['Default effort', 'low', 'high', 'max']);
  await userEvent.selectOptions(effort, 'high');
  await fill(field, 'Fix the redirect');
  await fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() =>
    expect(server.calls('chat.create')[0]?.params).toMatchObject({
      model: 'opus',
      effort: 'high',
      text: 'Fix the redirect',
    }),
  );
});

it('sends no effort by default, nor for a model without levels', async () => {
  const { server, field } = await open();
  const effort = (await effortSelect()) as HTMLSelectElement;
  await userEvent.selectOptions(effort, 'max');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'haiku');
  expect(screen.queryByRole('combobox', { name: 'Effort' })).toBeNull();
  await fill(field, 'hi');
  await fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(server.calls('chat.create')).toHaveLength(1));
  expect(server.calls('chat.create')[0]!.params).not.toHaveProperty('effort');
});

it('Start without a message opens the chat with nothing sent, with the choices made', async () => {
  const { app, server } = await open();
  await userEvent.selectOptions(await effortSelect(), 'low');
  await userEvent.click(screen.getByRole('button', { name: 'Start without a message' }));
  await waitFor(() => expect(server.calls('chat.create')).toHaveLength(1));
  expect(server.calls('chat.create')[0]!.params).toMatchObject({
    cwd: '/work/alpha',
    text: '',
    model: 'opus',
    effort: 'low',
    permissionMode: 'default',
  });
  await waitFor(() => expect(app.tabs.active).toBe(here('picked')));
  expect(app.interaction.newChat.open).toBe(false);
});

it('what was typed becomes the new chat’s draft, unsent', async () => {
  const { app, server, field } = await open();
  await fill(field, 'not yet');
  await userEvent.click(screen.getByRole('button', { name: 'Start without a message' }));
  await waitFor(() => expect(server.calls('chat.create')).toHaveLength(1));
  expect(server.calls('chat.create')[0]!.params).toMatchObject({ text: '' });
  expect(app.interaction.cachedDraft('picked')?.text).toBe('not yet');
  expect(app.interaction.cachedDraft('new:/work/alpha')?.text ?? '').toBe('');
});

it('a paired machine offers it only when its service starts chats without a message', async () => {
  for (const [caps, shown] of [
    [['remote'], false],
    [['remote', CHAT_CREATE_EMPTY_CAPABILITY], true],
  ] as const) {
    const { app, context } = await setupTwoMachines({
      m1Capabilities: [...caps],
      configureRemote: (s) => {
        s.handlers['chat.models'] = () => [opus];
        s.handlers['chat.commands'] = () => [];
      },
    });
    await app.places.refresh();
    app.interaction.openNewChat(undefined, M1);
    const { unmount } = render(NewChatDialog, { context });
    await screen.findByRole('textbox', { name: /message/i });
    await screen.findByRole('combobox', { name: 'Effort' });
    expect(!!screen.queryByRole('button', { name: 'Start without a message' })).toBe(shown);
    unmount();
    app.interaction.closeNewChat();
  }
});
