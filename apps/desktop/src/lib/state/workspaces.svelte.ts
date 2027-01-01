import { EntryRefSchema, FILE_WATCH_MAX, type EntryRef } from '@threadgarden/protocol';
import { DiffDoc } from '../files/diff-doc.svelte';
import {
  commitOfSource,
  isDiffSource,
  isGitSource,
  type DiffSource,
  type GitDiffTarget,
} from '../files/diff-source';
import { GitDiffDoc } from '../git/git-diff-doc.svelte';
import { chatRelative, gitStatuses } from '../git/git-status.svelte';
import { FileDoc, type Ask, type Question } from '../files/file-doc.svelte';
import { FilesBrowser } from '../files/browser.svelte';
import { JumpHistory } from '../files/jump-history';
import { isUnder, movedPath } from '../files/paths';
import { supportsFiles, supportsFilesBlame, supportsFilesFormat } from '../projects';
import { quietly, type Api } from './api';
import { machineAway, type MachinesState } from './machines.svelte';
import { parseChatKey } from './refs';
import type { Scopes } from './scope';
import type { DropTarget } from '../layout/tab-drag.svelte';
import {
  checkedLayout,
  fractions,
  GROUPS_MAX,
  LayoutState,
  storedLayout,
  type Edge,
  type StoredLayout,
} from './layout.svelte';
import type { TabsState } from './tabs.svelte';

/** `uiState` key of every chat's own tabs (stored on the local service, like the chat tabs). */
export const WORKSPACES_KEY = 'workspaces';
/** A question the dialog asks: its confirm button, Cancel, and maybe a third answer. */
export type Choice = Question & { alternative?: string };
export type Answer = 'confirm' | 'alternative' | 'cancel';

/** The chat's own tab: always there (once, in any group), never closed. */
export const CHAT_TAB = 'chat';
/** Saves wait this long after the last change (a drag moves a tab many times). */
const SAVE_DELAY_MS = 300;

/**
 * A diff tab: a file the chat changed (`edited`, `sinceStart`; `path` in the
 * chat's folder), or git's view of one (`git:*`; `path` relative to the
 * repository's top, `orig` a commit's renamed file's earlier path).
 */
export type DiffTabSpec = { kind: 'diff'; path: string; source: DiffSource; orig?: string };

/**
 * A process's output tab: `key` the process's identity (its run folder and
 * entry, stable across runs), `folder` its run folder relative to the chat's
 * ('' the chat's own), `entry` what Start again starts there.
 */
export type ProcessTabSpec = {
  kind: 'process';
  key: string;
  name: string;
  folder: string;
  entry: EntryRef;
};

/** A tab of a chat's own row: the chat itself, a file, a diff of a file, or a process's output. */
export type WorkspaceTab =
  | { id: typeof CHAT_TAB; kind: 'chat' }
  | { id: string; kind: 'file'; path: string }
  | ({ id: string } & DiffTabSpec)
  | ({ id: string } & ProcessTabSpec);

/** A tab showing a file: a file or a diff (not the chat, not a process). */
export type PathTab = Extract<WorkspaceTab, { kind: 'file' | 'diff' }>;

/** A tab to open (its id follows from what it shows). */
export type NewTab = { kind: 'file'; path: string } | DiffTabSpec | ProcessTabSpec;

/** Whether a tab shows a file (has a path): a file or a diff tab. */
export const isPathTab = (t: WorkspaceTab): t is PathTab => t.kind === 'file' || t.kind === 'diff';

export type { GitDiffTarget };

/** A git diff's tab (`orig` kept for a commit's diff only). */
export const gitDiffTab = (o: GitDiffTarget): DiffTabSpec => ({
  kind: 'diff',
  path: o.path,
  ...(o.orig !== undefined && commitOfSource(o.source) !== null ? { orig: o.orig } : {}),
  source: o.source,
});

/** A git diff tab: its path is the repository's, not the chat folder's (no watch, no tree moves). */
export const isGitTab = (t: WorkspaceTab | NewTab): boolean =>
  t.kind === 'diff' && isGitSource(t.source);

/** A file or diff tab to open. */
type PathSpec = Exclude<NewTab, ProcessTabSpec>;

/** What a file or diff tab shows, without its id. */
const pathSpecOf = (t: PathTab): PathSpec =>
  t.kind === 'file'
    ? { kind: 'file', path: t.path }
    : {
        kind: 'diff',
        path: t.path,
        ...(t.orig !== undefined ? { orig: t.orig } : {}),
        source: t.source,
      };

/** What a tab shows, without its id (what is stored). */
const specOf = (t: Exclude<WorkspaceTab, { kind: 'chat' }>): NewTab =>
  t.kind === 'process'
    ? { kind: 'process', key: t.key, name: t.name, folder: t.folder, entry: t.entry }
    : pathSpecOf(t);

/** The side panel a chat shows: Activity, Tasks, Threads, Files, Git, Processes or none (one at a time). */
export type SidePanel = 'activity' | 'tasks' | 'threads' | 'files' | 'git' | 'processes' | null;

/** A rename's tab moves (`Workspace.movePaths`): the rest after the machine renamed, or all put back. */
export type TabMove = { commit: () => void; undo: () => void };

const isPanel = (v: unknown): v is SidePanel =>
  v === 'activity' ||
  v === 'tasks' ||
  v === 'threads' ||
  v === 'files' ||
  v === 'git' ||
  v === 'processes' ||
  v === null;

/** A moved chat's open files, by tab id (`Workspace.handOver`). */
type Carried = ReadonlyMap<string, FileDoc>;

