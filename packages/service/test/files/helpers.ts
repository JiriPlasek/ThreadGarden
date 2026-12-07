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
afterEach(() => {
  // Windows keeps a folder busy while a process just stopped still has it open.
  for (const d of made.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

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
