/**
 * Finding a program on PATH, never in the current folder: Windows runs a
 * `git.exe` from the working folder before PATH's when a bare name is
 * spawned, and a chat's project is a folder the agent writes.
 */
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

/** An absolute folder for `platform` (Windows: a drive or a share, never `\x` or `C:x`). */
const absoluteDir = (dir: string, platform: NodeJS.Platform): boolean =>
  platform === 'win32' ? /^([A-Za-z]:[\\/]|\\\\)/.test(dir) : path.posix.isAbsolute(dir);

const runnable = (file: string, platform: NodeJS.Platform): boolean => {
  const s = statSync(file, { throwIfNoEntry: false });
  if (!s?.isFile()) return false;
  if (platform === 'win32') return true;
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The first `name` in PATH's absolute folders (relative entries, `.`
 * included, are skipped). On Windows with each of `exts` (default: `''`,
 * then PATHEXT's).
 */
export const findOnPath = (
  name: string,
  o: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; exts?: readonly string[] } = {},
): string | undefined => {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const win = platform === 'win32';
  const api = win ? path.win32 : path.posix;
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(win ? ';' : ':')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d && absoluteDir(d, platform));
  const exts = win
    ? (o.exts ?? ['', ...(env.PATHEXT ?? '.EXE;.CMD').split(';').filter((e) => e)])
    : [''];
  for (const d of dirs) {
    for (const e of exts) {
      const candidate = api.join(d, name + e);
      if (runnable(candidate, platform)) return candidate;
    }
  }
  return undefined;
};
