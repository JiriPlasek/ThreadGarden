import { FILES_CAPABILITY, FILES_MANAGE_CAPABILITY } from '@threadgarden/protocol';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SID, renderChat, row, tree } from '../files/chat-harness';
import { resetFakes } from '../files/fake-editor';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));
vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

beforeEach(() => resetFakes());

/** File actions on the phone: a long press on a row opens a sheet of them. */

const start = async () => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const env = await renderChat({
    capabilities: ['remote', FILES_CAPABILITY, FILES_MANAGE_CAPABILITY],
  });
  // The phone's header keeps Show files in its menu. jsdom has no layout: bits-ui
  // keeps a menu hidden while its anchor has no client rect.
  const trigger = screen.getByRole('button', { name: 'Chat state' });
  trigger.getClientRects = () => [new DOMRect(0, 0, 24, 24)] as unknown as DOMRectList;
  await user.click(trigger);
  await user.click(await screen.findByRole('menuitem', { name: 'Show files' }));
  await waitFor(() => expect(row('README.md')).toBeTruthy());
  return { user, ...env };
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const touch = { pointerType: 'touch', pointerId: 1, clientX: 40, clientY: 40, isPrimary: true };

/** Holds a finger on `el` for `ms`, then lifts it (and the click that follows a tap). */
const press = async (el: HTMLElement, ms: number) => {
  await fireEvent.pointerDown(el, touch);
  await wait(ms);
  await fireEvent.pointerUp(el, touch);
  await fireEvent.click(el);
};

const sheet = () => screen.queryByRole('menu');
const sheetItems = () =>
  within(screen.getByRole('menu'))
    .getAllByRole('menuitem')
    .map((m) => m.textContent?.trim());

describe('file actions on the phone', () => {
  it('a long press opens a sheet of the file items, without Reveal or Open to the side', async () => {
    const { workspace } = await start();
    await press(row('README.md'), 600);
    await waitFor(() => expect(sheet()).toBeTruthy());
    expect(screen.getByRole('dialog', { name: 'README.md' })).toBeTruthy();
    expect(sheetItems()).toEqual([
      'Open',
      'New file…',
      'New folder…',
      'Rename…',
      'Delete',
      'Copy path',
      'Copy relative path',
    ]);
    // The press didn't also open the file.
    expect(workspace.tabs.map((t) => t.id)).toEqual(['chat']);
  });

  it('the click that ends the press does nothing where it lands, even on the sheet', async () => {
    const { workspace } = await start();
    await fireEvent.pointerDown(row('README.md'), touch);
    await wait(600);
    await waitFor(() => expect(sheet()).toBeTruthy());
    await fireEvent.pointerUp(row('README.md'), touch);
    // The sheet is under the finger now.
    const open = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Open' });
    await fireEvent.click(open);
    await wait(50);
    expect(sheet()).toBeTruthy();
    expect(workspace.tabs.map((t) => t.id)).toEqual(['chat']);
    // A tap after that is a choice.
    await wait(550);
    await fireEvent.click(open);
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toContain('file:README.md'));
  });

  it('a new touch on the sheet right after the press is a choice, never swallowed', async () => {
    const { workspace } = await start();
    await fireEvent.pointerDown(row('README.md'), touch);
    await wait(600);
    await waitFor(() => expect(sheet()).toBeTruthy());
    // The finger lifts with no click (Android after a long press), then taps an item at once.
    await fireEvent.pointerUp(row('README.md'), touch);
    const open = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Open' });
    await fireEvent.pointerDown(open, touch);
    await fireEvent.click(open);
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toContain('file:README.md'));
  });

  it('a new touch before the press lifted (no pointerup came) is a choice too', async () => {
    const { workspace } = await start();
    await fireEvent.pointerDown(row('README.md'), touch);
    await wait(600);
    await waitFor(() => expect(sheet()).toBeTruthy());
    // The webview never sent the pointerup of the press: the next touch still counts.
    const open = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Open' });
    await fireEvent.pointerDown(open, { ...touch, pointerId: 2 });
    await fireEvent.click(open);
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toContain('file:README.md'));
  });

  it('a tap opens the file, and a finger that moves (a scroll) opens nothing', async () => {
    const { workspace } = await start();
    await fireEvent.pointerDown(row('src'), touch);
    await fireEvent.pointerMove(row('src'), { ...touch, clientY: 80 });
    await wait(600);
    await fireEvent.pointerCancel(row('src'), touch);
    expect(sheet()).toBeNull();

    await press(row('README.md'), 50);
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toContain('file:README.md'));
    await wait(550);
    expect(sheet()).toBeNull();
  });

  it('Rename uses the name field in the tree', async () => {
    const { user, server } = await start();
    await press(row('README.md'), 600);
    await waitFor(() => expect(sheet()).toBeTruthy());
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Rename…' }));
    await waitFor(() => expect(sheet()).toBeNull());
    const field = within(tree()).getByRole('textbox', { name: 'New name for README.md' });
    await waitFor(() => expect(document.activeElement).toBe(field));
    await user.keyboard('NOTES{Enter}');
    await waitFor(() =>
      expect(server.calls('files.rename').map((c) => c.params)).toEqual([
        { sessionId: SID, from: 'README.md', to: 'NOTES.md' },
      ]),
    );
  });

  it('Delete asks first', async () => {
    const { user } = await start();
    await press(row('README.md'), 600);
    await waitFor(() => expect(sheet()).toBeTruthy());
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Move README.md to the Trash?')).toBeTruthy();
  });

  it('Escape (what Back sends) closes the sheet and leaves the files open', async () => {
    await start();
    await press(row('README.md'), 600);
    await waitFor(() => expect(sheet()).toBeTruthy());
    await fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(sheet()).toBeNull());
    expect(row('README.md')).toBeTruthy();
  });
});
