/**
 * The memory limit against a real systemd: the limiter runs in a throwaway user
 * unit, as the headless service does in its own. Only where a user unit has a
 * memory limit at all (cgroup v2, which a WSL with the old layout lacks); CI's
 * Linux must be such a place, so there it never goes missing unnoticed.
 */
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { protocolAlias } from '../../protocol-alias.mjs';
import { tempDir } from '../temp.js';

const env = {
  ...process.env,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`,
};
const inUnit = (unit: string, ...command: string[]): string =>
  execFileSync(
    'systemd-run',
    ['--user', '--quiet', '--wait', '--pipe', '--collect', `--unit=${unit}`, ...command],
    { env, encoding: 'utf8', timeout: 30_000 },
  );

const usable = ((): boolean => {
  if (process.platform !== 'linux') return false;
  if (process.env.CI) return true;
  try {
    const probe = 'test -f "/sys/fs/cgroup$(sed -n s/^0:://p /proc/self/cgroup)/memory.max"';
    inUnit(`tg-probe-${process.pid}`, '-p', 'MemoryMax=75%', 'sh', '-c', probe);
    return true;
  } catch {
    return false;
  }
})();

it.runIf(usable)(
  'reads and changes the limit of the systemd unit it runs in',
  async () => {
    const dir = tempDir('tg-memory-limit-');
    const unit = `tg-memory-limit-${process.pid}`;
    const entry = join(dir, 'entry.ts');
    const script = join(dir, 'entry.mjs');
    const module = resolve(import.meta.dirname, '../../src/machine/memory-limit.ts');
    await writeFile(
      entry,
      `import { findMemoryLimiter } from ${JSON.stringify(module)};
       const l = await findMemoryLimiter({ unit: ${JSON.stringify(`${unit}.service`)} });
       if (!l) throw new Error('no limiter');
       const code = (e) => e.code;
       const out = [await l.read(), await l.set(60), await l.set(null), await l.set(80)];
       const small = await l.set(1).catch(code);
       console.log(JSON.stringify({ percents: out.map((o) => o.percent), used: out[0].usedBytes, total: out[0].totalBytes, small }));`,
    );
    await build({
      entryPoints: [entry],
      outfile: script,
      bundle: true,
      platform: 'node',
      format: 'esm',
      alias: protocolAlias,
      logLevel: 'error',
    });
    const answer = JSON.parse(
      inUnit(unit, '-p', 'MemoryMax=75%', process.execPath, script),
    ) as Record<string, unknown>;
    expect(answer).toMatchObject({
      percents: [75, 60, null, 80],
      total: os.totalmem(),
      small: 'MEMORY_LIMIT_TOO_LOW',
    });
    expect(answer.used).toBeGreaterThan(5_000_000);
  },
  60_000,
);
