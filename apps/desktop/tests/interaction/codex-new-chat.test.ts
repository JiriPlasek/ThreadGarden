import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import NewChatDialog from '../../src/lib/components/NewChatDialog.svelte';
import { LOCAL, project, setup } from '../layout/harness';
import { fill } from './helpers';

const codex = { value: 'codex:test', displayName: 'Codex · Test', description: '' };
const claude = { value: 'opus', displayName: 'Opus', description: '' };
const open = async (models: () => unknown) => {
  const { app, server, context } = await setup((s) => {
    s.handlers['projects.list'] = () => [project('p1', 'alpha')];
    s.handlers['chat.models'] = models;
    s.handlers['chat.commands'] = () => [];
    s.handlers['chat.create'] = () => ({ sessionId: 'picked' });
  });
  await app.places.refresh();
  app.interaction.openNewChat('/work/alpha', LOCAL, 'codex');
  render(NewChatDialog, { context });
  const field = (await screen.findByRole('textbox', { name: /message/i })) as HTMLDivElement;
  return { app, server, field };
};

it('keeps an explicit Codex draft unsent while loading, then starts with the Codex model', async () => {
  let resolve!: (models: unknown[]) => void;
  const { server, field } = await open(
    () =>
      new Promise((ready) => {
        resolve = ready;
      }),
  );
  await screen.findByRole('option', { name: 'Checking Codex models…' });
  expect((screen.getByRole('radio', { name: 'Codex' }) as HTMLInputElement).checked).toBe(true);
  await fill(field, 'keep this in Codex');
  await fireEvent.keyDown(field, { key: 'Enter' });
  expect(server.calls('chat.create')).toHaveLength(0);
  expect(field.textContent).toBe('keep this in Codex');
  resolve([claude, codex]);
  await screen.findByRole('option', { name: 'Test' });
  await fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() =>
    expect(server.calls('chat.create')[0]?.params).toMatchObject({
      model: codex.value,
      text: 'keep this in Codex',
    }),
  );
});

it('requires an explicit switch before sending to Claude when Codex is unavailable', async () => {
  const { server, field } = await open(() => [claude]);
  await screen.findByText(/No Codex models are available/);
  await fill(field, 'keep my draft');
  await fireEvent.keyDown(field, { key: 'Enter' });
  expect(server.calls('chat.create')).toHaveLength(0);
  await userEvent.click(screen.getByRole('radio', { name: 'Claude' }));
  await fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() =>
    expect(server.calls('chat.create')[0]?.params).toMatchObject({
      model: claude.value,
      text: 'keep my draft',
    }),
  );
});

it('retries the same folder after an empty lookup and leaves ordinary new chats usable', async () => {
  let available = false;
  const { app, server } = await open(() => (available ? [claude, codex] : [claude]));
  await screen.findByText(/No Codex models are available/);
  app.interaction.closeNewChat();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  app.interaction.openNewChat('/work/alpha', LOCAL);
  await screen.findByRole('option', { name: 'Opus' });
  expect((screen.getByRole('radio', { name: 'Claude' }) as HTMLInputElement).checked).toBe(true);
  app.interaction.closeNewChat();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  available = true;
  app.interaction.openNewChat('/work/alpha', LOCAL, 'codex');
  await screen.findByRole('option', { name: 'Test' });
  expect(server.calls('chat.models')).toHaveLength(2);
  expect((screen.getByRole('radio', { name: 'Codex' }) as HTMLInputElement).checked).toBe(true);
});
