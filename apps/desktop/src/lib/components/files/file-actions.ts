/**
 * File actions in the Files tree (spec 2026-12-06-file-actions-design.md):
 * this chat's tabs following a rename or closing on a delete, the tree
 * menu's items, and the words of its fields and confirm.
 */
import type { MachineInfo } from '@threadgarden/protocol';
import type { Question } from '#lib/files/file-doc.svelte.js';
import { isUnder, movedPath } from '#lib/files/paths.js';
import type { TabMove, Workspace } from '#lib/state/workspaces.svelte.js';

export { isUnder, movedPath };

/**
 * A rename: every file and diff tab of `from`, or of a file under it, moves
 * to the same place under `to`, with its unsaved text, cursor and scroll
 * (`Workspace.movePaths`: `commit` once the machine renamed, `undo` if it
 * didn't; `blocked` when a new place holds unsaved edits, nothing moved).
 */
export const retargetTabs = (
  ws: Workspace,
  from: string,
  to: string,
): TabMove | { blocked: string } => ws.movePaths(from, to);

/** The paths this chat's tabs show at `path` or under it, and which have unsaved edits. */
export const tabsUnder = (ws: Workspace, path: string): { path: string; dirty: boolean }[] =>
  ws.pathsUnder(path);

/** A delete: the tabs at `path` or under it close, without asking again. */
export const closeTabsUnder = (ws: Workspace, path: string): void => ws.closePaths(path);

/**
 * Why a typed name can't be used, or null. A `/` makes folders on the way
 * (`a/b.ts`), so each part is checked: none empty, none `.` or `..`.
 */
export const nameProblem = (name: string): string | null => {
  if (name.trim() === '') return 'Type a name.';
  for (const part of name.split('/')) {
    if (part === '') return "A name can't start or end with /, or have // in it.";
    if (part === '.' || part === '..') return `${part} can't be a name.`;
  }
  return null;
};

export const existsText = (name: string): string =>
  `A file or folder named ${name} already exists.`;

/** Why the edit items are off on an older machine. */
export const manageUpdateText = (machineName: string): string =>
  `Update Threadgarden on ${machineName} to rename and delete files.`;

/**
 * Where a deleted item goes on the chat's machine: Windows' Recycle Bin (a
 * WSL machine's too, for a folder on a Windows drive), else the Trash.
 */
