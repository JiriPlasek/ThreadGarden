/**
 * Where a git diff tab puts each hunk's buttons, and what they say. The
 * hunks are the service's (`git.diff`): the app never diffs the texts itself
 * to act on them, it only places git's hunks on the lines they name and
 * sends their ids back (`git.applyHunk`). No CodeMirror here: the chat view
 * imports it, and the editor stays out of its bundle.
 */
import type { GitHunk } from '@threadgarden/protocol';

export type HunkAction = 'stage' | 'unstage' | 'discard';

/** A hunk's place in the view: its index in the diff, and the line (1-based) of the new side. */
export type HunkMark = { index: number; line: number };

/** What the view needs to show the buttons: where, which, and what a click does. */
export type HunkButtons = {
  marks: HunkMark[];
  actions: HunkAction[];
  /** A click; the buttons wait until what it returns settles (a redraw may replace them first). */
  onAction: (index: number, action: HunkAction) => void | Promise<void>;
};

export const HUNK_ACTION_TEXT: Record<HunkAction, string> = {
  stage: 'Stage',
  unstage: 'Unstage',
  discard: 'Discard',
};

/** A button's tooltip. */
export const hunkActionTitle = (a: HunkAction): string => `${HUNK_ACTION_TEXT[a]} this change`;

/** A button's name for screen readers: which change, by its line. */
export const hunkActionLabel = (a: HunkAction, line: number): string =>
  `${HUNK_ACTION_TEXT[a]} the change at line ${line}`;

/**
 * The line of the new side where a hunk's first change is: past its leading
 * context lines (git's 3). A hunk that only removes lines points at the line
 * after them, where the view shows the removed ones; at the end of the file,
 * the last line. Kept within `lines` (the new side's line count).
 */
export const hunkLine = (h: GitHunk, lines: number): number => {
  let lead = 0;
  while (h.lines[lead]?.startsWith(' ')) lead++;
  const start = h.id.newLines === 0 ? h.id.newStart + 1 : h.id.newStart + lead;
  return Math.min(Math.max(1, start), Math.max(1, lines));
};

/** Every hunk's place, for a new side of `lines` lines. */
export const hunkMarks = (hunks: readonly GitHunk[], lines: number): HunkMark[] =>
  hunks.map((h, index) => ({ index, line: hunkLine(h, lines) }));

/** How many lines `text` has, as the editor counts them (a last line break starts an empty one). */
export const lineCount = (text: string): number => text.split('\n').length;
