import type { ChatItem } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { codexForkTarget, forkableMessages } from '../../src/lib/components/chat/forkable';
import { text, user } from './fixtures';

const result = (id: string, isError = false): ChatItem => ({ kind: 'result', id, isError });

describe('Codex forkable messages', () => {
  it('resolves a selected review through its own reply and leaves earlier user rows unchanged', () => {
    const items = [
      user('u1'),
      text('a1'),
      result('r1'),
      user('review', '/review --base main'),
      text('report'),
      result('r2'),
      text('goal'),
      result('r3'),
    ];
    expect(codexForkTarget(items, 'u1')).toBe('u1');
    expect(codexForkTarget(items, 'review')).toBe('report');
    expect(codexForkTarget(items)).toBe('goal');
  });

  it('skips subagents and unfinished work without crossing the selected turn boundary', () => {
    const items = [
      user('review', '/review'),
      text('report'),
      text('child', 'nested', { parentToolUseId: 'tool' }),
      result('r1'),
      text('failed'),
      result('r2', true),
      user('pending', '/review'),
      text('working', '...', { streaming: true }),
    ];
    expect(codexForkTarget(items)).toBe('report');
    expect(codexForkTarget(items, 'pending')).toBeUndefined();
    expect(codexForkTarget([...items, result('r3')])).toBeUndefined();
  });

  it('offers messages of turns that ended without an error, rescanning only the running turn', () => {
    const forkable = forkableMessages();
    const items: ChatItem[] = [
      user('u1'),
      text('a1'),
      result('r1'),
      user('u2'),
      result('r2', true),
    ];
    const first = forkable(items);
    expect([...first]).toEqual(['u1']);
    // A running turn grows: the set stays the same object until a turn ends.
    items.push(user('u3'), text('a3'));
    expect(forkable(items)).toBe(first);
    items.push(result('r3'));
    expect([...forkable(items)]).toEqual(['u1', 'u3']);
    // Older items loaded in front: it starts over.
    expect([...forkable([user('u0'), result('r0'), ...items])]).toEqual(['u0', 'u1', 'u3']);
  });
});
