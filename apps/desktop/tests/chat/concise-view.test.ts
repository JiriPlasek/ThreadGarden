import { render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import MessageList from '../../src/lib/components/chat/MessageList.svelte';
import { finishedAt, fullTime } from '../../src/lib/format/time';
import { selectionMarkdown } from '../../src/lib/markdown-copy';
import { text, tool, user } from './fixtures';

describe('concise message list', () => {
  it('keeps the conversation and finished agent summary without tool/thinking rows', async () => {
    const { container } = render(MessageList, {
      concise: true,
      items: [
        user('u', 'Find the issue'),
        { kind: 'thinking', id: 'think', text: 'private reasoning' },
        tool('read', 'Read', { file_path: '/tmp/source.ts' }),
        tool(
          'agent',
          'Agent',
          { description: 'Check the parser' },
          { resultText: 'Found the parser issue.' },
        ),
        text('a', 'Fixed the issue.'),
      ],
    });
    await waitFor(() => expect(container.textContent).toContain('Fixed the issue.'));
    expect(container.textContent).toContain('Find the issue');
    expect(container.textContent).toContain('Check the parser');
    expect(container.textContent).toContain('Found the parser issue.');
    expect(container.querySelector('[data-row="read"]')).toBeNull();
    expect(container.querySelector('[data-row="think"]')).toBeNull();
    expect(container.querySelector('[data-concise-task]')).toBeTruthy();
  });

  it('says when a finished task ended, as the turn’s end line does', async () => {
    const endedAt = 1_700_000_050_000;
    const { container } = render(MessageList, {
      concise: true,
      items: [
        user('u', 'Find the issue'),
        tool(
          'agent',
          'Agent',
          { description: 'Check the parser' },
          { resultText: 'Found it.', startedAt: endedAt - 60_000, endedAt },
        ),
      ],
    });
    await waitFor(() => expect(container.querySelector('[data-concise-task]')).toBeTruthy());
    const time = container.querySelector('[data-concise-task] summary time');
    expect(time?.textContent).toBe(finishedAt(endedAt));
    expect(time?.getAttribute('title')).toBe(fullTime(endedAt));
    expect(container.querySelector('[data-concise-task] summary')?.textContent).toMatch(
      /Completed\s*· 1m 00s/,
    );
  });

  it('copies a question and its answer without the time between them', async () => {
    const { container } = render(MessageList, {
      items: [user('u', 'Which one?', { ts: 1_700_000_000_000 }), text('a', 'The **second**.')],
    });
    await waitFor(() => expect(container.querySelector('[data-row="a"] .md strong')).toBeTruthy());
    expect(container.querySelector('[data-row="u"] [data-sent-at]')).toBeTruthy();
    const list = container.querySelector<HTMLElement>('[data-viewport]')!;
    const selection = window.getSelection()!;
    selection.selectAllChildren(list);
    expect(selectionMarkdown(list, selection)).toBe('Which one?\n\nThe **second**.');
    selection.removeAllRanges();
  });

  it("shows a turn's end line below its box, outside the box's scrolling", async () => {
    const { container } = render(MessageList, {
      concise: true,
      items: [
        user('u', 'Find the issue'),
        text('a', 'Fixed the issue.'),
        { kind: 'result', id: 'r', isError: false, ts: 1_700_000_100_000 },
      ],
    });
    await waitFor(() => expect(container.textContent).toContain('Turn finished'));
    const box = container.querySelector('[data-turn-scroll]');
    expect(box?.textContent).toContain('Fixed the issue.');
    expect(box?.textContent).not.toContain('Turn finished');
    expect(container.querySelector('[data-row="r"]')?.textContent).toContain('Turn finished');
    // The message says when it was sent, as in Chat.
    expect(container.querySelector('[data-row="u"] [data-sent-at]')).toBeTruthy();
  });

  it('restores a scroll anchor on a task-only completion without a source item id', async () => {
    const at = 1_700_000_000_000;
    const items = Array.from({ length: 30 }, (_, i) =>
      user(`u${i}`, `Message ${i}`, { ts: at + i * 1000 }),
    );
    // Each user message is a row of its own; the summary's box comes after u9.
    const memory = {
      heights: new Map(items.map((item) => [item.id, 60])),
      stick: false,
      anchor: { key: 'task-summary:finished', delta: 0 },
    };
    const { container } = render(MessageList, {
      concise: true,
      items,
      memory,
      fallbackHeight: 200,
      tasks: [
        {
          taskId: 'finished',
          kind: 'shell',
          description: 'Build complete',
          status: 'completed',
          startedAt: at + 9000,
          endedAt: at + 10000,
        },
      ],
    });
    await waitFor(() => expect(container.querySelector('[data-viewport]')?.scrollTop).toBe(600));
    expect(memory.anchor.key).toBe('task-summary:finished');
  });

  it('shows a working indicator when the hidden tool is the only visible progress', async () => {
    render(MessageList, {
      concise: true,
      working: true,
      items: [user('u'), tool('bash', 'Bash', { command: 'sleep 60' }, { status: 'running' })],
    });
    expect(await screen.findByRole('status', { name: /working|waiting for claude/i })).toBeTruthy();
  });
});
