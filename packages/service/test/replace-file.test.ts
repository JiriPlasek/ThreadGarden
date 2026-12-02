import { describe, expect, it } from 'vitest';
import { replaceFile, replaceFileSync, REPLACE_TRIES } from '../src/replace-file.js';

const busy = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

describe('replaceFile', () => {
  it('retries on Windows while another handle holds the target', async () => {
    const calls: string[] = [];
    let failures = 2;
    const rename = async (from: string, to: string): Promise<void> => {
      calls.push(`${from}->${to}`);
      if (failures-- > 0) throw busy('EPERM');
    };
    await replaceFile('a.tmp', 'a', { rename, platform: 'win32', pause: async () => {} });
    expect(calls).toEqual(['a.tmp->a', 'a.tmp->a', 'a.tmp->a']);
  });

  it('retries EACCES and EBUSY too, and gives up with the last error', async () => {
    let n = 0;
    const rename = async (): Promise<void> => {
      n++;
      throw busy(n % 2 ? 'EACCES' : 'EBUSY');
    };
    await expect(
      replaceFile('a.tmp', 'a', { rename, platform: 'win32', pause: async () => {} }),
    ).rejects.toMatchObject({ code: REPLACE_TRIES % 2 ? 'EACCES' : 'EBUSY' });
    expect(n).toBe(REPLACE_TRIES);
  });

  it('fails at once elsewhere, and on any other error', async () => {
    let n = 0;
    const rename = async (): Promise<void> => {
      n++;
      throw busy('EPERM');
    };
    await expect(
      replaceFile('a.tmp', 'a', { rename, platform: 'linux', pause: async () => {} }),
    ).rejects.toMatchObject({ code: 'EPERM' });
    expect(n).toBe(1);
    n = 0;
    const missing = async (): Promise<void> => {
      n++;
      throw busy('ENOENT');
    };
    await expect(
      replaceFile('a.tmp', 'a', { rename: missing, platform: 'win32', pause: async () => {} }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(n).toBe(1);
  });

  it('has a synchronous twin with the same rules', () => {
    let failures = 2;
    const waits: number[] = [];
    const renameSync = (): void => {
      if (failures-- > 0) throw busy('EBUSY');
    };
    replaceFileSync('a.tmp', 'a', {
      renameSync,
      platform: 'win32',
      pauseSync: (ms) => void waits.push(ms),
    });
    expect(waits).toEqual([10, 20]);
    let n = 0;
    const always = (): void => {
      n++;
      throw busy('EPERM');
    };
    expect(() =>
      replaceFileSync('a.tmp', 'a', { renameSync: always, platform: 'linux', pauseSync: () => {} }),
    ).toThrow('EPERM');
    expect(n).toBe(1);
  });
});
