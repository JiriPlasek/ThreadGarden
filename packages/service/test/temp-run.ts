/**
 * Vitest's global setup: the run gets a temp folder of its own, which every
 * test file's `tmpdir()` (and every process a test starts) then uses. So what
 * this run left behind is known for sure, whatever else runs on the machine:
 * the run fails when a test file left a folder, and the whole folder goes at
 * the end. A run that was killed leaves its folder to the next one's sweep.
 */
import { readdirSync } from 'node:fs';
import { makeOwnedDir, removeOwnedDir, sweepOwnedDirs } from '../src/testing/owned-temp.js';

/** Short: macOS's temp folder is long already, and Windows limits whole paths. */
const RUN_PREFIX = 'tg-run-';
/** `tmpdir()` reads the first on Linux and macOS, the others on Windows. */
const VARS = ['TMPDIR', 'TMP', 'TEMP'] as const;
/** The names our tests give their folders; other programs leave things of their own (caches). */
const OURS = /^(tg|threadgarden)\b/;
/** How long a removal nobody waited for may still take. */
const SETTLE_MS = 5_000;

const setup = async (): Promise<(() => Promise<void>) | undefined> => {
  // On macOS the config has several projects, each with this setup: the first one's folder is for all.
  if (process.env.THREADGARDEN_TEST_RUN === String(process.pid)) return undefined;
  await sweepOwnedDirs(RUN_PREFIX);
  const dir = makeOwnedDir(RUN_PREFIX);
  const before = VARS.map((name) => [name, process.env[name]] as const);
  for (const name of VARS) process.env[name] = dir;
  process.env.THREADGARDEN_TEST_RUN = String(process.pid);

  return async () => {
    const left = () => readdirSync(dir).filter((name) => OURS.test(name));
    const end = Date.now() + SETTLE_MS;
    while (left().length > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    const names = left();
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    delete process.env.THREADGARDEN_TEST_RUN;
    await removeOwnedDir(dir);
    if (names.length === 0) return;
    const message = `Temp folders the tests left behind (make them with tempDir or tempDb of test/temp.ts): ${names.join(', ')}`;
    // Windows keeps a busy folder, and a cleanup there may give up on it: no reason to fail.
    if (process.platform === 'win32') console.warn(message);
    else throw new Error(message);
  };
};

export default setup;
