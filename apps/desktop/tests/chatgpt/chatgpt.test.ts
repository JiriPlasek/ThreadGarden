import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ChatGPTView from '../../src/lib/components/chatgpt/ChatGPTView.svelte';
import { Conversations } from '../../src/lib/components/chatgpt/conversations.svelte';
import { history, type Turn } from '../../src/lib/components/chatgpt/history';
import ChatPane from '../../src/lib/components/layout/ChatPane.svelte';
import PlacesColumn from '../../src/lib/components/layout/PlacesColumn.svelte';
import { chatgpt } from '../../src/lib/native';
import { setup } from '../layout/harness';

const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
const send = async (value: string) => {
  const box = await screen.findByRole('textbox', { name: 'Message ChatGPT' });
  await fireEvent.input(box, { target: { value } });
  await fireEvent.keyDown(box, { key: 'Enter' });
};

beforeEach(() => {
  vi.spyOn(history, 'list').mockResolvedValue([]);
  vi.spyOn(history, 'save').mockResolvedValue();
  vi.spyOn(history, 'load').mockResolvedValue([]);
  vi.spyOn(history, 'remove').mockResolvedValue();
  vi.spyOn(chatgpt, 'configured').mockResolvedValue(true);
  vi.spyOn(chatgpt, 'setKey').mockResolvedValue();
  vi.spyOn(chatgpt, 'cancel').mockResolvedValue();
  vi.spyOn(chatgpt, 'saveImage').mockResolvedValue(true);
  vi.spyOn(chatgpt, 'send').mockResolvedValue({ text: '**Hello**', images: [] });
});
afterEach(() => vi.restoreAllMocks());

it('opens an independent desktop tab with no agent session, switching, teams or project context', async () => {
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
  await send('@both hello');
  expect((await screen.findByText('Hello')).tagName).toBe('STRONG');
  expect(chatgpt.send).toHaveBeenCalledWith(
    expect.any(String),
    [{ role: 'user', text: '@both hello' }],
    false,
    undefined,
  );
  expect(server.calls('chat.send')).toHaveLength(0);
  expect(server.calls('chat.open')).toHaveLength(0);
  expect(server.calls('drafts.set')).toHaveLength(0);
  await fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
  expect(screen.queryByRole('tab', { name: 'ChatGPT' })).toBeNull();
});

it('requires a separate key and can remove it without including it in history', async () => {
  vi.mocked(chatgpt.configured).mockResolvedValue(false);
  const { context } = await setup();
  const chat = new Conversations();
  render(ChatGPTView, { props: { chat }, context });
  const input = screen.getByLabelText('OpenAI API key');
  await waitFor(() => expect(chat.loading).toBe(false));
  expect(screen.queryByLabelText('Message ChatGPT')).toBeNull();
  await fireEvent.input(input, { target: { value: ' fake-test-key ' } });
  await click('Save key');
  expect(chatgpt.setKey).toHaveBeenCalledWith('fake-test-key');
  await send('Hello');
  await waitFor(() => expect(history.save).toHaveBeenCalled());
  expect(JSON.stringify(vi.mocked(history.save).mock.calls)).not.toContain('fake-test-key');
  await click('Manage OpenAI API key');
  await click('Remove key');
  expect(chatgpt.setKey).toHaveBeenLastCalledWith('');
  expect(screen.queryByLabelText('Message ChatGPT')).toBeNull();
});

