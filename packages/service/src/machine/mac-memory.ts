import { execFile } from 'node:child_process';
import * as os from 'node:os';

/** Long enough for a loaded Mac; a reading must not hang on it. */
const TIMEOUT_MS = 2_000;

/**
 * The bytes in use by `vm_stat`'s answer, counted as Activity Monitor counts
 * "Memory Used": the apps' own memory (without what they let go of), wired and
 * compressed. Files kept in memory are not in it, as macOS gives those up when
 * something needs the room. Null when a figure is missing.
 */
export const usedByVmStat = (text: string): number | null => {
  const number = (re: RegExp): number | null => {
    const found = re.exec(text)?.[1];
    return found === undefined ? null : Number(found);
  };
  const pageSize = number(/page size of (\d+) bytes/);
  const apps = number(/^Anonymous pages:\s+(\d+)/m);
  const purgeable = number(/^Pages purgeable:\s+(\d+)/m);
  const wired = number(/^Pages wired down:\s+(\d+)/m);
  const compressed = number(/^Pages occupied by compressor:\s+(\d+)/m);
  if (
    pageSize === null ||
    apps === null ||
    purgeable === null ||
    wired === null ||
    compressed === null
  )
    return null;
  return (Math.max(0, apps - purgeable) + wired + compressed) * pageSize;
};

const vmStat = (): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile('/usr/bin/vm_stat', { timeout: TIMEOUT_MS }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });

/**
 * A Mac's free memory. Node's own figure there counts only pages that hold
 * nothing at all, and macOS fills those with files: a healthy Mac would read as
 * nearly full. That figure is the fallback when `vm_stat` can't be read.
 */
export const macFreemem = async (
  o: { run?: () => Promise<string>; totalmem?: () => number; freemem?: () => number } = {},
): Promise<number> => {
  const { run = vmStat, totalmem = os.totalmem, freemem = os.freemem } = o;
  const used = await run().then(usedByVmStat, () => null);
  return used === null ? freemem() : Math.max(0, totalmem() - used);
};
