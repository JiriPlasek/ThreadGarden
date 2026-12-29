import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import MessageList from '../../src/lib/components/chat/MessageList.svelte';
import { user } from './fixtures';

describe('loading the whole chat', () => {
  it('says how far it is, in place of the older-page note, and can be stopped', async () => {
    const onStopWhole = vi.fn();
    const props = { items: [user('u', 'hello')], hasMore: true, loadingOlder: true, onStopWhole };
    const { rerender } = render(MessageList, { ...props, whole: { done: null } });
    expect(screen.getByRole('status').textContent!.trim()).toMatch(/^Loading the whole chat…$/);
    await rerender({ ...props, whole: { done: 0.374 } });
    await waitFor(() =>
      expect(screen.getByRole('status').textContent!.trim()).toMatch(
        /^Loading the whole chat… 37%$/,
      ),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStopWhole).toHaveBeenCalledOnce();
    await rerender({ ...props, whole: null });
    expect(screen.getByRole('status').textContent).toContain('Loading earlier messages…');
  });

  it('is not offered at the end of a chat', () => {
    render(MessageList, { items: [user('u', 'hello')], hasMore: true, onLoadWhole: vi.fn() });
    expect(screen.queryByRole('button', { name: /Load whole chat/ })).toBeNull();
  });
});