/** A layout stored for a chat (kept to its tabs by `Workspace.restore`). */
type Stored = {
  tabs: NewTab[];
  /** The focused group's active tab (what builds before editor groups read). */
  active: string;
  /** #119's tabs side by side; always null now (builds before editor groups read it). */
  split: unknown;
  layout?: StoredLayout;
  focused?: string;
  /** The chat's side panel; none stored before it had one (editor follow-ups §1). */
  panel?: SidePanel;
};

const CHAT: WorkspaceTab = { id: CHAT_TAB, kind: 'chat' };

/** A tab's id: one tab per file, one per diff of it, and one per process. */
export const tabIdOf = (t: NewTab): string =>
  t.kind === 'file'
    ? `file:${t.path}`
    : t.kind === 'process'
      ? `process:${t.key}`
      : `diff:${t.source}:${t.path}`;

/** A stored process tab, or null when a field is missing or wrong. */
const storedProcessTab = (t: Record<string, unknown>): ProcessTabSpec | null => {
  const entry = EntryRefSchema.safeParse(t.entry);
  if (typeof t.key !== 'string' || t.key === '') return null;
  if (typeof t.name !== 'string' || t.name === '') return null;
  if (typeof t.folder !== 'string' || !entry.success) return null;
  return { kind: 'process', key: t.key, name: t.name, folder: t.folder, entry: entry.data };
};

/** A stored tab, or null when it isn't one (an older or damaged entry). */
const storedTab = (v: unknown): NewTab | null => {
  if (!v || typeof v !== 'object') return null;
  const t = v as Record<string, unknown>;
  if (t.kind === 'process') return storedProcessTab(t);
  if (typeof t.path !== 'string' || t.path === '') return null;
  if (t.kind === 'file') return { kind: 'file', path: t.path };
  if (t.kind !== 'diff' || !isDiffSource(t.source)) return null;
  if (isGitSource(t.source)) {
    return gitDiffTab({
      path: t.path,
      source: t.source,
      ...(typeof t.orig === 'string' && t.orig !== '' ? { orig: t.orig } : {}),
    });
  }
  return { kind: 'diff', path: t.path, source: t.source };
};

/**
 * A chat's tabs stored before editor groups (#119), as a layout: without a
 * split one group of every tab; with one, a row of groups, one tab each, the
 * focused tab's group also taking every other tab (the chat's too).
 */
const migrateSplit = (
  ids: string[],
  active: string,
  split: unknown,
): { layout: StoredLayout; focused?: string } => {
  const one = (): { layout: StoredLayout } => ({
    layout: { kind: 'group', id: 'g1', tabs: ids, active },
  });
  if (!split || typeof split !== 'object') return one();
  const s = split as Record<string, unknown>;
  if (!Array.isArray(s.tabs)) return one();
  const listed: unknown[] = s.tabs;
  const given = Array.isArray(s.sizes) ? fractions(s.sizes, listed.length) : null;
  const panes: { id: string; size: number }[] = [];
  listed.forEach((id, i) => {
    if (typeof id !== 'string' || !ids.includes(id) || panes.some((p) => p.id === id)) return;
    panes.push({ id, size: given?.[i] ?? 1 });
  });
  const kept = panes.slice(0, GROUPS_MAX);
  if (kept.length < 2) return one();
  const inSplit = kept.map((p) => p.id);
  const focused =
    typeof s.focused === 'string' && inSplit.includes(s.focused)
      ? s.focused
      : inSplit.includes(active)
        ? active
        : inSplit[0]!;
  const rest = ids.filter((id) => !inSplit.includes(id) || id === focused);
  return {
    layout: {
      kind: 'split',
      id: 's1',
      dir: 'row',
      sizes: kept.map((p) => p.size),
      children: inSplit.map((id, i) => ({
        kind: 'group',
        id: `g${i + 1}`,
        tabs: id === focused ? rest : [id],
        active: id,
      })),
    },
    focused: `g${inSplit.indexOf(focused) + 1}`,
  };
};

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The same paths, in any order. */
const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const bs = new Set(b);
  return a.length === b.length && a.every((x) => bs.has(x));
};

/** "a.ts", "a.ts and b.ts", "a.ts, b.ts and 3 more". */
export const namesText = (names: string[]): string => {
  if (names.length <= 2) return names.join(' and ');
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
};

/**
 * Lines of a file to bring into view and mark (a file opened from the chat);
 * with `column`, the cursor goes to that line and column instead (a definition).
 */
export type LineRange = { line: number; endLine?: number; column?: number };

/**
 * One chat's own tabs in editor groups (editor groups spec §1, inside a
 * chat): the Chat tab (one, never closed, in any group) and its file and diff
 * tabs. The open files' edits live here, not in the view, so they survive
 * switching tabs, moving them between groups, and switching chats.
 */
export class Workspace {
  readonly key: string;
  readonly layout: LayoutState<WorkspaceTab>;

  private readonly docs = new Map<string, FileDoc>();
  private readonly diffs = new Map<string, DiffDoc | GitDiffDoc>();
  private browser: FilesBrowser | null = null;
  /** The paths last sent in `files.watch`. */
  watched: string[] = [];
  /** The Changed list's paths last sent in `files.watch` (`changed`). */
  watchedListed: string[] = [];
  /**
   * The chat's way back and forward through its jumps to definitions: here,
   * so it outlives the chat view (made again on each chat-tab switch).
   */
  readonly jumps = new JumpHistory();
  /** Its side panel (`WorkspacesState.panelOf`); undefined until it has one. */
  panel = $state<SidePanel | undefined>(undefined);
  /**
   * Its default panel came out as Activity once (`ChatView`): it stays so,
   * however its work comes and goes, until the chat has a panel of its own.
   * Not saved.
   */
  activityLatched = $state(false);
  /** The Processes panel's config files, watched while it shows; `onChange` hears of a change. */
  private processFiles: { paths: readonly string[]; onChange: () => void } | null = null;

