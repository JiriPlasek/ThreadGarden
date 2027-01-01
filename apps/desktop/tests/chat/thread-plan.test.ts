import { CHAT_THREADS_CAPABILITY, type ThreadProposal } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import ChatView from '../../src/lib/components/chat/ChatView.svelte';
import { advertise, LOCAL } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';
import { pushItems, renderChat, request, SID } from '../interaction/helpers';

const first = { title: 'Docs', task: '<b>Update the docs</b>', agent: 'claude' } as const;
const second = { title: 'Docs', task: 'Check the docs', agent: 'codex' } as const;
const proposal: ThreadProposal = {
  threads: [first, second],
  permissionMode: 'auto',
  uncommitted: true,
  copies: ['.claude/settings.local.json'],
  unavailable: {},
};
const withEfforts: ThreadProposal = {
  ...proposal,
  effortLevels: { claude: ['low', 'high', 'max'], codex: ['low', 'high', 'xhigh'] },
};
const card = (input: unknown = proposal) =>
  request({ requestId: 'threads-a', toolName: 'mcp__threadgarden_app__propose_threads', input });

const show = (input: unknown = proposal, capable = true) =>
  renderChat({
    status: 'needsYou',
    items: [card(input)],
    configure: (server) => {
      if (capable) advertise(server, CHAT_THREADS_CAPABILITY);
    },
  });
const start = () =>
  screen.getByRole('button', { name: /^Start \d+ threads?$/ }) as HTMLButtonElement;
const mode = () =>
  screen.getByRole('combobox', { name: 'Permissions for all threads' }) as HTMLSelectElement;
const agent = (n: number) =>
  screen.getByRole('combobox', { name: `Agent for thread ${n}` }) as HTMLSelectElement;
const effort = (n: number) =>
  screen.getByRole('combobox', { name: `Effort for thread ${n}` }) as HTMLSelectElement;

