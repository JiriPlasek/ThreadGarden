/**
 * `git.continue` and `git.abort`: the merge, rebase, cherry-pick, revert or
 * `git am` in progress, by its own command (`git rebase --continue`, `git
 * merge --abort`…), with `GIT_EDITOR=true` so the prepared message is kept.
 * A continue that stops on the next conflict is `CONFLICT`; one git refuses
 * (conflicts left, a hook) answers as a commit does.
 */
import { GIT_ERRORS, type GitSequenceState } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { commitFailure } from './commit.js';
import { failure, gitWords, type Repo } from './repo.js';
import { readSequence } from './status.js';
import { GitError } from '../files/git.js';

const COMMAND: Record<Exclude<GitSequenceState, 'none'>, string> = {
  merging: 'merge',
  rebasing: 'rebase',
  'cherry-picking': 'cherry-pick',
  reverting: 'revert',
  applying: 'am',
};

/** Whether the index holds conflicted files. */
const unmerged = async (repo: Repo): Promise<boolean> =>
  (await repo.text(['ls-files', '-u'])).trim() !== '';

const inProgress = async (repo: Repo, what: string): Promise<string> => {
  const { state } = await readSequence(repo);
  if (state === 'none') throw new ServiceError(GIT_ERRORS.failed, `There is nothing to ${what}.`);
  return COMMAND[state];
};

/** `git.continue`. */
export const continueSequence = (repo: Repo): Promise<void> =>
  repo.write(async () => {
    const command = await inProgress(repo, 'continue');
    const conflictedBefore = await unmerged(repo);
    try {
      await repo.git([command, '--continue'], { kind: 'commit', wantOutput: true });
    } catch (err) {
      if (
        !conflictedBefore &&
        err instanceof GitError &&
        err.reason === 'exit' &&
        (await unmerged(repo))
      ) {
        throw new ServiceError(GIT_ERRORS.conflict, gitWords(err));
      }
      throw await commitFailure(repo, err);
    }
  });

/** `git.abort`: back to where the sequence began. */
export const abortSequence = (repo: Repo): Promise<void> =>
  repo.write(async () => {
    const command = await inProgress(repo, 'abort');
    try {
      await repo.git([command, '--abort'], { kind: 'commit', wantOutput: true });
    } catch (err) {
      throw failure(err);
    }
  });
