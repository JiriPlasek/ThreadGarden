/**
 * `git.branches`, `git.checkout`, `git.createBranch` and `git.deleteBranch`.
 * Switching is always `git switch` (never `git checkout <name>`, which could
 * take a path); deleting is `git branch -d` only, git's refusal as it is.
 * Changes or untracked files in a switch's way are `DIRTY`, with git's list.
 */
import { GIT_ERRORS, type GitBranch } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { GitError } from '../files/git.js';
import { failure, gitWords, type Repo } from './repo.js';
import { remotesOf } from './status.js';

/** One ref per line; NUL between fields (a ref name holds no NUL or newline). */
const FORMAT = '%(refname)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(HEAD)%00%(symref)';

/** `ahead 2, behind 1`, `gone`, or nothing. */
const counts = (track: string): { ahead: number; behind: number } => ({
  ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
  behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
});

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** `git.branches`: local branches, then remote-only ones (each by name). */
export const listBranches = (repo: Repo): Promise<GitBranch[]> =>
  repo.read(async () => {
    try {
      const out = await repo.text([
        'for-each-ref',
        `--format=${FORMAT}`,
        'refs/heads',
        'refs/remotes',
      ]);
      // Longest first: a remote's name may hold a `/`.
      const remotes = (await remotesOf(repo)).sort((a, b) => b.length - a.length);
      const local: GitBranch[] = [];
      const remote: GitBranch[] = [];
      for (const line of out.split('\n')) {
        if (!line) continue;
        const [ref = '', upstream = '', track = '', isHead = '', symref = ''] = line.split('\0');
        if (ref.startsWith('refs/heads/')) {
          const gone = track === 'gone';
          local.push({
            name: ref.slice('refs/heads/'.length),
            remote: null,
            upstream: upstream || null,
            ...(gone ? { ahead: 0, behind: 0 } : counts(track)),
            current: isHead === '*',
          });
        } else if (ref.startsWith('refs/remotes/') && symref === '') {
          const rest = ref.slice('refs/remotes/'.length);
          const r = remotes.find((x) => rest.startsWith(`${x}/`));
          if (!r) continue;
          const name = rest.slice(r.length + 1);
          if (name === 'HEAD') continue;
          remote.push({ name, remote: r, upstream: null, ahead: 0, behind: 0, current: false });
        }
      }
      // A branch with no commits yet has no ref: it is still the current one.
      const current = await repo.text(['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => '');
      const name = current.trim();
      if (name && !local.some((b) => b.name === name)) {
        local.push({ name, remote: null, upstream: null, ahead: 0, behind: 0, current: true });
      }
      const localNames = new Set(local.map((b) => b.name));
      return [
        ...local.sort(byName),
        ...remote
          .filter((b) => !localNames.has(b.name))
          .sort((a, b) => byName(a, b) || (a.remote! < b.remote! ? -1 : 1)),
      ];
    } catch (err) {
      throw failure(err);
    }
  });

const IN_THE_WAY =
  /would be overwritten by checkout|untracked working tree files would be (?:overwritten|removed)|Please commit your changes or stash them/i;

/** A switch git refused for changes in its way is `DIRTY`; the rest as any failure. */
const switchFailure = (err: unknown): ServiceError => {
  if (err instanceof GitError && err.reason === 'exit') {
    const words = gitWords(err);
    if (IN_THE_WAY.test(words)) return new ServiceError(GIT_ERRORS.dirty, words);
  }
  return failure(err);
};

/** `git.checkout`: `git switch <branch>`, or with `remote` its new tracking branch. */
export const checkout = (repo: Repo, p: { branch: string; remote?: string }): Promise<void> =>
  repo.write(async () => {
    const args =
      p.remote === undefined
        ? ['switch', p.branch]
        : ['switch', '-c', p.branch, '--track', `${p.remote}/${p.branch}`];
    try {
      await repo.git(args, { kind: 'hooks', wantOutput: true });
    } catch (err) {
      throw switchFailure(err);
    }
  });

/** `git.createBranch`: at `from` (HEAD when not given); `checkout` switches to it. */
export const createBranch = (
  repo: Repo,
  p: { name: string; from?: string; checkout: boolean },
): Promise<void> =>
  repo.write(async () => {
    const from = p.from === undefined ? [] : [p.from];
    try {
      if (p.checkout)
        await repo.git(['switch', '-c', p.name, ...from], { kind: 'hooks', wantOutput: true });
      else await repo.git(['branch', p.name, ...from], { kind: 'hooks' });
    } catch (err) {
      throw switchFailure(err);
    }
  });

/** `git.deleteBranch`: `git branch -d`, never `-D`. */
export const deleteBranch = (repo: Repo, name: string): Promise<void> =>
  repo.write(async () => {
    try {
      await repo.git(['branch', '-d', name], { kind: 'hooks' });
    } catch (err) {
      throw failure(err);
    }
  });