export const binLabel = (
  machine: Pick<MachineInfo, 'platform' | 'host'> | undefined,
  cwd: string,
): 'Recycle Bin' | 'Trash' =>
  machine?.platform === 'win32' || (machine?.host === 'wsl' && /^\/mnt\/[A-Za-z]\//.test(cwd))
    ? 'Recycle Bin'
    : 'Trash';

/** The Reveal item, in This PC's words. */
export const revealLabel = (platform: MachineInfo['platform'] | undefined): string =>
  platform === 'win32'
    ? 'Reveal in Explorer'
    : platform === 'darwin'
      ? 'Reveal in Finder'
      : 'Reveal in file manager';

/** The item's full path on the chat's machine (Copy path). */
export const absolutePath = (
  cwd: string,
  rel: string,
  platform: MachineInfo['platform'] | undefined,
): string => {
  if (platform === 'win32' || /^[A-Za-z]:[\\/]/.test(cwd)) {
    return `${cwd.replace(/[\\/]+$/, '')}\\${rel.replace(/\//g, '\\')}`;
  }
  return `${cwd.replace(/\/+$/, '')}/${rel}`;
};

/** "a.ts", "a.ts and b.ts", "a.ts, b.ts and 3 more". */
const names = (list: string[]): string => {
  if (list.length <= 2) return list.join(' and ');
  if (list.length === 3) return `${list[0]}, ${list[1]} and ${list[2]}`;
  return `${list[0]}, ${list[1]} and ${list.length - 2} more`;
};

/**
 * The delete confirm: where the item goes (`trashed`: the bin, as the
 * machine's dry run said), and which open files lose their unsaved edits.
 */
export const deleteQuestion = (o: {
  name: string;
  folder: boolean;
  trashed: boolean;
  bin: 'Recycle Bin' | 'Trash';
  unsaved: string[];
}): Question => {
  const what = o.folder ? `${o.name} and everything in it` : o.name;
  const lines: string[] = [];
  if (!o.trashed) lines.push('This machine has no bin.');
  if (o.unsaved.length > 0) {
    lines.push(
      `${names(o.unsaved)} ${o.unsaved.length === 1 ? 'has' : 'have'} unsaved edits. They will be lost.`,
    );
  }
  return {
    title: o.trashed ? `Move ${what} to the ${o.bin}?` : `Delete ${what} for good?`,
    description: lines.join(' '),
    confirmLabel: 'Delete',
    destructive: true,
  };
};

/** Why the bin refused, from the machine's `TRASH_FAILED` ("It couldn't go to the bin: …"). */
export const binRefusal = (message: string): string =>
  message
    .replace(/^It couldn't go to the bin:\s*/, '')
    .replace(/[.\s]+$/, '')
    .trim() || 'no reason given';

/**
 * The bin refused (`TRASH_FAILED`): the second, explicit question before a
 * delete for good. Nothing is deleted for good without it.
 */
export const refusedQuestion = (o: {
  name: string;
  reason: string;
  unsaved: string[];
}): Question => ({
  title: `The bin refused: ${o.reason}. Delete ${o.name} for good?`,
  description:
    o.unsaved.length > 0
      ? `${names(o.unsaved)} ${o.unsaved.length === 1 ? 'has' : 'have'} unsaved edits. They will be lost.`
      : '',
  confirmLabel: 'Delete for good',
  destructive: true,
});

// ── the menu ───────────────────────────────────────────────────────────────

export type MenuAction =
  | 'open'
  | 'open-side'
  | 'new-file'
  | 'new-folder'
  | 'rename'
  | 'delete'
  | 'copy-path'
  | 'copy-relative'
  | 'reveal';

/** What the menu is for: a row of the tree, or the empty space below the rows. */
export type MenuTarget =
  { kind: 'file' | 'folder' | 'symlink'; path: string; name: string } | { kind: 'space' };

export type MenuItem = {
  action: MenuAction;
  label: string;
  /** The key shown beside it. */
  keys?: string;
  /** Off: the machine has no `files-manage`. */
  disabled: boolean;
  /** Items of one group sit together; a line parts the groups. */
  group: number;
};

/**
 * The menu's items, in VS Code's order. `manage`: the machine renames and
 * deletes (else those items are off); `side`: Open to the side is offered
 * (not on the phone); `reveal`: the Reveal item's words (This PC only).
 */
export const menuItems = (
  target: MenuTarget,
  o: { manage: boolean; side: boolean; reveal: string | null },
): MenuItem[] => {
  const off = !o.manage;
  const create: MenuItem[] = [
    { action: 'new-file', label: 'New file…', disabled: off, group: 1 },
    { action: 'new-folder', label: 'New folder…', disabled: off, group: 1 },
  ];
  if (target.kind === 'space') return create;
  const items: MenuItem[] = [];
  if (target.kind !== 'folder') {
    items.push({ action: 'open', label: 'Open', disabled: false, group: 0 });
    if (o.side)
      items.push({ action: 'open-side', label: 'Open to the side', disabled: false, group: 0 });
  }
  items.push(
    ...create,
    { action: 'rename', label: 'Rename…', keys: 'F2', disabled: off, group: 2 },
    { action: 'delete', label: 'Delete', keys: 'Del', disabled: off, group: 2 },
    { action: 'copy-path', label: 'Copy path', disabled: false, group: 3 },
    { action: 'copy-relative', label: 'Copy relative path', disabled: false, group: 3 },
  );
  if (o.reveal) items.push({ action: 'reveal', label: o.reveal, disabled: false, group: 4 });
  return items;
};
