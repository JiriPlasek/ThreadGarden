/**
 * "The watch is live": for tests of real file events (`fs.watch`).
 *
 * On macOS a folder's `fs.watch` is FSEvents, which libuv starts on its own
 * thread a moment after `fs.watch` returns, reporting only changes made after
 * that ("since now"). A change made in between is lost, not late: waiting
 * longer for it never helps. On a busy runner that moment can be long. libuv
 * also has one FSEvents stream per process, made again for every folder
 * watched or let go of, so a change made while it is made again is lost too.
 *
 * So a test first pokes the watch (a change it reports) until it hears of it,
 * then makes its real change. Poke the folder that was watched last: only a
 * stream made after that reports it. The test must not count the poke's own
 * events: filter them out, or wait a moment and clear what it heard.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';

/** The probe's file name: one the tests' own files never use. */
export const PROBE = 'tg-watch-probe.txt';

/** The probe's path in the folder of `rel` (a `/`-separated path below a chat folder). */
export const probeBeside = (rel: string): string => path.posix.join(path.posix.dirname(rel), PROBE);

/** A poke that writes the file at `abs` with a new size each time, so each is a change. */
export const writer = (abs: string): (() => void) => {
  let n = 0;
  return () => writeFileSync(abs, 'x'.repeat(++n));
};

/**
 * Pokes the watch every 250 ms until `heard()` holds; throws after `ms`.
 */
export const untilWatchLive = async (
  poke: () => void,
  heard: () => boolean,
  ms = 10_000,
): Promise<void> => {
  const end = Date.now() + ms;
  for (;;) {
    poke();
    const next = Date.now() + 250;
    while (Date.now() < next) {
      if (heard()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    if (Date.now() > end) throw new Error('the watch never became live');
  }
};
