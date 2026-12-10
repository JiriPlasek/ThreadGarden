/**
 * Temp folders and databases for tests, removed at the end of the file that
 * made them, whether its tests passed or not. A cleanup never fails a test: a
 * folder still busy (Windows) is left, and goes with the run's own temp folder
 * (`temp-run.ts`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { openDb, type Db } from '../src/history/db.js';

const dirs: string[] = [];
const dbs: Db[] = [];
afterAll(async () => {
  // First: Windows keeps the folder of an open database.
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // The test closed it.
    }
  }
  await removeAll(dirs.splice(0));
});

/**
 * Removes `dir`, waiting (5 s at most) while Windows keeps it busy: a git
 * stopped at its limit lets go of it only once the event loop turns, so the
 * waits must not block it (as `rmSync`'s own retries do).
 */
export const removeSoon = async (dir: string, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (Date.now() > end) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
};

/** Removes all of `paths`, within the same 5 s; one that stays busy is left. */
export const removeAll = async (paths: readonly string[]): Promise<void> => {
  await Promise.all(paths.map((p) => removeSoon(p).catch(() => undefined)));
};

/** A new empty folder, until the end of the test file. */
export const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

/** A new database in a folder of its own, until the end of the test file. */
export const tempDb = (prefix: string): Db => {
  const db = openDb(join(tempDir(prefix), 'db'));
  dbs.push(db);
  return db;
};
