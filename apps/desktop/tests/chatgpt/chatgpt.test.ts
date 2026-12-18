import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ChatGPTView from '../../src/lib/components/chatgpt/ChatGPTView.svelte';
import { history } from '../../src/lib/components/chatgpt/history';
import ChatPane from '../../src/lib/components/layout/ChatPane.svelte';
import PlacesColumn from '../../src/lib/components/layout/PlacesColumn.svelte';
import { chatgpt } from '../../src/lib/native';
import { setup } from '../layout/harness';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isTauri: true,
}));

const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));

beforeEach(() => {
  vi.spyOn(history, 'list').mockResolvedValue([]);
  vi.spyOn(history, 'load').mockResolvedValue([]);
  vi.spyOn(history, 'remove').mockResolvedValue();
  vi.spyOn(chatgpt, 'canEmbed').mockReturnValue(true);
  vi.spyOn(chatgpt, 'embed').mockResolvedValue();
  vi.spyOn(chatgpt, 'openWindow').mockResolvedValue();
  vi.spyOn(chatgpt, 'clearKey').mockResolvedValue();
  vi.spyOn(chatgpt, 'saveImage').mockResolvedValue(true);
  vi.spyOn(window, 'open').mockReturnValue(null);
});
afterEach(() => vi.restoreAllMocks());

it('opens the website on demand without a key, chat session or project context', async () => {
  const { app, context, server } = await setup();
  render(PlacesColumn, { context });
  render(ChatPane, { context });
  await click('ChatGPT');
  const tab = screen.getByRole('tab', { name: 'ChatGPT' });
  expect(tab.hasAttribute('data-chat-key')).toBe(false);
  expect(app.tabs.active).toBeNull();
  expect(app.tabs.open).toEqual([]);
  expect(app.tabs.shown).toEqual([]);
  expect(screen.queryByRole('button', { name: /switch agent|team mode/i })).toBeNull();
  expect(screen.queryByLabelText('OpenAI API key')).toBeNull();
  expect(screen.queryByLabelText('Message ChatGPT')).toBeNull();
  expect(chatgpt.openWindow).not.toHaveBeenCalled();
  expect(screen.queryByText('Open ChatGPT window')).toBeNull();
  screen.getByRole('region', { name: 'ChatGPT website' });
  expect(chatgpt.clearKey).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
  expect(server.calls('chat.send')).toHaveLength(0);
  expect(server.calls('chat.open')).toHaveLength(0);
  expect(server.calls('drafts.set')).toHaveLength(0);
  await fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
  expect(screen.queryByRole('tab', { name: 'ChatGPT' })).toBeNull();
});

it('offers a direct browser fallback when the native window cannot open', async () => {
  vi.mocked(chatgpt.canEmbed).mockReturnValue(false);
  vi.mocked(chatgpt.openWindow).mockRejectedValueOnce(new Error('unavailable'));
  render(ChatGPTView);
  await click('Open ChatGPT window');
  await screen.findByText(/Could not open the ChatGPT window/);
  await click('Open in browser');
  expect(window.open).toHaveBeenCalledWith('https://chatgpt.com/', '_blank', 'noopener,noreferrer');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('says the window signs in on its own, also with Google, and not through the browser', async () => {
  vi.mocked(chatgpt.canEmbed).mockReturnValue(false);
  render(ChatGPTView);
  screen.getByText(/own sign-in, with Google, Microsoft or Apple too/);
  screen.getByText(/browser does not sign in the window/);
});

const rect = { x: 100, y: 120, width: 720, height: 480 };

it('tracks layout, overlays, hidden groups and unmount without reopening the page', async () => {
  const view = render(ChatGPTView);
  const slot = screen.getByRole('region', { name: 'ChatGPT website' });
  vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect(rect));
  await fireEvent(window, new Event('resize'));
  const check = (bounds: typeof rect | null) =>
    waitFor(() => expect(chatgpt.embed).toHaveBeenLastCalledWith(bounds));
  await check(rect);
  const overlay = document.createElement('div');
  overlay.setAttribute('data-bits-floating-content-wrapper', '');
  vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect(rect));
  slot.after(overlay);
  await check(null);
  overlay.remove();
  await check(rect);
  slot.parentElement!.hidden = true;
  await check(null);
  const moved = { ...rect, x: 80 };
  vi.mocked(slot.getBoundingClientRect).mockReturnValue(DOMRect.fromRect(moved));
  slot.parentElement!.hidden = false;
  await check(moved);
  const notice = document.createElement('div');
  notice.className = 'fixed';
  notice.setAttribute('role', 'status');
  slot.after(notice);
  const toast = document.createElement('div');
  vi.spyOn(toast, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect(moved));
  notice.append(toast);
  await check(null);
  notice.replaceChildren();
  await check(moved);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  await fireEvent(document, new Event('visibilitychange'));
  await check(null);
  hidden.mockReturnValue(false);
  await fireEvent(document, new Event('visibilitychange'));
  await check(moved);
  await view.unmount();
  await check(null);
});

