import { describe, expect, it } from 'vitest';
import { ChatsState } from '../../src/lib/state/chats.svelte';

describe('chat view per chat', () => {
  it('opens every chat as Chat and remembers a switch for that chat only', () => {
    const chats = new ChatsState();
    expect(chats.viewOf('a')).toBe('conversation');
    chats.setView('a', 'timeline');
    expect(chats.viewOf('a')).toBe('timeline');
    expect(chats.viewOf('b')).toBe('conversation');
    chats.setView('a', 'concise');
    expect(chats.viewOf('a')).toBe('concise');
    chats.setView('a', 'conversation');
    expect(chats.viewOf('a')).toBe('conversation');
  });
});
