import type { ChatItem } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { forkableMessages } from '../../src/lib/components/chat/forkable';
import { text, user } from './fixtures';

const result = (id: string, isError = false): ChatItem => ({ kind: 'result', id, isError });

describe('Codex forkable messages', () => {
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
