import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGitRunner, GitError } from '../../src/files/git.js';
import { gitIgnored } from '../../src/files/listing.js';
import { findOnPath } from '../../src/which.js';
import { tmpProject } from './helpers.js';

/** A runner whose "git" is node running `-e <script>`: a process that takes as long as asked. */
const nodeRunner = (atOnce: number, maxWaiting = 16) =>
  createGitRunner({ atOnce, maxWaiting, command: () => process.execPath, baseArgs: [] });
const sleeper = (ms: number) => ['-e', `setTimeout(() => {}, ${ms})`];

const failureOf = async (p: Promise<unknown>): Promise<GitError> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof GitError) return err;
    throw err;
  }
  throw new Error('resolved');
};

describe('createGitRunner', () => {
  it('counts the time limit from the call, not from when a slot frees', async () => {
    const run = nodeRunner(1);
    const cwd = tmpProject();
    const busy = run(sleeper(4000), cwd, { timeoutMs: 10_000 });
    const started = Date.now();
    const err = await failureOf(run(sleeper(10), cwd, { timeoutMs: 300 }));
    expect(err.reason).toBe('busy');
    // Well before the first one ends.
    expect(Date.now() - started).toBeLessThan(2500);
    await busy;
  });

  it('gives up at once when too many are waiting', async () => {
    const run = nodeRunner(1, 1);
    const cwd = tmpProject();
    const busy = run(sleeper(1500), cwd);
    const queued = run(sleeper(10), cwd);
    const err = await failureOf(run(sleeper(10), cwd));
    expect(err.reason).toBe('busy');
    await Promise.all([busy, queued]);
  });

  it('tells an exit code from a time-out and from output over the limit', async () => {
    const run = nodeRunner(2);
    const cwd = tmpProject();
    expect(await failureOf(run(['-e', 'process.exit(3)'], cwd))).toMatchObject({
      reason: 'exit',
      exitCode: 3,
    });
    expect((await failureOf(run(sleeper(5000), cwd, { timeoutMs: 100 }))).reason).toBe('timeout');
    const loud = ['-e', 'process.stdout.write("x".repeat(5000))'];
    expect((await failureOf(run(loud, cwd, { maxBytes: 100 }))).reason).toBe('tooLarge');
  });

  it('runs the found git, and says so when there is none', async () => {
    const run = createGitRunner({ command: () => undefined });
    expect((await failureOf(run(['--version'], tmpProject()))).reason).toBe('spawn');
  });
});

describe('gitIgnored', () => {
  it('answers none rather than wait long for git', async () => {
    const run = nodeRunner(1);
    const cwd = tmpProject();
    const busy = run(sleeper(4000), cwd, { timeoutMs: 10_000 });
    const started = Date.now();
    expect(await gitIgnored(cwd, ['dist', 'a.ts'], run)).toEqual(new Set());
    expect(Date.now() - started).toBeLessThan(2500);
    await busy;
  });
});

describe('findOnPath', () => {
  const fakeExe = (dir: string, platform: NodeJS.Platform): string => {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, platform === 'win32' ? 'git.exe' : 'git');
    writeFileSync(file, '');
    chmodSync(file, 0o755);
    return file;
  };

  it('skips relative PATH entries, so a git in the browsed folder never runs', () => {
    const root = tmpProject();
    const platform = process.platform;
    const real = fakeExe(path.join(root, 'bin'), platform);
    // A git reachable only through a relative entry (relative to the current folder).
    fakeExe(path.join(root, 'here'), platform);
    const relative = path.relative(process.cwd(), path.join(root, 'here'));
    // (Another drive than the current folder's, on Windows: no relative path to it.)
    const entries = ['.', ...(path.isAbsolute(relative) ? [] : [relative]), path.join(root, 'bin')];
    const env = {
      PATH: entries.join(path.delimiter),
      PATHEXT: '.EXE;.CMD',
    };
    expect(findOnPath('git', { env, platform, exts: ['.exe'] })).toBe(real);
  });

  it('skips a folder named like the program', () => {
    const root = tmpProject();
    mkdirSync(path.join(root, 'a', process.platform === 'win32' ? 'git.exe' : 'git'), {
      recursive: true,
    });
    const real = fakeExe(path.join(root, 'b'), process.platform);
    const env = { PATH: [path.join(root, 'a'), path.join(root, 'b')].join(path.delimiter) };
    expect(findOnPath('git', { env, exts: ['.exe'] })).toBe(real);
  });

  it('is undefined when nothing is found', () => {
    expect(findOnPath('git', { env: { PATH: tmpProject() } })).toBeUndefined();
  });
});
