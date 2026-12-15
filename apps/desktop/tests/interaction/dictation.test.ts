import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dictation } from '../../src/lib/native';
import * as recording from '../../src/lib/components/composer/recording';
import { fill, renderChat } from './helpers';

vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
beforeEach(() => {
  dictation.available = true;
  vi.spyOn(dictation, 'check').mockResolvedValue();
  vi.spyOn(dictation, 'transcribe').mockResolvedValue('  run the tests  ');
  vi.spyOn(recording, 'record').mockImplementation(
    (signal, ready) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
        ready(() => resolve(new Uint8Array(32000)));
      }),
  );
});
afterEach(() => {
  dictation.available = false;
  vi.restoreAllMocks();
});

it('dictates into a draft and waits for explicit send', async () => {
  const { composer, server } = await renderChat();
  await fill(composer(), 'Please');
  await click('Dictate message');
  await fireEvent.keyDown(composer(), { key: 'Enter' });
  await click('Stop dictation');
  await waitFor(() => expect(composer().textContent).toBe('Please run the tests'));
  expect(server.calls('chat.send')).toHaveLength(0);
  await click('Send');
  await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
});

it('Escape cancels recording without interrupting the chat', async () => {
  const { composer, server } = await renderChat({ status: 'working' });
  await click('Dictate message');
  await screen.findByRole('button', { name: 'Stop dictation' });
  await fireEvent.keyDown(composer(), { key: 'Escape' });
  expect(vi.mocked(recording.record).mock.calls[0]![0].aborted).toBe(true);
  expect(dictation.transcribe).not.toHaveBeenCalled();
  expect(server.calls('chat.interrupt')).toHaveLength(0);
});

it('keeps the draft on permission denial and allows retry', async () => {
  vi.mocked(recording.record).mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
  const { composer } = await renderChat();
  await fill(composer(), 'Draft');
  await click('Dictate message');
  await screen.findByText(/Check your microphone/);
  expect(composer().textContent).toBe('Draft');
  await click('Dictate message');
  await click('Cancel dictation');
  expect(screen.queryByText(/Check your microphone/)).toBeNull();
});

it('ignores a late transcript after cancellation', async () => {
  const pending = Promise.withResolvers<string>();
  vi.mocked(dictation.transcribe).mockReturnValueOnce(pending.promise);
  const { composer } = await renderChat();
  await click('Dictate message');
  await click('Stop dictation');
  await screen.findByText('Transcribing…');
  await click('Cancel dictation');
  pending.resolve('discard');
  await pending.promise;
  expect(composer().textContent).toBe('');
});
