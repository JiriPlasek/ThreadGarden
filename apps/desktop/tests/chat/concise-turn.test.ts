import type { ChatItem } from '@threadgarden/protocol';
import { createRawSnippet } from 'svelte';
import { fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ConciseTurn from '../../src/lib/components/chat/ConciseTurn.svelte';
import MessageList from '../../src/lib/components/chat/MessageList.svelte';
import {
  buildConciseRows,
  groupConciseTurns,
  type TurnsRow,
} from '../../src/lib/components/chat/concise';
import type { ListMemory, TurnScroll } from '../../src/lib/state/chats.svelte';
import { text, tool, user } from './fixtures';
import { turnLayout } from './turn-layout';

const layout = turnLayout();
beforeEach(layout.install);
afterEach(layout.restore);

const keysOf = (rows: TurnsRow[]): string[] =>
  rows.map((r) => (r.kind === 'turn' ? `${r.key}=[${r.rows.map((c) => c.key)}]` : r.key));

describe('grouping', () => {
  it('a task summary that moves to an older box takes neither its old box key nor its place', () => {
    const summary = {
      kind: 'taskSummary' as const,
      key: 'task-summary:tu-x',
      task: { id: 'x', description: 'Check', status: 'completed' as const, summary: '' },
      itemIds: [],
    };
    const row = (it: ChatItem) => ({
      kind: 'item' as const,
      key: it.id,
      item: it,
      itemIds: [it.id],
    });
    // Placed in the latest turn (nothing else placed it)...
    const first = groupConciseTurns([row(user('u1')), row(text('a1')), summary]);
    expect(keysOf(first.rows)).toEqual(['u1', 'concise-turn:u1=[a1,task-summary:tu-x]']);
    // ...then its call comes with an older page, in an earlier turn.
    const second = groupConciseTurns(
      [row(user('u0')), row(text('a0')), summary, row(user('u1')), row(text('a1'))],
      first.keys,
    );
    expect(keysOf(second.rows)).toEqual([
      'u0',
      'concise-turn:u0=[a0,task-summary:tu-x]',
      'u1',
      'concise-turn:u1=[a1]',
    ]);
  });

  it('puts each user message on its own row, then one box with its replies', () => {
    const { rows } = groupConciseTurns(
      buildConciseRows(
        [
          text('prelude', 'Earlier reply'),
          user('u1', 'First question'),
          text('a1', 'First part'),
          text('a2', 'Second part'),
          user('u2', 'Follow-up'),
          text('a3', 'Follow-up reply'),
          user('u3', 'No answer yet'),
        ],
        [],
      ),
    );
    expect(keysOf(rows)).toEqual([
      'concise-turn:prelude=[prelude]',
      'u1',
      'concise-turn:u1=[a1,a2]',
      'u2',
      'concise-turn:u2=[a3]',
      'u3',
    ]);
    const boxes = rows.filter((r) => r.kind === 'turn');
    expect(boxes.map((b) => b.label)).toEqual([
      'Replies to an earlier message',
      'Replies to “First question”',
      'Replies to “Follow-up”',
    ]);
    expect(boxes[1]?.itemIds).toEqual(['a1', 'a2']);
  });

  it('keeps a box key when an older page brings its prompt and earlier replies, and while it streams', () => {
    const page = [text('a5'), text('a6'), user('u2'), text('b1')];
    const first = groupConciseTurns(buildConciseRows(page, [], true));
    expect(keysOf(first.rows)).toEqual(['concise-turn:a5=[a5,a6]', 'u2', 'concise-turn:u2=[b1]']);
    const older = [user('u1', 'Start'), text('a1'), text('a4')];
    const second = groupConciseTurns(buildConciseRows([...older, ...page], [], true), first.keys);
    expect(keysOf(second.rows)).toEqual([
      'u1',
      'concise-turn:a5=[a1,a4,a5,a6]',
      'u2',
      'concise-turn:u2=[b1]',
    ]);
    const streamed = groupConciseTurns(
      buildConciseRows([...older, ...page, text('b2')], [], false),
      second.keys,
    );
    expect(keysOf(streamed.rows).at(-1)).toBe('concise-turn:u2=[b1,b2]');
    // Only the rows there are now are remembered.
    expect([
      ...groupConciseTurns(buildConciseRows([user('x'), text('y')], []), streamed.keys).keys.keys(),
    ]).toEqual(['x', 'y']);
  });

  it('a box of nothing but finished tasks keeps its key when an older page brings its prompt', () => {
    const row = (it: ChatItem) => ({
      kind: 'item' as const,
      key: it.id,
      item: it,
      itemIds: [it.id],
    });
    const summary = {
      kind: 'taskSummary' as const,
      key: 'task-summary:tu-x',
      task: { id: 'x', description: 'Check', status: 'completed' as const, summary: '' },
      itemIds: [],
    };
    const end = row({ kind: 'result', id: 'r1', isError: false, ts: 9 });
    // Its end line, though below the box, is what the box is remembered by.
    const first = groupConciseTurns([summary, end]);
    expect(keysOf(first.rows)).toEqual(['concise-turn:r1=[task-summary:tu-x]', 'r1']);
    const older = groupConciseTurns([row(user('u1')), row(text('a1')), summary, end], first.keys);
    expect(keysOf(older.rows)).toEqual(['u1', 'concise-turn:r1=[a1,task-summary:tu-x]', 'r1']);
  });

  it('puts the line that ends a turn below its box, where scrolling the box never hides it', () => {
    const end = (id: string, ts: number): ChatItem => ({ kind: 'result', id, isError: false, ts });
    const { rows } = groupConciseTurns(
      buildConciseRows(
        [
          user('u1', 'q1', { ts: 1 }),
          text('a1'),
          end('r1', 2),
          user('u2', 'q2', { ts: 3 }),
          end('r2', 4),
          user('u3', 'q3', { ts: 5 }),
          text('a3'),
          end('r3', 6),
          // A notification started another turn, still running: that end stays in the box.
          text('a4'),
        ],
        [],
      ),
    );
    expect(keysOf(rows)).toEqual([
      'u1',
      'concise-turn:u1=[a1]',
      'r1',
      // A turn with nothing but its end has no box.
      'u2',
      'r2',
      'u3',
      'concise-turn:u3=[a3,r3,a4]',
    ]);
    // A task that finished after the turn stays in the box, above the end line.
    const row = (it: ChatItem) => ({
      kind: 'item' as const,
      key: it.id,
      item: it,
      itemIds: [it.id],
    });
    const summary = {
      kind: 'taskSummary' as const,
      key: 'task-summary:tu-x',
      task: { id: 'x', description: 'Check', status: 'completed' as const, summary: '' },
      itemIds: [],
    };
    const later = groupConciseTurns([row(user('u1')), row(text('a1')), row(end('r1', 2)), summary]);
    expect(keysOf(later.rows)).toEqual(['u1', 'concise-turn:u1=[a1,task-summary:tu-x]', 'r1']);
  });
});

const reply = (key: string, itemIds: readonly string[] = [key]) => ({ key, itemIds });

/** A box of `n` replies 100px each (as estimated). */
const box = (n: number, memory: TurnScroll) => {
  const rows = Array.from({ length: n }, (_, i) => reply(`r${i}`));
  return {
    rows,
    memory,
    label: 'Replies to “test”',
    heights: new Map<string, number>(),
    estimate: () => 100,
    item: createRawSnippet((row: () => { key: string; itemIds: readonly string[] }) => ({
      render: () => `<p>${row().key}</p>`,
    })),
  };
};

describe('a Turns box', () => {
  it('follows its newest reply while at its bottom; a scroll up stops that, back down resumes it', async () => {
    const memory: TurnScroll = { stick: true, anchor: null };
    const props = box(2, memory);
    const { container, rerender } = render(ConciseTurn, props);
    const scroller = container.querySelector<HTMLElement>('[data-turn-scroll]')!;
    const bottom = () => scroller.scrollHeight - scroller.clientHeight;

    // Text streams in: the box keeps its bottom in view.
    await rerender({ ...props, rows: box(6, memory).rows });
    await waitFor(() => expect(scroller.scrollTop).toBe(bottom()));
    expect(bottom()).toBe(280);
    await rerender({ ...props, rows: box(9, memory).rows });
    await waitFor(() => expect(scroller.scrollTop).toBe(580));

    // The user scrolls up inside the box: new output no longer moves it.
    scroller.scrollTop = 150;
    await fireEvent.scroll(scroller);
    expect(memory.stick).toBe(false);
    await rerender({ ...props, rows: box(12, memory).rows });
    await new Promise((r) => setTimeout(r, 30));
    expect(scroller.scrollTop).toBe(150);

    // Back at the bottom, it follows again.
    scroller.scrollTop = bottom();
    await fireEvent.scroll(scroller);
    expect(memory.stick).toBe(true);
    await rerender({ ...props, rows: box(15, memory).rows });
    await waitFor(() => expect(scroller.scrollTop).toBe(1180));
  });

  it('leaves its memory alone while it has no layout (its chat behind a file tab)', async () => {
    const memory: TurnScroll = { stick: false, anchor: null };
    const props = box(10, memory);
    const { container, rerender } = render(ConciseTurn, props);
    const scroller = container.querySelector<HTMLElement>('[data-turn-scroll]')!;
    scroller.scrollTop = 230;
    await fireEvent.scroll(scroller);
    const left = structuredClone(memory);
    // Hidden, it reads all zeros, while replies keep streaming in.
    layout.state.hidden = true;
    await rerender({ ...props, rows: box(12, memory).rows });
    await rerender({ ...props, rows: box(14, memory).rows });
    await new Promise((r) => setTimeout(r, 30));
    expect(memory).toEqual(left);
    // Shown again, it is where the user left it.
    layout.state.hidden = false;
    await rerender({ ...props, rows: box(15, memory).rows });
    await waitFor(() => expect(scroller.scrollTop).toBe(230));
    expect(memory.stick).toBe(false);
  });

  it('keeps its place when a run of unrecognised replies above grows at its start', async () => {
    const memory: TurnScroll = { stick: false, anchor: null };
    const rows = [
      reply('r0'),
      reply('r1'),
      reply('unknown:g1', ['g1', 'g2']),
      ...box(10, memory).rows.slice(3),
    ];
    const props = { ...box(10, memory), rows };
    const { container, rerender } = render(ConciseTurn, props);
    const scroller = container.querySelector<HTMLElement>('[data-turn-scroll]')!;
    scroller.scrollTop = 230;
    await fireEvent.scroll(scroller);
    // An older page: a reply above, and an item at the start of the run (a new row key).
    await rerender({
      ...props,
      rows: [
        reply('old0'),
        ...rows.slice(0, 2),
        reply('unknown:g0', ['g0', 'g1', 'g2']),
        ...rows.slice(3),
      ],
    });
    await waitFor(() => expect(scroller.scrollTop).toBe(330));
  });

  it('a wheel up while following stops it before the scroll event comes', async () => {
    const memory: TurnScroll = { stick: true, anchor: null };
    const { container } = render(ConciseTurn, box(8, memory));
    const scroller = container.querySelector<HTMLElement>('[data-turn-scroll]')!;
    await waitFor(() => expect(scroller.scrollTop).toBe(480));
    await fireEvent.wheel(scroller, { deltaY: -40 });
    expect(memory.stick).toBe(false);
  });

  it('draws only the replies in view of a turn with hundreds of them', async () => {
    const { container } = render(ConciseTurn, box(600, { stick: true, anchor: null }));
    const scroller = container.querySelector<HTMLElement>('[data-turn-scroll]')!;
    await waitFor(() => expect(scroller.scrollTop).toBe(59_680));
    const drawn = container.querySelectorAll('[data-concise-item]');
    expect(drawn.length).toBeLessThan(20);
    expect(drawn[drawn.length - 1]?.textContent).toBe('r599');
  });

  it('keeps the reply at its top in place when an older page adds earlier ones', async () => {
    const memory: TurnScroll = { stick: false, anchor: null };
    const props = box(10, memory);
    const { container, rerender } = render(ConciseTurn, props);
    const scroller = container.querySelector<HTMLElement>('[data-turn-scroll]')!;
    scroller.scrollTop = 230;
    await fireEvent.scroll(scroller);
    expect(memory.anchor).toEqual({ key: 'r2', delta: 30 });
    await rerender({ ...props, rows: [reply('old0'), reply('old1'), ...props.rows] });
    await waitFor(() => expect(scroller.scrollTop).toBe(430));
  });
});

describe('Turns in the message list', () => {
  const memory = (): ListMemory => ({ heights: new Map(), stick: true, anchor: null });
  const boxOf = (root: HTMLElement, key: string) =>
    root.querySelector<HTMLElement>(`[data-row="${key}"] [data-turn-scroll]`);
  const rowTop = (root: HTMLElement, key: string) =>
    Number(root.querySelector<HTMLElement>(`[data-row="${key}"]`)!.dataset.top);

  it('remembers where each box was across list remounts, and names each box for its turn', async () => {
    const mem = memory();
    const items = [user('u', 'Find it'), ...Array.from({ length: 8 }, (_, i) => text(`a${i}`))];
    const first = render(MessageList, { items, concise: true, memory: mem });
    const prompt = first.container.querySelector('[data-item-id="u"]')!;
    expect(prompt.closest('[data-turn-scroll]')).toBeNull();
    const scroller = boxOf(first.container, 'concise-turn:u')!;
    expect(scroller.getAttribute('aria-label')).toBe('Replies to “Find it”');
    scroller.scrollTop = 100;
    await fireEvent.scroll(scroller);
    expect(mem.turnScroll?.get('concise-turn:u')).toMatchObject({ stick: false });
    first.unmount();
    const second = render(MessageList, { items, concise: true, memory: mem });
    await waitFor(() => expect(boxOf(second.container, 'concise-turn:u')?.scrollTop).toBe(100));
  });

  it('an older page that completes the first turn keeps its box, its scroll and the list where it was', async () => {
    const mem = memory();
    const turn = (u: string, n: number): ChatItem[] => [
      user(u, `Question ${u}`),
      ...Array.from({ length: n }, (_, i) => text(`${u}-a${i}`, `reply ${i}`)),
    ];
    // The page starts midway through the first turn.
    const page = [
      text('mid-a7'),
      text('mid-a8'),
      ...turn('u2', 3),
      ...turn('u3', 3),
      ...turn('u4', 3),
    ];
    const { container, rerender } = render(MessageList, {
      items: page,
      concise: true,
      hasMore: true,
      memory: mem,
      fallbackHeight: 200,
    });
    await waitFor(() => expect(boxOf(container, 'concise-turn:mid-a7')).toBeTruthy());
    const firstBox = boxOf(container, 'concise-turn:mid-a7')!;
    firstBox.scrollTop = 20;
    await fireEvent.scroll(firstBox);
    const saved = mem.turnScroll!.get('concise-turn:mid-a7');

    // Somewhere past the first box, 10px into the second.
    const viewport = container.querySelector<HTMLElement>('[data-viewport]')!;
    viewport.scrollTop = rowTop(container, 'concise-turn:u2') + 10;
    await fireEvent.scroll(viewport);
    expect(mem.anchor).toEqual({ key: 'concise-turn:u2', delta: 10 });

    const older = [...turn('u0', 2), user('u1', 'Question u1'), text('mid-a0'), text('mid-a1')];
    await rerender({ items: [...older, ...page], hasMore: true });
    await waitFor(() => expect(container.querySelector('[data-row="u1"]')).toBeTruthy());
    // The same box (same key, same element), now with the turn's earlier replies.
    expect(boxOf(container, 'concise-turn:mid-a7')).toBe(firstBox);
    expect(mem.turnScroll!.get('concise-turn:mid-a7')).toBe(saved);
    expect(mem.turnKeys?.get('mid-a0')).toBe('concise-turn:mid-a7');
    // The list did not jump: still 10px into the second box.
    expect(mem.anchor).toEqual({ key: 'concise-turn:u2', delta: 10 });
    await waitFor(() => expect(viewport.scrollTop - rowTop(container, 'concise-turn:u2')).toBe(10));
    // Boxes that are gone are forgotten.
    await rerender({ items: turn('u4', 3), hasMore: false });
    await waitFor(() => expect([...mem.turnScroll!.keys()]).toEqual(['concise-turn:u4']));
  });

  it('scrollToItem reveals a reply inside its box and highlights it', async () => {
    const items: ChatItem[] = [
      user('u'),
      ...Array.from({ length: 20 }, (_, i) => text(`a${i}`, `reply ${i}`)),
      tool('agent', 'Agent', { description: 'Check the parser' }, { resultText: 'Found it.' }),
      ...Array.from({ length: 20 }, (_, i) => text(`b${i}`, `later ${i}`)),
    ];
    const { container, component } = render(MessageList, {
      items,
      concise: true,
      memory: memory(),
    });
    const scroller = await waitFor(() => boxOf(container, 'concise-turn:u')!);
    expect(component.scrollToItem('agent')).toBe(true);
    const summary = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        '[data-concise-item="task-summary:tu-agent"]',
      );
      expect(el?.dataset.flash).toBe('true');
      return el!;
    });
    expect(Number(summary.dataset.top)).toBeGreaterThan(0);
    await waitFor(() => expect(scroller.scrollTop).toBe(Number(summary.dataset.top)));
  });

  it('a wheel inside a box that can scroll up does not stop the list following new output', async () => {
    const mem = memory();
    const items = [user('u'), ...Array.from({ length: 30 }, (_, i) => text(`a${i}`))];
    // A short list: it has room to scroll, so a wheel up could stop it following.
    const { container } = render(MessageList, {
      items,
      concise: true,
      memory: mem,
      fallbackHeight: 100,
    });
    const scroller = await waitFor(() => boxOf(container, 'concise-turn:u')!);
    await waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
    await fireEvent.wheel(scroller, { deltaY: -40 });
    expect(mem.stick).toBe(true);
    scroller.scrollTop = 0;
    await fireEvent.wheel(scroller, { deltaY: -40 });
    expect(mem.stick).toBe(false);
  });

  it('keeps a finished task open after it is scrolled out of its box and back', async () => {
    const mem = memory();
    const items: ChatItem[] = [
      user('u'),
      tool('agent', 'Agent', { description: 'Check the parser' }, { resultText: 'Found it.' }),
      ...Array.from({ length: 40 }, (_, i) => text(`b${i}`, `later ${i}`)),
    ];
    const { container } = render(MessageList, { items, concise: true, memory: mem });
    const scroller = await waitFor(() => boxOf(container, 'concise-turn:u')!);
    scroller.scrollTop = 0;
    await fireEvent.scroll(scroller);
    const details = await waitFor(() => container.querySelector('details')!);
    details.open = true;
    await fireEvent(details, new Event('toggle'));
    expect(mem.openTasks?.has('task-summary:tu-agent')).toBe(true);
    scroller.scrollTop = 3000;
    await fireEvent.scroll(scroller);
    await waitFor(() => expect(container.querySelector('details')).toBeNull());
    scroller.scrollTop = 0;
    await fireEvent.scroll(scroller);
    await waitFor(() => expect(container.querySelector('details')?.open).toBe(true));
  });
});
