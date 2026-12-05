import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import FilePicker from '../../src/lib/components/files/FilePicker.svelte';

const ITEMS = [
  { path: 'apps/web/components/Button.tsx' },
  { path: 'libs/ui/components/Button.tsx', line: 12, preview: 'export const Button = () => {' },
];

const options = () => within(screen.getByRole('listbox')).getAllByRole('option');

describe('FilePicker', () => {
  it('lists each file with its folder, line and preview, the first one chosen', async () => {
    render(FilePicker, { props: { items: ITEMS, onPick: vi.fn(), onCancel: vi.fn() } });
    const dialog = await screen.findByRole('dialog', { name: 'Choose a file' });
    expect(dialog).toBeTruthy();
    const [a, b] = options();
    expect(a!.getAttribute('aria-selected')).toBe('true');
    expect(a!.textContent).toContain('Button.tsx');
    expect(a!.textContent).toContain('apps/web/components');
    expect(b!.textContent).toContain(':12');
    expect(b!.textContent).toContain('export const Button = () => {');
    expect(b!.querySelector('img[data-file-icon]')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('listbox')));
  });

  it('arrows move, Enter picks', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const onPick = vi.fn();
    render(FilePicker, { props: { items: ITEMS, onPick, onCancel: vi.fn() } });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('listbox')));
    await user.keyboard('{ArrowDown}');
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{ArrowDown}');
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{ArrowUp}{Enter}');
    expect(onPick).toHaveBeenCalledWith(ITEMS[1]);
  });

  it('a click picks', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const onPick = vi.fn();
    const onCancel = vi.fn();
    render(FilePicker, { props: { items: ITEMS, onPick, onCancel } });
    await user.click(options()[0]!);
    expect(onPick).toHaveBeenCalledWith(ITEMS[0]);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('Esc cancels', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const onPick = vi.fn();
    const onCancel = vi.fn();
    render(FilePicker, {
      props: { items: ITEMS, title: 'Definitions of Button', onPick, onCancel },
    });
    await screen.findByRole('dialog', { name: 'Definitions of Button' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('listbox')));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
    expect(onPick).not.toHaveBeenCalled();
  });
});