  constructor(
    key: string,
    private readonly owner: WorkspacesState,
  ) {
    this.key = key;
    this.layout = new LayoutState<WorkspaceTab>({
      initial: CHAT,
      onChange: (persist) => {
        if (persist) this.owner.changed(this, { watch: false });
      },
    });
  }

  get machineId(): string {
    return parseChatKey(this.key)?.machineId ?? '';
  }

  get sessionId(): string {
    return parseChatKey(this.key)?.sessionId ?? this.key;
  }

  /** Every tab, group by group in reading order. */
  get tabs(): WorkspaceTab[] {
    return this.layout.tabs;
  }

  /** The focused group's active tab: the one Ctrl+W, Ctrl+Tab and Ctrl+S act on. */
  get active(): string {
    return this.layout.active ?? CHAT_TAB;
  }

  /** The Files panel's tree and changes for this chat. */
  get files(): FilesBrowser {
    return (this.browser ??= new FilesBrowser({
      api: () => this.owner.apiFor(this.machineId),
      sessionId: this.sessionId,
      onListed: () => this.owner.syncWatch(this),
      // What the chat changed was asked again (a turn ended, a change on disk,
      // Refresh): it may have committed.
      onChanges: () => this.refreshBlame(),
    }));
  }

  /** Asks again for the blame of every open file that has it (a commit may have changed it). */
  refreshBlame = (): void => {
    for (const doc of this.docs.values()) doc.refreshBlame();
  };

  /**
   * Where a file opened from the chat goes: the most recently focused group
   * that isn't the chat's own; null when there is none.
   */
  get lastEditorGroup(): string | null {
    const chat = this.layout.groupOf(CHAT_TAB);
    return this.layout.recentGroup((g) => g.id !== chat);
  }

  /**
   * Opens a tab in the focused group (or `group`), or brings forward the one
   * showing the same thing wherever it is, and returns its id.
   */
  open = (tab: NewTab, o: { group?: string } = {}): string => {
    const id = tabIdOf(tab);
    if (!this.layout.has(id)) {
      this.add(tab);
      this.layout.open({ id, ...tab }, { group: o.group });
      this.owner.syncWatch(this);
    } else {
      this.layout.activate(id);
    }
    return id;
  };

  /**
   * Opens a file or diff from the chat (a suggestion, a path, the Files
   * panel): in the last editor group, else as a new tab in the chat's group;
   * a tab already open comes forward where it is. `at`: lines to show.
   */
  openFromChat = (tab: NewTab, at?: LineRange): string => {
    const id = this.open(tab, { group: this.lastEditorGroup ?? this.layout.groupOf(CHAT_TAB)! });
    const doc = at && tab.kind === 'file' ? this.docs.get(id) : undefined;
    if (at && doc) {
      if (at.column !== undefined) doc.revealAt(at.line, at.column);
      else doc.revealLines(at.line, at.endLine);
    }
    return id;
  };

  /** Shows a tab in its group, which takes the focus. */
  activate = (id: string): void => {
    this.layout.activate(id);
  };

  /** Closes a tab, asking first when it has unsaved edits; false when it stays. */
  close = (id: string): Promise<boolean> => this.closeMany([id]);

  /** The other tabs of `id`'s group close (the chat's stays). */
  closeOthers = (id: string): Promise<boolean> =>
    this.closeMany(this.groupIds(id).filter((x) => x !== id));

  /** The tabs after `id` in its group close. */
  closeToRight = (id: string): Promise<boolean> => {
    const ids = this.groupIds(id);
    return this.closeMany(ids.slice(ids.indexOf(id) + 1));
  };

  /** Moves a tab to `index` in its group (Ctrl+Shift+Left/Right). */
  reorder = (id: string, index: number): void => {
    const g = this.layout.groupOf(id);
    if (g !== null) this.layout.move(id, { group: g, index });
  };

  /** "Split right / down" (a tab's menu): the tab into a new group beside its own. */
  splitTab = (id: string, edge: Edge): void => {
    const g = this.layout.groupOf(id);
    if (g !== null) this.layout.split(id, g, edge);
  };

  /** "Move to group" (a tab's menu). */
  moveToGroup = (id: string, group: string): void => this.layout.move(id, { group });

  /** A dragged tab dropped (see `TabDrag`). */
  drop = (id: string, target: DropTarget): void => this.layout.drop(id, target);

  /** The tab has unsaved edits. */
  dirty = (id: string): boolean => this.docs.get(id)?.dirty === true;

  /** A file tab's file. */
  doc = (id: string): FileDoc | undefined => this.docs.get(id);

  /** A diff tab's diff (a git one for a `git:*` source). */
  diff = (id: string): DiffDoc | GitDiffDoc | undefined => this.diffs.get(id);

  /**
   * Opens a git diff from the Git panel (`path` relative to the repository's
   * top) as `openFromChat` opens a tab; returns its id.
   */
  openGitDiff = (o: GitDiffTarget): string => this.openFromChat(gitDiffTab(o));

  /** The open files with unsaved edits. */
  unsaved = (): FileDoc[] => [...this.docs.values()].filter((d) => d.dirty);

  /** The paths (in the chat's folder) the open tabs show, once each; git diffs' aren't. */
  paths = (): string[] => [
    ...new Set(this.tabs.flatMap((t) => (!isPathTab(t) || isGitTab(t) ? [] : [t.path]))),
  ];

