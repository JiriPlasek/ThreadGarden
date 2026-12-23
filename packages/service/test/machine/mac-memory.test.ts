import * as os from 'node:os';
import { describe, expect, it } from 'vitest';
import { macFreemem, usedByVmStat } from '../../src/machine/mac-memory';

const GB = 1024 ** 3;
const PAGE = 16_384;
const pages = (gb: number): number => (gb * GB) / PAGE;

/** A 16 GB Mac: 0.25 GB hold nothing, 7 GB are files kept in memory, 8.5 GB are in use. */
const VM_STAT = `Mach Virtual Memory Statistics: (page size of ${PAGE} bytes)
Pages free:                               ${pages(0.25)}.
Pages active:                             ${pages(6)}.
Pages inactive:                           ${pages(5.5)}.
Pages speculative:                        ${pages(0.5)}.
Pages throttled:                                0.
Pages wired down:                         ${pages(2)}.
Pages purgeable:                          ${pages(0.5)}.
"Translation faults":                  1234567890.
Pages copy-on-write:                     12345678.
File-backed pages:                        ${pages(7)}.
Anonymous pages:                          ${pages(5)}.
Pages stored in compressor:               ${pages(6)}.
Pages occupied by compressor:             ${pages(2)}.
Swapins:                                        0.
`;

describe('a Mac’s memory', () => {
  it('counts apps, wired and compressed as used, not the files kept in memory', () => {
    expect(usedByVmStat(VM_STAT)).toBe(8.5 * GB);
  });

  it('is free where nothing is in use, though hardly a page is empty', async () => {
    const free = await macFreemem({
      run: async () => VM_STAT,
      totalmem: () => 16 * GB,
      freemem: () => 0.25 * GB,
    });
    expect(free).toBe(7.5 * GB);
  });

  it('falls back to Node’s figure when vm_stat fails or says something else', async () => {
    const o = { totalmem: () => 16 * GB, freemem: () => 3 * GB };
    expect(await macFreemem({ ...o, run: () => Promise.reject(new Error('gone')) })).toBe(3 * GB);
    expect(await macFreemem({ ...o, run: async () => 'Pages free: 12.' })).toBe(3 * GB);
  });

  it.runIf(process.platform === 'darwin')('reads this Mac', async () => {
    // No fallback: it must come from the real vm_stat.
    const free = await macFreemem({ freemem: () => -1 });
    expect(free).toBeGreaterThan(0);
    expect(free).toBeLessThan(os.totalmem());
  });
});
