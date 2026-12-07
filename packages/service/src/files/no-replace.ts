/**
 * Moving a file without ever replacing one: a hard link at the new name
 * (which fails when the name is taken, with no gap between a check and the
 * move), then the old name goes. Where links aren't made (another drive, FAT,
 * some shares, a protected link), the caller checks and renames instead.
 */
import { link, unlink } from 'node:fs/promises';

const UNSUPPORTED = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK']);

/**
 * Moves the file `src` to `dest`: `moved`, `exists` (something is at `dest`,
 * nothing changed) or `unsupported` (no links here, nothing changed). When
 * the old name can't go, the new one is removed again and the error thrown.
 */
export const linkMove = async (
  src: string,
  dest: string,
): Promise<'moved' | 'exists' | 'unsupported'> => {
  try {
    await link(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return 'exists';
    if (UNSUPPORTED.has(code)) return 'unsupported';
    throw err;
  }
  try {
    await unlink(src);
  } catch (err) {
    await unlink(dest).catch(() => {});
    throw err;
  }
  return 'moved';
};
