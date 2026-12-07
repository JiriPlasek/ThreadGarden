/**
 * `git.log` and `git.show`. The log is the current branch's (HEAD's)
 * history, newest first in `--topo-order`, a page at a time; `show` is one
 * commit with its whole message and its files against its first parent
 * (renames found), at most `GIT_SHOW_FILES_MAX`. Names and emails follow
 * the repository's `.mailmap`.
 */
import {
  GIT_ERRORS,
  GIT_SHOW_FILES_MAX,
  type GitCommit,
  type GitCommitDetail,
  type GitCommitFile,
  type GitFileState,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { zFields } from '../files/git.js';
import { failure, validPath, type Repo } from './repo.js';

/** Before every history read: no signatures in the output, whatever the config. */
const QUIET = ['-c', 'log.showSignature=false'];
/** The fields of a commit, NUL between them (none can hold one). */
const FIELDS = '%H%x00%P%x00%aN%x00%aE%x00%at%x00';

const commitOf = (parts: string[], summary: string): GitCommit => ({
  sha: parts[0]!,
  parents: parts[1] ? parts[1].split(' ') : [],
  author: parts[2] ?? '',
  email: parts[3] ?? '',
  time: Number(parts[4] ?? 0) * 1000,
  summary,
});

/** `git.log`: `limit` commits after the first `skip`; `more` when older ones are left. */
export const readLog = (
  repo: Repo,
  skip: number,
  limit: number,
): Promise<{ commits: GitCommit[]; more: boolean }> =>
  repo.read(async () => {
    try {
      if (!(await repo.revParse('HEAD'))) return { commits: [], more: false };
      const out = await repo.text([
        ...QUIET,
        'log',
        '--topo-order',
        `--format=${FIELDS}%s`,
        `--skip=${skip}`,
        `--max-count=${limit + 1}`,
        'HEAD',
        '--',
      ]);
      // One commit a line: a summary is one line, a name or email never holds a newline.
      const commits = out
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => {
          const parts = l.split('\0');
          return commitOf(parts, parts.slice(5).join('\0'));
        });
      return { commits: commits.slice(0, limit), more: commits.length > limit };
    } catch (err) {
      throw failure(err);
    }
  });

const STATES: Record<string, GitFileState> = {
  A: 'added',
  D: 'deleted',
  M: 'modified',
  T: 'typechange',
  R: 'renamed',
  C: 'copied',
};

/** `diff-tree --name-status -z` output as files. */
const filesOf = (out: Buffer): GitCommitFile[] => {
  const fields = zFields(out);
  const files: GitCommitFile[] = [];
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i]!;
    const letter = status[0] ?? '';
    if (letter === 'R' || letter === 'C') {
      const orig = fields[++i] ?? '';
      const p = fields[++i] ?? '';
      if (validPath(p)) {
        files.push({ path: p, ...(validPath(orig) ? { orig } : {}), state: STATES[letter]! });
      }
    } else {
      const p = fields[++i] ?? '';
      const state = STATES[letter];
      if (state && validPath(p)) files.push({ path: p, state });
    }
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
};

/** `git.show`. */
export const showCommit = (repo: Repo, sha: string): Promise<GitCommitDetail> =>
  repo.read(async () => {
    try {
      const full = await repo.revParse(`${sha}^{commit}`);
      if (!full) throw new ServiceError(GIT_ERRORS.failed, `fatal: bad object ${sha}`);
      const out = await repo.text([...QUIET, 'log', '-1', `--format=${FIELDS}%B`, full, '--']);
      const parts = out.split('\0');
      const message = parts.slice(5).join('\0').replace(/\s+$/, '');
      const c = commitOf(parts, message.split('\n')[0] ?? '');
      const parent = c.parents[0];
      const files = filesOf(
        await repo.git(
          parent
            ? ['diff-tree', '-r', '-z', '-M', '--name-status', parent, full]
            : ['diff-tree', '-r', '-z', '-M', '--name-status', '--no-commit-id', '--root', full],
        ),
      );
      return {
        ...c,
        message,
        files: files.slice(0, GIT_SHOW_FILES_MAX),
        truncated: files.length > GIT_SHOW_FILES_MAX,
      };
    } catch (err) {
      throw failure(err);
    }
  });
