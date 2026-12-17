import { afterEach, describe, expect, it, vi } from 'vitest';
import { listMicrophones, openMicrophone } from '../../src/lib/components/composer/recording';

const stream = {} as MediaStream;
const devices = (getUserMedia: unknown, enumerateDevices?: unknown) =>
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia, enumerateDevices },
    configurable: true,
  });
afterEach(() => {
  Reflect.deleteProperty(navigator, 'mediaDevices');
});

describe('openMicrophone', () => {
  it('opens the system default when none is chosen', async () => {
    const get = vi.fn().mockResolvedValue(stream);
    devices(get);
    expect(await openMicrophone(null)).toBe(stream);
    expect(get).toHaveBeenCalledWith({ audio: true });
  });

  it('opens exactly the chosen microphone', async () => {
    const get = vi.fn().mockResolvedValue(stream);
    devices(get);
    await openMicrophone('usb-mic');
    expect(get).toHaveBeenCalledWith({ audio: { deviceId: { exact: 'usb-mic' } } });
  });

  it('falls back to the default when the chosen one is gone', async () => {
    // WebKit's OverconstrainedError may be no DOMException: only its name counts.
    const errors = [
      new DOMException('gone', 'OverconstrainedError'),
      new DOMException('gone', 'NotFoundError'),
      Object.assign(new Error('gone'), { name: 'OverconstrainedError' }),
    ];
    for (const error of errors) {
      const get = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(stream);
      devices(get);
      expect(await openMicrophone('usb-mic')).toBe(stream);
      expect(get).toHaveBeenLastCalledWith({ audio: true });
    }
  });

  it('does not work around a refused permission', async () => {
    const get = vi.fn().mockRejectedValue(new DOMException('no', 'NotAllowedError'));
    devices(get);
    await expect(openMicrophone('usb-mic')).rejects.toThrow('no');
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('listMicrophones', () => {
  it('lists only real microphones, without the browser aliases', async () => {
    devices(
      vi.fn(),
      vi.fn().mockResolvedValue([
        { kind: 'audioinput', deviceId: 'default', label: 'Default - Headset' },
        { kind: 'audioinput', deviceId: 'communications', label: 'Communications - Headset' },
        { kind: 'audioinput', deviceId: 'headset', label: 'Headset' },
        { kind: 'audioinput', deviceId: 'usb-mic', label: '' },
        { kind: 'audiooutput', deviceId: 'speakers', label: 'Speakers' },
        { kind: 'videoinput', deviceId: 'cam', label: 'Camera' },
      ]),
    );
    expect(await listMicrophones()).toEqual({
      microphones: [
        { id: 'headset', label: 'Headset' },
        { id: 'usb-mic', label: '' },
      ],
      locked: true,
    });
  });

  it('says the list is locked when WebKit hides the ids too', async () => {
    devices(vi.fn(), vi.fn().mockResolvedValue([{ kind: 'audioinput', deviceId: '', label: '' }]));
    expect(await listMicrophones()).toEqual({ microphones: [], locked: true });
  });

  it('lists none without device access', async () => {
    expect(await listMicrophones()).toEqual({ microphones: [], locked: false });
  });
});
