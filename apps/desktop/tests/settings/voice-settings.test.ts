import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import VoiceSettings from '../../src/lib/components/settings/VoiceSettings.svelte';

let mics: { kind: string; deviceId: string; label: string }[];
const stopTrack = vi.fn();
const getUserMedia = vi.fn();
const closeContext = vi.fn();

beforeEach(() => {
  mics = [
    { kind: 'audioinput', deviceId: 'headset', label: 'Headset' },
    { kind: 'audioinput', deviceId: 'usb-mic', label: 'USB microphone' },
  ];
  getUserMedia.mockReset().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
  stopTrack.mockReset();
  closeContext.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      getUserMedia,
      enumerateDevices: () => Promise.resolve(mics),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
    configurable: true,
  });
  // A microphone at a steady half scale.
  vi.stubGlobal(
    'AudioContext',
    class {
      createAnalyser = () => ({
        fftSize: 0,
        getFloatTimeDomainData: (a: Float32Array) => a.fill(0.25),
      });
      createMediaStreamSource = () => ({ connect: vi.fn() });
      close = closeContext;
    },
  );
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});
afterEach(() => {
  Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals();
});

const show = (props: Partial<{ microphone: string | null; language: string; active: boolean }>) =>
  render(VoiceSettings, { microphone: null, language: 'auto', active: true, ...props });

it('lists the microphones after the system default', async () => {
  show({});
  const select = screen.getByLabelText('Microphone');
  await waitFor(() =>
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'System default',
      'Headset',
      'USB microphone',
    ]),
  );
});

it('keeps a chosen microphone that is not connected, saying the default is used', async () => {
  show({ microphone: 'gone-mic' });
  expect(
    await screen.findByRole('option', { name: 'Not connected (the default is used)' }),
  ).toBeTruthy();
  expect((screen.getByLabelText('Microphone') as HTMLSelectElement).value).toBe('gone-mic');
});

it('does not call a chosen microphone missing while the list is locked', async () => {
  mics = [{ kind: 'audioinput', deviceId: '', label: '' }];
  show({ microphone: 'usb-mic' });
  expect(await screen.findByText(/Names show after a test/)).toBeTruthy();
  expect(screen.queryByRole('option', { name: /Not connected/ })).toBeNull();
});

it('closes the microphone when its level cannot be measured', async () => {
  vi.stubGlobal(
    'AudioContext',
    class {
      constructor() {
        throw new Error('no audio');
      }
    },
  );
  show({});
  await fireEvent.click(screen.getByRole('button', { name: 'Test microphone' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/Could not measure/);
  expect(stopTrack).toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Test microphone' })).toBeTruthy();
});

it('names unnamed microphones and says how to see their names', async () => {
  mics = [{ kind: 'audioinput', deviceId: 'a', label: '' }];
  show({});
  expect(await screen.findByRole('option', { name: 'Microphone 1' })).toBeTruthy();
  expect(screen.getByText(/Names show after a test/)).toBeTruthy();
});

it('tests the chosen microphone with a live level, and stops', async () => {
  show({ microphone: 'usb-mic' });
  await fireEvent.click(screen.getByRole('button', { name: 'Test microphone' }));
  await waitFor(() =>
    expect(Number(screen.getByRole('meter').getAttribute('aria-valuenow'))).toBeGreaterThan(50),
  );
  expect(getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: 'usb-mic' } } });
  await fireEvent.click(screen.getByRole('button', { name: 'Stop test' }));
  expect(stopTrack).toHaveBeenCalled();
  expect(closeContext).toHaveBeenCalled();
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('0');
});

it('stops the test when the page hides', async () => {
  const { rerender } = show({});
  await fireEvent.click(screen.getByRole('button', { name: 'Test microphone' }));
  await screen.findByRole('button', { name: 'Stop test' });
  await rerender({ active: false });
  expect(stopTrack).toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Test microphone' })).toBeTruthy();
});

it('says so when the microphone cannot be opened', async () => {
  getUserMedia.mockRejectedValue(new DOMException('no', 'NotAllowedError'));
  show({});
  await fireEvent.click(screen.getByRole('button', { name: 'Test microphone' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/Could not open the microphone/);
  expect(screen.getByRole('button', { name: 'Test microphone' })).toBeTruthy();
});

it('offers detecting the language first, then every language by name', () => {
  show({ language: 'cs' });
  const select = screen.getByLabelText('Language') as HTMLSelectElement;
  expect(select.options[0]!.textContent).toBe('Detect automatically');
  expect(select.value).toBe('cs');
  expect(select.selectedOptions[0]!.textContent).toBe('Czech');
});
