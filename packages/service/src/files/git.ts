/**
 * The git that files in a chat run: read-only commands with a time limit, an
 * output limit and at most a few at once, so a huge repository or a slow
 * disk never holds up the service.
 */
import { spawn } from 'node:child_process';
import { cleanEnv } from '../power/push-check.js';

/** Most git processes the files methods run at once, service-wide. */
const GIT_AT_ONCE = 4;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BYTES = 64 * 1024 * 1024;

export class GitError extends Error {
  constructor(
    message: string,
    /** The exit code; null when it was killed or never started. */
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

/** Runs git with `args` in `cwd`, `input` on stdin; resolves stdout, rejects `GitError`. */
export type GitRunner = (
  args: string[],
  cwd: string,
  opts?: { input?: string | Buffer; timeoutMs?: number; maxBytes?: number },
) => Promise<Buffer>;

let running = 0;
const waiting: (() => void)[] = [];
const slot = async (): Promise<() => void> => {
  if (running >= GIT_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
  return () => {
    running--;
    waiting.shift()?.();
  };
};

export const runGit: GitRunner = async (args, cwd, opts = {}) => {
  const release = await slot();
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const env = { ...cleanEnv(), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
      const child = spawn('git', ['-c', 'core.quotepath=off', ...args], {
        cwd,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      let size = 0;
      let err = '';
      let failed: GitError | undefined;
      const max = opts.maxBytes ?? GIT_MAX_BYTES;
      const timer = setTimeout(() => {
        failed = new GitError('git timed out', null, err);
        child.kill();
      }, opts.timeoutMs ?? GIT_TIMEOUT_MS);
      timer.unref();
      child.stdout.on('data', (d: Buffer) => {
        size += d.length;
        if (size > max) {
          failed ??= new GitError('git output too large', null, err);
          child.kill();
          return;
        }
        out.push(d);
      });
      child.stderr.on('data', (d: Buffer) => {
        if (err.length < 4096) err += d.toString('utf8');
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new GitError(`git could not start: ${e.message}`, null, err));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failed) return reject(failed);
        if (code === 0) return resolve(Buffer.concat(out));
        reject(new GitError(`git exited ${code}`, code, err));
      });
      // A git that exits before reading stdin (not a repository) must not fail the write.
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input ?? '');
    });
  } finally {
    release();
  }
};

/** The `-z` output of git: NUL-separated fields, the empty last one dropped. */
export const zFields = (out: Buffer): string[] => {
  const parts = out.toString('utf8').split('\0');
  if (parts.at(-1) === '') parts.pop();
  return parts;
};
