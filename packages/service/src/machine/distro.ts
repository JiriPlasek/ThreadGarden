import { readFile } from 'node:fs/promises';

const OS_RELEASE = '/etc/os-release';

/** The Linux distribution's name (`NAME` in `/etc/os-release`), or nothing if it can't be read. */
export async function readDistro(
  read: (path: string) => Promise<string> = (p) => readFile(p, 'utf8'),
): Promise<string | undefined> {
  try {
    const match = /^NAME=(.*)$/m.exec(await read(OS_RELEASE));
    const name = match?.[1]
      ?.trim()
      .replace(/^(["'])(.*)\1$/, '$2')
      .trim();
    return name || undefined;
  } catch {
    return undefined;
  }
}
