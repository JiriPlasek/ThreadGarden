import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import {
  CODEX_CATALOG_CAPABILITY,
  CODEX_FORK_CAPABILITY,
  CODEX_GOAL_CAPABILITY,
  CODEX_REVIEW_CAPABILITY,
} from '@threadgarden/protocol';
import { expect, it } from 'vitest';
import NewChatDialog from '../../src/lib/components/NewChatDialog.svelte';
import { text, user } from '../chat/fixtures';
import { renderChat } from '../chat/mcp-harness';
import { advertise, LOCAL, project, setup, summary } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';
import { fill } from './helpers';

const sessionId = 'codex-11111111-2222-4333-8444-555555555555';
const commands = [
  { name: 'compact', description: 'Free context', argumentHint: '' },
  { name: 'review', description: 'Review working tree', argumentHint: '[instructions]' },
  { name: 'review', description: 'Review with the team', argumentHint: '', skill: 'review' },
];
const field = () => screen.getByRole('textbox', { name: /message/i }) as HTMLDivElement;
const send = async (value: string) => {
  await fill(field(), value);
  await fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true });
};
const open = (working = false, permissionMode = 'default') =>
  renderChat({
    sessionId,
    commands,
    capabilities: ['remote', CODEX_FORK_CAPABILITY, CODEX_GOAL_CAPABILITY],
    configure: (server) => {
      server.handlers['chat.open'] = () => ({
        summary: summary(sessionId, {
          status: working ? 'working' : 'idle',
          live: true,
          cwd: '/work/alpha',
        }),
        items: [
          user('u', 'previous'),
          text('t', 'reply'),
          { kind: 'result', id: 'r', isError: false },
        ],
        seq: 1,
        hasMore: false,
        header: {
          runtime: 'codex',
          model: 'codex:test',
          permissionMode,
          contextUsage: { used: 500, max: 2000 },
        },
      });
      server.handlers['chat.setPermissionMode'] = () => ({});
      server.handlers['chat.fork'] = () => ({ sessionId: 'fork' });
      server.handlers['codex.goal'] = () => ({ goal: null, cleared: true });
    },
  });

it.each(['codex:test', 'codex:default'])(
  'can change effort before sending to paused %s',
  async (model) => {
    const { server } = await renderChat({
      sessionId,
      live: false,
      configure: (server) => {
        server.handlers['chat.open'] = () => ({
          summary: summary(sessionId, { status: 'paused' }),
          header: { runtime: 'codex', model, effort: 'medium' },
          items: [],
          hasMore: false,
          seq: 1,
        });
        server.handlers['chat.models'] = () => [
          {
            value: 'codex:test',
            displayName: 'Test',
            description: '',
            isDefault: true,
            supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
          },
        ];
        server.handlers['chat.setEffort'] = () => ({});
      },
    });
    const effort = screen.getByRole('combobox', { name: 'Effort' }) as HTMLSelectElement;
    await waitFor(() => expect(effort.options).toHaveLength(4));
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveProperty('value', 'codex:test');
    expect(server.calls('chat.wake')).toHaveLength(0);
    await userEvent.selectOptions(effort, 'xhigh');
    await waitFor(() =>
      expect(server.calls('chat.setEffort')[0]?.params).toEqual({ sessionId, value: 'xhigh' }),
    );
    expect(server.calls('chat.wake')[0]?.params).toEqual({ sessionId });
    expect(server.calls('chat.resumeCheck')).toHaveLength(1);
    expect(server.calls('chat.send')).toHaveLength(0);
    expect(server.calls('mcp.list')).toHaveLength(0);
  },
);

it('completes /compa in a working Codex thread, keeps it unsent until Enter and uses this session', async () => {
  const { server } = await open(true);
  await fill(field(), '/compa');
  const list = await screen.findByRole('listbox', { name: 'Commands' });
  await waitFor(() => expect(list.textContent).toMatch(/\/compact\s+Free context/));
  expect(list.textContent).not.toContain('Claude');
  expect(server.calls('chat.commands')[0]?.params).toEqual({ sessionId });
  await userEvent.keyboard('{Tab}');
  expect(field().textContent).toBe('/compact ');
  expect(server.calls('chat.send')).toHaveLength(0);
  await userEvent.keyboard('{Enter}');
  await waitFor(() =>
    expect(server.calls('chat.send')[0]?.params).toEqual({
      messageId: expect.any(String),
      sessionId,
      text: '/compact',
    }),
  );
});

it('offers compaction in history even if command discovery fails', async () => {
  await renderChat({
    sessionId,
    live: false,
    configure: (s) => {
      s.handlers['chat.commands'] = () => {
        throw new RpcFail('NOT_LIVE', 'Unavailable');
      };
    },
  });
  await fill(field(), '/compa');
  const list = await screen.findByRole('listbox', { name: 'Commands' });
  await userEvent.click(within(list).getByRole('option', { name: /compact/ }));
  expect(field().textContent).toBe('/compact ');
});

