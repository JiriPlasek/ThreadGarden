/**
 * Git status in the Files tree (spec "Files tree status"): each changed
 * file's letter and tone, and the folders that hold changes, from the
 * chat's `git.status`. Keyed by the path relative to the chat's folder, as
 * the tree and the Changed lists name files; what is outside the folder is
 * left out (the tree doesn't show it).
 */
import type { GitEntry, GitStatus } from '@threadgarden/protocol';
import { chatRelative } from './git-status.svelte';

export type GitTone =
  'modified' | 'added' | 'untracked' | 'deleted' | 'renamed' | 'conflict' | 'ignored';

/**
 * A file's mark: its letter (M, U, A, D, R; `!` for a conflict, which also
 * shows a warning icon; none for an ignored file), its tone, and what it
 * means in words (a tooltip, and for screen readers).
 */
export type GitMarker = {
  letter: string;
  tone: GitTone;
  label: string;
  conflicted: boolean;
  /** Ignored by git: the row is dimmed. */
  dim: boolean;
  /** A renamed file's earlier path (in the chat's folder when it was there, else the repository's). */
  orig?: string;
};

/** What a mark says on hover: its meaning, or where a renamed file came from. */
export const markTitle = (m: GitMarker): string =>
  m.orig !== undefined ? `Renamed from ${m.orig}` : m.label;

/** Each tone in the theme's colours (Tailwind classes, light and dark). */
export const TONE_CLASS: Record<GitTone, string> = {
  modified: 'text-amber-700 dark:text-amber-300',
  added: 'text-success-700 dark:text-success-400',
  untracked: 'text-success-700 dark:text-success-400',
  deleted: 'text-destructive',
  renamed: 'text-your-turn-600 dark:text-your-turn-400',
  conflict: 'text-destructive',
  ignored: 'text-muted-foreground',
};

const mark = (letter: string, tone: GitTone, label: string): GitMarker => ({
  letter,
  tone,
  label,
  conflicted: tone === 'conflict',
  dim: tone === 'ignored',
});

const MARKS = {
  modified: mark('M', 'modified', 'Modified'),
  added: mark('A', 'added', 'Added'),
  untracked: mark('U', 'untracked', 'Untracked'),
  deleted: mark('D', 'deleted', 'Deleted'),
  renamed: mark('R', 'renamed', 'Renamed'),
  conflict: mark('!', 'conflict', 'Conflict'),
  ignored: mark('', 'ignored', 'Ignored'),
} as const;

/**
 * One entry's mark, both sides taken together: a conflict first; then what
 * is on disk (gone: D; not tracked: U); then what the index says (a rename,
 * an add or copy, a delete); anything else is M (a staged-plus-modified
 * file, a mode or type change).
 */
export const markerOf = (e: GitEntry): GitMarker => {
  if (e.conflicted) return MARKS.conflict;
  if (e.index === 'ignored' || e.worktree === 'ignored') return MARKS.ignored;
  if (e.worktree === 'deleted') return MARKS.deleted;
  if (e.index === 'untracked' || e.worktree === 'untracked') return MARKS.untracked;
  if (e.index === 'renamed') return MARKS.renamed;
  if (e.index === 'added' || e.index === 'copied') return MARKS.added;
  if (e.index === 'deleted') return MARKS.deleted;
  return MARKS.modified;
};

/** Each entry inside the chat's folder, by its path there (the folder itself left out). */
const inChat = (status: GitStatus | null): [string, GitEntry][] => {
  if (!status) return [];
  const out: [string, GitEntry][] = [];
  for (const e of status.entries) {
    const p = chatRelative(status.chatPrefix, e.path);
    if (p) out.push([p, e]);
  }
  return out;
};

/** Every changed (or ignored) file in the chat's folder, with its mark. */
export const statusByPath = (status: GitStatus | null): Map<string, GitMarker> =>
  new Map(
    inChat(status).map(([p, e]) => {
      const m = markerOf(e);
      if (m.tone !== 'renamed' || e.orig === undefined) return [p, m];
      return [p, { ...m, orig: chatRelative(status!.chatPrefix, e.orig) || e.orig }];
    }),
  );

/**
 * The folders (relative to the chat's folder) that hold a change somewhere
 * below them: every ancestor of each changed file. Ignored files don't count.
 */
export const foldersWithChanges = (status: GitStatus | null): Set<string> => {
  const out = new Set<string>();
  for (const [p, e] of inChat(status)) {
    if (markerOf(e).dim) continue;
    let slash = p.lastIndexOf('/');
    while (slash > 0) {
      const folder = p.slice(0, slash);
      if (out.has(folder)) break;
      out.add(folder);
      slash = folder.lastIndexOf('/');
    }
  }
  return out;
};