describe('thread plan approval', () => {
  it('starts a chosen subset once with exact, unchanged task text and the selected mode', async () => {
    const { server } = await show();
    expect(screen.queryByRole('combobox', { name: /Effort for thread/ })).toBeNull();
    expect(mode().value).toBe('auto');
    expect(within(mode()).queryByText('Plan')).toBeNull();
    expect(screen.getByText(/uncommitted changes/i)).toBeTruthy();
    expect(screen.getByText(proposal.copies[0]!)).toBeTruthy();
    expect(screen.getByText(first.task)).toBeTruthy();
    expect(screen.queryByText(/always allow/i)).toBeNull();
    await userEvent.click(screen.getAllByRole('checkbox', { name: first.title })[1]!);
    await userEvent.selectOptions(agent(1), 'codex');
    await userEvent.selectOptions(mode(), 'acceptEdits');
    expect(server.calls('chat.respond')).toHaveLength(0);
    await userEvent.dblClick(start());
    expect(server.calls('chat.respond').map((r) => r.params)).toEqual([
      {
        sessionId: SID,
        requestId: 'threads-a',
        decision: 'allow',
        updatedInput: { threads: [{ ...first, agent: 'codex' }], permissionMode: 'acceptEdits' },
      },
    ]);
    pushItems(server, 2, [{ ...card(), state: 'denied' }]);
    expect(await screen.findByText('Plan declined')).toBeTruthy();
  });

  it('offers effort for each thread’s agent and submits independent choices', async () => {
    const { server } = await show(withEfforts);
    expect(Array.from(effort(1).options, (o) => o.value)).toEqual(['', 'low', 'high', 'max']);
    expect(Array.from(effort(2).options, (o) => o.value)).toEqual(['', 'low', 'high', 'xhigh']);
    await userEvent.selectOptions(effort(1), 'max');
    await userEvent.selectOptions(effort(2), 'high');
    await userEvent.click(start());
    expect(server.calls('chat.respond')[0]!.params).toEqual({
      sessionId: SID,
      requestId: 'threads-a',
      decision: 'allow',
      updatedInput: {
        threads: [
          { ...first, effort: 'max' },
          { ...second, effort: 'high' },
        ],
        permissionMode: 'auto',
      },
    });
  });

  it('preselects and submits high effort requested for both Claude and Codex', async () => {
    const threads = [first, second].map((row) => ({ ...row, effort: 'high' }));
    const { server } = await show({ ...withEfforts, threads });
    expect(effort(1).value).toBe('high');
    expect(effort(2).value).toBe('high');
    await userEvent.click(start());
    expect(server.calls('chat.respond')[0]!.params).toEqual({
      sessionId: SID,
      requestId: 'threads-a',
      decision: 'allow',
      updatedInput: { threads, permissionMode: 'auto' },
    });
  });

  it('keeps the owner’s override and explicit default when a proposed plan remounts', async () => {
    const { server, view, context } = await show({
      ...withEfforts,
      threads: [
        { ...first, effort: 'max' },
        { ...second, effort: 'xhigh' },
      ],
    });
    expect(effort(1).value).toBe('max');
    expect(effort(2).value).toBe('xhigh');
    await userEvent.selectOptions(effort(1), 'low');
    await userEvent.selectOptions(effort(2), '');
    view.unmount();
    render(ChatView, { props: { ref: { machineId: LOCAL, sessionId: SID } }, context });
    expect(effort(1).value).toBe('low');
    expect(effort(2).value).toBe('');
    await userEvent.click(start());
    expect(server.calls('chat.respond')[0]!.params).toEqual({
      sessionId: SID,
      requestId: 'threads-a',
      decision: 'allow',
      updatedInput: { threads: [{ ...first, effort: 'low' }, second], permissionMode: 'auto' },
    });
  });

  it('never applies an effort outside the choices offered for the proposed agent', async () => {
    const { server } = await show({
      ...withEfforts,
      threads: [
        { ...first, effort: 'xhigh' },
        { ...second, effort: 'max' },
      ],
    });
    expect(effort(1).value).toBe('');
    expect(effort(2).value).toBe('');
    await userEvent.click(start());
    expect(server.calls('chat.respond')[0]!.params).toEqual({
      sessionId: SID,
      requestId: 'threads-a',
      decision: 'allow',
      updatedInput: { threads: [first, second], permissionMode: 'auto' },
    });
  });

  it('drops the old agent’s effort and omits defaults and unselected tasks', async () => {
    const { server } = await show(withEfforts);
    await userEvent.selectOptions(effort(1), 'max');
    await userEvent.selectOptions(agent(1), 'codex');
    expect(effort(1).value).toBe('');
    expect(within(effort(1)).queryByText('max')).toBeNull();
    await userEvent.selectOptions(effort(2), 'xhigh');
    await userEvent.click(screen.getAllByRole('checkbox', { name: first.title })[1]!);
    expect(effort(2).disabled).toBe(true);
    await userEvent.click(start());
    expect(server.calls('chat.respond')[0]!.params).toEqual({
      sessionId: SID,
      requestId: 'threads-a',
      decision: 'allow',
      updatedInput: { threads: [{ ...first, agent: 'codex' }], permissionMode: 'auto' },
    });
  });

  it('uses the default for an agent with no offered levels', async () => {
    const { server } = await show({ ...proposal, effortLevels: { claude: ['low'] } });
    await userEvent.selectOptions(effort(1), 'low');
    await userEvent.selectOptions(agent(1), 'codex');
    expect(screen.queryByRole('combobox', { name: /Effort for thread/ })).toBeNull();
    await userEvent.click(start());
    expect(server.calls('chat.respond')[0]!.params).toEqual({
      sessionId: SID,
      requestId: 'threads-a',
      decision: 'allow',
      updatedInput: { threads: [{ ...first, agent: 'codex' }, second], permissionMode: 'auto' },
    });
  });

  it('shows unavailable agents and requires at least one valid choice', async () => {
    await show({ ...proposal, unavailable: { codex: 'Codex is not signed in.' } });
    expect(start().disabled).toBe(true);
    expect(screen.getByText('Codex is not signed in.')).toBeTruthy();
    expect(agent(1).options[1]!.disabled).toBe(true);
    await userEvent.selectOptions(agent(2), 'claude');
    expect(start().disabled).toBe(false);
    for (const box of screen.getAllByRole('checkbox', { name: first.title }))
      await userEvent.click(box);
    expect(start().disabled).toBe(true);
  });

  it('confirms bypass separately before it can be used, cancel keeps the prior mode', async () => {
    const { server } = await show({ ...withEfforts, permissionMode: 'bypassPermissions' });
    expect(mode().value).toBe('auto');
    await userEvent.selectOptions(mode(), 'default');
    await userEvent.selectOptions(mode(), 'bypassPermissions');
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Claude and Codex');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(mode().value).toBe('default'));
    await userEvent.selectOptions(mode(), 'bypassPermissions');
    await userEvent.click(await screen.findByRole('button', { name: 'Enable bypass permissions' }));
    await waitFor(() => expect(mode().value).toBe('bypassPermissions'));
    await userEvent.selectOptions(effort(1), 'max');
    expect(mode().value).toBe('auto');
    expect(server.calls('chat.respond')).toHaveLength(0);
  });

  it('sends trimmed feedback, never an edited plan', async () => {
    const { server } = await show();
    await userEvent.click(screen.getByRole('button', { name: 'Ask for changes' }));
    const send = screen.getByRole('button', { name: 'Send feedback' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText('Changes to the plan'), '  Only docs. ');
    await userEvent.click(send);
    expect(server.calls('chat.respond')[0]!.params).toEqual({
      sessionId: SID,
      requestId: 'threads-a',
      decision: 'deny',
      reason: 'Only docs.',
    });
  });

  it('never sends a malformed or truncated plan through generic Allow', async () => {
    const { server } = await show('truncated');
    expect(screen.queryByRole('button', { name: /allow|start/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(server.calls('chat.respond')[0]!.params).toEqual({
      sessionId: SID,
      requestId: 'threads-a',
      decision: 'deny',
    });
  });

  it('leaves old services read only even if history includes a card', async () => {
    await show(proposal, false);
    expect(screen.queryByRole('button', { name: /allow|start/i })).toBeNull();
  });

  it('refreshes a plan answered on another device without resubmitting', async () => {
    const { server } = await show();
    const open = server.handlers['chat.open']!;
    server.handlers['chat.respond'] = () => {
      throw new RpcFail('NOT_FOUND');
    };
    server.handlers['chat.open'] = (params) => ({
      ...(open(params) as object),
      items: [{ ...card(), state: 'allowed' }],
      seq: 2,
    });
    await userEvent.click(start());
    expect(await screen.findByText('Plan approved')).toBeTruthy();
    expect(server.calls('chat.respond')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /start/i })).toBeNull();
  });

  it('keeps a failed decision for a deliberate retry after verifying the pending plan', async () => {
    const { server } = await show();
    await userEvent.selectOptions(mode(), 'default');
    server.handlers['chat.respond'] = () => {
      throw new RpcFail('TIMEOUT');
    };
    await userEvent.click(start());
    await waitFor(() => expect(server.calls('chat.open')).toHaveLength(2));
    await waitFor(() => expect(start().disabled).toBe(false));
    expect(mode().value).toBe('default');
    expect(server.calls('chat.respond')).toHaveLength(1);
    server.handlers['chat.respond'] = () => ({});
    await userEvent.click(start());
    expect(server.calls('chat.respond')).toHaveLength(2);
  });

  it('holds the saved draft until reconnect has verified the plan', async () => {
    const { server, app } = await show();
    await userEvent.selectOptions(mode(), 'acceptEdits');
    server.silent.add('chat.since');
    const sync = app.chats.resync();
    await waitFor(() => expect(screen.queryByRole('button', { name: /start/i })).toBeNull());
    const { id } = server.calls('chat.since').at(-1)!;
    server.live!.deliver({ id, result: { events: [], seq: 1 } });
    await sync;
    await waitFor(() => expect(mode().value).toBe('acceptEdits'));
    expect(server.calls('chat.respond')).toHaveLength(0);
  });

  it('keeps eight identical tasks in order through a remount', async () => {
    const full = { ...withEfforts, threads: Array(8).fill(first) };
    const { server, view, context } = await show(full);
    await userEvent.selectOptions(agent(8), 'codex');
    await userEvent.selectOptions(effort(8), 'xhigh');
    await userEvent.selectOptions(mode(), 'default');
    view.unmount();
    render(ChatView, { props: { ref: { machineId: LOCAL, sessionId: SID } }, context });
    expect(agent(8).value).toBe('codex');
    expect(effort(8).value).toBe('xhigh');
    await userEvent.click(start());
    expect(server.calls('chat.respond')[0]!.params).toMatchObject({
      updatedInput: {
        threads: [...Array(7).fill(first), { ...first, agent: 'codex', effort: 'xhigh' }],
        permissionMode: 'default',
      },
    });
  });
});
