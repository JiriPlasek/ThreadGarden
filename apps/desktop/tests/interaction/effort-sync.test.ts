import { screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { summary } from '../layout/harness';
import { renderChat, SID } from './helpers';

it('selects reported effort on open and follows runtime updates without a manual pick', async () => {
  const { server } = await renderChat({
    configure: (server) => {
      server.handlers['chat.open'] = () => ({
        summary: summary(SID, { live: true, status: 'idle' }),
        header: { model: 'opus', effort: 'high' },
        items: [],
        hasMore: false,
        seq: 1,
      });
      server.handlers['chat.models'] = () => [
        {
          value: 'opus',
          displayName: 'Opus',
          description: '',
          supportedEffortLevels: ['low', 'medium', 'high'],
        },
      ];
    },
  });
  const effort = (await screen.findByRole('combobox', { name: 'Effort' })) as HTMLSelectElement;
  expect(effort.value).toBe('high');
  server.push('chat.status', { sessionId: SID, seq: 2, status: 'idle', header: { effort: 'low' } });
  await waitFor(() => expect(effort.value).toBe('low'));
  expect(server.calls('chat.setEffort')).toHaveLength(0);
  server.push('chat.status', { sessionId: SID, seq: 3, status: 'idle', header: { effort: '' } });
  await waitFor(() => expect(effort.selectedOptions[0]?.textContent).toBe('Effort (unreported)'));
});

it('labels no effort, a numeric budget and an unnamed default apart from unreported', async () => {
  const { server } = await renderChat({
    configure: (server) => {
      server.handlers['chat.open'] = () => ({
        summary: summary(SID, { live: true, status: 'idle' }),
        header: { model: 'opus', effort: '', effortState: 'off' },
        items: [],
        hasMore: false,
        seq: 1,
      });
      server.handlers['chat.models'] = () => [
        {
          value: 'opus',
          displayName: 'Opus',
          description: '',
          supportedEffortLevels: ['low', 'high'],
        },
      ];
    },
  });
  const effort = (await screen.findByRole('combobox', { name: 'Effort' })) as HTMLSelectElement;
  const shown = () => effort.selectedOptions[0]?.textContent;
  await waitFor(() => expect(shown()).toBe('No effort'));
  const push = (seq: number, header: Record<string, string>) =>
    server.push('chat.status', { sessionId: SID, seq, status: 'idle', header });
  push(2, { effort: '', effortState: 'custom' });
  await waitFor(() => expect(shown()).toBe('Custom effort'));
  push(3, { effort: '', effortState: 'default' });
  await waitFor(() => expect(shown()).toBe('Default effort'));
  push(4, { effort: 'high', effortState: '' });
  await waitFor(() => expect(effort.value).toBe('high'));
  push(5, { effort: '', effortState: '' });
  await waitFor(() => expect(shown()).toBe('Effort (unreported)'));
});

it('a pick clears a "No effort" state along with the level', async () => {
  const { server, app } = await renderChat({
    configure: (server) => {
      server.handlers['chat.open'] = () => ({
        summary: summary(SID, { live: true, status: 'idle' }),
        header: { model: 'opus', effort: '', effortState: 'off' },
        items: [],
        hasMore: false,
        seq: 1,
      });
      server.handlers['chat.models'] = () => [
        { value: 'opus', displayName: 'Opus', description: '', supportedEffortLevels: ['high'] },
      ];
      server.handlers['chat.setEffort'] = () => ({});
    },
  });
  const effort = (await screen.findByRole('combobox', { name: 'Effort' })) as HTMLSelectElement;
  await waitFor(() => expect(effort.selectedOptions[0]?.textContent).toBe('No effort'));
  await userEvent.selectOptions(effort, 'high');
  await waitFor(() => expect(server.calls('chat.setEffort')).toHaveLength(1));
  await waitFor(() =>
    expect(app.chats.get(SID)?.header).toMatchObject({ effort: 'high', effortState: '' }),
  );
});
