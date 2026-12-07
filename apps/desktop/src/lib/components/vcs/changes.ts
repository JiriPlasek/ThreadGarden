/**
 * The Git panel's words and lists, worked out from `git.status` (spec
 * "Changes", "Confirms" and "Calls made after the builder check"). Kept out
 * of the components so they read as plain markup.
 */
import type { GitEntry, GitFileState, GitStatus } from '@threadgarden/protocol';
import type { Question } from '../../files/file-doc.svelte';

/**
 * Where a diff tab opened from the Git panel reads from (the diff tabs' git
 * sources): the worktree against the index, the index against HEAD, or a
 * commit against its first parent.
 */
export type GitDiffSource = 'git:unstaged' | 'git:staged' | `git:commit:${string}`;

/**
 * A diff the Git panel opens (`openGitDiff`): `path` relative to the
 * repository's top (`git.diff`'s), `orig` a renamed file's earlier path in a
 * commit.
 */
export type GitDiffTarget = { path: string; orig?: string; source: GitDiffSource };

/** Which list a change is in: unstaged (the worktree) or staged (the index). */
export type GitSide = 'unstaged' | 'staged';

/** A row of the Changes lists: one side of one entry. */
export type ChangeRow = {
  /** Relative to the repository's top. */
  path: string;
  orig?: string;
  /** As the row shows it: relative to the chat's folder inside it, else to the top. */
  shown: string;
  side: GitSide;
  state: GitFileState;
  conflicted: boolean;
  /** Outside the chat's folder ("Elsewhere in the repository"). */
  elsewhere: boolean;
};

/** A state's letter and tone in the theme's colours (Fork's letters). */
export const MARKS: Record<GitFileState, { letter: string; tone: string; label: string }> = {
  modified: { letter: 'M', tone: 'text-amber-700 dark:text-amber-300', label: 'modified' },
  added: { letter: 'A', tone: 'text-success-700 dark:text-success-400', label: 'added' },
  untracked: { letter: 'U', tone: 'text-success-700 dark:text-success-400', label: 'untracked' },
  deleted: { letter: 'D', tone: 'text-destructive', label: 'deleted' },
  renamed: { letter: 'R', tone: 'text-sky-700 dark:text-sky-300', label: 'renamed' },
  copied: { letter: 'C', tone: 'text-sky-700 dark:text-sky-300', label: 'copied' },
  typechange: { letter: 'T', tone: 'text-amber-700 dark:text-amber-300', label: 'type changed' },
  ignored: { letter: 'I', tone: 'text-muted-foreground', label: 'ignored' },
  unmodified: { letter: '', tone: 'text-muted-foreground', label: 'unchanged' },
};

/** The conflict mark (a warning). */
export const CONFLICT_MARK = { letter: '!', tone: 'text-destructive', label: 'conflicted' };

/** The mark a row shows. */
export const markOf = (r: Pick<ChangeRow, 'state' | 'conflicted'>) =>
  r.conflicted ? CONFLICT_MARK : MARKS[r.state];

/** A row's words after its path: `modified`, `renamed from old.ts`, `conflicted`. */
export const stateLabel = (
  r: Pick<ChangeRow, 'state' | 'conflicted'> & { origShown?: string },
): string => {
  const m = markOf(r);
  return r.origShown && (r.state === 'renamed' || r.state === 'copied')
    ? `${m.label} from ${r.origShown}`
    : m.label;
};

const QUIET: ReadonlySet<GitFileState> = new Set(['unmodified', 'ignored']);

/** The entry has staged changes (a conflicted one has none until it is staged). */
export const isStaged = (e: GitEntry): boolean =>
  !e.conflicted && !QUIET.has(e.index) && e.index !== 'untracked';

/** The entry has unstaged changes (or is conflicted: fixed in the worktree, then staged). */
export const isUnstaged = (e: GitEntry): boolean => e.conflicted || !QUIET.has(e.worktree);

/**
 * The Changes lists: Unstaged and Staged in the chat's folder, and the rows
 * outside it (unstaged first, then staged, each by path). An entry staged
 * and changed again is in both. Ignored entries are left out.
 */
export const changeRows = (
  status: GitStatus,
  inside: (path: string) => boolean,
  chatPath: (path: string) => string | null,
): { unstaged: ChangeRow[]; staged: ChangeRow[]; elsewhere: ChangeRow[] } => {
  const unstaged: ChangeRow[] = [];
  const staged: ChangeRow[] = [];
  const outU: ChangeRow[] = [];
  const outS: ChangeRow[] = [];
  for (const e of status.entries) {
    const here = inside(e.path);
    const shown = here ? (chatPath(e.path) ?? e.path) : e.path;
    const base = { path: e.path, shown, conflicted: e.conflicted, elsewhere: !here };
    if (isUnstaged(e)) {
      (here ? unstaged : outU).push({
        ...base,
        side: 'unstaged',
        state: e.worktree,
      });
    }
    if (isStaged(e)) {
      (here ? staged : outS).push({
        ...base,
        ...(e.orig ? { orig: e.orig } : {}),
        side: 'staged',
        state: e.index,
      });
    }
  }
  const byPath = (a: ChangeRow, b: ChangeRow) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return {
    unstaged: unstaged.sort(byPath),
    staged: staged.sort(byPath),
    elsewhere: [...outU, ...outS].sort(byPath),
  };
};