it('shows Codex actions and native skills separately, even with identical names', async () => {
  const { server } = await open();
  await fill(field(), '/');
  const list = await screen.findByRole('listbox', { name: 'Commands' });
  await waitFor(() => expect(list.textContent).toContain('$review'));
  for (const name of [
    '/compact',
    '/review',
    '/goal',
    '/skills',
    '/plan',
    '/diff',
    '/status',
    '/login',
  ])
    expect(list.textContent).toContain(name);
  expect(list.textContent).not.toMatch(/Claude|CLAUDE.md|\/doctor|\/vim/);
  await fill(field(), '$rev');
  expect(within(list).getAllByRole('option')).toHaveLength(1);
  await userEvent.keyboard('{Tab}');
  expect(field().textContent).toBe('$review ');
  await send('/review --base main');
  await waitFor(() =>
    expect(server.calls('chat.send')[0]?.params).toEqual({
      messageId: expect.any(String),
      sessionId,
      text: '/review --base main',
    }),
  );
});

it('runs controls locally, including the last completed fork, and leaves absolute paths alone', async () => {
  const { server, app } = await open();
  await send('/status');
  const status = await screen.findByRole('status', { name: 'Command notice' });
  expect(status.textContent).toContain('500 of 2.0k context tokens used');
  expect(status.textContent).toContain('/work/alpha');
  expect(status.textContent).toContain(sessionId);
  await send('/new');
  expect(app.interaction.newChat).toMatchObject({
    open: true,
    cwd: '/work/alpha',
    machineId: LOCAL,
    runtime: 'codex',
  });
  await send('/fork');
  await waitFor(() =>
    expect(server.calls('chat.fork')[0]?.params).toEqual({ sessionId, upToItemId: 't' }),
  );
  expect(server.calls('chat.send')).toHaveLength(0);
  await send('/status/log.txt is missing');
  await waitFor(() =>
    expect(server.calls('chat.send')[0]?.params).toEqual({
      messageId: expect.any(String),
      sessionId,
      text: '/status/log.txt is missing',
    }),
  );
});

it.each(['review', 'goal'])(
  'forks the latest completed %s reply even without a native user message',
  async (kind) => {
    const { server, app } = await open();
    const chat = app.chats.get(sessionId)!;
    chat.items = [
      ...chat.items,
      ...(kind === 'review' ? [user('local-review', '/review')] : []),
      text('native-reply', 'Done'),
      { kind: 'result', id: 'done', isError: false },
    ];
    await send('/fork');
    await waitFor(() =>
      expect(server.calls('chat.fork')[0]?.params).toEqual({
        sessionId,
        upToItemId: 'native-reply',
      }),
    );
    expect(server.calls('chat.send')).toHaveLength(0);
  },
);

it('applies plan mode before sending a prompt and keeps the prompt on failure', async () => {
  const { server } = await open();
  server.handlers['chat.setPermissionMode'] = () => {
    throw new RpcFail('BUSY', 'Try again later.');
  };
  await send('/plan compare options');
  await screen.findByText('Try again later.');
  expect(field().textContent).toBe('/plan compare options');
  expect(server.calls('chat.send')).toHaveLength(0);
  server.handlers['chat.setPermissionMode'] = () => ({});
  await send('/plan compare options');
  await waitFor(() =>
    expect(server.calls('chat.send')[0]?.params).toEqual({
      messageId: expect.any(String),
      sessionId,
      text: 'compare options',
    }),
  );
  expect(server.calls('chat.setPermissionMode').at(-1)?.params).toEqual({
    sessionId,
    value: 'plan',
  });
});

it('applies plan permissions even if an imported thread already reports plan mode', async () => {
  const { server } = await open(false, 'plan');
  await send('/plan inspect the sandbox');
  await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
  expect(server.calls('chat.setPermissionMode')[0]?.params).toEqual({ sessionId, value: 'plan' });
});

