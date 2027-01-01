import type { ChatHeaderInfo, ChatSummary } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import ChatHeader from '../../src/lib/components/chat/ChatHeader.svelte';
import { SCOPE_CONTEXT } from '../../src/lib/state/context';
import { M1, setup, setupTwoMachines, summary } from '../layout/harness';
import { RpcFail, type FakeServer } from '../service/fake-ws';

const method = 'chatThreads.setAutoStart';
const levels = 'chatThreads.effortLevels';
const off = 'Turn off automatic threads';
const menuItem = 'Allow automatic threads…';
const confirm = 'Allow automatic threads';
const grant = (mode: 'ask' | 'auto' | 'off', revision = 'rev-1') => ({
  threadStart: { mode, revision },
});

const openMenu = async () => {
  const button = screen.getByRole('button', { name: 'Chat state' });
  button.getClientRects = () => [new DOMRect(0, 0, 24, 24)] as unknown as DOMRectList;
  await userEvent.click(button);
  return within(await screen.findByRole('menu'));
};

const ask = async () => {
  const menu = await openMenu();
  await userEvent.click(menu.getByRole('menuitem', { name: menuItem }));
  return screen.findByRole('alertdialog');
};

const configure = (s: FakeServer, header: ChatHeaderInfo, over?: Partial<ChatSummary>) => {
  s.handlers['chat.open'] = (params) => ({
    summary: summary((params as { sessionId: string }).sessionId, {
      status: 'idle',
      live: true,
      ...over,
    }),
    items: [],
    header,
    seq: 1,
    hasMore: false,
  });
  s.handlers[method] = () => ({});
  s.handlers[levels] = () => ({ claude: ['low', 'high', 'max'], codex: ['low', 'high', 'xhigh'] });
};

const show = async (
  header: ChatHeaderInfo = grant('ask'),
  over?: Partial<ChatSummary>,
  readOnly = false,
) => {
  const env = await setup((s) => configure(s, header, over));
  await env.app.chats.open('a');
  const chat = env.app.chats.get('a')!;
  const view = render(ChatHeader, { context: env.context, props: { chat, readOnly } });
  return { ...env, chat, view };
};

