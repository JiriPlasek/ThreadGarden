import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as recording from '../../src/lib/components/composer/recording';
import { modelDownload } from '../../src/lib/components/composer/model-download.svelte';
import VoiceSettings from '../../src/lib/components/settings/VoiceSettings.svelte';
import { dictation } from '../../src/lib/native';
import { renderChat } from '../interaction/helpers';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
/** The app goes behind something (Android's permission dialog, another app), or comes back. */
const hide = async (hidden: boolean) => {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  await fireEvent(document, new Event('visibilitychange'));
};
/** The microphone opens when this is called. */
let opened: () => void;
/** The phone's composer is a plain text area. */
const text = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /message/i }).value;
const signal = () => vi.mocked(recording.record).mock.calls[0]![0];

beforeEach(() => {
  dictation.available = true;
  vi.spyOn(dictation, 'check').mockResolvedValue({ state: 'ready' });
  vi.spyOn(dictation, 'keepScreenOn').mockImplementation(() => {});
  vi.spyOn(dictation, 'transcribe').mockResolvedValue('run the tests');
  vi.spyOn(recording, 'record').mockImplementation(
    (signal, ready) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
        opened = () => ready(() => resolve(new Uint8Array(32000)));
      }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  modelDownload.state = 'idle';
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  dictation.available = false;
  vi.restoreAllMocks();
});

const startOpening = async () => {
  await renderChat();
  await click('Dictate message');
  await waitFor(() => expect(recording.record).toHaveBeenCalled());
};

it("Android's permission dialog hides the app while the microphone opens, and dictation goes on", async () => {
  await startOpening();
  await hide(true);
  expect(signal().aborted).toBe(false);
  opened();
  await hide(false);
  await click('Stop dictation');
  await waitFor(() => expect(text()).toBe('run the tests'));
});

it('a microphone that opens with the app left behind closes again', async () => {
  await startOpening();
  vi.useFakeTimers();
  await hide(true);
  opened();
  await vi.advanceTimersByTimeAsync(2000);
  expect(signal().aborted).toBe(true);
  expect(dictation.keepScreenOn).toHaveBeenLastCalledWith(false);
});

it('leaving the app ends a recording', async () => {
  await startOpening();
  opened();
  await screen.findByRole('button', { name: 'Stop dictation' });
  await hide(true);
  expect(signal().aborted).toBe(true);
  expect(dictation.transcribe).not.toHaveBeenCalled();
});

it('leaving the app while it transcribes keeps the text', async () => {
  const pending = Promise.withResolvers<string>();
  vi.mocked(dictation.transcribe).mockReturnValueOnce(pending.promise);
  await startOpening();
  opened();
  await click('Stop dictation');
  await screen.findByText('Transcribing…');
  await hide(true);
  pending.resolve('kept');
  await waitFor(() => expect(text()).toBe('kept'));
});

it('the screen stays on while it records, and only then', async () => {
  await startOpening();
  expect(dictation.keepScreenOn).not.toHaveBeenCalled();
  opened();
  await screen.findByRole('button', { name: 'Stop dictation' });
  expect(vi.mocked(dictation.keepScreenOn).mock.calls).toEqual([[true]]);
  await click('Stop dictation');
  expect(dictation.keepScreenOn).toHaveBeenLastCalledWith(false);
});

it('says where to allow a microphone Android refuses', async () => {
  vi.mocked(recording.record).mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
  await renderChat();
  await click('Dictate message');
  await screen.findByText(/Allow the microphone for Threadgarden in Android's settings/);
});

it('the model offer is short enough for a phone', async () => {
  vi.mocked(dictation.check).mockResolvedValueOnce({ state: 'needs-model', bytes: 59_707_625 });
  await renderChat();
  await click('Dictate message');
  await screen.findByText('Needs a 57 MB speech model');
  await screen.findByRole('button', { name: 'Download' });
});

it('a microphone test in Settings ends when the app is left', async () => {
  const stopTrack = vi.fn();
  const allowed = Promise.withResolvers<unknown>();
  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      getUserMedia: () => allowed.promise,
      enumerateDevices: async () => [],
    },
    configurable: true,
  });
  vi.stubGlobal(
    'AudioContext',
    class {
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: () => {} });
      createMediaStreamSource = () => ({ connect: () => {} });
      close = async () => {};
    },
  );
  const measured = vi.fn(() => 1);
  vi.stubGlobal('requestAnimationFrame', measured);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  render(VoiceSettings, { microphone: null, language: 'auto', active: true });
  await click('Test microphone');
  // The dialog that asks for the microphone hides the app too: the test goes on after it.
  await hide(true);
  allowed.resolve({ getTracks: () => [{ stop: stopTrack }] });
  await hide(false);
  await waitFor(() => expect(measured).toHaveBeenCalled());
  await screen.findByRole('button', { name: 'Stop test' });
  await hide(true);
  await screen.findByRole('button', { name: 'Test microphone' });
  expect(stopTrack).toHaveBeenCalled();
  Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals();
});