  /**
   * A rename in the Files tree, its tabs first: the tabs of `from`, or of a
   * file under it, show the same place under `to`; a file tab keeps its
   * edits, cursor and scroll, and saves to the new path. Every new place is
   * worked out before anything changes: one landing on an open tab with
   * unsaved edits, or on a tab that is moving too, stops it all (`blocked`,
   * that tab's path). The tabs whose new place is free move at once (the
   * machine's notice that the old path is gone then finds none); one whose
   * new place holds a tab (a file deleted on disk, no edits) waits for
   * `commit`, after the machine renamed, and that tab gives way then (one
   * edited meanwhile stays, the moving tab left at its old path). `undo`
   * (the rename failed) puts back exactly what moved. Remembered.
   */
  movePaths = (from: string, to: string): TabMove | { blocked: string } => {
    const moves: { id: string; tab: PathSpec; nextId: string; next: PathSpec }[] = [];
    for (const t of this.tabs) {
      if (!isPathTab(t)) continue;
      const at = this.treePathOf(t);
      const path = at === null ? null : movedPath(at, from, to);
      if (path === null || path === at) continue;
      const tab = pathSpecOf(t);
      const next: PathSpec = { ...tab, path: this.repoPathOf(t, path) };
      moves.push({ id: t.id, tab, nextId: tabIdOf(next), next });
    }
    const moving = new Set(moves.map((m) => m.id));
    for (const m of moves) {
      if (this.layout.has(m.nextId) && (moving.has(m.nextId) || this.dirty(m.nextId))) {
        return { blocked: m.next.path };
      }
    }
    const now = moves.filter((m) => !this.layout.has(m.nextId));
    const later = moves.filter((m) => this.layout.has(m.nextId));
    for (const m of now) this.retarget(m.id, m.nextId, m.next);
    if (now.length > 0) this.owner.changed(this);
    return {
      commit: () => {
        for (const m of later) {
          // Edited meanwhile: that tab stays, and so does the one that would replace it.
          if (this.dirty(m.nextId)) continue;
          this.docs.delete(m.nextId);
          this.diffs.delete(m.nextId);
          this.retarget(m.id, m.nextId, m.next);
          this.docs.get(m.nextId)?.arrived();
        }
        if (later.length > 0) this.owner.changed(this);
      },
      undo: () => {
        for (const m of [...now].reverse()) this.retarget(m.nextId, m.id, m.tab);
        if (now.length > 0) this.owner.changed(this);
      },
    };
  };

  /** Tab `id` shows `next` (its id `nextId`), a file tab with its doc and edits. */
  private retarget = (id: string, nextId: string, next: PathSpec): void => {
    this.layout.replace(id, { id: nextId, ...next });
    if (next.kind === 'file') {
      const doc = this.docs.get(id);
      this.docs.delete(id);
      if (doc) {
        doc.renamed(next.path);
        this.docs.set(nextId, doc);
      }
    } else {
      this.diffs.delete(id);
      this.add(next);
    }
  };

  /** The chat's folder in its repository, once git said (`git.status`); null before, or with no git. */
  private get chatPrefix(): string | null {
    return gitStatuses.find(this.key)?.status?.chatPrefix ?? null;
  }

  /**
   * The path a tab shows in the chat's folder: a git diff's repository path
   * made relative to the folder; null for one outside it, or before git said
   * where the folder is.
   */
  chatPathOf = (t: PathTab): string | null => {
    if (!isGitTab(t)) return t.path;
    const prefix = this.chatPrefix;
    return prefix === null ? null : chatRelative(prefix, t.path) || null;
  };

  /**
   * The path a tab follows when the Files tree renames or deletes: its own;
   * for a git diff only an unstaged one's (it shows the file on disk), the
   * staged and commit ones stay as git keeps them.
   */
  private treePathOf = (t: PathTab): string | null =>
    !isGitTab(t) || (t.kind === 'diff' && t.source === 'git:unstaged') ? this.chatPathOf(t) : null;

  /** A tab's path for `chatPath` (in the chat's folder): a git diff's back in the repository's terms. */
  private repoPathOf = (t: PathTab, chatPath: string): string => {
    if (!isGitTab(t)) return chatPath;
    const prefix = this.chatPrefix ?? '';
    return prefix === '' ? chatPath : `${prefix}/${chatPath}`;
  };

  /** Sends the watch again, whatever was said (a renamed folder's files can be watched now). */
  watchAgain = (): void => this.owner.syncWatch(this, true);

  /** The paths of the tabs showing `path` or a file under it, once each, with unsaved edits or not. */
  pathsUnder = (path: string): { path: string; dirty: boolean }[] => {
    const out = new Map<string, boolean>();
    for (const t of this.tabs) {
      if (!isPathTab(t) || isGitTab(t) || !isUnder(t.path, path)) continue;
      out.set(t.path, (out.get(t.path) ?? false) || this.dirty(t.id));
    }
    return [...out].map(([p, dirty]) => ({ path: p, dirty }));
  };

  /** The tabs showing `path` or a file under it close, without asking (it was deleted). */
  closePaths = (path: string): void => {
    const gone = this.tabs
      .filter((t) => {
        const at = isPathTab(t) ? this.treePathOf(t) : null;
        return at !== null && isUnder(at, path);
      })
      .map((t) => t.id);
    if (gone.length === 0) return;
    this.layout.close(gone);
    for (const id of gone) {
      this.docs.delete(id);
      this.diffs.delete(id);
    }
    this.owner.changed(this);
  };

  /**
   * The files watched without a tab: the Processes panel's config files and
   * the ones the Files panel lists as changed, those no tab shows, as many as a
   * watch holds.
   */
  listed = (): string[] => {
    const open = new Set(this.paths());
    const room = Math.max(0, FILE_WATCH_MAX - open.size);
    const more = [...(this.processFiles?.paths ?? []), ...(this.browser?.listed() ?? [])];
    return [...new Set(more)].filter((p) => !open.has(p)).slice(0, room);
  };

  /**
   * The Processes panel shows: `paths` (in the chat's folder, there or not)
   * are watched, and a change to one calls `onChange`, until the returned
   * function lets go.
   */
  watchProcessFiles = (paths: readonly string[], onChange: () => void): (() => void) => {
    const mine = { paths, onChange };
    this.processFiles = mine;
    this.owner.syncWatch(this);
    return () => {
      if (this.processFiles !== mine) return;
      this.processFiles = null;
      this.owner.syncWatch(this);
    };
  };

