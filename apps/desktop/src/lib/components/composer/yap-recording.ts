import { openMicrophone } from './recording';

const interrupted = () => new Error('Yap recording was interrupted. Check your microphone.');

/**
 * One continuous microphone stream. The worklet cuts independent PCM segments
 * for the existing local transcriber without restarting the microphone or
 * retaining an hour of audio. Stop drains the last segment, Abort discards it.
 */
export const recordYap = async (
  signal: AbortSignal,
  deviceId: string | null,
  ready: (finish: () => void) => void,
  onChunk: (pcm: Uint8Array) => void,
): Promise<void> => {
  signal.throwIfAborted();
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === 'undefined')
    throw new Error('Long recordings are unavailable in this webview.');
  const stream = await openMicrophone(deviceId);
  let context: AudioContext | undefined;
  let recorder: AudioWorkletNode | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    signal.throwIfAborted();
    const track = stream.getAudioTracks()[0];
    if (!track) throw interrupted();
    const audio = new AudioContext({ sampleRate: 16_000 });
    context = audio;
    if (audio.sampleRate !== 16_000)
      throw new Error('This device cannot record at the sample rate needed for Yap mode.');
    await Promise.race([
      Promise.all([audio.resume(), audio.audioWorklet.addModule('/yap-processor.js')]),
      cancelled,
    ]);
    signal.throwIfAborted();
    if (track.readyState === 'ended' || audio.state !== 'running') throw interrupted();
    const node = new AudioWorkletNode(audio, 'yap-recorder', {
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    recorder = node;
    const stopped = new Promise<void>((resolve, reject) => {
      let interruption: Error | undefined;
      const finish = () => {
        if (timeout !== undefined) return;
        // A suspended or failed audio thread may never acknowledge Stop.
        timeout = setTimeout(() => reject(interrupted()), 2000);
        node.port.postMessage('stop');
      };
      track.onended = () => {
        interruption = interrupted();
        finish();
      };
      audio.onstatechange = () => {
        if (audio.state !== 'running') reject(interrupted());
      };
      node.onprocessorerror = () => reject(interrupted());
      node.port.onmessage = ({ data }: MessageEvent<Uint8Array | null>) => {
        if (signal.aborted) return;
        if (data === null) {
          if (interruption) reject(interruption);
          else resolve();
          return;
        }
        try {
          onChunk(data);
        } catch (error) {
          reject(error);
        }
      };
      audio.createMediaStreamSource(stream).connect(node);
      node.connect(audio.destination);
      ready(finish);
    });
    await Promise.race([stopped, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort!);
    clearTimeout(timeout);
    recorder?.port.close();
    stream.getTracks().forEach((track) => track.stop());
    if (context) {
      context.onstatechange = null;
      await context.close();
    }
  }
};
