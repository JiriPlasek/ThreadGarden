import { screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openFile, openPanel, renderChat, row } from './chat-harness';
import { resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

beforeEach(() => resetFakes());

/** The icons (by Material name) inside an element. */
const iconsIn = (el: HTMLElement): string[] =>
  [...el.querySelectorAll<HTMLImageElement>('img[data-file-icon]')].map((i) => i.dataset.fileIcon!);

describe('file icons in the files UI', () => {
  it('shows each entry of the tree with its icon, folders open or closed', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat();
    await openPanel(user);
    expect(iconsIn(row('README.md'))).toEqual(['readme']);
    expect(iconsIn(row('src'))).toEqual(['folder-src']);

    await user.click(row('src'));
    await waitFor(() => expect(row('a.ts')).toBeTruthy());
    expect(iconsIn(row('src'))).toEqual(['folder-src-open']);
    expect(iconsIn(row('a.ts'))).toEqual(['typescript']);
    // Decorative: the name says what it is.
    const img = row('a.ts').querySelector('img')!;
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('aria-hidden')).toBe('true');
    expect(img.getAttribute('src')).toBe('/file-icons/typescript.svg');
  });

  it('shows icons in the Changed lists and in the tab row', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat();
    await openPanel(user);
    const changed = await screen.findByRole('button', { name: 'Changes to src/new.ts, new' });
    expect(iconsIn(changed)).toEqual(['typescript']);

    await openFile(user, 'README.md');
    const tab = screen.getByRole('tab', { name: 'README.md' });
    expect(iconsIn(tab)).toEqual(['readme']);
    // The chat's own tab keeps its chat icon.
    expect(iconsIn(screen.getByRole('tab', { name: 'Chat' }))).toEqual([]);
    expect(
      within(screen.getByRole('tablist', { name: 'Chat and files' })).getAllByRole('tab'),
    ).toHaveLength(2);
  });
});