  /** The chat's machine connected (again): its files are read, or checked against the files there. */
  reconnected = (): void => {
    for (const d of this.docs.values()) void d.reconnected();
    for (const d of this.diffs.values()) void d.reconnected();
  };

  /** The tabs whose file changed on disk. */
  diskChanged = (path: string, version: string | null): void => {
    for (const t of this.tabs) {
      // A git diff follows the chat's git status instead (`GitDiffDoc`).
      if (!isPathTab(t) || isGitTab(t) || t.path !== path) continue;
      if (t.kind === 'file') this.docs.get(t.id)?.diskChanged(version);
      else {
        const d = this.diffs.get(t.id);
        if (d instanceof DiffDoc) void d.reloadCurrent();
      }
    }
    // The file may be back as it was, or changed now: the Files panel's lists catch up.
    this.browser?.diskChanged();
    if (this.processFiles?.paths.includes(path)) this.processFiles.onChange();
  };

  /** The open files (with their unsaved edits), for the chat's workspace on another machine. */
  handOver = (): Carried => new Map(this.docs);

  /**
   * Adds stored tabs to these (a chat moved where it already had tabs): the
   * tabs here stay where they are, with their edits (`carried`'s, when only
   * those have any); the others join the focused group, with `carried`'s
   * files, and the stored active tab is shown.
   */
  adopt = (s: Stored, carried?: Carried): void => {
    for (const t of s.tabs) {
      const id = tabIdOf(t);
      if (this.layout.has(id)) {
        const mine = carried?.get(id);
        if (mine?.dirty && !this.docs.get(id)?.dirty) this.add(t, carried);
        continue;
      }
      this.add(t, carried);
      this.layout.open({ id, ...t }, { background: true });
    }
    if (this.layout.has(s.active)) this.layout.activate(s.active);
    if (s.panel !== undefined) this.panel = s.panel;
  };

  /**
   * Restores stored tabs (no save). A layout from before editor groups
   * (#119's split) becomes a row of groups; a damaged one keeps what it can,
   * every listed tab in some group and the Chat tab once (Review Focus 2).
   * `carried`: the files of a chat that moved here, kept with their edits.
   */
  restore = (s: Stored, carried?: Carried): void => {
    if (s.panel !== undefined) this.panel = s.panel;
    const byId = new Map<string, WorkspaceTab>([[CHAT_TAB, CHAT]]);
    for (const t of s.tabs) {
      const id = tabIdOf(t);
      if (byId.has(id)) continue;
      byId.set(id, { id, ...t });
      this.add(t, carried);
    }
    const ids = [...byId.keys()];
    const given = s.layout
      ? { layout: s.layout, focused: s.focused }
      : migrateSplit(ids, byId.has(s.active) ? s.active : CHAT_TAB, s.split);
    const root = checkedLayout<WorkspaceTab>(given.layout, (id) => byId.get(id) ?? null) ?? {
      kind: 'group',
      id: 'g1',
      tabs: [CHAT],
      active: CHAT_TAB,
    };
    this.layout.set(root, typeof given.focused === 'string' ? given.focused : undefined);
    // Tabs in no group (the Chat tab too, if the layout lost it): the focused group's.
    const focused = this.layout.focused;
    for (const [id, tab] of byId) {
      if (!this.layout.has(id))
        this.layout.open(tab, {
          group: focused,
          index: id === CHAT_TAB ? 0 : undefined,
          background: true,
        });
    }
  };

  /** What is stored; null when only the Chat tab is open and it has no panel yet. */
  stored = (): Stored | null =>
    this.tabs.length <= 1
      ? this.panel === undefined
        ? null
        : { tabs: [], active: CHAT_TAB, split: null, panel: this.panel }
      : {
          tabs: this.tabs.flatMap((t): NewTab[] => (t.kind === 'chat' ? [] : [specOf(t)])),
          active: this.active,
          split: null,
          layout: storedLayout(this.layout.root),
          focused: this.layout.focused,
          ...(this.panel === undefined ? {} : { panel: this.panel }),
        };

  /** The ids of the tabs in `id`'s group. */
  private groupIds = (id: string): string[] => {
    const g = this.layout.groupOf(id);
    return g === null ? [] : this.layout.group(g)!.tabs.map((t) => t.id);
  };

  /** Makes a tab's file or diff; a file carried from the chat's other machine is read and saved here now. */
  private add = (t: NewTab, carried?: Carried): void => {
    // A process's output is the machine's (`ProcessesState`), held by its tab's view.
    if (t.kind === 'process') return;
    const id = tabIdOf(t);
    const api = () => this.owner.apiFor(this.machineId);
    const doc = t.kind === 'file' ? carried?.get(id) : undefined;
    if (doc) {
      doc.moveTo({
        api,
        canFormat: () => this.owner.formats(this.machineId),
        canBlame: () => this.owner.blames(this.machineId),
      });
      this.docs.set(id, doc);
    } else if (t.kind === 'file') {
      this.docs.set(
        id,
        new FileDoc({
          api,
          sessionId: this.sessionId,
          path: t.path,
          ask: this.owner.ask,
          canFormat: () => this.owner.formats(this.machineId),
          canBlame: () => this.owner.blames(this.machineId),
          formatOnSave: this.owner.formatOnSave,
        }),
      );
    } else if (isGitSource(t.source)) {
      this.diffs.set(
        id,
        new GitDiffDoc({
          api,
          sessionId: this.sessionId,
          chatKey: this.key,
          path: t.path,
          source: t.source,
          ...(t.orig !== undefined ? { orig: t.orig } : {}),
          ask: this.owner.ask,
        }),
      );
    } else {
      this.diffs.set(
        id,
        new DiffDoc({ api, sessionId: this.sessionId, path: t.path, source: t.source }),
      );
    }
  };

