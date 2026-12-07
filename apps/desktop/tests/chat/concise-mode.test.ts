import type { ChatItem, ChatTask } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, onTestFinished } from 'vitest';
import ChatView from '../../src/lib/components/chat/ChatView.svelte';
import { LOCAL, setup, summary } from '../layout/harness';
import { text, tool, user } from './fixtures';
import { turnLayout } from './turn-layout';

const mount = async (
  over: Partial<ChatTask> = {},
  items: ChatItem[] = [
    user('u1', 'Find the bug'),
    tool('agent', 'Agent', { description: 'Explore the parser' }),
    text('a1', 'Found it'),
  ],
) => {
  const task: ChatTask = {
    taskId: 'agent',
    toolUseId: 'tu-agent',
    kind: 'agent',
    taskType: 'local_agent',
    description: 'Explore the parser',
    status: 'running',
    startedAt: Date.now(),
    ...over,
  };
  const env = await setup((server) => {
    server.handlers['chat.open'] = () => ({
      summary: summary('s', { live: true, status: 'idle' }),
      header: {},
      items,
      tasks: [task],
      hasMore: false,
      seq: 1,
    });
    server.handlers['chat.timeline'] = () => ({ blocks: [] });
  });
  await env.app.chats.open('s');
  const rendered = render(ChatView, {
    context: env.context,
    props: { ref: { machineId: LOCAL, sessionId: 's' } },
  });
  await screen.findByRole('textbox', { name: 'Message' });
  return { ...env, ...rendered };
};

describe('Turns view integration', () => {
  it('keeps the composer and draft mounted across all views with separate list memories', async () => {
    const { app } = await mount();
    const composer = screen.getByRole('textbox', { name: 'Message' });
    await userEvent.type(composer, 'Keep this draft');
    const switcher = screen.getByRole('group', { name: 'Chat view' });
    expect(
      within(switcher)
        .getAllByRole('button')
        .map((button) => button.textContent?.trim()),
    ).toEqual(['Chat', 'Turns', 'Timeline']);
    await userEvent.click(within(switcher).getByRole('button', { name: 'Turns' }));
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(composer.getAttribute('aria-disabled')).toBe('true');
    expect(composer.isConnected).toBe(true);
    expect(composer.textContent).toBe('Keep this draft');
    const chat = app.chats.byId.get('s')!;
    expect(chat.conciseView).not.toBe(chat.view);
    await userEvent.click(within(switcher).getByRole('button', { name: 'Timeline' }));
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(composer.isConnected).toBe(true);
    await userEvent.click(within(switcher).getByRole('button', { name: 'Turns' }));
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(composer.isConnected).toBe(true);
    expect(composer.textContent).toBe('Keep this draft');
    // Turns' boxes are remembered in its own list memory; Chat's has none.
    expect([...(chat.conciseView.turnScroll?.keys() ?? [])]).toEqual(['concise-turn:u1']);
    expect(chat.view.turnScroll).toBeUndefined();
    await userEvent.click(within(switcher).getByRole('button', { name: 'Chat' }));
    expect(screen.getByRole('textbox', { name: 'Message' })).toBe(composer);
    expect(composer.getAttribute('aria-disabled')).toBe('false');
    expect(composer.textContent).toBe('Keep this draft');
  });

  it('allows Turns on a copied chat without loading Timeline', async () => {
    const { app, server } = await mount();
    app.chats.byId.get('s')!.copiedAt = Date.now() - 1000;
    await userEvent.click(screen.getByRole('button', { name: 'Turns' }));
    await screen.findByText('Found it');
    expect(app.chats.viewOf('s')).toBe('concise');
    expect(server.calls('chat.timeline')).toHaveLength(0);
  });

  it('opens the full conversation before Activity navigates to a hidden tool', async () => {
    const { app, container } = await mount();
    await userEvent.click(screen.getByRole('button', { name: 'Turns' }));
    await userEvent.click(
      screen.getByRole('button', { name: 'Show Explore the parser in the chat' }),
    );
    await waitFor(() => expect(app.chats.viewOf('s')).toBe('conversation'));
    await waitFor(() => expect(container.querySelector('[data-item-id="agent"]')).toBeTruthy());
  });

  it("reveals a finished agent's summary where Turns shows it, without leaving Turns", async () => {
    const layout = turnLayout();
    layout.install();
    onTestFinished(layout.restore);
    const replies = Array.from({ length: 30 }, (_, i) => text(`r${i}`, `Step ${i}`));
    const { app, container } = await mount(
      // It ended before the turn's later replies: its row is where its call is.
      { status: 'completed', endedAt: 1_700_000_000_000, summary: 'The parser drops a token.' },
      [
        user('u1', 'Find the bug'),
        ...replies,
        tool('agent', 'Agent', { description: 'Explore the parser' }),
        text('a1', 'Found it'),
        ...Array.from({ length: 20 }, (_, i) => text(`z${i}`, `Later ${i}`)),
      ],
    );
    await userEvent.click(screen.getByRole('button', { name: 'Turns' }));
    await userEvent.click(
      screen.getByRole('button', { name: 'Show Explore the parser in the chat' }),
    );
    // Still Turns: its box scrolled to the summary, which is highlighted.
    const summary = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        '[data-concise-item="task-summary:tu-agent"]',
      );
      expect(el?.dataset.flash).toBe('true');
      return el!;
    });
    expect(app.chats.viewOf('s')).toBe('concise');
    const box = summary.closest<HTMLElement>('[data-turn-scroll]')!;
    expect(box.getAttribute('aria-label')).toBe('Replies to “Find the bug”');
    expect(Number(summary.dataset.top)).toBeGreaterThan(0);
    await waitFor(() => expect(box.scrollTop).toBe(Number(summary.dataset.top)));
    expect(
      container.querySelector('[data-row="concise-turn:u1"]')?.hasAttribute('data-flash'),
    ).toBe(true);
  });
});
