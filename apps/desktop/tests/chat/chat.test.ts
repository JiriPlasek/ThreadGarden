import type { ChatItem } from '@threadgarden/protocol';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatView from '../../src/lib/components/chat/ChatView.svelte';
import MessageList from '../../src/lib/components/chat/MessageList.svelte';
import ResultFooter from '../../src/lib/components/chat/items/ResultFooter.svelte';
import ToolCallRow from '../../src/lib/components/chat/items/ToolCallRow.svelte';
import { finishedAt } from '../../src/lib/format/time';
import { settings } from '../../src/lib/state/settings.svelte';
import { LOCAL, here, setup, summary } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';
import { manyItems, text, tool, unknownItem, user } from './fixtures';

const rows = (root: HTMLElement) => root.querySelectorAll('[data-row]');

describe('message list', () => {
  it('lets the reader inspect every grouped notification and the team handoff', async () => {
    const notice = {
      kind: 'system',
      level: 'info',
      text: 'Task completed: Codex agent turn ended',
    } as const;
    render(MessageList, {
      items: [
        user('u', '[Threadgarden] Review the previous work.'),
        { ...notice, id: 'a' },
        { ...notice, id: 'b' },
        { ...notice, id: 'c' },
      ],
    });
    await userEvent.click(await screen.findByText(/3 tasks completed/));
    expect(screen.getAllByRole('note')).toHaveLength(3);
    const handoff = screen.getByText(/Threadgarden handoff/);
    expect(handoff.closest('details')?.open).toBe(false);
    await userEvent.click(handoff);
    expect(handoff.closest('details')?.open).toBe(true);
    expect(screen.getByText(/Review the previous work/)).toBeTruthy();
  });

  it('keeps the original approval accessible inside a matching command', async () => {
    const input = { command: 'pwd' };
    render(MessageList, {
      items: [
        {
          kind: 'permissionRequest',
          id: 'p',
          requestId: 'r',
          variant: 'tool',
          state: 'allowed',
          suggestions: [],
          toolName: 'Bash',
          input,
        },
        tool('b', 'Bash', input),
      ],
    });
    const cmd = await screen.findByRole('button', { name: /Allowed.*Bash.*pwd/ });
    expect(cmd.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(cmd);
    expect(screen.getByRole('group', { name: /Permission request: Allowed/ })).toBeTruthy();
  });

  it('explains that a Codex fork includes the selected turn reply', async () => {
    const fork = vi.fn();
    render(MessageList, {
      items: [user('u1'), text('a1', 'answer')],
      agentName: 'Codex',
      onFork: fork,
    });
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Fork through this completed turn (includes its reply)',
      }),
    );
    expect(fork).toHaveBeenCalledWith('u1');
    expect(screen.queryByRole('button', { name: 'Fork from this message' })).toBeNull();
  });

  it('offers no Remove for a queued message already being handed to the agent', async () => {
    render(MessageList, {
      items: [user('u1')],
      agentName: 'Codex',
      queued: [
        { id: 'q1', text: 'waiting', ts: 1 },
        { id: 'q2', text: 'on its way', ts: 2, delivering: true },
      ],
      onWithdraw: vi.fn(),
    });
    const rows = await screen.findAllByRole('group', { name: 'Queued message' });
    expect(within(rows[0]!).getByRole('button', { name: /Remove/ })).toBeTruthy();
    expect(within(rows[1]!).queryByRole('button', { name: /Remove/ })).toBeNull();
    expect(within(rows[1]!).getByText('Sending to Codex…')).toBeTruthy();
  });

  it('says below each message when it was sent; not a queued one, nor one without a time', async () => {
    const ts = 1_700_000_000_000;
    const { container } = render(MessageList, {
      items: [user('u1', 'timed', { ts }), user('u2', 'untimed', { ts: undefined })],
      queued: [{ id: 'q1', text: 'waiting', ts: ts + 1 }],
    });
    await screen.findByRole('group', { name: 'Queued message' });
    const sent = container.querySelector('[data-row="u1"] time[data-sent-at]');
    expect(sent?.textContent).toBe(finishedAt(ts));
    expect(sent?.getAttribute('datetime')).toBe(new Date(ts).toISOString());
    expect(container.querySelector('[data-row="u2"] [data-sent-at]')).toBeNull();
    expect(container.querySelector('[data-queued-message] [data-sent-at]')).toBeNull();
  });

  it('renders 5,000 items with fewer than 120 DOM rows', async () => {
    const { container } = render(MessageList, { items: manyItems(5000) });
    await waitFor(() => expect(rows(container).length).toBeGreaterThan(0));
    expect(rows(container).length).toBeLessThan(120);
    // A new list starts at the newest message.
    expect(container.textContent).toContain('answer number 4999');
    expect(container.textContent).not.toContain('question number 0');
  });

  it('Agent tool groups child items', async () => {
    const items: ChatItem[] = [
      user('u1', 'find the bug'),
      tool(
        't1',
        'Agent',
        { description: 'Explore the parser', subagent_type: 'Explore' },
        {
          toolUseId: 'tu-agent',
          status: 'running',
        },
      ),
      text('c1', 'looking at the parser', { parentToolUseId: 'tu-agent' }),
      tool('c2', 'Read', { file_path: '/src/parser.ts' }, { parentToolUseId: 'tu-agent' }),
      text('a1', 'main thread answer'),
    ];
    const { container } = render(MessageList, { items });
    await waitFor(() => expect(rows(container).length).toBe(3));

    const toggle = screen.getByRole('button', { name: /Explore the parser/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).toContain('2 steps');
    await userEvent.click(toggle);
    const group = screen.getByRole('group', { name: /subagent/i });
    expect(within(group).getByText('looking at the parser')).toBeTruthy();
    expect(within(group).getByText(/parser\.ts/)).toBeTruthy();
    // Children are not rendered again at the top level.
    expect(screen.getAllByText('looking at the parser')).toHaveLength(1);
  });

  it('a queued message that has just joined the transcript shows once, without a crash', async () => {
    // The user item and the queued list come in separate updates: for a moment
    // the same id is in both (a slow machine renders that moment).
    const queued = [{ id: 'u2', text: 'perm needed', ts: 1 }];
    const { container, rerender } = render(MessageList, {
      items: [user('u1'), text('a1', 'answer')],
      queued,
      working: true,
    });
    await waitFor(() => expect(container.querySelector('[data-queued-message]')).toBeTruthy());
    await rerender({
      items: [user('u1'), text('a1', 'answer'), user('u2', 'perm needed')],
      queued,
      working: true,
    });
    await waitFor(() => expect(container.querySelector('[data-queued-message]')).toBeNull());
    expect(container.querySelectorAll('[data-row="u2"]')).toHaveLength(1);
    expect(screen.getAllByText('perm needed')).toHaveLength(1);
  });

  it('while a turn works and nothing is moving, says it is waiting for Claude', async () => {
    const { rerender } = render(MessageList, { items: [user('u1')], working: true });
    const waiting = await screen.findByRole('status', { name: /waiting for claude/i });
    expect(waiting.textContent).toContain('Waiting for Claude');

    // Output starts streaming: the indicator goes at once.
    await rerender({ items: [user('u1'), text('a1', 'Hel', { streaming: true })], working: true });
    await waitFor(() => expect(screen.queryByRole('status', { name: /waiting/i })).toBeNull());
  });

  it('the waiting row sits above the queued messages, and they never decide it', async () => {
    const queued = [{ id: 'q1', text: 'also check the docs', ts: 1 }];
    const { container, rerender } = render(MessageList, {
      items: [user('u1')],
      queued,
      working: true,
    });
    await screen.findByRole('status', { name: /waiting for claude/i });
    // Conversation, then the waiting row, then the greyed queued message.
    expect([...rows(container)].map((r) => r.getAttribute('data-row'))).toEqual([
      'u1',
      'tg:waiting',
      'q1',
    ]);

    // Claude streams output: no waiting row, though a queued message still follows.
    await rerender({
      items: [user('u1'), text('a1', 'Hel', { streaming: true })],
      queued,
      working: true,
    });
    await waitFor(() => expect(screen.queryByRole('status', { name: /waiting/i })).toBeNull());
    expect(screen.getByRole('group', { name: /queued message/i })).toBeTruthy();
  });

  it('shows no waiting indicator while output streams or when no turn works', async () => {
    render(MessageList, {
      items: [user('u1'), tool('b1', 'Bash', { command: 'ls' }, { status: 'running' })],
      working: true,
    });
    render(MessageList, { items: [user('u2')], working: false });
    await new Promise((r) => setTimeout(r, 700));
    expect(screen.queryByRole('status', { name: /waiting/i })).toBeNull();
  });

  it('unknown item shows raw JSON collapsed', async () => {
    const raw = { type: 'future_thing', payload: { answer: 42 } };
    const { container } = render(MessageList, {
      items: [user('u1'), unknownItem('x1', 'future_thing', raw)],
    });
    const toggle = await screen.findByRole('button', { name: /unrecognised item.*future_thing/i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('"answer": 42');
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('"answer": 42');
  });

  it('consecutive unknown items collapse into one expandable row (R12)', async () => {
    const { container } = render(MessageList, {
      items: [
        unknownItem('x1', 'alpha', { type: 'alpha', n: 1 }),
        unknownItem('x2', 'beta', { type: 'beta', n: 2 }),
        unknownItem('x3', 'gamma', { type: 'gamma', n: 3 }),
      ],
    });
    await waitFor(() => expect(rows(container).length).toBe(1));
    const toggle = screen.getByRole('button', { name: /3 unrecognised items/i });
    expect(container.textContent).not.toContain('"n": 1');
    await userEvent.click(toggle);
    for (const n of [1, 2, 3]) expect(container.textContent).toContain(`"n": ${n}`);
  });

  it('sticks to the bottom while streaming unless the user scrolled up', async () => {
    const items = manyItems(300);
    const { container, rerender } = render(MessageList, { items });
    const viewport = container.querySelector<HTMLElement>('[data-viewport]')!;
    await waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    const bottom = viewport.scrollTop;

    await rerender({ items: [...items, text('new1', 'brand new')] });
    await waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(bottom));
    expect(container.textContent).toContain('brand new');

    // The user scrolls up: new output no longer moves the view.
    viewport.scrollTop = 1000;
    await fireEvent.scroll(viewport);
    await rerender({ items: [...items, text('new1', 'brand new'), text('new2', 'newer')] });
    await new Promise((r) => setTimeout(r, 30));
    expect(viewport.scrollTop).toBe(1000);
  });

  it('keeps following when the list grows taller before its new height is measured', async () => {
    const items = manyItems(300);
    const { container, rerender } = render(MessageList, { items, fallbackHeight: 600 });
    const viewport = container.querySelector<HTMLElement>('[data-viewport]')!;
    await waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    const bottom = viewport.scrollTop;

    // A line under the list goes away: the list is 23px taller and the browser pulls
    // the scroll back by as much. Its ResizeObserver reports the new height only later.
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => 623 });
    viewport.scrollTop = bottom - 23;
    await fireEvent.scroll(viewport);
    expect(screen.queryByRole('button', { name: /jump to latest/i })).toBeNull();

    await rerender({ items: [...items, text('new1', 'brand new')], fallbackHeight: 600 });
    await waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(bottom));
  });

  it('keeps following when the list grew and shrank before either was measured', async () => {
    const items = manyItems(300);
    const { container, rerender } = render(MessageList, { items, fallbackHeight: 600 });
    const viewport = container.querySelector<HTMLElement>('[data-viewport]')!;
    await waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    const bottom = viewport.scrollTop;

    // A line under the list went away (23px taller, the browser pulled the scroll back),
    // then a panel came: 43px shorter than before.
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => 557 });
    viewport.scrollTop = bottom - 23;
    await fireEvent.scroll(viewport);
    expect(screen.queryByRole('button', { name: /jump to latest/i })).toBeNull();

    await rerender({ items: [...items, text('new1', 'brand new')], fallbackHeight: 600 });
    await waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(bottom));

    // The user's own scroll, with the height known, still stops it.
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => 600 });
    viewport.scrollTop = bottom - 100;
    await fireEvent.scroll(viewport);
    expect(screen.getByRole('button', { name: /jump to latest/i })).toBeTruthy();
  });

  it('asks for older items near the top', async () => {
    const onLoadOlder = vi.fn();
    const { container } = render(MessageList, {
      items: manyItems(300),
      hasMore: true,
      onLoadOlder,
    });
    const viewport = container.querySelector<HTMLElement>('[data-viewport]')!;
    await waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    expect(onLoadOlder).not.toHaveBeenCalled();
    viewport.scrollTop = 0;
    await fireEvent.scroll(viewport);
    expect(onLoadOlder).toHaveBeenCalled();
  });
});

