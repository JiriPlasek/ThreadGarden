import { dictation } from '#lib/native.js';

/** The speech-model download, shared so every Dictation pane shows one progress. */
export const modelDownload = $state({
  state: 'idle' as 'idle' | 'running' | 'ready',
  received: 0,
  total: 0,
});

let running: Promise<void> | undefined;
// A cancel that lands after the last native check still resolves the download.
let cancelRequested = false;

export const downloadCancelled = (): boolean => cancelRequested;

export function startModelDownload(): Promise<void> {
  if (running) return running;
  cancelRequested = false;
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
  cancelRequested = true;
  dictation.cancelModelDownload().catch(() => {});
}

export function acknowledgeModelReady(): void {
  modelDownload.state = 'idle';
}
