import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MOCK_DIR_PREFIX,
  OWNER_FILE,
  makeOwnedDir,
  removeOwnedDir,
  sweepOwnedDirs,
} from '../../src/testing/owned-temp.js';
import { tempDir } from '../temp.js';

const PREFIX = 'owned-';

/** The id of a process that has run and ended. */
const endedPid = (): number => spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;

/** A folder in `base` as another process would have left it: its owner with `change`. */
const leftBy = (base: string, change: Record<string, unknown>): string => {
  const dir = makeOwnedDir(PREFIX, base);
  const file = join(dir, OWNER_FILE);
  const owner = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...owner, ...change }));
  mkdirSync(join(dir, 'data'));
  writeFileSync(join(dir, 'data', 'db'), 'x');
  return dir;
};

describe('temp folders with an owner', () => {
  it('removes the folder of a process that has ended', async () => {
    const base = tempDir('tg-owned-');
    leftBy(base, { pid: endedPid() });
    await sweepOwnedDirs(PREFIX, base);
    expect(readdirSync(base)).toEqual([]);
  });

  it('keeps every folder it cannot be sure about', async () => {
    const base = tempDir('tg-owned-');
    const pid = endedPid();
    // Its process runs.
    const running = makeOwnedDir(PREFIX, base);
    // Another machine or container: its process ids mean nothing here.
    const elsewhere = leftBy(base, { pid, where: 'wobble pid:[1]' });
    // No usable process id (0 and below would ask about a group).
    const zero = leftBy(base, { pid: 0 });
    const text = leftBy(base, { pid: 'x' });
    // An owner half written, and a folder that names none (an older version's).
    const half = leftBy(base, { pid });
    writeFileSync(join(half, OWNER_FILE), '{"pid":');
    const unnamed = join(base, `${PREFIX}unnamed`);
    mkdirSync(unnamed);
    await sweepOwnedDirs(PREFIX, base);
    for (const dir of [running, elsewhere, zero, text, half, unnamed]) {
      expect(existsSync(dir), dir).toBe(true);
    }
  });

  it('looks only at its own prefix', async () => {
    const base = tempDir('tg-owned-');
    const dir = leftBy(base, { pid: endedPid() });
    await sweepOwnedDirs('other-', base);
    expect(existsSync(dir)).toBe(true);
  });

  it('never throws: a base that is gone, a folder removed twice', async () => {
    const base = tempDir('tg-owned-');
    await sweepOwnedDirs(PREFIX, join(base, 'none'));
    const dir = makeOwnedDir(PREFIX, base);
    await removeOwnedDir(dir);
    await removeOwnedDir(dir);
    expect(readdirSync(base)).toEqual([]);
  });
});

describe('the mock as a process', () => {
  const MOCK = fileURLToPath(new URL('../../src/testing/mock-main.ts', import.meta.url));
  const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const running = new Map<ChildProcess, Promise<void>>();
  afterEach(async () => {
    const all = [...running];
    for (const [child] of all) child.kill('SIGKILL');
    await Promise.all(all.map(([, ended]) => ended));
  });

  const start = (temp: string) => {
    // The phone's mock: the quickest to start (no chats).
    const child = spawn(process.execPath, ['--import', TSX, MOCK, '--phone'], {
      env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, THREADGARDEN_MOCK_PORT: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    });
    const ended = new Promise<void>((resolve) =>
      child.once('exit', () => {
        running.delete(child);
        resolve();
      }),
    );
    running.set(child, ended);
    const started = new Promise<void>((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      void ended.then(() => reject(new Error('the mock ended before it started')));
    });
    started.catch(() => {});
    return { child, started, ended };
  };
  const folders = (temp: string) =>
    readdirSync(temp).filter((name) => name.startsWith(MOCK_DIR_PREFIX));

  // Windows has no signals: a kill there is the next test's.
  it.skipIf(process.platform === 'win32').each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)(
    'removes its folder on %s, also when it comes twice',
    async (signal) => {
      const temp = tempDir('tg-mock-end-');
      const mock = start(temp);
      await mock.started;
      expect(folders(temp)).toHaveLength(1);
      // As Playwright ends it: the whole group gets the signal, and tsx passes it on too.
      mock.child.kill(signal);
      await new Promise((r) => setTimeout(r, 10));
      mock.child.kill(signal);
      await mock.ended;
      expect(folders(temp)).toEqual([]);
    },
    60_000,
  );

  it('killed outright, its folder goes when the next mock starts; a running one keeps its own', async () => {
    const temp = tempDir('tg-mock-end-');
    const killed = start(temp);
    const other = start(temp);
    await Promise.all([killed.started, other.started]);
    expect(folders(temp)).toHaveLength(2);
    killed.child.kill('SIGKILL');
    await killed.ended;
    expect(folders(temp)).toHaveLength(2);

    const next = start(temp);
    await next.started;
    const owners = folders(temp).map(
      (name) =>
        (JSON.parse(readFileSync(join(temp, name, OWNER_FILE), 'utf8')) as { pid: number }).pid,
    );
    expect(new Set(owners)).toEqual(new Set([other.child.pid, next.child.pid]));
  }, 60_000);
});