describe('scroll anchoring', () => {
  type Observed = { cb: ResizeObserverCallback; els: Set<Element> };
  const observers: Observed[] = [];
  let original: typeof ResizeObserver;

  beforeEach(() => {
    original = globalThis.ResizeObserver;
    class ControlledResizeObserver {
      o: Observed;
      constructor(cb: ResizeObserverCallback) {
        this.o = { cb, els: new Set() };
        observers.push(this.o);
      }
      observe(el: Element): void {
        this.o.els.add(el);
      }
      unobserve(el: Element): void {
        this.o.els.delete(el);
      }
      disconnect(): void {
        this.o.els.clear();
      }
    }
    globalThis.ResizeObserver = ControlledResizeObserver as unknown as typeof ResizeObserver;
    window.ResizeObserver = globalThis.ResizeObserver;
  });
  afterEach(() => {
    globalThis.ResizeObserver = original;
    window.ResizeObserver = original;
    observers.length = 0;
  });

  /** Reports a height for every observed row (as the browser would after layout). */
  const measureAll = (height: (key: string) => number) => {
    for (const o of observers) {
      const entries = [...o.els]
        .filter((el) => el instanceof HTMLElement && el.dataset.row !== undefined)
        .map((el) => ({
          target: el,
          borderBoxSize: [{ blockSize: height((el as HTMLElement).dataset.row!) }],
        }));
      if (entries.length) o.cb(entries as unknown as ResizeObserverEntry[], o as never);
    }
  };

  it('keeps the visible row in place when rows are measured and older items prepended', async () => {
    const items = manyItems(300);
    const { container, rerender } = render(MessageList, { items, hasMore: true });
    const viewport = container.querySelector<HTMLElement>('[data-viewport]')!;
    await waitFor(() => expect(rows(container).length).toBeGreaterThan(0));

    // Scroll somewhere in the middle and note which row is at the top.
    viewport.scrollTop = 3000;
    await fireEvent.scroll(viewport);
    await waitFor(() => expect(rows(container).length).toBeGreaterThan(0));
    const rowTop = (key: string) => {
      const el = container.querySelector<HTMLElement>(`[data-row="${key}"]`)!;
      return Number(el.dataset.top);
    };
    const firstVisible = [...rows(container)]
      .map((el) => (el as HTMLElement).dataset.row!)
      .find((k) => rowTop(k) + 1 > viewport.scrollTop)!;
    const before = rowTop(firstVisible) - viewport.scrollTop;

    // Rendered rows turn out much taller than estimated.
    measureAll(() => 300);
    await waitFor(() => expect(rowTop(firstVisible) - viewport.scrollTop).toBe(before));

    // Older history arrives above.
    const older: ChatItem[] = Array.from({ length: 50 }, (_, i) => text(`old${i}`, `old ${i}`));
    await rerender({ items: [...older, ...items], hasMore: true });
    await waitFor(() => expect(rowTop(firstVisible) - viewport.scrollTop).toBe(before));
  });
});

