import { screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_TAB } from '../../src/lib/state/workspaces.svelte';
import { renderChat } from '../files/chat-harness';
import { resetFakes } from '../files/fake-editor';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));
vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

/** The phone has no editor groups (editor groups spec §1): one flat row of a chat's tabs. */

beforeEach(() => resetFakes());

describe('a chat’s tabs on the phone', () => {
  it('a chat in groups (from the desktop) is one row, one tab shown at a time', async () => {
    const { workspace } = await renderChat();
    workspace.open({ kind: 'file', path: 'README.md' });
    workspace.open({ kind: 'file', path: 'src/a.ts' });
    workspace.splitTab('file:src/a.ts', 'right');
    await waitFor(() =>
      expect(screen.getAllByRole('tablist', { name: 'Chat and files' })).toHaveLength(1),
    );
    const tabs = screen.getByRole('tablist', { name: 'Chat and files' });
    expect(
      [...tabs.querySelectorAll<HTMLElement>('[data-workspace-tab]')].map(
        (t) => t.dataset.workspaceTab,
      ),
    ).toEqual([CHAT_TAB, 'file:README.md', 'file:src/a.ts']);
    expect(document.querySelector('[data-layout-group]')).toBeNull();
    expect(screen.queryByRole('separator', { name: 'Resize groups' })).toBeNull();
    // No group items, no Split right button, no drag.
    expect(screen.queryByRole('button', { name: 'Split right' })).toBeNull();
    expect(tabs.querySelector('[data-drag-tab]')).toBeNull();
  });
});