it('saves generated PNGs and carries only the chosen conversation into the next prompt', async () => {
  const { context } = await setup();
  const chat = new Conversations();
  render(ChatGPTView, { props: { chat }, context });
  vi.mocked(chatgpt.send).mockResolvedValueOnce({ text: 'Sunset', images: ['picture'] });
  await click('Create image');
  await send('Draw a coast');
  const image = await screen.findByRole('img', { name: /Draw a coast/ });
  expect(image.getAttribute('src')).toBe('data:image/png;base64,picture');
  await click('Save PNG');
  expect(chatgpt.saveImage).toHaveBeenCalledWith('picture');
  await send('Add trees');
  await waitFor(() => expect(chat.turns).toHaveLength(2));
  expect(chatgpt.send).toHaveBeenLastCalledWith(
    expect.any(String),
    [
      { role: 'user', text: 'Draw a coast' },
      { role: 'assistant', text: 'Sunset' },
      { role: 'user', text: 'Add trees' },
    ],
    true,
    'picture',
  );
  const previous = chat.current;
  vi.mocked(history.load).mockResolvedValueOnce(chat.turns);
  await click('New ChatGPT conversation');
  await send('New question');
  expect(chatgpt.send).toHaveBeenLastCalledWith(
    expect.any(String),
    [{ role: 'user', text: 'New question' }],
    false,
    undefined,
  );
  await fireEvent.change(screen.getByLabelText('ChatGPT history'), { target: { value: previous } });
  expect(await screen.findByText('Add trees')).toBeTruthy();
  await click('Delete conversation');
  await click('Delete');
  expect(history.remove).toHaveBeenCalledWith(previous);
  expect(chat.turns).toEqual([]);
});

it('ignores a late reply after Stop and preserves the prompt on request errors', async () => {
  const chat = new Conversations();
  await chat.init();
  const response = Promise.withResolvers<{ text: string; images: string[] }>();
  vi.mocked(chatgpt.send).mockReturnValueOnce(response.promise);
  chat.draft = 'keep this';
  const sending = chat.send();
  const id = chat.pending!.id;
  await chat.send();
  expect(chatgpt.send).toHaveBeenCalledTimes(1);
  chat.cancel();
  expect(chatgpt.cancel).toHaveBeenCalledWith(id);
  response.resolve({ text: 'late', images: [] });
  await sending;
  expect(chat.turns).toHaveLength(0);
  expect(chat.draft).toBe('keep this');
  vi.mocked(chatgpt.send).mockRejectedValueOnce('Limit reached');
  await chat.send();
  expect(chat.error).toBe('Limit reached');
  expect(chat.draft).toBe('keep this');
  expect(history.save).not.toHaveBeenCalled();
});

it('preserves conversations and drafts across storage failures and retries without another API call for the lost turn', async () => {
  const chat = new Conversations();
  await chat.init();
  chat.draft = 'first';
  await chat.send();
  const id = chat.current;
  vi.mocked(history.save).mockRejectedValueOnce(new Error('quota'));
  chat.draft = 'second';
  await chat.send();
  expect(chat.storageError).toContain('memory');
  chat.draft = 'third';
  await chat.select('');
  await chat.select(id);
  expect(chat.turns.map((t: Turn) => t.prompt)).toEqual(['first', 'second']);
  expect(chat.draft).toBe('third');
  await chat.send();
  expect(history.save).toHaveBeenLastCalledWith(expect.objectContaining({ id }), chat.turns, true);
  expect(chat.storageError).toBe('');
  expect(chatgpt.send).toHaveBeenCalledTimes(3);
});

it('keeps the original selection and draft if a stored chat cannot load', async () => {
  const { context } = await setup();
  vi.mocked(history.list).mockResolvedValue([{ id: 'other', title: 'Unavailable', updated: 1 }]);
  vi.mocked(history.load).mockRejectedValue(new Error('storage error'));
  const chat = new Conversations();
  render(ChatGPTView, { props: { chat }, context });
  await send('Original');
  await screen.findByText('Hello');
  const picker = screen.getByLabelText<HTMLSelectElement>('ChatGPT history');
  const id = chat.current;
  chat.draft = 'unsent';
  await fireEvent.change(picker, { target: { value: 'other' } });
  await screen.findByText(/Could not load this conversation/);
  expect(picker.value).toBe(id);
  expect(chat.current).toBe(id);
  expect(chat.draft).toBe('unsent');
});