  private closeMany = async (ids: string[]): Promise<boolean> => {
    const closing = ids.filter((id) => id !== CHAT_TAB && this.layout.has(id));
    if (closing.length === 0) return false;
    const unsaved = closing.map((id) => this.docs.get(id)).filter((d) => d?.dirty) as FileDoc[];
    if (unsaved.length > 0 && !(await this.owner.confirmDiscard(unsaved))) return false;
    // Asked meanwhile: only what is still open goes.
    const gone = closing.filter((id) => this.layout.has(id));
    this.layout.close(gone);
    for (const id of gone) {
      this.docs.delete(id);
      this.diffs.delete(id);
    }
    this.owner.changed(this);
    return true;
  };
}

export type WorkspacesOptions = {
  /** The client of a chat's machine; null while it isn't connected. */
  apiFor: (machineId: string) => Api | null;
  /**
   * The machine's client even while it is away, to hear it connect (default:
   * `apiFor`); null when there is none yet.
   */
  clientFor?: (machineId: string) => Api | null;
  /** The machine serves `files.*` (protocol 17). */
  supports?: (machineId: string) => boolean;
  /** The machine formats files (`files-format`); default: no. */
  formats?: (machineId: string) => boolean;
  /** The machine blames files (`files-blame`); default: no. */
  blames?: (machineId: string) => boolean;
  /** Saving formats first (the setting); default: yes. */
  formatOnSave?: () => boolean;
  /** How a question is asked; default: the app's dialog (`question`). */
  ask?: Ask;
  saveDelayMs?: number;
};

/**
 * Every open chat's own tabs (the second row), remembered per chat on the
 * local service (`uiState`), and dropped with the chat's tab. Watches the
 * files the tabs show (`files.watch`) and hands each change on disk
 * (`files.changed`) to them.
 */
export class WorkspacesState {
  restored = $state(false);
  /** The question on screen (an unsaved-edits confirmation), answered by `answer`. */
  question = $state<Choice | null>(null);

  private readonly all = new Map<string, Workspace>();
  private local: Api | null = null;
  private opts: WorkspacesOptions = { apiFor: () => null };
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly listening = new WeakSet<Api>();
  private pendingAnswer: ((a: Answer) => void) | null = null;

  init = (local: Api, opts: WorkspacesOptions): void => {
    this.local = local;
    this.opts = opts;
  };

  apiFor = (machineId: string): Api | null => this.opts.apiFor(machineId);

  /** The machine formats files (format on save, Shift+Alt+F). */
  formats = (machineId: string): boolean => this.opts.formats?.(machineId) ?? false;

  /** The machine blames files (the editor's blame). */
  blames = (machineId: string): boolean => this.opts.blames?.(machineId) ?? false;

  /** Saving a file formats it first. */
  formatOnSave = (): boolean => this.opts.formatOnSave?.() ?? true;

  /** Asks the user (the dialog, or the injected `ask`). */
  ask: Ask = (q) => (this.opts.ask ? this.opts.ask(q) : this.pose(q).then((a) => a === 'confirm'));

  /** Asks with a third answer (`alternative`, beside the confirm button and Cancel). */
  choose = (q: Choice): Promise<Answer> => this.pose(q);

  private pose = (q: Choice): Promise<Answer> => {
    this.pendingAnswer?.('cancel');
    this.question = q;
    return new Promise((resolve) => (this.pendingAnswer = resolve));
  };

  /** The dialog's answer to `question`: its confirm button (true), Cancel (false) or the alternative. */
  answer = (a: boolean | 'alternative'): void => {
    const resolve = this.pendingAnswer;
    this.pendingAnswer = null;
    this.question = null;
    resolve?.(a === true ? 'confirm' : a === false ? 'cancel' : 'alternative');
  };

  /**
   * Before a chat moves to another machine: its unsaved files are saved
   * (where they are), or go along unsaved, as the user says; false: Cancel,
   * or a save that didn't go through (its tab says why).
   */
  beforeMove = (
    chatKey: string,
    machineName: string,
    targetName: string,
  ): true | Promise<boolean> => {
    const docs = this.all.get(chatKey)?.unsaved() ?? [];
    return docs.length === 0 || this.saveBeforeMove(docs, machineName, targetName);
  };

  private saveBeforeMove = async (
    docs: FileDoc[],
    machineName: string,
    targetName: string,
  ): Promise<boolean> => {
    const names = docs.map((d) => d.name);
    const answer = await this.choose({
      title:
        docs.length === 1
          ? `Save ${names[0]} before moving?`
          : `Save ${docs.length} files before moving?`,
      description: `Your changes to ${namesText(names)} aren't saved. Saving writes them on ${machineName}. Moving without saving keeps them in their tabs, unsaved, to save on ${targetName}.`,
      confirmLabel: 'Save and move',
      alternative: 'Move without saving',
    });
    if (answer === 'cancel') return false;
    if (answer === 'alternative') return true;
    for (const d of docs) if (!(await d.save())) return false;
    return true;
  };

  /** "Close without saving?" for these files; true to go ahead. */
  confirmDiscard = (docs: FileDoc[]): Promise<boolean> => {
    const names = docs.map((d) => d.name);
    return this.ask({
      title:
        docs.length === 1
          ? `Close ${names[0]} without saving?`
          : `Close ${docs.length} files without saving?`,
      description: `Your changes to ${namesText(names)} will be lost.`,
      confirmLabel: 'Close without saving',
      destructive: true,
    });
  };

