/**
 * `run`, once at a time: called while it runs, it runs once more after that
 * (every call meanwhile shares that one run), so checks never pile up and
 * the last one always starts after the latest call.
 */
export const coalesced = (run: () => Promise<void>): (() => Promise<void>) => {
  let running: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  const start = (): Promise<void> => {
    const p: Promise<void> = run().finally(() => {
      if (running === p) running = null;
    });
    running = p;
    return p;
  };
  return () => {
    if (!running) return start();
    const next = (): Promise<void> => {
      queued = null;
      return start();
    };
    return (queued ??= running.then(next, next));
  };
};
