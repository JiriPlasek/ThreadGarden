/**
 * `git.commit`: commits the index, hooks and all (never `--no-verify`). The
 * message goes on stdin (`-F -`), so it is exactly the summary, a blank line
 * and the description. While merging, cherry-picking or reverting, this
 * concludes it, as `git commit` does.
 *
 * A commit that fails is `HOOK_FAILED` (with the hook's output, its end)
 * when git's own refusals don't explain it and a commit hook is there
 * (`pre-commit`, `prepare-commit-msg`, `commit-msg`, `pre-merge-commit`,
 * where `core.hooksPath` says): git itself prints nothing when a hook
 * refuses. Otherwise git's words (`GIT_FAILED`): no identity, nothing to
 * commit, unmerged files, and anything whose output ends in git's own
 * `fatal:` or `error:` line (a hook whose last line looks like one is taken
 * for git: the safer guess).
 */
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { GIT_ERRORS } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { GitError } from '../files/git.js';
import { failure, gitWords, type Repo } from './repo.js';

const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-merge-commit'];

/** git's own refusals, which no hook made. */
const GITS_OWN =
  /Please tell me who you are|unable to auto-detect email|empty ident name|no email was given|nothing to commit|nothing added to commit|no changes added to commit|unmerged files|You have nothing to amend|gpg failed|failed to write commit object|Committing is not possible|index\.lock/i;

/** Whether a commit hook git would run is there. */
export const hasCommitHook = async (repo: Repo): Promise<boolean> => {
  let dir: string;
  try {
    dir = path.resolve(repo.top, (await repo.text(['rev-parse', '--git-path', 'hooks'])).trim());
  } catch {
    return false;
  }
  const mode = process.platform === 'win32' ? constants.F_OK : constants.X_OK;
  for (const name of COMMIT_HOOKS) {
    const ok = await access(path.join(dir, name), mode).then(
      () => true,
      () => false,
    );
    if (ok) return true;
  }
  return false;
};

/** The error a failed commit answers with. */
export const commitFailure = async (repo: Repo, err: unknown): Promise<ServiceError> => {
  if (err instanceof GitError && err.reason === 'exit') {
    const words = gitWords(err);
    // git ends its own failures with a `fatal:` or `error:` line; a refusing hook leaves git silent.
    const last = err.stderr.trimEnd().split('\n').at(-1) ?? '';
    const gitsOwn = GITS_OWN.test(words) || /^(?:fatal|error): /.test(last);
    if (!gitsOwn && (await hasCommitHook(repo))) {
      return new ServiceError(GIT_ERRORS.hookFailed, words);
    }
  }
  return failure(err);
};

export type CommitParams = { summary: string; description?: string; amend: boolean };

/** The commit message: the summary, then the description after a blank line. */
export const messageFor = (p: { summary: string; description?: string }): string => {
  const body = p.description?.trim();
  return body ? `${p.summary.trim()}\n\n${body}\n` : `${p.summary.trim()}\n`;
};

/** `git.commit`. */
export const commit = (repo: Repo, p: CommitParams): Promise<{ sha: string }> =>
  repo.write(async () => {
    try {
      await repo.git(['commit', '-F', '-', ...(p.amend ? ['--amend'] : [])], {
        kind: 'commit',
        input: messageFor(p),
        wantOutput: true,
      });
    } catch (err) {
      throw await commitFailure(repo, err);
    }
    const sha = await repo.revParse('HEAD');
    if (!sha) throw new ServiceError(GIT_ERRORS.failed, 'The commit was not made.');
    return { sha };
  });
