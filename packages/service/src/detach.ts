import { execFile, spawn, type ExecFileException } from 'node:child_process';
import path from 'node:path';

/**
 * A literal in PowerShell source, distinct from Windows command-line quoting.
 * PowerShell also ends a single-quoted string at the typographic quotes ‘ ’ ‚ ‛,
 * so a user folder like `O’Brien` must have those doubled too.
 */
const psLiteral = (value: string): string =>
  `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;

/** Start-Process joins ArgumentList; quote each argument for the target's argv parser. */
const windowsArgument = (value: string): string =>
  `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * The readable part of the launcher's stderr. Errors PowerShell raises itself
 * (a parse error, say) arrive as CLIXML; the script's own catch writes plain text.
 */
export const launcherError = (stderr: string): string => {
  const fromClixml = [...stderr.matchAll(/<S S="Error">(.*?)<\/S>/gs)].map((m) => m[1]!);
  const plain = stderr
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('#< CLIXML') && !line.startsWith('<Objs'));
  return [...plain, ...fromClixml]
    .join(' ')
    .replace(/_x000D_|_x000A_/g, ' ')
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name]!)
    .replace(/\s+/g, ' ')
    .trim();
};

/**
 * Starts a command independently and answers its pid. On Windows, Node's
 * DETACHED_PROCESS can make console programs exit before running any code.
 * A normal PowerShell child delegates to Start-Process instead, so the target
 * survives the worker stopping itself during an update.
 */
export const startDetached = (
  cmd: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): Promise<number> => {
  if (platform === 'win32') {
    const argumentsText = args.length
      ? ` -ArgumentList ${psLiteral(args.map(windowsArgument).join(' '))}`
      : '';
    // The catch keeps the failure to one plain line: an uncaught error would come
    // back as CLIXML, and the updater shows only the start of the message.
    const script = `$ErrorActionPreference = 'Stop'; try { $p = Start-Process -FilePath ${psLiteral(cmd)}${argumentsText} -WindowStyle Hidden -PassThru; $p.Id } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
    return new Promise((resolve, reject) => {
      execFile(
        path.join(
          process.env.SystemRoot ?? 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe',
        ),
        [
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ],
        { windowsHide: true, timeout: 30_000 },
        (err: ExecFileException | null, stdout: string, stderr: string) => {
          if (err) {
            // err.message starts with the whole command line, base64 included: useless to a reader.
            const why =
              launcherError(stderr) ||
              (err.killed ? 'the launcher timed out' : `the launcher exited with ${err.code}`);
            return reject(new Error(`Could not start ${path.win32.basename(cmd)}: ${why}`));
          }
          const pid = Number(stdout.trim());
          if (!Number.isSafeInteger(pid) || pid <= 0) {
            return reject(new Error('The Windows launcher did not return a valid process id'));
          }
          resolve(pid);
        },
      );
    });
  }
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve(child.pid ?? 0);
    });
  });
};
