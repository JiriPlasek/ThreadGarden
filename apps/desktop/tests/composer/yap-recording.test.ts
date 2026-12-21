import { readFileSync } from 'node:fs';
import { compileFunction } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { recordYap } from '../../src/lib/components/composer/yap-recording';

// Run the real worklet with two connected message ports and a synthetic microphone.
const processorPath = '../../static/yap-processor.js';
const source = readFileSync(new URL(processorPath, import.meta.url), 'utf8');
const microphone = () => {
  const track = { stop: vi.fn(), onended: () => {} };
  const getUserMedia = vi.fn(async () => ({
    getAudioTracks: () => [track],
    getTracks: () => [track],
  }));
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia },
    configurable: true,
  });
  const close = vi.fn();
  const connect = vi.fn();
  const addModule = vi.fn(async () => {});
  vi.stubGlobal(
    'AudioContext',
    class {
      sampleRate = 16_000;
      state = 'running';
      audioWorklet = { addModule };
      resume = async () => {};
      createMediaStreamSource = () => ({ connect });
      close = close;
    },
  );
  const port = {
    close: vi.fn(),
    onmessage: vi.fn<(event: { data: Uint8Array | null }) => void>(),
    postMessage: vi.fn(() => processor.port.onmessage()),
  };
  class Worklet {
    port = {
      onmessage: () => {},
      postMessage: (data: Uint8Array | null) => port.onmessage({ data }),
    };
  }
  let processor: Worklet & { process: (inputs: Float32Array[][]) => boolean };
  compileFunction(source, ['AudioWorkletProcessor', 'registerProcessor', 'sampleRate'])(
    Worklet,
    (name: string, Processor: new () => typeof processor) => {
      expect(name).toBe('yap-recorder');
      processor = new Processor();
    },
    16_000,
  );
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = port;
      connect = connect;
    },
  );
  const feed = (seconds: number, level: number) =>
    processor.process([[new Float32Array(seconds * 16_000).fill(level)]]);
  const chunks: Uint8Array[] = [];
  const controller = new AbortController();
  const ready = Promise.withResolvers<() => void>();
  const recording = recordYap(controller.signal, 'usb', ready.resolve, (pcm) => chunks.push(pcm));
  return {
    track,
    close,
    getUserMedia,
    addModule,
    port,
    feed,
    chunks,
    controller,
    recording,
    ready,
  };
};

afterEach(() => {
  Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('cuts continuous speech by sample count and drains the tail as signed little-endian PCM', async () => {
  const mic = microphone();
  const finish = await mic.ready.promise;
  expect(mic.getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: 'usb' } } });
  expect(mic.addModule).toHaveBeenCalledWith('/yap-processor.js');
  mic.feed(60.25, 1);
  expect(mic.chunks.map((c) => c.length)).toEqual([960000, 960000]);
  mic.feed(0.25, -1);
  finish();
  finish();
  await mic.recording;
  expect(mic.port.postMessage).toHaveBeenCalledTimes(1);
  expect(mic.chunks[2]).toHaveLength(16000);
  expect(Array.from(mic.chunks[2]!.slice(7998, 8002))).toEqual([255, 127, 0, 128]);
  expect(mic.getUserMedia).toHaveBeenCalledTimes(1);
  expect(mic.track.stop).toHaveBeenCalledOnce();
  expect(mic.close).toHaveBeenCalledOnce();
});

it('captures an hour without restarting or accumulating an hour-sized recording', async () => {
  const mic = microphone();
  const finish = await mic.ready.promise;
  for (let minute = 0; minute < 60; minute++) {
    mic.feed(60, 0.1);
    expect(mic.chunks.splice(0).map((pcm) => pcm.length)).toEqual([960000, 960000]);
  }
  finish();
  await mic.recording;
  expect(mic.chunks).toHaveLength(0);
  expect(mic.getUserMedia).toHaveBeenCalledOnce();
});

it('prefers a pause and skips silence and a tail shorter than the native minimum', async () => {
  const mic = microphone();
  const finish = await mic.ready.promise;
  mic.feed(20, 0.1);
  mic.feed(0.2, 0);
  expect(mic.chunks[0]).toHaveLength(20.2 * 32000);
  mic.feed(20, 0);
  mic.feed(0.05, 0.5);
  finish();
  await mic.recording;
  expect(mic.chunks).toHaveLength(1);
});

it('discards the partial segment and releases the mic on abort', async () => {
  const mic = microphone();
  await mic.ready.promise;
  mic.feed(0.5, 0.2);
  mic.controller.abort();
  await expect(mic.recording).rejects.toMatchObject({ name: 'AbortError' });
  expect(mic.chunks).toEqual([]);
  expect(mic.track.stop).toHaveBeenCalledOnce();
  expect(mic.port.close).toHaveBeenCalledOnce();
  expect(mic.close).toHaveBeenCalledOnce();
});

it('delivers the tail but reports an interruption if the mic disconnects', async () => {
  const mic = microphone();
  await mic.ready.promise;
  mic.feed(1, 0.2);
  mic.track.onended();
  await expect(mic.recording).rejects.toThrow('interrupted');
  expect(mic.chunks[0]).toHaveLength(32000);
  expect(mic.close).toHaveBeenCalledOnce();
});

it('releases the microphone if the audio thread does not acknowledge Stop', async () => {
  vi.useFakeTimers();
  const mic = microphone();
  const finish = await mic.ready.promise;
  mic.port.postMessage.mockImplementation(() => {});
  finish();
  vi.advanceTimersByTime(2000);
  await expect(mic.recording).rejects.toThrow('interrupted');
  expect(mic.track.stop).toHaveBeenCalledOnce();
});