describe('turn footer', () => {
  it("reads duration, this turn's new tokens and when it finished; never the cost", () => {
    const ts = Date.now() - 60_000;
    const { container } = render(ResultFooter, {
      item: {
        kind: 'result',
        id: 'turn-end:a1',
        isError: false,
        durationMs: 13_100,
        costUsd: 740.71,
        ts,
        usage: {
          input_tokens: 120,
          cache_creation_input_tokens: 13_000,
          cache_read_input_tokens: 648_000,
          output_tokens: 1_100,
        },
      },
    });
    // Cache reads are the old context read again: not this turn's tokens.
    expect(container.textContent?.trim()).toBe(
      `Turn finished · 13.1 s · 14k tokens · ${finishedAt(ts)}`,
    );
    expect(container.textContent).not.toContain('$');
    const tokens = screen.getByText('14k tokens');
    expect(tokens.getAttribute('title')).toContain('648k cache reads');
  });

  it('shows what it knows: a history turn without usage or time is just its end', () => {
    const { container } = render(ResultFooter, {
      item: { kind: 'result', id: 'turn-end:a1', isError: true },
    });
    expect(container.textContent?.trim()).toBe('Turn ended with an error');
    // Outside a message list there is no turn to copy.
    expect(screen.queryByRole('button')).toBeNull();
  });

  it("copies its turn's text in Turns: no tool calls, subagent output or earlier turns", async () => {
    const writeText = vi.fn<(s: string) => Promise<void>>(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(MessageList, {
      concise: true,
      items: [
        user('u1'),
        text('a0', 'earlier turn'),
        { kind: 'result', id: 'r1', isError: false },
        user('u2'),
        text('a1', 'First **part**.'),
        tool('t1', 'Bash', { command: 'ls' }),
        text('sub', 'subagent says', { parentToolUseId: 'tu-t1' }),
        user('u3', 'sent while it ran'),
        text('a2', 'Second part.'),
        { kind: 'result', id: 'r2', isError: false },
      ],
    });
    const buttons = await screen.findAllByRole('button', { name: "Copy this turn's text" });
    await userEvent.click(buttons.at(-1)!);
    expect(writeText).toHaveBeenCalledWith('First **part**.\n\nSecond part.');
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();
    // With "Copy replies as Markdown" off, the same turn copies as plain text.
    settings.copyMarkdown = false;
    try {
      await userEvent.click(
        screen.getAllByRole('button', { name: /Copy this turn's text|Copied/ }).at(-1)!,
      );
      expect(writeText).toHaveBeenLastCalledWith('First part.\n\nSecond part.');
    } finally {
      settings.copyMarkdown = true;
    }
  });
});

describe('tool rows', () => {
  it('Edit tool renders a diff', async () => {
    const item = tool('e1', 'Edit', {
      file_path: '/src/app.ts',
      old_string: 'const a = 1;\nconst b = 2;\n',
      new_string: 'const a = 1;\nconst b = 3;\n',
    });
    const { container } = render(ToolCallRow, { item });
    const toggle = screen.getByRole('button', { name: /Edit.*app\.ts/ });
    expect(toggle.textContent).toContain('+1');
    expect(toggle.textContent).toContain('−1');
    await userEvent.click(toggle);

    const del = container.querySelector('[data-diff="del"]')!;
    const add = container.querySelector('[data-diff="add"]')!;
    expect(del.textContent).toContain('const b = 2;');
    expect(add.textContent).toContain('const b = 3;');

    await userEvent.click(screen.getByRole('button', { name: /side by side/i }));
    expect(container.querySelector('[data-diff-mode="split"]')).toBeTruthy();
  });

  it('a long Grep or Glob path ends in an ellipsis and says the whole of it on hover', () => {
    const long = `${'/home/jiri/projects/threadgarden/'.repeat(4)}src/**/*.ts`;
    render(ToolCallRow, { item: tool('g1', 'Grep', { pattern: 'needle', path: long }) });
    const detail = screen.getByText(`· in ${long}`);
    expect(detail.className).toContain('truncate');
    expect(detail.getAttribute('title')).toBe(`in ${long}`);
    cleanup();
    render(ToolCallRow, { item: tool('g2', 'Glob', { pattern: long }) });
    const target = screen.getByText(long);
    expect(target.className).toContain('truncate');
    expect(target.getAttribute('title')).toBe(long);
  });

  it('Bash shows the command and exit status; truncated output is flagged', async () => {
    const item = tool(
      'b1',
      'Bash',
      { command: 'npm test' },
      {
        status: 'error',
        resultText: 'Exit code 1\nFAIL',
        resultTruncated: true,
      },
    );
    render(ToolCallRow, { item });
    const toggle = screen.getByRole('button', { name: /Bash.*npm test/ });
    expect(toggle.textContent).toContain('exit 1');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/output truncated/i)).toBeTruthy();
    expect(screen.getByText(/FAIL/)).toBeTruthy();
  });

  it('a call waiting on its permission check says so, until it is no longer running', async () => {
    const item = tool(
      'p1',
      'Bash',
      { command: 'rm -rf build' },
      { status: 'running', checkingPermission: true },
    );
    const { rerender } = render(ToolCallRow, { item });
    expect(screen.getByRole('button', { name: /Bash/ }).textContent).toContain(
      'Checking permission…',
    );
    await rerender({ item: { ...item, status: 'ok', resultText: '' } });
    expect(screen.getByRole('button', { name: /Bash/ }).textContent).not.toContain(
      'Checking permission',
    );
  });

  it('unknown tools show the name and compact JSON', () => {
    render(ToolCallRow, { item: tool('m1', 'mcp__db__query', { sql: 'select 1' }) });
    const toggle = screen.getByRole('button', { name: /mcp__db__query/ });
    expect(toggle.textContent).toContain('"sql":"select 1"');
  });
});

describe('chat view', () => {
  it('implements a Codex plan through native permission controls before sending the instruction', async () => {
    const sessionId = 'codex-00000000-0000-4000-8000-000000000001';
    const { server, app, context } = await setup((server) => {
      server.handlers['chat.open'] = () => ({
        summary: summary(sessionId, { live: true, status: 'idle' }),
        header: { runtime: 'codex', model: 'codex:test-model', permissionMode: 'plan' },
        items: [text('plan', 'Review this plan')],
        hasMore: false,
        seq: 1,
      });
      server.handlers['chat.setPermissionMode'] = () => ({});
      server.handlers['chat.send'] = () => ({ queued: false });
    });
    await app.chats.open(sessionId);
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId } } });
    expect(await screen.findByText('Context not reported')).toBeTruthy();
    await userEvent.click(await screen.findByRole('button', { name: 'Implement plan' }));
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    expect(server.calls('chat.setPermissionMode')[0]?.params).toEqual({
      sessionId,
      value: 'acceptEdits',
    });
    expect(server.calls('chat.send')[0]?.params).toMatchObject({
      sessionId,
      text: 'Implement the plan.',
    });
  });
  const streamingSetup = () =>
    setup((server) => {
      server.handlers['chat.open'] = (p) => ({
        summary: summary((p as { sessionId: string }).sessionId, { status: 'working', live: true }),
        header: { model: 'opus', permissionMode: 'default' },
        items: [user('u1', 'hi'), text('s1', 'Hel', { streaming: true })],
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
        { value: 'sonnet', displayName: 'Sonnet', description: '' },
      ];
      server.handlers['chat.resumeCommand'] = (p) => ({
        command: `claude --resume ${(p as { sessionId: string }).sessionId}`,
      });
      server.handlers['chat.setModel'] = () => ({});
      server.handlers['chat.setPermissionMode'] = () => ({});
      server.handlers['chat.end'] = () => ({});
      server.handlers['chat.fork'] = () => ({ sessionId: 'forked-1' });
    });

  it('streaming text updates one element', async () => {
    const { server, app, context } = await streamingSetup();
    await app.chats.open('s');
    const { container } = render(ChatView, {
      context,
      props: { ref: { machineId: LOCAL, sessionId: 's' } },
    });
    const el = await waitFor(() => {
      const found = container.querySelector('[data-item-id="s1"]');
      expect(found?.textContent).toContain('Hel');
      return found!;
    });

    let seq = 1;
    for (const chunk of ['Hello', 'Hello wor', 'Hello world, **streaming**']) {
      server.push('chat.items', {
        sessionId: 's',
        seq: ++seq,
        items: [text('s1', chunk, { streaming: true })],
      });
    }
    await waitFor(() => expect(el.textContent).toContain('Hello world, streaming'));
    expect(container.querySelectorAll('[data-item-id="s1"]')).toHaveLength(1);
    expect(container.querySelector('[data-item-id="s1"]')).toBe(el);
    expect(el.querySelector('strong')?.textContent).toBe('streaming');
  });

  it('a tool row keeps the open state the user chose while the chat streams', async () => {
    const { server, app, context } = await streamingSetup();
    await app.chats.open('s');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 's' } } });
    await waitFor(() => expect(screen.getByText(/Hel/)).toBeTruthy());

    server.push('chat.items', {
      sessionId: 's',
      seq: 2,
      items: [
        tool('t1', 'Bash', { command: 'npm test' }, { status: 'running' }),
        tool('t2', 'Bash', { command: 'npm run lint' }, { status: 'error', resultText: 'bad' }),
      ],
    });
    const passing = await screen.findByRole('button', { name: /Bash.*npm test/ });
    const failing = screen.getByRole('button', { name: /Bash.*npm run lint/ });
    expect(passing.getAttribute('aria-expanded')).toBe('false');
    expect(failing.getAttribute('aria-expanded')).toBe('true');
    await userEvent.click(passing);
    await userEvent.click(failing);
    expect(passing.getAttribute('aria-expanded')).toBe('true');
    expect(failing.getAttribute('aria-expanded')).toBe('false');

    server.push('chat.items', {
      sessionId: 's',
      seq: 3,
      items: [
        tool('t1', 'Bash', { command: 'npm test' }, { status: 'ok', resultText: 'pass' }),
        text('s2', 'Tests pass.'),
      ],
    });
    await screen.findByText('Tests pass.');
    expect(
      screen.getByRole('button', { name: /Bash.*npm test/ }).getAttribute('aria-expanded'),
    ).toBe('true');
    expect(
      screen.getByRole('button', { name: /Bash.*npm run lint/ }).getAttribute('aria-expanded'),
    ).toBe('false');
  });

  it('an idle chat whose cache ran out says the next message re-reads it; no cost in the header', async () => {
    const { app, context } = await setup((server) => {
      server.handlers['chat.open'] = (p) => ({
        summary: summary((p as { sessionId: string }).sessionId, { status: 'idle', live: true }),
        header: {
          model: 'opus',
          costUsd: 740.71,
          // History only: the window's size is not known.
          contextTokens: 180_000,
          lastReply: { at: Date.now() - 2 * 3_600_000, cacheTtlMs: 3_600_000 },
        },
        items: [user('u1', 'hi'), text('a1', 'hello')],
        hasMore: false,
        seq: 1,
      });
      server.handlers['chat.models'] = () => [];
    });
    await app.chats.open('cold');
    const { container } = render(ChatView, {
      context,
      props: { ref: { machineId: LOCAL, sessionId: 'cold' } },
    });
    expect(await screen.findByText('Cache expired · re-reads 180k tokens')).toBeTruthy();
    expect(screen.getByText('180k tokens')).toBeTruthy();
    expect(container.textContent).not.toContain('$');
  });

  it('a chat on an API key shows its session cost in the header', async () => {
    const { app, context } = await setup((server) => {
      server.handlers['chat.open'] = (p) => ({
        summary: summary((p as { sessionId: string }).sessionId, { status: 'idle', live: true }),
        header: { model: 'opus', costUsd: 0.42, auth: { kind: 'apiKey', label: 'API key' } },
        items: [user('u1', 'hi'), text('a1', 'hello')],
        hasMore: false,
        seq: 1,
      });
      server.handlers['chat.models'] = () => [];
    });
    await app.chats.open('keyed');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 'keyed' } } });
    const cost = await screen.findByText('$0.4200');
    expect(cost.getAttribute('title')).toBe('Session cost (API billing)');
  });

  it('the auth label and the version stay reachable when a narrow header hides them', async () => {
    const { app, context } = await setup((server) => {
      server.handlers['chat.open'] = (p) => ({
        summary: summary((p as { sessionId: string }).sessionId, { status: 'idle', live: true }),
        header: {
          model: 'opus',
          auth: { kind: 'subscription', label: 'Claude Max subscription' },
          claudeVersion: '2.1.9',
        },
        items: [user('u1', 'hi'), text('a1', 'hello')],
        hasMore: false,
        seq: 1,
      });
      server.handlers['chat.models'] = () => [];
    });
    await app.chats.open('narrow');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 'narrow' } } });
    // Shown in full on a wide header; below 64rem a details icon carries both.
    const details = await screen.findByRole('img', { name: /^Account and version: / });
    expect(details.getAttribute('aria-label')).toBe(
      'Account and version: Claude Max subscription · claude 2.1.9',
    );
    expect(details.getAttribute('title')).toBe('Claude Max subscription · claude 2.1.9');
    expect(details.getAttribute('class')).toContain('@5xl:hidden');
    expect(screen.getByText('Claude Max subscription').getAttribute('class')).toContain(
      '@max-5xl:hidden',
    );
  });

  it('copy resume command copies claude --resume <id>', async () => {
    const writeText = vi.fn(async (text: string) => void text);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { app, context } = await streamingSetup();
    await app.chats.open('abc-123');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 'abc-123' } } });
    await userEvent.click(await screen.findByRole('button', { name: /copy resume command/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('claude --resume abc-123'));
  });

  it("a Claude chat's model picker offers only Claude's models", async () => {
    const { server, app, context } = await streamingSetup();
    const claude = server.handlers['chat.models']!;
    server.handlers['chat.models'] = (p) => [
      ...(claude(p) as unknown[]),
      { value: 'codex:test-model', displayName: 'Codex · Test', description: '' },
    ];
    await app.chats.open('s');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 's' } } });
    const model = await screen.findByRole('combobox', { name: /model/i });
    await waitFor(() =>
      expect(
        within(model)
          .getAllByRole('option')
          .map((o) => (o as HTMLOptionElement).value),
      ).toEqual(['opus', 'sonnet']),
    );
  });

  it("a chat that named no model shows its runtime's default one", async () => {
    const { server, app, context } = await streamingSetup();
    const open = server.handlers['chat.open']!;
    server.handlers['chat.open'] = (p) => ({
      ...(open(p) as object),
      header: { permissionMode: 'default' },
    });
    server.handlers['chat.models'] = () => [
      { value: 'opus', displayName: 'Opus', description: '' },
      { value: 'sonnet', displayName: 'Sonnet', description: '', isDefault: true },
      { value: 'codex:test-model', displayName: 'Codex · Test', description: '', isDefault: true },
    ];
    await app.chats.open('s');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 's' } } });
    const model = (await screen.findByRole('combobox', { name: /model/i })) as HTMLSelectElement;
    await waitFor(() => expect(within(model).getAllByRole('option').length).toBe(2));
    expect(model.value).toBe('sonnet');
  });

  it("a chat started on Claude's default shows the row it resolves to", async () => {
    const { server, app, context } = await streamingSetup();
    const open = server.handlers['chat.open']!;
    server.handlers['chat.open'] = (p) => ({
      ...(open(p) as object),
      header: { model: 'default', permissionMode: 'default' },
    });
    server.handlers['chat.models'] = () => [
      { value: 'opus', displayName: 'Opus', description: '', isDefault: true },
      { value: 'sonnet', displayName: 'Sonnet', description: '' },
    ];
    await app.chats.open('s');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 's' } } });
    const model = (await screen.findByRole('combobox', { name: /model/i })) as HTMLSelectElement;
    await waitFor(() =>
      expect(
        within(model)
          .getAllByRole('option')
          .map((o) => (o as HTMLOptionElement).value),
      ).toEqual(['opus', 'sonnet']),
    );
    expect(model.value).toBe('opus');
  });

  it('header pickers change the model and permission mode of a live chat', async () => {
    const { server, app, context } = await streamingSetup();
    await app.chats.open('s');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 's' } } });
    const model = await screen.findByRole('combobox', { name: /model/i });
    await waitFor(() => expect(within(model).getAllByRole('option').length).toBe(2));
    await userEvent.selectOptions(model, 'sonnet');
    await waitFor(() =>
      expect(server.calls('chat.setModel').at(-1)?.params).toEqual({
        sessionId: 's',
        value: 'sonnet',
      }),
    );
    const mode = screen.getByRole('combobox', { name: /permission mode/i });
    const modes = within(mode)
      .getAllByRole('option')
      .map((o) => (o as HTMLOptionElement).value);
    expect(modes).toEqual(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);
    await userEvent.selectOptions(mode, 'acceptEdits');
    await waitFor(() => expect((mode as HTMLSelectElement).value).toBe('acceptEdits'));
    const beforeBypass = server.calls('chat.setPermissionMode').length;
    await userEvent.selectOptions(mode, 'bypassPermissions');
    const cancelled = await screen.findByRole('alertdialog', {
      name: 'Enable bypass permissions?',
    });
    expect((mode as HTMLSelectElement).value).toBe('acceptEdits');
    expect(server.calls('chat.setPermissionMode')).toHaveLength(beforeBypass);
    await userEvent.click(within(cancelled).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect((mode as HTMLSelectElement).value).toBe('acceptEdits');
    expect(server.calls('chat.setPermissionMode')).toHaveLength(beforeBypass);
    await userEvent.selectOptions(mode, 'bypassPermissions');
    const confirmation = await screen.findByRole('alertdialog', {
      name: 'Enable bypass permissions?',
    });
    await userEvent.click(
      within(confirmation).getByRole('button', { name: 'Enable bypass permissions' }),
    );
    await waitFor(() =>
      expect(server.calls('chat.setPermissionMode').at(-1)?.params).toEqual({
        sessionId: 's',
        value: 'bypassPermissions',
      }),
    );
    await waitFor(() => expect((mode as HTMLSelectElement).value).toBe('bypassPermissions'));
  });

  it('keeps the prior mode and confirmation open when enabling bypass fails', async () => {
    const { server, app, context } = await streamingSetup();
    server.handlers['chat.setPermissionMode'] = () => {
      throw new RpcFail('INTERNAL_ERROR', 'Bypass unavailable');
    };
    await app.chats.open('s');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 's' } } });
    const mode = await screen.findByRole('combobox', { name: /permission mode/i });
    await userEvent.selectOptions(mode, 'bypassPermissions');
    const confirmation = await screen.findByRole('alertdialog', {
      name: 'Enable bypass permissions?',
    });
    await userEvent.click(
      within(confirmation).getByRole('button', { name: 'Enable bypass permissions' }),
    );
    expect(await within(confirmation).findByRole('alert')).toHaveProperty(
      'textContent',
      'Bypass unavailable',
    );
    expect((mode as HTMLSelectElement).value).toBe('default');
    expect(app.chats.get('s')?.header.permissionMode).toBe('default');
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
  });

  it('pickers are disabled for a history-only chat', async () => {
    const { app, context } = await setup();
    await app.chats.open('h');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 'h' } } });
    const model = await screen.findByRole('combobox', { name: /model/i });
    expect((model as HTMLSelectElement).disabled).toBe(true);
    expect(
      (screen.getByRole('combobox', { name: /permission mode/i }) as HTMLSelectElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: /end session/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('ending a working chat asks for confirmation', async () => {
    const { server, app, context } = await streamingSetup();
    await app.chats.open('s');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 's' } } });
    await userEvent.click(await screen.findByRole('button', { name: /end session/i }));
    expect(server.calls('chat.end')).toHaveLength(0);
    await userEvent.click(await screen.findByRole('button', { name: /end anyway/i }));
    await waitFor(() => expect(server.calls('chat.end')).toHaveLength(1));
  });

  it('forks from a user message into a new tab', async () => {
    const { server, app, context } = await streamingSetup();
    await app.chats.open('s');
    render(ChatView, { context, props: { ref: { machineId: LOCAL, sessionId: 's' } } });
    await userEvent.click(await screen.findByRole('button', { name: /fork from this message/i }));
    await waitFor(() =>
      expect(server.calls('chat.fork').at(-1)?.params).toEqual({
        sessionId: 's',
        upToItemId: 'u1',
      }),
    );
    await waitFor(() => expect(app.tabs.active).toBe(here('forked-1')));
  });
});