it('routes goal controls directly even while working, with a warning and without sending a message', async () => {
  const { server } = await open(true);
  await fill(field(), '/goal clear');
  expect(screen.getByRole('button', { name: 'Run /goal' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'More send options' })).toBeNull();
  expect(await screen.findByText(/lets the current turn finish/)).toBeTruthy();
  await userEvent.keyboard('{Enter}');
  await screen.findByText('Codex goal cleared.');
  expect(server.calls('codex.goal')[0]?.params).toEqual({ sessionId, action: 'clear' });
  expect(server.calls('chat.interrupt')).toHaveLength(0);
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('shows, edits, sets and pauses a native goal, preserving a failed draft', async () => {
  const { server } = await open();
  server.handlers['codex.goal'] = () => ({
    goal: { objective: 'test it', status: 'active', tokensUsed: 20, timeUsedSeconds: 123 },
  });
  await send('/goal');
  await screen.findByText(/Goal active/);
  await send('/goal edit');
  await waitFor(() => expect(field().textContent).toBe('/goal test it'));
  await userEvent.keyboard(' again{Enter}');
  await waitFor(() =>
    expect(server.calls('codex.goal').at(-1)?.params).toEqual({
      sessionId,
      action: 'set',
      objective: 'test it again',
    }),
  );
  await send('/goal pause');
  expect(server.calls('codex.goal').at(-1)?.params).toEqual({ sessionId, action: 'pause' });
  server.handlers['codex.goal'] = () => {
    throw new RpcFail('NOT_LIVE', 'Reconnect.');
  };
  await send('/goal resume');
  await screen.findByText('Reconnect.');
  expect(field().textContent).toBe('/goal resume');
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('protects invalid commands, images and unavailable features on older machines', async () => {
  const { server } = await renderChat({ sessionId });
  await send('/compact keep this');
  await screen.findByText(/Use \/compact without arguments/);
  await send('/review');
  await screen.findByText(/supports Codex reviews/);
  await send('/goal clear');
  await screen.findByText(/Update the machine/);
  await fill(field(), '/goal clear ');
  const image = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' });
  await fireEvent.paste(field(), { clipboardData: { files: [image], items: [] } });
  await screen.findByRole('img', { name: /attached image/i });
  await userEvent.keyboard('{Enter}');
  expect(screen.getByRole('img', { name: /attached image/i })).toBeTruthy();
  expect(server.calls('chat.send')).toHaveLength(0);
  expect(server.calls('codex.goal')).toHaveLength(0);
});

it('drops a late Claude folder lookup on switching agents, and starts a Codex plan', async () => {
  let resolve!: (value: unknown) => void;
  const { app, server, context } = await setup((s) => {
    s.handlers['projects.list'] = () => [project('p1', 'alpha')];
    s.handlers['chat.models'] = () => [
      { value: 'codex:test', displayName: 'Test', description: '' },
    ];
    s.handlers['chat.commands'] = () =>
      new Promise((res) => {
        resolve = res;
      });
    s.handlers['chat.create'] = () => ({ sessionId });
  });
  await app.places.refresh();
  app.interaction.openNewChat('/work/alpha');
  render(NewChatDialog, { context });
  const codex = (await screen.findByRole('radio', { name: 'Codex' })) as HTMLInputElement;
  await waitFor(() => expect(codex.disabled).toBe(false));
  await userEvent.click(codex);
  const calls = server.calls('chat.commands').length;
  resolve([
    { name: 'claude-only', description: 'Never show', argumentHint: '', skill: 'claude-only' },
  ]);
  await fill(field(), '/');
  const list = await screen.findByRole('listbox', { name: 'Commands' });
  expect(list.textContent).not.toMatch(/claude-only|\/login/);
  expect(list.textContent).toContain('/plan');
  expect(server.calls('chat.commands')).toHaveLength(calls);
  await send('/plan explain the code');
  await waitFor(() =>
    expect(server.calls('chat.create')[0]?.params).toMatchObject({
      model: 'codex:test',
      permissionMode: 'plan',
      text: 'explain the code',
    }),
  );
});

it('can start a review as the first message without looking up Claude commands', async () => {
  const { app, server, context } = await setup((s) => {
    advertise(s, CODEX_REVIEW_CAPABILITY);
    s.handlers['projects.list'] = () => [project('p1', 'alpha')];
    s.handlers['chat.models'] = () => [
      { value: 'codex:test', displayName: 'Test', description: '' },
    ];
    s.handlers['chat.commands'] = () => [];
    s.handlers['chat.create'] = () => ({ sessionId });
  });
  await app.places.refresh();
  app.interaction.openNewChat('/work/alpha', LOCAL, 'codex');
  render(NewChatDialog, { context });
  const codex = (await screen.findByRole('radio', { name: 'Codex' })) as HTMLInputElement;
  await waitFor(() => expect(codex.checked && !codex.disabled).toBe(true));
  const calls = server.calls('chat.commands').length;
  await fill(field(), '/rev');
  const list = await screen.findByRole('listbox', { name: 'Commands' });
  await userEvent.keyboard('{Tab}');
  expect(field().textContent).toBe('/review ');
  expect(list.isConnected).toBe(false);
  await send('/review --base main');
  await waitFor(() =>
    expect(server.calls('chat.create')[0]?.params).toMatchObject({
      model: 'codex:test',
      text: '/review --base main',
    }),
  );
  expect(server.calls('chat.commands')).toHaveLength(calls);
});

it.each(['mcp', 'apps', 'plugins', 'hooks'])(
  'shows a searchable read-only Codex catalog for /%s',
  async (kind) => {
    const { server } = await renderChat({
      sessionId,
      capabilities: ['remote', CODEX_CATALOG_CAPABILITY],
      configure: (s) => {
        s.handlers['codex.catalog'] = () => ({
          items: [
            { name: 'One', detail: 'alpha' },
            { name: 'Two', detail: 'beta' },
          ],
          truncated: true,
        });
      },
    });
    await send('/' + kind);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Two');
    expect(server.calls('codex.catalog')[0]?.params).toEqual({ sessionId, kind });
    expect(within(dialog).getByText(/partial list/)).toBeTruthy();
    await userEvent.type(within(dialog).getByRole('searchbox'), 'alpha');
    expect(within(dialog).queryByText('Two')).toBeNull();
    expect(within(dialog).getByText('One')).toBeTruthy();
    expect(server.calls('mcp.list')).toHaveLength(0);
    expect(server.calls('chat.send')).toHaveLength(0);
  },
);
