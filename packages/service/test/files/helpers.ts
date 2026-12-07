/** Temp projects for the `files.*` tests: made per test, removed in `afterEach`. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';

export const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

/** Temp folders made by `tmpProject`, removed after each test of the file that imports this. */
const made: string[] = [];
afterEach(async () => {
  for (const d of made.splice(0)) await removeSoon(d);
});

/**
 * Removes `dir`, waiting (5 s at most) while Windows keeps it busy: a git
 * stopped at its limit lets go of it only once the event loop turns, so the
 * waits must not block it (as `rmSync`'s own retries do).
 */
export const removeSoon = async (dir: string, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (Date.now() > end) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
};

/** A new empty folder (its real path: macOS's /var is /private/var). */
export const tmpProject = (prefix = 'tg-files-'): string => {
  const d = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  made.push(d);
  return d;
};

/** Writes `rel` (with `/`) under `root`, making its folders. */
export const put = (root: string, rel: string, body: string | Buffer = ''): string => {
  const p = path.join(root, ...rel.split('/'));
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, body);
  return p;
};

/** git in `cwd`, with a fixed identity and no line-ending conversion. */
export const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@example.com',
      '-c',
      'core.autocrlf=false',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );

/** A repo in `root` with everything in it committed; returns the commit. */
export const commitAll = (root: string, message = 'init'): string => {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD').trim();
};

export const initRepo = (root: string): void => {
  git(root, 'init', '-q', '--initial-branch=main');
  // The repo's own: a runner with autocrlf on (Windows) checks files out with CRLF otherwise.
  git(root, 'config', 'core.autocrlf', 'false');
};
