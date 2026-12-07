import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGitRunner, GitError, GitLanes } from '../../src/files/git.js';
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

/** Removes `dir` once nothing has it open (Windows refuses while a process does), within 3 s. */
const removable = async (dir: string): Promise<void> => {
  const end = Date.now() + 3000;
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
    await removable(cwd);
  });

  it('stops at the limit even when a child of git holds its output open', async () => {
    const run = nodeRunner(1);
    const cwd = tmpProject();
    // A "hook" that outlives its parent, its output pipes inherited.
    const script = `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit' }); setTimeout(() => {}, 8000)`;
    const started = Date.now();
    const err = await failureOf(run(['-e', script], cwd, { timeoutMs: 500 }));
    expect(err.reason).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(4000);
    // The whole tree is gone soon after (Windows keeps a folder a process has open).
    await removable(cwd);
  });

  it('runs the found git, and says so when there is none', async () => {
    const run = createGitRunner({ command: () => undefined });
    expect((await failureOf(run(['--version'], tmpProject()))).reason).toBe('spawn');
  });

  it('sets and removes environment variables for one call', async () => {
    const run = nodeRunner(1);
    const cwd = tmpProject();
    process.env.TG_RUNNER_DROP = 'here';
    try {
      const out = await run(
        [
          '-e',
          'process.stdout.write(JSON.stringify([process.env.TG_A, process.env.TG_RUNNER_DROP]))',
        ],
        cwd,
        { env: { TG_A: 'a', TG_RUNNER_DROP: undefined } },
      );
      expect(JSON.parse(out.toString())).toEqual(['a', null]);
    } finally {
      delete process.env.TG_RUNNER_DROP;
    }
  });

  it('keeps the end of a long error output, and the output, when asked', async () => {
    const run = nodeRunner(1);
    const cwd = tmpProject();
    const script =
      'process.stdout.write("out:" + "o".repeat(10)); process.stderr.write("a".repeat(20000) + "THE END"); process.exitCode = 1';
    const err = await failureOf(run(['-e', script], cwd, { stderrMax: 10_000 }));
    expect(err.stderr.endsWith('THE END')).toBe(true);
    expect(err.stderr.length).toBeLessThanOrEqual(10_000);
    expect(err.stdout).toBe(`out:${'o'.repeat(10)}`);
    // The default keeps the start, as before.
    const short = await failureOf(run(['-e', script], cwd));
    expect(short.stderr.startsWith('aaa')).toBe(true);
  });
});

describe('GitLanes', () => {
  /** A step that waits until `go` is called, noting when it starts and ends. */
  const step = (log: string[], name: string) => {
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    return {
      go: () => go(),
      run: async () => {
        log.push(`${name} start`);
        await gate;
        log.push(`${name} end`);
        return name;
      },
    };
  };

  it('runs the writes of one key one at a time, in order', async () => {
    const lanes = new GitLanes();
    const log: string[] = [];
    const a = step(log, 'a');
    const b = step(log, 'b');
    const pa = lanes.write('repo', a.run);
    const pb = lanes.write('repo', b.run);
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual(['a start']);
    b.go();
    a.go();
    expect(await Promise.all([pa, pb])).toEqual(['a', 'b']);
    expect(log).toEqual(['a start', 'a end', 'b start', 'b end']);
  });

  it('goes on after a write that failed', async () => {
    const lanes = new GitLanes();
    await expect(
      lanes.write('repo', async () => {
        throw new Error('no');
      }),
    ).rejects.toThrow('no');
    expect(await lanes.write('repo', async () => 'next')).toBe('next');
  });

  it('makes a read wait for a running write, and lets reads run together', async () => {
    const lanes = new GitLanes();
    const log: string[] = [];
    const w = step(log, 'w');
    const r1 = step(log, 'r1');
    const r2 = step(log, 'r2');
    const pw = lanes.write('repo', w.run);
    const p1 = lanes.read('repo', r1.run);
    const p2 = lanes.read('repo', r2.run);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(log).toEqual(['w start']);
    w.go();
    await pw;
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(log).toEqual(['w start', 'w end', 'r1 start', 'r2 start']);
    r2.go();
    r1.go();
    await Promise.all([p1, p2]);
  });

  it('keeps other keys apart', async () => {
    const lanes = new GitLanes();
    const log: string[] = [];
    const a = step(log, 'a');
    const pa = lanes.write('one', a.run);
    expect(await lanes.write('two', async () => 'other')).toBe('other');
    a.go();
    await pa;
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
