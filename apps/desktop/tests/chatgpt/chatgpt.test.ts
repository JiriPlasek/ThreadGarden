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
  await click('Open ChatGPT window');
  expect(chatgpt.openWindow).toHaveBeenCalledWith();
  expect(chatgpt.clearKey).not.toHaveBeenCalled();
  expect(window.open).not.toHaveBeenCalled();
  expect(server.calls('chat.send')).toHaveLength(0);
  expect(server.calls('chat.open')).toHaveLength(0);
  expect(server.calls('drafts.set')).toHaveLength(0);
  await fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
  expect(screen.queryByRole('tab', { name: 'ChatGPT' })).toBeNull();
});

it('offers a direct browser fallback when the native window cannot open', async () => {
  vi.mocked(chatgpt.openWindow).mockRejectedValueOnce(new Error('unavailable'));
  render(ChatGPTView);
  await click('Open ChatGPT window');
  await screen.findByText(/Could not open the ChatGPT window/);
  await click('Open in browser');
  expect(window.open).toHaveBeenCalledWith('https://chatgpt.com/', '_blank', 'noopener,noreferrer');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('says the window signs in on its own, also with Google, and not through the browser', async () => {
  render(ChatGPTView);
  screen.getByText(/own sign-in, with Google, Microsoft or Apple too/);
  screen.getByText(/browser does not sign in the window/);
});

it('only removes a legacy key after confirmation', async () => {
  render(ChatGPTView);
  await fireEvent.click(screen.getByText('Previous API setup'));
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
