/** Record in the webview's preferred format, then resample for whisper.cpp. */
export const record = async (signal: AbortSignal, ready: (finish: () => void) => void) => {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined')
    throw new Error('Microphone recording is unavailable in this webview.');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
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
  if (peak < 0.001 || samples.length < 1600) throw new Error('No speech detected. Try again.');
  return new Uint8Array(pcm.buffer);
};
