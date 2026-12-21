import { dictation } from '#lib/native.js';
import { voice } from '#lib/voice.svelte.js';
import { recordYap } from './yap-recording';

/** Keep capturing during local inference. Only one Whisper request runs at a time. */
export const listen = async (
  signal: AbortSignal,
  ready: (stop: () => void) => void,
  draining: () => void,
  append: (text: string) => void,
  progress: (completed: number, total: number) => void,
) => {
  const { microphone, language } = voice;
  let tail = Promise.resolve();
  let total = 0;
  let completed = 0;
  let error: Error | undefined;
  let finish: (() => void) | undefined;
  const enqueue = (pcm: Uint8Array) => {
    progress(completed, ++total);
    tail = tail.then(async () => {
      if (signal.aborted) return;
      try {
        const text = (await dictation.transcribe(pcm, language)).trim();
        if (text && !signal.aborted) append(text);
      } catch {
        error = new Error(
          'Part of the recording could not be transcribed. Review the transcript before continuing.',
        );
        finish?.();
      } finally {
        if (!signal.aborted) progress(++completed, total);
      }
    });
    // Bound the queue on devices that cannot transcribe in real time.
    if (total - completed >= 12) {
      error = new Error('Recording stopped because transcription fell behind.');
      finish?.();
    }
  };
  try {
    await recordYap(
      signal,
      microphone,
      (stop) => {
        finish = stop;
        ready(stop);
      },
      enqueue,
    );
  } finally {
    finish = undefined;
    draining();
    await tail;
  }
  if (error) throw error;
};
