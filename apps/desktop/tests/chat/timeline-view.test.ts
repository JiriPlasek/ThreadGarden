import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TimelineBlock } from '@threadgarden/protocol';
import TimelineView from '../../src/lib/components/chat/TimelineView.svelte';

const T = Date.parse('2026-11-20T09:00:00Z');
const block: TimelineBlock = {
  id: 'turn:u',
  kind: 'turn',
  title: 'Port billing',
  outcome: 'Tests passed',
  status: 'completed',
  startedAt: T,
  promptAt: T,
  endedAt: T + 3600000,
  toolCount: 12,
  agentCount: 2,
  tokens: 4700000,
};

describe('timeline view', () => {
  it('refreshes an open inspector when a live turn advances, and only then', async () => {
    let report = 'Initial live report';
    let current: TimelineBlock = { ...block, outcome: 'Summary one' };
    const detail = vi.fn(async () => ({
      items: [
        { kind: 'assistantText' as const, id: 'live-answer', markdown: report, streaming: false },
      ],
      hasMore: false,
    }));
    const load = vi.fn(async () => ({ blocks: [current] }));
    render(TimelineView, {
      sessionId: 's',
      revision: 1,
      load,
      detail,
    });
    await userEvent.click(await screen.findByRole('button', { name: /Turn: Port billing/ }));
    expect(await screen.findByText('Initial live report')).toBeTruthy();
    // Unchanged: its messages are not read again.
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(detail).toHaveBeenCalledTimes(1);
    report = 'Final live report';
    current = { ...block, outcome: 'Summary two' };
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('complementary', { name: 'Timeline details' })).toBeTruthy();
    expect(await screen.findByText('Final live report')).toBeTruthy();
  });

  it('opens a block for inspection, pages its messages, and closes the inspector', async () => {
    const detail = vi.fn(async (_id: string, offset: number) =>
      offset === 0
        ? {
            items: [
              {
                kind: 'assistantText' as const,
                id: 'a',
                markdown: 'Saved report',
                streaming: false,
              },
            ],
            hasMore: true,
          }
        : {
            items: [
              {
                kind: 'assistantText' as const,
                id: 'b',
                markdown: 'Next report',
                streaming: false,
              },
            ],
            hasMore: false,
          },
    );
    render(TimelineView, { sessionId: 's', load: async () => ({ blocks: [block] }), detail });
    await userEvent.click(await screen.findByRole('button', { name: /Turn: Port billing/ }));
    expect(await screen.findByText('Saved report')).toBeTruthy();
    expect(document.querySelector('[data-timeline-block-time]')?.textContent).not.toMatch(
      /You|Turn/,
    );
    expect(screen.queryByText(/Short entries expanded/)).toBeNull();
    expect(screen.getAllByText(/4.7M tokens/).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: 'Load more messages' }));
    expect(await screen.findByText('Next report')).toBeTruthy();
    expect(detail).toHaveBeenLastCalledWith('turn:u', 1);
    await userEvent.click(screen.getByRole('button', { name: 'Close timeline details' }));
    expect(screen.queryByRole('complementary', { name: 'Timeline details' })).toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/Turn: Port billing/);
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('complementary', { name: 'Timeline details' })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('complementary', { name: 'Timeline details' })).toBeNull();
  });

  it.each([
    { startedAt: undefined, endedAt: undefined },
    { startedAt: undefined, endedAt: T + 3600000 },
    { startedAt: T, endedAt: undefined },
  ])('hides entries with incomplete timing %j and retries failed reads', async (timing) => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('Disconnected'))
      .mockResolvedValue({ blocks: [{ ...block, ...timing }] });
    render(TimelineView, {
      sessionId: 's',
      load,
      detail: async () => ({ items: [], hasMore: false }),
    });
    // One read on open; the visible retry reads again.
    expect(await screen.findByText('Disconnected')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No timeline entries to show.')).toBeTruthy();
    expect(screen.queryByText(/Timing unavailable/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Turn: Port billing/ })).toBeNull();
    expect(screen.queryByText(/Nov 20/)).toBeNull();
  });

  it('reads the timeline once on open and does not tick while nothing runs', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const load = vi.fn(async () => ({ blocks: [block] }));
    render(TimelineView, {
      sessionId: 's',
      revision: 7,
      load,
      detail: async () => ({ items: [], hasMore: false }),
    });
    await screen.findByRole('button', { name: /Turn: Port billing/ });
    await new Promise((r) => setTimeout(r, 500)); // past the revision debounce
    expect(load).toHaveBeenCalledTimes(1);
    expect(intervals.mock.calls.filter(([, ms]) => ms === 5000)).toHaveLength(0);
    intervals.mockRestore();
  });

  it('ticks while a block runs', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    render(TimelineView, {
      sessionId: 's',
      load: async () => ({
        blocks: [{ ...block, status: 'running' as const, endedAt: undefined }],
      }),
      detail: async () => ({ items: [], hasMore: false }),
    });
    await screen.findByRole('button', { name: /Turn: Port billing/ });
    expect(intervals.mock.calls.filter(([, ms]) => ms === 5000)).toHaveLength(1);
    intervals.mockRestore();
  });

  it('comes back for agents still being read', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({ blocks: [block], pending: true })
      .mockResolvedValue({ blocks: [block] });
    render(TimelineView, {
      sessionId: 's',
      load,
      detail: async () => ({ items: [], hasMore: false }),
    });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2), { timeout: 3000 });
  });

  it('a failed Load more keeps its place: Retry asks for the same page', async () => {
    const page = (id: string, more: boolean) => ({
      items: [{ kind: 'assistantText' as const, id, markdown: `Report ${id}`, streaming: false }],
      hasMore: more,
    });
    const detail = vi
      .fn()
      .mockResolvedValueOnce(page('a', true))
      .mockRejectedValueOnce(new Error('Disconnected'))
      .mockResolvedValueOnce(page('b', false));
    render(TimelineView, { sessionId: 's', load: async () => ({ blocks: [block] }), detail });
    await userEvent.click(await screen.findByRole('button', { name: /Turn: Port billing/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Load more messages' }));
    expect(await screen.findByText('Disconnected')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Report b')).toBeTruthy();
    expect(screen.getByText('Report a')).toBeTruthy();
    expect(detail.mock.calls.map((c) => c[1])).toEqual([0, 1, 1]);
  });

  it('upserts an earlier message a later page updated instead of repeating it', async () => {
    const text = (id: string, markdown: string) => ({
      kind: 'assistantText' as const,
      id,
      markdown,
      streaming: false,
    });
    const detail = vi
      .fn()
      .mockResolvedValueOnce({ items: [text('a', 'Draft a')], hasMore: true })
      .mockResolvedValueOnce({
        items: [text('a', 'Final a'), text('b', 'Then b')],
        hasMore: false,
      });
    render(TimelineView, { sessionId: 's', load: async () => ({ blocks: [block] }), detail });
    await userEvent.click(await screen.findByRole('button', { name: /Turn: Port billing/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Load more messages' }));
    expect(await screen.findByText('Then b')).toBeTruthy();
    expect(screen.getByText('Final a')).toBeTruthy();
    expect(screen.queryByText('Draft a')).toBeNull();
  });

  it('tells the machine when the Timeline is left', async () => {
    const onLeave = vi.fn();
    const view = render(TimelineView, {
      sessionId: 's',
      load: async () => ({ blocks: [block] }),
      detail: async () => ({ items: [], hasMore: false }),
      onLeave,
    });
    await screen.findByRole('button', { name: /Turn: Port billing/ });
    view.unmount();
    expect(onLeave).toHaveBeenCalledWith('s');
  });

  it('reads a running block’s details again every 10 s though it looks the same', async () => {
    let clock = Date.now();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const running = { ...block, status: 'running' as const, endedAt: undefined };
    const detail = vi.fn(async () => ({ items: [], hasMore: false }));
    const load = vi.fn(async () => ({ blocks: [running] }));
    render(TimelineView, { sessionId: 's', load, detail });
    await userEvent.click(await screen.findByRole('button', { name: /Turn: Port billing/ }));
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(detail).toHaveBeenCalledTimes(1);
    clock += 11_000;
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    now.mockRestore();
  });

  it('keeps asking for agents still being read after a failed attempt', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({ blocks: [block], pending: true })
      .mockRejectedValueOnce(new Error('Disconnected'))
      .mockResolvedValue({ blocks: [block] });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      render(TimelineView, {
        sessionId: 's',
        load,
        detail: async () => ({ items: [], hasMore: false }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1500); // asks again: fails
      expect(load).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1500); // and again
      expect(load).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the selected block drawn when it is scrolled far away, and focus returns to it', async () => {
    const far: TimelineBlock = {
      ...block,
      id: 'turn:far',
      title: 'Far later',
      startedAt: T + 10 * 3600000,
      promptAt: T + 10 * 3600000,
      endedAt: T + 11 * 3600000,
    };
    render(TimelineView, {
      sessionId: 's',
      load: async () => ({ blocks: [block, far] }),
      detail: async () => ({ items: [], hasMore: false }),
    });
    await userEvent.click(await screen.findByRole('button', { name: /Turn: Port billing/ }));
    const area = document.querySelector<HTMLElement>('[data-timeline-scroll]')!;
    area.scrollTop = 100_000;
    area.dispatchEvent(new Event('scroll'));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Turn: Far later/ })).toBeNull(),
    );
    expect(screen.getByRole('button', { name: /Turn: Port billing/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Close timeline details' }));
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/Turn: Port billing/);
  });
  it('shows each agent of a team in its own column, named on its blocks', async () => {
    const load = vi.fn(async () => ({
      blocks: [
        { ...block, id: 'turn:a', title: 'Plan the port', provider: 'claude' as const },
        { ...block, id: 'peer:turn:b', title: 'Review the port', provider: 'codex' as const },
      ],
    }));
    render(TimelineView, { sessionId: 's', revision: 1, load, detail: vi.fn() });
    expect(
      await screen.findByRole('button', { name: /Turn \(Codex\): Review the port/ }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: /Turn \(Claude\): Plan the port/ })).toBeTruthy();
    expect(screen.getByText('Claude')).toBeTruthy();
    expect(screen.getByText('Codex')).toBeTruthy();
    expect(screen.queryByText('Main chat')).toBeNull();
  });
});