/** The staged files outside the chat's folder: the commit takes them too. */
export const stagedElsewhere = (status: GitStatus, inside: (path: string) => boolean): string[] =>
  status.entries.filter((e) => isStaged(e) && !inside(e.path)).map((e) => e.path);

/** "Includes ‹n› files from elsewhere" (spec). */
export const elsewhereNote = (n: number): string =>
  `Includes ${n} ${n === 1 ? 'file' : 'files'} from elsewhere`;

/** The bar naming a sequence in progress: "Merging feature/x", "Rebasing: 3 of 7". */
export const sequenceTitle = (
  s: Pick<GitStatus, 'state'> & Partial<Pick<GitStatus, 'stateRef' | 'rebaseStep'>>,
): string => {
  const ref = s.stateRef ? ` ${s.stateRef}` : '';
  const step = s.rebaseStep ? `: ${s.rebaseStep.done} of ${s.rebaseStep.total}` : '';
  switch (s.state) {
    case 'merging':
      return `Merging${ref}`;
    case 'rebasing':
      return `Rebasing${step}`;
    case 'cherry-picking':
      return `Cherry-picking${ref}`;
    case 'reverting':
      return `Reverting${ref}`;
    case 'applying':
      return `Applying patches${step}`;
    default:
      return '';
  }
};

/** What Abort undoes, in its confirm's title ("Abort the rebase?"). */
const ABORTED: Record<Exclude<GitStatus['state'], 'none'>, string> = {
  merging: 'the merge',
  rebasing: 'the rebase',
  'cherry-picking': 'the cherry-pick',
  reverting: 'the revert',
  applying: 'applying the patches',
};

export const abortQuestion = (state: GitStatus['state']): Question => ({
  title: state === 'none' ? 'Abort?' : `Abort ${ABORTED[state]}?`,
  description: 'The repository goes back to how it was before it started.',
  confirmLabel: 'Abort',
  destructive: true,
});

/**
 * Discard's confirm (spec "Confirms"): the file, or how many; untracked
 * files also get the bin line (into the bin, or for good where there is none).
 */
export const discardQuestion = (o: {
  shown: string[];
  untracked: number;
  trashed: boolean;
  bin: 'Recycle Bin' | 'Trash';
}): Question => {
  const one = o.shown.length === 1;
  let line = '';
  if (o.untracked > 0) {
    const noBin = o.trashed ? '' : 'This machine has no bin. ';
    if (one) {
      line = o.trashed
        ? `${o.shown[0]} is new, so it goes to the ${o.bin}.`
        : `${noBin}${o.shown[0]} is new, so it is deleted for good.`;
    } else {
      const n = o.untracked;
      const files = `${n} new ${n === 1 ? 'file' : 'files'}`;
      line = o.trashed
        ? `${files} ${n === 1 ? 'goes' : 'go'} to the ${o.bin}.`
        : `${noBin}${files} ${n === 1 ? 'is' : 'are'} deleted for good.`;
    }
  }
  return {
    title: one
      ? `Discard changes to ${o.shown[0]}?`
      : `Discard changes to ${o.shown.length} files?`,
    description: line,
    confirmLabel: 'Discard',
    destructive: true,
  };
};

/** The bin refused new files: asked once more, plainly, before they go for good. */
export const discardRefusedQuestion = (o: { reason: string; shown: string[] }): Question => ({
  title: `The bin refused: ${o.reason}. Delete ${
    o.shown.length === 1 ? o.shown[0] : `${o.shown.length} files`
  } for good?`,
  description: '',
  confirmLabel: 'Delete for good',
  destructive: true,
});

/** What the branch bar says when there is nowhere to publish (spec, G0 note). */
export const NO_REMOTE_TEXT = 'This repository has no remote.';
/** Amend's reason when HEAD is on a remote already (spec). */
export const PUSHED_TEXT = 'Already pushed: amending it would need a force push.';
/** The cut Changes list (spec "Left to the builder"). */
export const TRUNCATED_TEXT = 'Too many changes to list; showing the first 5,000.';
/** A stash moved between the list and the action (`STALE`). */
export const STASH_STALE_TEXT = 'The stashes changed. Look again before you try once more.';
/** The message of the stash Stash and switch makes. */
export const switchStashMessage = (branch: string): string => `Before switching to ${branch}`;
