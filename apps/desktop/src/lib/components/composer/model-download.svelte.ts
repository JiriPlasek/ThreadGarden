import { dictation } from '#lib/native.js';

/** The speech-model download, shared so every Dictation pane shows one progress. */
export const modelDownload = $state({
  state: 'idle' as 'idle' | 'running' | 'ready',
  received: 0,
  total: 0,
});

let running: Promise<void> | undefined;

export function startModelDownload(): Promise<void> {
  if (running) return running;
  modelDownload.state = 'running';
  modelDownload.received = 0;
  modelDownload.total = 0;
  const attempt = dictation
    .downloadModel((p) => {
      modelDownload.received = p.received;
      modelDownload.total = p.total;
    })
    .then(
      () => {
        modelDownload.state = 'ready';
      },
      (error: unknown) => {
        modelDownload.state = 'idle';
        throw error;
      },
    )
    .finally(() => {
      if (running === attempt) running = undefined;
    });
  running = attempt;
  return attempt;
}

export function cancelModelDownload(): void {
  void dictation.cancelModelDownload();
}

export function acknowledgeModelReady(): void {
  modelDownload.state = 'idle';
}
