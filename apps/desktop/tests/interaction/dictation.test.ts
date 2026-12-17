import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dictation } from '../../src/lib/native';
import * as recording from '../../src/lib/components/composer/recording';
import {
  cancelModelDownload,
  modelDownload,
  startModelDownload,
} from '../../src/lib/components/composer/model-download.svelte';
import { saveVoice, voiceDefaults } from '../../src/lib/voice.svelte';
import { fill, renderChat } from './helpers';

vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
beforeEach(() => {
  dictation.available = true;
  vi.spyOn(dictation, 'check').mockResolvedValue({ state: 'ready' });
  vi.spyOn(dictation, 'downloadModel').mockResolvedValue();
  vi.spyOn(dictation, 'cancelModelDownload').mockResolvedValue();
  vi.spyOn(dictation, 'transcribe').mockResolvedValue('  run the tests  ');
  vi.spyOn(recording, 'record').mockImplementation(
    (signal, ready) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
        ready(() => resolve(new Uint8Array(32000)));
      }),
  );
});
const open: PromiseWithResolvers<void>[] = [];
afterEach(async () => {
  // A download left pending would leak into the next test through the shared module.
  for (const d of open.splice(0)) d.resolve();
  await Promise.resolve();
  modelDownload.state = 'idle';
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  dictation.available = false;
  saveVoice(voiceDefaults, null);
  vi.restoreAllMocks();
});

