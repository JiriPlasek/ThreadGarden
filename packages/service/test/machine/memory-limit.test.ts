import { describe, expect, it } from 'vitest';
import { findMemoryLimiter } from '../../src/machine/memory-limit.js';

const GB = 1024 ** 3;
const UNIT = '/user.slice/user-1000.slice/user@1000.service/app.slice/threadgarden.service';

/** A machine with 16 GB whose systemd obeys, unless `fails`. */
const machine = (o: { cgroup?: string; max?: string; anon?: number; fails?: string } = {}) => {
  const dir = `/sys/fs/cgroup${o.cgroup ?? UNIT}`;
  const files: Record<string, string> = {
    '/proc/self/cgroup': `0::${o.cgroup ?? UNIT}\n`,
    [`${dir}/memory.max`]: `${o.max ?? 12 * GB}\n`,
    [`${dir}/memory.stat`]: `anon ${Math.round(o.anon ?? 2 * GB)}\nfile ${9 * GB}\n`,
  };
  const ran: string[] = [];
  return {
    ran,
    files,
    limiter: () =>
      findMemoryLimiter({
        totalBytes: 16 * GB,
        readFile: async (p) => {
          const text = files[p];
          if (text === undefined) throw new Error(`ENOENT ${p}`);
          return text;
        },
        run: async (cmd, args) => {
          ran.push([cmd, ...args].join(' '));
          if (o.fails) return { code: 1, stdout: '', stderr: o.fails };
          const value = args.at(-1)!.split('=')[1]!;
          files[`${dir}/memory.max`] =
            value === 'infinity' ? 'max\n' : `${(16 * GB * parseInt(value, 10)) / 100}\n`;
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
  };
};

describe('the memory limit', () => {
  it('reads the limit and what programs use, without cached files', async () => {
    const l = (await machine().limiter())!;
    expect(await l.read()).toEqual({ percent: 75, totalBytes: 16 * GB, usedBytes: 2 * GB });
  });

  it('sets a share, or no limit, through systemd and answers what holds now', async () => {
    const m = machine();
    const l = (await m.limiter())!;
    expect(await l.set(50)).toMatchObject({ percent: 50 });
    expect(await l.set(null)).toMatchObject({ percent: null });
    expect(m.ran).toEqual([
      'systemctl --user set-property threadgarden.service MemoryMax=50%',
      'systemctl --user set-property threadgarden.service MemoryMax=infinity',
    ]);
  });

  it('refuses a limit below what runs now, which would end agents at once', async () => {
    const m = machine({ anon: 7.9 * GB });
    const l = (await m.limiter())!;
    await expect(l.set(50)).rejects.toMatchObject({
      code: 'MEMORY_LIMIT_TOO_LOW',
      message: expect.stringContaining('use 7.9 GB right now') as string,
    });
    expect(m.ran).toEqual([]);
  });

  it('refuses a limit the service could not work in', async () => {
    const l = (await machine({ anon: 0 }).limiter())!;
    await expect(l.set(10)).rejects.toMatchObject({ code: 'MEMORY_LIMIT_TOO_LOW' });
  });

  it('says why systemd did not take it', async () => {
    const l = (await machine({ fails: 'Failed to connect to bus' }).limiter())!;
    await expect(l.set(80)).rejects.toMatchObject({
      code: 'MEMORY_LIMIT_FAILED',
      message: expect.stringContaining('Failed to connect to bus') as string,
    });
  });

  it('is not there for a service started by hand, or without the memory controller', async () => {
    const shell = '/user.slice/user-1000.slice/user@1000.service/app.slice/vte-spawn.scope';
    expect(await machine({ cgroup: shell }).limiter()).toBeUndefined();
    const m = machine();
    delete m.files[`/sys/fs/cgroup${UNIT}/memory.max`];
    expect(await m.limiter()).toBeUndefined();
  });
});