  /**
   * Before chat tabs close (`TabsState`'s guard): true when none of their
   * files has unsaved edits, else the user's answer.
   */
  guardChats = (chatKeys: string[]): boolean | Promise<boolean> => {
    const docs = this.unsaved(chatKeys);
    if (docs.length === 0) return true;
    return this.ask({
      title:
        chatKeys.length === 1
          ? 'Close this chat with unsaved files?'
          : 'Close these chats with unsaved files?',
      description: `Your changes to ${namesText(docs.map((d) => d.name))} will be lost.`,
      confirmLabel: 'Close without saving',
      destructive: true,
    });
  };

  /** A chat's workspace (made on first use). */
  of = (chatKey: string): Workspace => {
    let w = this.all.get(chatKey);
    if (!w) {
      w = new Workspace(chatKey, this);
      this.all.set(chatKey, w);
    }
    this.listen(w.machineId);
    return w;
  };

  /**
   * The side panel chat `chatKey` shows (editor follow-ups §1): its own
   * choice, or with none yet `last`, the panel chosen most recently anywhere.
   */
  panelOf = (chatKey: string, last: SidePanel): SidePanel => {
    // Made if need be: a view reading it follows the choice once there is one.
    const own = this.of(chatKey).panel;
    return own === undefined ? last : own;
  };

  /**
   * Chat `chatKey` shows `panel` (none: null), remembered with its tabs.
   * `from.shown`: the chats on screen; those with no choice yet keep showing
   * `from.last` (the choice this one replaces), so a chat beside it never
   * changes. Chats not on screen keep following the last choice: a user who
   * never splits sees one panel setting, as before.
   */
  setPanel = (
    chatKey: string,
    panel: SidePanel,
    from?: { last: SidePanel | ((key: string) => SidePanel); shown: readonly string[] },
  ): void => {
    for (const key of from?.shown ?? []) {
      if (key === chatKey) continue;
      const w = this.of(key);
      if (w.panel === undefined)
        w.panel = typeof from!.last === 'function' ? from!.last(key) : from!.last;
    }
    this.of(chatKey).panel = panel;
    this.scheduleSave();
  };

  /** A chat's workspace when it has one (none made). */
  find = (chatKey: string): Workspace | undefined => this.all.get(chatKey);

  /** The chats (by key) whose files have unsaved edits, those files. */
  unsaved = (chatKeys: readonly string[]): FileDoc[] =>
    chatKeys.flatMap((k) => this.all.get(k)?.unsaved() ?? []);

  /** Every open file with unsaved edits. */
  anyUnsaved = (): boolean => [...this.all.values()].some((w) => w.unsaved().length > 0);

  /** The names of the files with unsaved edits, every chat's. */
  unsavedNames = (): string[] =>
    [...this.all.values()].flatMap((w) => w.unsaved().map((d) => d.name));

  /**
   * Before the app quits (the tray's Quit) or restarts to update: true at once
   * when nothing is unsaved, else the user's answer.
   */
  confirmQuit = (reason: 'quit' | 'update' = 'quit'): true | Promise<boolean> => {
    const names = this.unsavedNames();
    if (names.length === 0) return true;
    const lost = `Your changes to ${namesText(names)} will be lost.`;
    return this.ask(
      reason === 'quit'
        ? {
            title: 'Quit with unsaved files?',
            description: lost,
            confirmLabel: 'Quit without saving',
            destructive: true,
          }
        : {
            title: 'Update with unsaved files?',
            description: `Threadgarden restarts to update. ${lost}`,
            confirmLabel: 'Update without saving',
            destructive: true,
          },
    );
  };

  /** Keeps the workspaces of these chats only (the others' tabs closed). */
  keep = (chatKeys: readonly string[]): void => {
    const keys = new Set(chatKeys);
    let dropped = false;
    for (const [k, w] of this.all) {
      if (keys.has(k)) continue;
      if (w.watched.length + w.watchedListed.length > 0) this.sendWatch(w, [], []);
      this.all.delete(k);
      this.statuses.delete(k);
      dropped = true;
    }
    if (dropped) this.scheduleSave();
  };

  /** The chat `from` is now `to` (moved to another machine): its tabs follow. */
  retarget = (from: string, to: string): void => {
    const w = this.all.get(from);
    if (!w || from === to) return;
    const s = w.stored();
    this.all.delete(from);
    this.statuses.delete(from);
    if (s) {
      // Its files come along with their unsaved edits, read and saved on the
      // new machine now. Tabs it already has there stay (with their edits);
      // the new machine is told which files to watch (the old one let go with
      // the move).
      const carried = w.handOver();
      const there = this.all.get(to);
      const moved = there ?? this.of(to);
      if (there) there.adopt(s, carried);
      else moved.restore(s, carried);
      this.syncWatch(moved);
    }
    this.scheduleSave();
  };