describe('automatic threads in a live coordinator', () => {
  it('only looks up effort on opening and sets the two agents independently', async () => {
    const { server } = await show();
    expect(server.calls(levels)).toHaveLength(0);
    const dialog = within(await ask());
    const claude = (await dialog.findByRole('combobox', {
      name: 'Claude effort',
    })) as HTMLSelectElement;
    const codex = dialog.getByRole('combobox', { name: 'Codex effort' }) as HTMLSelectElement;
    expect(server.calls(levels).map((c) => c.params)).toEqual([{ sessionId: 'a' }]);
    expect(claude.value).toBe('');
    expect(codex.value).toBe('');
    expect(within(claude).queryByText('xhigh')).toBeNull();
    expect(within(codex).queryByText('max')).toBeNull();
    await userEvent.selectOptions(claude, 'max');
    await userEvent.selectOptions(codex, 'xhigh');
    await userEvent.click(dialog.getByRole('button', { name: confirm }));
    expect(server.calls(method)[0]?.params).toEqual({
      sessionId: 'a',
      revision: 'rev-1',
      enabled: true,
      efforts: { claude: 'max', codex: 'xhigh' },
    });
  });

  it('only offers supported agents and resets cancelled choices on reopening', async () => {
    const { server } = await show();
    server.handlers[levels] = () => ({ claude: [], codex: ['high'] });
    const dialog = within(await ask());
    await userEvent.selectOptions(await dialog.findByLabelText('Codex effort'), 'high');
    expect(dialog.queryByLabelText('Claude effort')).toBeNull();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'));
    const reopened = within(await ask());
    expect(((await reopened.findByLabelText('Codex effort')) as HTMLSelectElement).value).toBe('');
    await userEvent.click(reopened.getByRole('button', { name: confirm }));
    expect(server.calls(method)[0]?.params).toEqual({
      sessionId: 'a',
      revision: 'rev-1',
      enabled: true,
    });
  });

  it('can confirm with defaults when the effort lookup fails', async () => {
    const { server } = await show();
    server.handlers[levels] = () => {
      throw new RpcFail('TIMEOUT');
    };
    const dialog = within(await ask());
    await dialog.findByText(/couldn’t load effort levels/i);
    await userEvent.click(dialog.getByRole('button', { name: confirm }));
    expect(server.calls(method)[0]?.params).toEqual({
      sessionId: 'a',
      revision: 'rev-1',
      enabled: true,
    });
  });

  it('ignores a late response from a cancelled dialog', async () => {
    const { server } = await show();
    server.silent.add(levels);
    const first = within(await ask());
    await first.findByText(/Checking effort levels/);
    const { id } = server.calls(levels)[0]!;
    await userEvent.click(first.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'));
    server.silent.delete(levels);
    const second = within(await ask());
    await userEvent.selectOptions(await second.findByLabelText('Codex effort'), 'high');
    server.live!.deliver({ id, result: { claude: [], codex: [] } });
    await userEvent.click(second.getByRole('button', { name: confirm }));
    expect(server.calls(method)[0]?.params).toEqual({
      sessionId: 'a',
      revision: 'rev-1',
      enabled: true,
      efforts: { codex: 'high' },
    });
  });

  it('explains the grant and waits for confirmation, then follows chat status and revokes in one click', async () => {
    const { server } = await show();
    const dialog = await ask();
    expect(dialog.textContent).toContain('this chat');
    expect(dialog.textContent).toContain('usage');
    expect(dialog.textContent).toContain('Auto');
    expect(dialog.textContent).toContain('ignored files');
    expect(server.calls(method)).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: confirm }));
    expect(server.calls(method).map((c) => c.params)).toEqual([
      { sessionId: 'a', revision: 'rev-1', enabled: true },
    ]);
    expect(screen.queryByRole('button', { name: off })).toBeNull();
    server.push('chat.status', {
      sessionId: 'a',
      seq: 2,
      status: 'working',
      header: grant('auto', 'rev-2'),
    });
    const button = await screen.findByRole('button', { name: off });
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'));
    await userEvent.click(button);
    expect(server.calls(method).at(-1)?.params).toEqual({
      sessionId: 'a',
      revision: 'rev-2',
      enabled: false,
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    server.push('chat.status', {
      sessionId: 'a',
      seq: 3,
      status: 'working',
      header: grant('ask', 'rev-3'),
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: off })).toBeNull());
  });

  it('cancels without sending and dismisses an open confirmation when the session pauses', async () => {
    const { server, chat } = await show();
    await userEvent.click(within(await ask()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'));
    await ask();
    chat.status = 'paused';
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(server.calls(method)).toHaveLength(0);
  });

  it('discards an earlier confirmation when the permission revision changes in ask mode', async () => {
    const { server, chat } = await show();
    const dialog = within(await ask());
    await userEvent.selectOptions(await dialog.findByLabelText('Claude effort'), 'high');
    server.push('chat.status', {
      sessionId: 'a',
      seq: 2,
      status: 'working',
      header: grant('ask', 'rev-1'),
    });
    await waitFor(() => expect(chat.status).toBe('working'));
    expect((screen.getByLabelText('Claude effort') as HTMLSelectElement).value).toBe('high');
    server.push('chat.status', {
      sessionId: 'a',
      seq: 3,
      status: 'working',
      header: grant('ask', 'rev-2'),
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(server.calls(method)).toHaveLength(0);
    const replacement = within(await ask());
    expect(((await replacement.findByLabelText('Claude effort')) as HTMLSelectElement).value).toBe(
      '',
    );
    await userEvent.click(replacement.getByRole('button', { name: confirm }));
    expect(server.calls(method).map((c) => c.params)).toEqual([
      { sessionId: 'a', revision: 'rev-2', enabled: true },
    ]);
  });

  it('keeps the active indicator and shows the reason when revocation fails', async () => {
    const { server } = await show(grant('auto'));
    server.handlers[method] = () => {
      throw new RpcFail('INTERNAL', 'Could not disable');
    };
    await userEvent.click(screen.getByRole('button', { name: off }));
    expect((await screen.findByRole('alert')).textContent).toContain('Could not disable');
    expect(screen.getByRole('button', { name: off })).toBeTruthy();
  });

  it('leaves a failed opt-in ungranted, and closes the prompt if the setting changes elsewhere', async () => {
    const { server } = await show();
    server.handlers[method] = () => {
      throw new RpcFail('NOT_LIVE', 'Chat is no longer live');
    };
    const dialog = await ask();
    await userEvent.click(within(dialog).getByRole('button', { name: confirm }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Chat is no longer live',
    );
    expect(screen.queryByRole('button', { name: off })).toBeNull();
    server.push('chat.status', {
      sessionId: 'a',
      seq: 2,
      status: 'idle',
      header: grant('off', 'rev-2'),
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(server.calls(method)).toHaveLength(1);
  });

  it('contacts only the paired machine that owns the chat', async () => {
    const { app, server, remote, context } = await setupTwoMachines({
      configureRemote: (s) => configure(s, grant('ask', 'remote-1')),
    });
    const scope = app.scopes.get(M1)!;
    await scope.chats.open('codex-a');
    context.set(SCOPE_CONTEXT, scope);
    render(ChatHeader, { context, props: { chat: scope.chats.get('codex-a')! } });
    const dialog = within(await ask());
    await userEvent.selectOptions(await dialog.findByLabelText('Claude effort'), 'high');
    await userEvent.click(dialog.getByRole('button', { name: confirm }));
    expect(remote.calls(method).map((c) => c.params)).toEqual([
      { sessionId: 'codex-a', revision: 'remote-1', enabled: true, efforts: { claude: 'high' } },
    ]);
    expect(remote.calls(levels).map((c) => c.params)).toEqual([{ sessionId: 'codex-a' }]);
    expect(server.calls(levels)).toHaveLength(0);
    expect(server.calls(method)).toHaveLength(0);
  });

  it.each([
    ['older service', {}, {}, false],
    ['disabled threads', grant('off'), {}, false],
    ['read-only', grant('auto'), {}, true],
    ['paused', grant('ask'), { status: 'paused', live: false }, false],
    [
      'shared',
      grant('ask'),
      { agentPair: { firstId: 'a', activeId: 'a', peerId: 'codex-b' } },
      false,
    ],
    ['child', grant('ask'), { threadOf: { coordinatorId: 'lead', title: 'Lead' } }, false],
  ] as const)('hides controls for %s chats', async (_, header, over, readOnly) => {
    await show(header, over, readOnly);
    expect(screen.queryByRole('button', { name: off })).toBeNull();
    expect((await openMenu()).queryByRole('menuitem', { name: menuItem })).toBeNull();
  });
});
