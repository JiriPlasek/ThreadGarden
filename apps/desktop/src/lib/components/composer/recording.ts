export const SILENCE_MESSAGE =
  'The microphone picked up only silence. Check it in Settings → Voice.';

/**
 * The chosen microphone (null: the system default). One that is gone, unplugged
 * since it was chosen, gives way to the default rather than to an error.
 */
export const openMicrophone = async (deviceId: string | null): Promise<MediaStream> => {
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId } },
      });
    } catch (error) {
      // By name: some WebKit versions throw an OverconstrainedError that is no DOMException.
      const name = (error as { name?: unknown } | null)?.name;
      if (name !== 'OverconstrainedError' && name !== 'NotFoundError') throw error;
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio: true });
};

/**
 * The microphones the webview lists. Until it may use one, their names are
 * empty (and in WebKit their ids too, so none is listed): `locked` says so.
 */
export const listMicrophones = async (): Promise<{
  microphones: { id: string; label: string }[];
  locked: boolean;
}> => {
  if (!navigator.mediaDevices?.enumerateDevices) return { microphones: [], locked: false };
  const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === 'audioinput',
  );
  return {
    microphones: inputs
      .filter((d) => d.deviceId)
      // Chromium's own aliases for the default and communications devices: "System default" covers them.
      .filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications')
      .map((d) => ({ id: d.deviceId, label: d.label })),
    locked: inputs.some((d) => !d.deviceId || !d.label),
  };
};

/** Record in the webview's preferred format, then resample for whisper.cpp. */
export const record = async (
  signal: AbortSignal,
  ready: (finish: () => void) => void,
  deviceId: string | null = null,
) => {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined')
    throw new Error('Microphone recording is unavailable in this webview.');
  const stream = await openMicrophone(deviceId);
  const release = () => stream.getTracks().forEach((track) => track.stop());
  const chunks: Blob[] = [];
  try {
    signal.throwIfAborted();
    const recorder = new MediaRecorder(stream);
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        if (recorder.state === 'recording') recorder.stop();
      };
      signal.addEventListener('abort', finish, { once: true });
      recorder.ondataavailable = (event) => chunks.push(event.data);
      recorder.onerror = () => reject(new Error('Microphone recording failed.'));
      recorder.onstop = () => resolve();
      recorder.start();
      ready(finish);
    });
  } finally {
    release();
  }
  signal.throwIfAborted();
  const context = new OfflineAudioContext(1, 1, 16000);
  const buffer = await context.decodeAudioData(await new Blob(chunks).arrayBuffer());
  const samples = buffer.getChannelData(0);
  const pcm = new DataView(new ArrayBuffer(samples.length * 2));
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    peak = Math.max(peak, Math.abs(sample));
    pcm.setInt16(i * 2, Math.max(-32768, Math.min(32767, sample * 32768)), true);
  }
  if (samples.length < 1600) throw new Error('No speech detected. Try again.');
  if (peak < 0.001) throw new Error(SILENCE_MESSAGE);
  return new Uint8Array(pcm.buffer);
};