it('keeps the site visible for distant or empty tooltips and hides it on overlap', async () => {
  render(ChatGPTView);
  const slot = screen.getByRole('region', { name: 'ChatGPT website' });
  vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect(rect));
  const tooltip = document.createElement('div');
  tooltip.setAttribute('role', 'tooltip');
  const measure = vi.spyOn(tooltip, 'getBoundingClientRect');
  measure.mockReturnValue(new DOMRect(10, 130, 30, 20));
  slot.after(tooltip);
  await waitFor(() => expect(chatgpt.embed).toHaveBeenLastCalledWith(rect));
  vi.mocked(chatgpt.embed).mockClear();
  measure.mockClear().mockReturnValue(new DOMRect(120, 130, 0, 20));
  tooltip.style.width = '0px';
  await waitFor(() => expect(measure).toHaveBeenCalled());
  expect(chatgpt.embed).not.toHaveBeenCalled();
  measure.mockReturnValue(new DOMRect(80, 130, 21, 20));
  tooltip.style.width = '21px';
  await waitFor(() => expect(chatgpt.embed).toHaveBeenLastCalledWith(null));
  measure.mockReturnValue(new DOMRect(80, 130, 20, 20));
  tooltip.style.width = '20px';
  await waitFor(() => expect(chatgpt.embed).toHaveBeenLastCalledWith(rect));
});

it('hides for a modal anywhere until it closes, even if it stays mounted', async () => {
  render(ChatGPTView);
  const slot = screen.getByRole('region', { name: 'ChatGPT website' });
  vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect(rect));
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.dataset.state = 'closed';
  slot.after(dialog);
  await waitFor(() => expect(chatgpt.embed).toHaveBeenLastCalledWith(rect));
  dialog.dataset.state = 'open';
  await waitFor(() => expect(chatgpt.embed).toHaveBeenLastCalledWith(null));
  dialog.dataset.state = 'closed';
  await waitFor(() => expect(chatgpt.embed).toHaveBeenLastCalledWith(rect));
});

it('offers a retry and browser fallback when creating the embedded view fails', async () => {
  vi.mocked(chatgpt.embed).mockImplementation(async (bounds) => {
    if (bounds) throw new Error('unavailable');
  });
  render(ChatGPTView);
  const slot = screen.getByRole('region', { name: 'ChatGPT website' });
  vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect(rect));
  await fireEvent(window, new Event('resize'));
  await screen.findByText(/Could not display ChatGPT/);
  await click('Open in browser');
  expect(window.open).toHaveBeenCalledWith('https://chatgpt.com/', '_blank', 'noopener,noreferrer');
  await click('Try again');
  screen.getByRole('region', { name: 'ChatGPT website' });
});

it('only removes a legacy key after confirmation', async () => {
  render(ChatGPTView);
  const summary = screen.getByText('Local history and previous API setup');
  expect(summary.closest('details')?.open).toBe(false);
  await fireEvent.click(summary);
  await click('Remove saved key');
  expect(chatgpt.clearKey).not.toHaveBeenCalled();
  await click('Remove key');
  await screen.findByText(/No ChatGPT API key remains/);
  expect(chatgpt.clearKey).toHaveBeenCalledOnce();
});

it('keeps old conversations and PNGs available locally and preserves selection on load failure', async () => {
  const { context } = await setup();
  vi.mocked(history.list).mockResolvedValue([
    { id: 'a', title: 'Draw a coast', updated: 1 },
    { id: 'b', title: 'Unavailable', updated: 2 },
  ]);
  vi.mocked(history.load)
    .mockResolvedValueOnce([
      { id: 't', prompt: 'Draw a coast', text: '**Sunset**', images: ['picture'] },
    ])
    .mockRejectedValueOnce(new Error('unavailable'));
  render(ChatGPTView, { context });
  await fireEvent.click(screen.getByText('Local history and previous API setup'));
  const picker = await screen.findByLabelText<HTMLSelectElement>('Local conversation');
  await fireEvent.change(picker, { target: { value: 'a' } });
  expect((await screen.findByText('Sunset')).tagName).toBe('STRONG');
  const image = await screen.findByRole('img', { name: /Draw a coast/ });
  expect(image.getAttribute('src')).toBe('data:image/png;base64,picture');
  await click('Save PNG');
  expect(chatgpt.saveImage).toHaveBeenCalledWith('picture');
  await fireEvent.change(picker, { target: { value: 'b' } });
  await screen.findByText(/Could not load this conversation/);
  expect(picker.value).toBe('a');
  expect(screen.getByText('Sunset')).toBeTruthy();
  await click('Delete conversation');
  await click('Delete');
  await waitFor(() => expect(history.remove).toHaveBeenCalledWith('a'));
  expect(screen.queryByText('Sunset')).toBeNull();
  expect(chatgpt.openWindow).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
});