  restore = async (): Promise<void> => {
    if (!this.local) return;
    try {
      const { value } = await this.local.request('uiState.get', { key: WORKSPACES_KEY });
      if (value && typeof value === 'object') {
        for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
          if (!parseChatKey(key) || !raw || typeof raw !== 'object') continue;
          const r = raw as Record<string, unknown>;
          const tabs = Array.isArray(r.tabs)
            ? r.tabs.map(storedTab).filter((t): t is NewTab => t !== null)
            : [];
          const panel = 'panel' in r && isPanel(r.panel) ? r.panel : undefined;
          if (tabs.length === 0) {
            // Only its panel: the tabs stay as they are.
            if (panel !== undefined) this.of(key).panel = panel;
            continue;
          }
          const w = this.of(key);
          w.restore({
            tabs,
            active: typeof r.active === 'string' ? r.active : CHAT_TAB,
            split: r.split ?? null,
            layout: r.layout as StoredLayout | undefined,
            focused: typeof r.focused === 'string' ? r.focused : undefined,
            panel,
          });
          this.syncWatch(w);
        }
      }
    } catch {
      // No file tabs: they are a convenience.
    }
    this.restored = true;
  };

  /**
   * Registers the machine's change notices, and sends the watch again when
   * the service may have let go of it: after a reconnect, and when a chat
   * ended, was archived or came back, or is live again (the service drops a
   * chat's watches then).
   */
  listen = (machineId: string): void => {
    const api = (this.opts.clientFor ?? this.opts.apiFor)(machineId);
    if (!api || this.listening.has(api)) return;
    this.listening.add(api);
    api.on('files.changed', (e) => {
      this.all.get(`${machineId}/${e.sessionId}`)?.diskChanged(e.path, e.version);
    });
    // Connected (again): every open file there is watched, whatever was said
    // before, and read again (it may have changed meanwhile, or never been read).
    api.onOpen(() => {
      for (const w of this.all.values()) {
        if (w.machineId !== machineId) continue;
        const said = w.watched.length + w.watchedListed.length;
        if (said + w.paths().length + w.listed().length > 0) this.syncWatch(w, true);
        w.reconnected();
      }
    });
    api.on('sessions.changed', (e) => {
      for (const id of e.sessionIds) this.rewatch(`${machineId}/${id}`);
    });
    api.on('chat.status', (e) => {
      const key = `${machineId}/${e.sessionId}`;
      if (!this.all.has(key)) return;
      const was = this.statuses.get(key);
      this.statuses.set(key, e.status);
      if (e.status === 'working' && was !== 'working') this.rewatch(key);
    });
  };

  /** By chat key: the last `chat.status` heard (a chat live again starts working). */
  private readonly statuses = new Map<string, string>();
  /** Chats whose watch goes again at the end of this task (one `files.watch` each). */
  private readonly rewatching = new Set<string>();

  private rewatch = (chatKey: string): void => {
    const watching = this.all.get(chatKey);
    if (!watching || watching.watched.length + watching.watchedListed.length === 0) return;
    if (this.rewatching.size === 0) {
      queueMicrotask(() => {
        const keys = [...this.rewatching];
        this.rewatching.clear();
        for (const k of keys) {
          const w = this.all.get(k);
          if (w && w.watched.length + w.watchedListed.length > 0) {
            this.sendWatch(w, w.watched, w.watchedListed);
          }
        }
      });
    }
    this.rewatching.add(chatKey);
  };

  /** A machine's client may be there now: its open files are watched (it connected already) or will be. */
  listenFor = (machineId: string): void => {
    this.listen(machineId);
    for (const w of this.all.values()) if (w.machineId === machineId) this.syncWatch(w);
  };

  /** A workspace's tabs changed: saved, and the files it watches follow. */
  changed = (w: Workspace, o: { watch?: boolean } = {}): void => {
    if (o.watch !== false) this.syncWatch(w);
    this.scheduleSave();
  };

  /** Sends `files.watch` when the paths the tabs show or the Files panel lists changed (or `force`). */
  syncWatch = (w: Workspace, force = false): void => {
    const paths = w.paths();
    const listed = w.listed();
    if (!force && sameList(paths, w.watched) && sameSet(listed, w.watchedListed)) return;
    this.sendWatch(w, paths, listed);
  };

  /** Sends `files.watch`; not recorded as said unless it went (the machine away: once it connects). */
  private sendWatch = (w: Workspace, paths: string[], listed: string[]): void => {
    this.listen(w.machineId);
    if (this.opts.supports && !this.opts.supports(w.machineId)) return;
    const api = this.opts.apiFor(w.machineId);
    if (!api) return;
    w.watched = paths;
    w.watchedListed = listed;
    quietly(
      api.request('files.watch', {
        sessionId: w.sessionId,
        paths,
        ...(listed.length > 0 ? { changed: listed } : {}),
      }),
    );
  };

  private scheduleSave = (): void => {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(this.save, this.opts.saveDelayMs ?? SAVE_DELAY_MS);
  };

  /** Saves at once what waits for the delay (the page is going away). */
  flush = (): void => {
    if (this.saveTimer !== undefined) this.save();
  };

  private save = (): void => {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.local) return;
    const value: Record<string, Stored> = {};
    for (const [k, w] of this.all) {
      const s = w.stored();
      if (s) value[k] = s;
    }
    quietly(this.local.request('uiState.set', { key: WORKSPACES_KEY, value }));
  };
}

/**
 * Wires the workspaces the way the app runs them: each chat's files on its
 * machine (none while it is away), closing a chat tab asks about its unsaved
 * files, and a closed chat's tabs are forgotten.
 */
export const wireWorkspaces = (
  w: WorkspacesState,
  d: {
    local: Api;
    tabs: TabsState;
    scopes: Pick<Scopes, 'get'>;
    machines: Pick<MachinesState, 'get' | 'onAdded'>;
    /** "Format files on save" (on without it). */
    settings?: { readonly formatOnSave: boolean };
  },
): void => {
  w.init(d.local, {
    apiFor: (id) => (machineAway(d.machines, id) ? null : (d.scopes.get(id)?.api ?? null)),
    clientFor: (id) => d.scopes.get(id)?.api ?? null,
    supports: (id) => supportsFiles(d.machines.get(id)),
    formats: (id) => supportsFilesFormat(d.machines.get(id)),
    blames: (id) => supportsFilesBlame(d.machines.get(id)),
    formatOnSave: () => d.settings?.formatOnSave ?? true,
  });
  // A machine paired (or listed) after its chats' tabs came back: heard from once its client is there.
  d.machines.onAdded((m) => queueMicrotask(() => w.listenFor(m.id)));
  d.tabs.setGuard(w.guardChats, w.retarget);
  d.tabs.subscribe(() => {
    if (d.tabs.restored && w.restored) w.keep(d.tabs.open);
  });
};

export const workspaces = new WorkspacesState();
