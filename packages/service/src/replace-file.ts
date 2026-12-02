import { rename as fsRename } from 'node:fs/promises';

/** Attempts in all before a replacing rename gives up on Windows. */
export const REPLACE_TRIES = 10;
/** The first wait between attempts; it doubles, up to `MAX_PAUSE_MS` (about 1 s in all). */
const FIRST_PAUSE_MS = 10;
const MAX_PAUSE_MS = 200;
/** What Windows answers while another handle (a reader, an antivirus scan) holds the target. */
const BUSY: ReadonlySet<string | undefined> = new Set(['EPERM', 'EACCES', 'EBUSY']);

type Deps = {
  rename?: (from: string, to: string) => Promise<void>;
  platform?: NodeJS.Platform;
  pause?: (ms: number) => Promise<void>;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Renames `from` over `to`, the last step of an atomic write. On Windows the
 * rename fails while any other handle has `to` open (the desktop reading
 * `service.json`, an antivirus scan), so it is tried again for about a second,
 * as graceful-fs does. Elsewhere, and for any other error, it fails at once.
 */
export const replaceFile = async (from: string, to: string, deps: Deps = {}): Promise<void> => {
  const rename = deps.rename ?? fsRename;
  const retries = (deps.platform ?? process.platform) === 'win32';
  const pause = deps.pause ?? sleep;
  let wait = FIRST_PAUSE_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!retries || !BUSY.has(code) || attempt >= REPLACE_TRIES) throw err;
    }
    await pause(wait);
    wait = Math.min(wait * 2, MAX_PAUSE_MS);
  }
};