it('records from the chosen microphone and transcribes in the chosen language', async () => {
  saveVoice({ microphone: 'usb-mic', language: 'cs' }, null);
  const { composer } = await renderChat();
  await click('Dictate message');
  await click('Stop dictation');
  await waitFor(() => expect(composer().textContent).toBe('run the tests'));
  expect(vi.mocked(recording.record).mock.calls[0]![2]).toBe('usb-mic');
  expect(dictation.transcribe).toHaveBeenCalledWith(expect.any(Uint8Array), 'cs');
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

const needsModel = () =>
  vi.mocked(dictation.check).mockResolvedValueOnce({ state: 'needs-model', bytes: 59_707_625 });
const offerText = 'Dictation needs a speech model (57 MB), downloaded once.';
const pendingDownload = () => {
  const done = Promise.withResolvers<void>();
  open.push(done);
  vi.mocked(dictation.downloadModel).mockImplementationOnce((onProgress) => {
    onProgress({ received: 23 * 1_048_576, total: 59_707_625 });
    return done.promise;
  });
  return done;
};

it('offers the model download, shows progress, then records', async () => {
  needsModel();
  const done = pendingDownload();
  const { composer, server } = await renderChat();
  await fill(composer(), 'Please');
  await click('Dictate message');
  await screen.findByText(offerText);
  await click('Download');
  await screen.findByText('Downloading speech model… 23 / 57 MB');
  expect(screen.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(false);
  done.resolve();
  await click('Stop dictation');
  expect(recording.record).toHaveBeenCalled();
  await waitFor(() => expect(composer().textContent).toBe('Please run the tests'));
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('declining the offer closes it without downloading', async () => {
  needsModel();
  await renderChat();
  await click('Dictate message');
  await screen.findByText(offerText);
  await click('Not now');
  expect(screen.queryByText(offerText)).toBeNull();
  expect(dictation.downloadModel).not.toHaveBeenCalled();
});

it('cancel download calls the native cancel', async () => {
  needsModel();
  pendingDownload();
  await renderChat();
  await click('Dictate message');
  await click('Download');
  await click('Cancel download');
  expect(dictation.cancelModelDownload).toHaveBeenCalled();
});

it('Esc elsewhere during a download does not cancel it', async () => {
  needsModel();
  pendingDownload();
  const { composer, server } = await renderChat({ status: 'working' });
  await click('Dictate message');
  await click('Download');
  await screen.findByText(/Downloading speech model/);
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  composer().dispatchEvent(event);
  expect(dictation.cancelModelDownload).not.toHaveBeenCalled();
  await waitFor(() => expect(server.calls('chat.interrupt')).toHaveLength(1));
});

it('Esc on the download controls cancels', async () => {
  needsModel();
  pendingDownload();
  await renderChat();
  await click('Dictate message');
  await click('Download');
  const cancel = await screen.findByRole('button', { name: 'Cancel download' });
  await fireEvent.keyDown(cancel, { key: 'Escape' });
  expect(dictation.cancelModelDownload).toHaveBeenCalled();
});

it('cancel racing success does not record', async () => {
  needsModel();
  const done = pendingDownload();
  await renderChat();
  await click('Dictate message');
  await click('Download');
  await screen.findByText(/Downloading speech model/);
  await click('Cancel download');
  done.resolve();
  await screen.findByText('Speech model ready. Click the microphone to dictate.');
  expect(recording.record).not.toHaveBeenCalled();
});

it('cancel from another pane stops auto-start', async () => {
  needsModel();
  const done = pendingDownload();
  await renderChat();
  await click('Dictate message');
  await click('Download');
  await screen.findByText(/Downloading speech model/);
  cancelModelDownload();
  done.resolve();
  await screen.findByText('Speech model ready. Click the microphone to dictate.');
  expect(recording.record).not.toHaveBeenCalled();
});

it('a stale offer in another pane does not reappear', async () => {
  needsModel();
  const done = pendingDownload();
  await renderChat();
  await click('Dictate message');
  await screen.findByText(offerText);
  void startModelDownload();
  await screen.findByText(/Downloading speech model/);
  expect(screen.queryByText(offerText)).toBeNull();
  done.resolve();
  await screen.findByText('Speech model ready. Click the microphone to dictate.');
  await click('Dictate message');
  expect(screen.queryByText(offerText)).toBeNull();
});

it('a cancelled download shows no error', async () => {
  needsModel();
  vi.mocked(dictation.downloadModel).mockRejectedValueOnce('cancelled');
  await renderChat();
  await click('Dictate message');
  await click('Download');
  await waitFor(() => expect(screen.queryByText(/Downloading/)).toBeNull());
  expect(screen.queryByText('cancelled')).toBeNull();
});

it('download failure shows retry copy', async () => {
  const copy = 'Could not download the speech model. Check your connection and try again.';
  needsModel();
  vi.mocked(dictation.downloadModel).mockRejectedValueOnce(copy);
  await renderChat();
  await click('Dictate message');
  await click('Download');
  await screen.findByText(copy);
  needsModel();
  await click('Dictate message');
  await screen.findByText(offerText);
});

it('hidden window: download finishes without recording', async () => {
  needsModel();
  const done = pendingDownload();
  await renderChat();
  await click('Dictate message');
  await click('Download');
  await screen.findByText(/Downloading speech model/);
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  done.resolve();
  await screen.findByText('Speech model ready. Click the microphone to dictate.');
  expect(recording.record).not.toHaveBeenCalled();
});

it('joins a running download instead of starting another', async () => {
  const done = pendingDownload();
  const first = startModelDownload();
  const second = startModelDownload();
  expect(dictation.downloadModel).toHaveBeenCalledTimes(1);
  let settled = 0;
  void first.then(() => settled++);
  void second.then(() => settled++);
  done.resolve();
  await Promise.all([first, second]);
  expect(settled).toBe(2);
  expect(modelDownload.state).toBe('ready');
});

it('a pane rendered during a running download shows its progress', async () => {
  pendingDownload();
  void startModelDownload();
  await renderChat();
  await screen.findByText('Downloading speech model… 23 / 57 MB');
  await screen.findByRole('button', { name: 'Cancel download' });
});

it('unavailable shows the native message', async () => {
  vi.mocked(dictation.check).mockResolvedValueOnce({
    state: 'unavailable',
    message: "Dictation isn't included in this build.",
  });
  await renderChat();
  await click('Dictate message');
  await screen.findByText("Dictation isn't included in this build.");
});
