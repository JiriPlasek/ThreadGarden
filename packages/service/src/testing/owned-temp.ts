/**
 * Temp folders that name the process they belong to, for the mock service and
 * the test runs. A process that is killed leaves its folder behind (Windows
 * ends every process that way); a later one sweeps it. Several runs share one
 * temp folder at the same time, so only the folder of a process known to have
 * ended goes: never by age, and never one that names no owner.
 *
 * Imports only Node: Playwright loads it too (`apps/desktop/e2e`).
 */
import { mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

/** The mock service's folders. */
export const MOCK_DIR_PREFIX = 'threadgarden-mock-';

/** In each folder: `{ pid, where }` of the process it belongs to. */
export const OWNER_FILE = 'owner.json';

/**
 * Where a process id means something: this machine and, on Linux, this pid
 * namespace (a container or a sandbox can share the temp folder and still
 * count its processes by itself).
 */
const here = (): string => {
  let namespace = '';
  try {
    namespace = readlinkSync('/proc/self/ns/pid');
  } catch {
    // Not Linux.
  }
  return `${hostname()} ${namespace}`;
};

/** Folders this process made and has not removed yet. */
const mine = new Set<string>();

/** The last chance, for an ending nothing awaits (`process.exit`, a crash). */
const removeAtExit = (): void => {
  for (const dir of mine) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      // Still busy: the next sweep takes it.
    }
  }
};

/** A new folder of this process; gone when the process exits, unless it is killed. */
export const makeOwnedDir = (prefix: string, base = tmpdir()): string => {
  if (!process.listeners('exit').includes(removeAtExit)) process.on('exit', removeAtExit);
  const dir = mkdtempSync(join(base, prefix));
  mine.add(dir);
  writeFileSync(join(dir, OWNER_FILE), JSON.stringify({ pid: process.pid, where: here() }));
  return dir;
};

/** Removes a folder, with a few tries while Windows keeps it busy. Never throws. */
const remove = async (dir: string): Promise<boolean> =>
  rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).then(
    () => true,
    () => false,
  );

/** Removes a folder of this process. Never throws: one still busy is tried again at exit. */
export const removeOwnedDir = async (dir: string): Promise<void> => {
  if (await remove(dir)) mine.delete(dir);
};

/** Whether the owner a folder names has ended; false whenever that isn't certain. */
const ownerEnded = async (dir: string): Promise<boolean> => {
  try {
    const owner = JSON.parse(await readFile(join(dir, OWNER_FILE), 'utf8')) as {
      pid?: unknown;
      where?: unknown;
    };
    if (owner.where !== here()) return false;
    if (typeof owner.pid !== 'number' || !Number.isInteger(owner.pid) || owner.pid <= 0) {
      return false;
    }
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (err) {
      // EPERM: it runs, as another user.
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  } catch {
    return false;
  }
};

/** Removes the folders with `prefix` whose process has ended. Never throws. */
export const sweepOwnedDirs = async (prefix: string, base = tmpdir()): Promise<void> => {
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  await Promise.all(
    entries
      .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
      .map(async (e) => {
        const dir = join(base, e.name);
        if (await ownerEnded(dir)) await remove(dir);
      }),
  );
};
