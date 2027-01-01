import { MCP_CAPABILITY } from '@threadgarden/protocol';
import { screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { advertise, summary } from '../layout/harness';
import { renderChat, SID } from './helpers';

const opus = {
  value: 'opus',
  resolvedModel: 'claude-opus-5-6',
  displayName: 'Opus 5.6',
  description: '',
  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
};

const pausedChat = async (models: unknown[] = [opus]) => {
  const env = await renderChat({
    configure: (server) => {
      advertise(server, MCP_CAPABILITY);
      server.handlers['chat.open'] = () => ({
        summary: summary(SID, { status: 'paused' }),
        header: { model: opus.resolvedModel, effort: 'medium' },
        items: [],
        hasMore: false,
        seq: 1,
      });
      server.handlers['chat.models'] = () => models;
      server.handlers['chat.wake'] = () => {
        server.push('chat.status', { sessionId: SID, seq: 2, status: 'idle' });
        return {};
      };
      server.handlers['chat.setEffort'] = () => ({});
      server.handlers['chat.setModel'] = () => ({});
    },
  });
  const model = screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
  const effort = screen.getByRole('combobox', { name: 'Effort' }) as HTMLSelectElement;
  return { ...env, model, effort };
};

it('matches a paused Claude model by its resolved id and wakes only on an effort change', async () => {
  const { server, model, effort } = await pausedChat();
  await waitFor(() => expect(model.value).toBe('opus'));
  expect(Array.from(model.options, (o) => o.text)).toEqual(['Opus 5.6']);
  expect(Array.from(effort.options, (o) => o.value)).toEqual(opus.supportedEffortLevels);
  expect(effort.value).toBe('medium');
  expect(server.calls('chat.wake')).toHaveLength(0);
  await userEvent.selectOptions(effort, 'max');
  await waitFor(() =>
    expect(server.calls('chat.setEffort')[0]?.params).toEqual({ sessionId: SID, value: 'max' }),
  );
  expect(server.calls('chat.resumeCheck')).toHaveLength(1);
  expect(server.calls('chat.wake')).toHaveLength(1);
  expect(server.calls('chat.setModel')).toHaveLength(0);
  expect(server.calls('chat.send')).toHaveLength(0);
  server.push('chat.status', {
    sessionId: SID,
    seq: 3,
    status: 'idle',
    header: { model: opus.resolvedModel },
  });
  await waitFor(() => expect(effort.value).toBe('max'));
  expect(model.value).toBe('opus');
});

it('restores the selected model if waking for a model change is cancelled', async () => {
  const { server, model } = await pausedChat([
    opus,
    { value: 'sonnet', displayName: 'Sonnet', description: '' },
  ]);
  server.handlers['chat.resumeCheck'] = () => ({
    status: 'unverified',
    reason: '',
    recentlyModified: false,
  });
  await waitFor(() => expect(model.value).toBe('opus'));
  await userEvent.selectOptions(model, 'sonnet');
  await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(model.value).toBe('opus'));
  expect(server.calls('chat.wake')).toHaveLength(0);
  expect(server.calls('chat.setModel')).toHaveLength(0);
});

it('can wake without sending to refresh an older list with no resolved ids', async () => {
  const { server, model, effort, composer } = await pausedChat([
    { ...opus, resolvedModel: undefined },
  ]);
  const wake = await screen.findByRole('button', { name: 'Wake to load models' });
  expect(model.value).toBe(opus.resolvedModel);
  await userEvent.type(composer(), '/effort{Escape}{Enter}');
  await waitFor(() => expect(document.activeElement).toBe(wake));
  expect(server.calls('chat.wake')).toHaveLength(0);
  server.handlers['chat.models'] = () => [opus];
  await userEvent.click(wake);
  await waitFor(() => expect(model.value).toBe('opus'));
  expect(effort.disabled).toBe(false);
  expect(effort.options).toHaveLength(5);
  expect(server.calls('chat.send')).toHaveLength(0);
  expect(server.calls('chat.setModel')).toHaveLength(0);
});

it('prefers an exact model over an alias and keeps its levels after idle reclaim', async () => {
  const exact = { ...opus, value: opus.resolvedModel, supportedEffortLevels: ['medium', 'high'] };
  const { server, model, effort } = await pausedChat([opus, exact]);
  await waitFor(() => expect(effort.options).toHaveLength(2));
  expect(model.value).toBe(exact.value);
  await userEvent.selectOptions(model, 'opus');
  await waitFor(() =>
    expect(server.calls('chat.setModel')[0]?.params).toEqual({ sessionId: SID, value: 'opus' }),
  );
  await waitFor(() => expect(effort.options).toHaveLength(5));
  server.push('chat.status', {
    sessionId: SID,
    seq: 3,
    status: 'paused',
    header: { model: exact.value },
  });
  await waitFor(() => expect(effort.options).toHaveLength(2));
  expect(effort.disabled).toBe(false);
  expect(server.calls('chat.wake')).toHaveLength(1);
});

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
