/**
 * Names Windows doesn't keep as typed. Node reaches files through `\\?\`
 * paths and makes `...`, `foo.` or `a ` literally, but the shell and .NET
 * drop a trailing dot or space (`...` becomes its folder), read a colon as a
 * stream and a device name (`CON`, `nul.txt`) as the device. Such a name is
 * refused on a Windows disk: on Windows, and on a WSL machine for a folder
 * on a Windows drive (`/mnt/<letter>/…`).
 */
import { FILES_ERRORS } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';

const DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\s*(\..*)?$/i;

/** Why Windows wouldn't keep `name` as it is, or null. */
export const windowsNameProblem = (name: string): string | null => {
  if (/[. ]$/.test(name)) return `${name} can't end in a dot or a space on Windows.`;
  if (name.includes(':')) return `${name} can't have a colon on Windows.`;
  if (DEVICE.test(name)) return `${name} is a reserved name on Windows.`;
  return null;
};

/** Whether `abs` (a path on the chat's machine) is on a Windows disk. */
export const onWindowsDisk = (
  abs: string,
  o: { platform?: NodeJS.Platform; host?: 'wsl' } = {},
): boolean =>
  (o.platform ?? process.platform) === 'win32' ||
  (o.host === 'wsl' && /^\/mnt\/[A-Za-z](\/|$)/.test(abs));

/**
 * `INVALID_NAME` for the first of `segments` Windows wouldn't keep, when the
 * chat's folder `cwd` is on a Windows disk. `then`: what to do about it.
 */
export const checkWindowsNames = (
  segments: readonly string[],
  cwd: string,
  o: { platform?: NodeJS.Platform; host?: 'wsl'; then?: string } = {},
): void => {
  if (!onWindowsDisk(cwd, o)) return;
  for (const s of segments) {
    const problem = windowsNameProblem(s);
    if (problem) {
      throw new ServiceError(FILES_ERRORS.invalidName, o.then ? `${problem} ${o.then}` : problem);
    }
  }
};
