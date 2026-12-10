import { FILES_CAPABILITY, PROCESSES_CAPABILITY } from '@threadgarden/protocol';
import { screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderChat } from '../files/chat-harness';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));
vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

vi.setConfig({ testTimeout: 15_000 });

describe('Processes on the phone', () => {
  it("opens from the chat's menu as a sheet over the chat", async () => {
    const env = await renderChat({
      capabilities: ['remote', FILES_CAPABILITY, PROCESSES_CAPABILITY],
    });
    env.server.handlers['processes.list'] = () => ({
      entries: [
        {
          kind: 'script',
          source: 'npm',
          file: 'package.json',
          name: 'dev',
          command: 'pnpm run dev',
        },
      ],
      notes: [],
      runs: [],
    });
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const trigger = screen.getByRole('button', { name: 'Chat state' });
    trigger.getClientRects = () => [new DOMRect(0, 0, 24, 24)] as unknown as DOMRectList;
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Show processes' }));
    const sheet = await screen.findByRole('dialog', { name: 'Processes' });
    await waitFor(() =>
      expect(within(sheet).getByRole('button', { name: 'Run dev' })).toBeTruthy(),
    );
    // No header button on the phone: its row has no room.
    expect(screen.queryByRole('button', { name: /^Processes panel/ })).toBeNull();
  });
});
