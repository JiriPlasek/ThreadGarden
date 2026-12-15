<script lang="ts">
  import { FILES_ERRORS, type ChangedFile, type MachineInfo } from '@threadgarden/protocol';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import EyeIcon from '@lucide/svelte/icons/eye';
  import EyeOffIcon from '@lucide/svelte/icons/eye-off';
  import FilePlusIcon from '@lucide/svelte/icons/file-plus';
  import FileSymlinkIcon from '@lucide/svelte/icons/file-symlink';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import FolderPlusIcon from '@lucide/svelte/icons/folder-plus';
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import SearchIcon from '@lucide/svelte/icons/search';
  import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
  import XIcon from '@lucide/svelte/icons/x';
  import { tick, untrack, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import FileTypeIcon from '#lib/components/files/FileTypeIcon.svelte';
  import FileTreeMenu from '#lib/components/files/FileTreeMenu.svelte';
  import {
    absolutePath,
    binLabel,
    binRefusal,
    closeTabsUnder,
    deleteQuestion,
    refusedQuestion,
    existsText,
    isUnder,
    manageUpdateText,
    menuItems,
    nameProblem,
    retargetTabs,
    revealLabel,
    tabsUnder,
    type MenuAction,
    type MenuTarget,
  } from '#lib/components/files/file-actions.js';
  import { fullTime } from '#lib/format/time.js';
  import { matchRows, type TreeRow } from '#lib/files/browser.svelte.js';
  import { UNREACHABLE, type FileProblem } from '#lib/files/file-doc.svelte.js';
  import { fileProblemText } from '#lib/files/messages.js';
  import { gitStatusFor, markVisible } from '#lib/git/git-status.svelte.js';
  import {
    foldersWithChanges,
    markTitle,
    statusByPath,
    TONE_CLASS,
    type GitMarker,
  } from '#lib/git/tree-status.js';
  import { baseName, joinPath, parentOf } from '#lib/files/paths.js';
  import { copyText } from '#lib/native.js';
  import { notSupportedText, RequestError } from '#lib/service/client.js';
  import { shortcut } from '#lib/shortcuts.js';
  import type { ChatState } from '#lib/state/chats.svelte.js';
  import { useApp, useScope } from '#lib/state/context.js';
  import { isPathTab, type NewTab, type Workspace } from '#lib/state/workspaces.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * The Files panel beside a chat (files in a chat, spec "Files panel"), in
   * the Activity panel's place: what the chat changed at the top (its own
   * edits, and since it started when its folder is a git repo), then its
   * folder as a tree, a folder listed as it opens. Ignored entries hide
   * unless Show hidden. The filter finds files by name across the folder.
   * The tree is one tab stop: arrows move, Right/Left open and close a
   * folder, Enter opens. On the phone it is a full-screen sheet.
   *
   * File actions (`files-manage`): the tree's menu (right-click, Shift+F10,
   * the context-menu key; a long press on the phone), F2 renames and Del
   * deletes the focused row, and the header's New file and New folder. Names
   * are typed in place; this chat's tabs follow a rename and close on a
   * delete, after a confirm that names their unsaved edits.
   */
  let {
    workspace,
    chat,
    cwd,
    supported,
    away,
    machineName,
    manageable = false,
    machine,
    onReveal,
    overlay = false,
    sheet = false,
    element = $bindable(null),
    onOpen,
    onClose,
  }: {
    workspace: Workspace;
    chat: ChatState;
    /** The chat's folder (for the filter's search). */
    cwd: string;
    /** The chat's machine has the files methods. */
    supported: boolean;
    /** The chat's machine is away: nothing to list. */
    away: boolean;
    machineName: string;
    /** The chat's machine renames, deletes and makes folders (`files-manage`). */
    manageable?: boolean;
    /** The chat's machine (its platform names its bin and separates its paths). */
    machine?: Pick<MachineInfo, 'platform' | 'host'>;
    /** Shows an item in the system's file manager (This PC only). */
    onReveal?: (path: string) => void;
    /** A drawer over the chat (narrow panes); Esc closes it. */
    overlay?: boolean;
    /** The phone: a sheet over the whole chat (Back closes it). */
    sheet?: boolean;
    element?: HTMLElement | null;
    /** Opens a file or diff tab. */
    onOpen: (tab: NewTab) => unknown;
    onClose: () => void;
  } = $props();

  const { settings, workspaces } = useApp();
  const { interaction } = useScope();

  const files = $derived(workspace.files);
  const live = $derived(supported && !away);

  // Open: the lists are asked for again, and their files watched until it closes.
  $effect(() => {
    if (!live) return;
    const f = files;
    untrack(() => f.start());
    return () => f.stop();
  });

  // Git status for the tree's marks (Git panel spec, "Files tree status"):
  // the chat's shared store, kept fresh while the panel shows.
  const gitStatus = $derived(gitStatusFor(workspace.key));
  $effect(() => {
    if (!live) return;
    const key = workspace.key;
    return untrack(() => markVisible(key));
  });
  /** Each changed file's mark, by its path in the chat's folder. */
  const marks = $derived(statusByPath(gitStatus.status));
  /** The folders with a change below them. */
  const changedFolders = $derived(foldersWithChanges(gitStatus.status));

  // A turn ended: Claude may have changed files, so the lists catch up.
  let lastStatus: string | undefined;
  $effect(() => {
    const status = chat.status;
    const was = lastStatus;
    lastStatus = status;
    if (was === 'working' && status !== 'working' && live) untrack(() => void files.refresh());
  });

  // ── filter ──────────────────────────────────────────────────────────────

  /** Results of `files.suggest` for the filter, as tree rows. */
  let matches = $state.raw<TreeRow[] | null>(null);
  let filterProblem = $state<string | null>(null);
  let filterGen = 0;
  const FILTER_LIMIT = 200;

  /** Bumped after a file action: the filter's matches are asked for again. */
  let searchAgain = $state(0);

  $effect(() => {
    const q = files.filter.trim();
    void searchAgain;
    const gen = ++filterGen;
    if (q === '' || !live) {
      matches = null;
      filterProblem = null;
      return;
    }
    const timer = setTimeout(() => {
      interaction
        .suggestFiles(cwd, q, FILTER_LIMIT)
        .then((list) => {
          if (gen !== filterGen) return;
          matches = matchRows(list);
          filterProblem = null;
        })
        .catch((err: unknown) => {
          if (gen !== filterGen) return;
          matches = [];
          filterProblem = err instanceof Error ? err.message : String(err);
        });
    }, 120);
    return () => clearTimeout(timer);
  });

  const filtering = $derived(files.filter.trim() !== '');
  const rows = $derived(
    filtering ? (matches ?? []) : live ? files.rows(settings.showHiddenFiles) : [],
  );
  type TreeEntry = Extract<TreeRow, { type: 'entry' }>;
  const entries = $derived(rows.filter((r): r is TreeEntry => r.type === 'entry'));

  // ── the tree's keyboard ─────────────────────────────────────────────────

  let tree = $state<HTMLElement | null>(null);
  /** The row that takes Tab into the tree. */
  const stop = $derived(
    entries.some((e) => e.path === files.cursor) ? files.cursor : (entries[0]?.path ?? null),
  );

  const activePath = $derived.by(() => {
    const t = workspace.tabs.find((x) => x.id === workspace.active);
    // A git diff's path is the repository's: the tree's is the chat folder's.
    void gitStatus.status;
    return t && isPathTab(t) ? workspace.chatPathOf(t) : null;
  });

  const focusRow = async (path: string): Promise<void> => {
    files.cursor = path;
    await tick();
    const el = [...(tree?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find(
      (x) => x.dataset.path === path,
    );
    el?.focus();
    el?.scrollIntoView?.({ block: 'nearest' });
  };

  const openFile = (path: string): void => void onOpen({ kind: 'file', path });

  /** Enter or a click: a file opens; a folder opens or closes; a link is tried as a folder first. */
  const activate = async (r: Extract<TreeRow, { type: 'entry' }>): Promise<void> => {
    files.cursor = r.path;
    if (r.kind === 'file') return openFile(r.path);
    if (filtering) return;
    if (r.kind === 'folder') return files.toggle(r.path);
    if (r.expanded) return files.collapse(r.path);
    const before = files.folders.get(r.path);
    if (!before || before.status === 'error') await files.list(r.path);
    const after = files.folders.get(r.path);
    if (after?.status === 'error' && after.problem.code === FILES_ERRORS.notAFolder) {
      files.folders.delete(r.path);
      openFile(r.path);
    } else {
      files.expanded.add(r.path);
    }
  };

  const onTreeKey = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const i = entries.findIndex((x) => x.path === stop);
    const r = entries[i];
    if (!r) return;
    const go = (j: number): void => {
      const to = entries[Math.max(0, Math.min(entries.length - 1, j))];
      if (to) void focusRow(to.path);
    };
    switch (e.key) {
      case 'ArrowDown':
        go(i + 1);
        break;
      case 'ArrowUp':
        go(i - 1);
        break;
      case 'Home':
        go(0);
        break;
      case 'End':
        go(entries.length - 1);
        break;
      case 'ArrowRight':
        if (r.kind === 'file') return;
        if (!r.expanded && !filtering) void activate(r);
        else if (entries[i + 1]?.parent === r.path) go(i + 1);
        break;
      case 'ArrowLeft':
        if (r.expanded && !filtering) files.collapse(r.path);
        else if (r.parent !== '') void focusRow(r.parent);
        break;
      case 'Enter':
      case ' ':
        void activate(r);
        break;
      case 'F2':
        startRename(r);
        break;
      case 'Delete':
        void askDelete(r);
        break;
      case 'F10':
        if (!e.shiftKey) return;
        openMenuAt(r.path);
        break;
      case 'ContextMenu':
        openMenuAt(r.path);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const onFilterKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown' && entries[0]) {
      e.preventDefault();
      void focusRow(stop ?? entries[0].path);
    } else if (e.key === 'Escape' && files.filter !== '') {
      e.preventDefault();
      e.stopPropagation();
      files.filter = '';
    }
  };

  // ── file actions ────────────────────────────────────────────────────────

  /** An item of the tree, as the actions need it. */
  type Item = { path: string; name: string; kind: TreeEntry['kind'] };
  type Editing =
    ({ mode: 'rename' } & Item) | { mode: 'create'; parent: string; kind: 'file' | 'folder' };

  /** The name field in the tree: a row being renamed, or a new row. */
  let editing = $state<Editing | null>(null);
  let editValue = $state('');
  let editProblem = $state<string | null>(null);
  /** A rename or a new item is out: the field waits for its answer. */
  let editBusy = false;
  /** Why the last delete didn't go through. */
  let actionProblem = $state<string | null>(null);
  /** What the menu is for: the row right-clicked (or long-pressed), or the empty space. */
  let menuTarget = $state<MenuTarget>({ kind: 'space' });
  /** The phone's sheet of the same items. */
  let sheetOpen = $state(false);
  let menuOpen = $state(false);
  /** The row whose menu is open: it keeps a ring while the menu covers it. */
  const menuRow = $derived(
    (sheet ? sheetOpen : menuOpen) && menuTarget.kind !== 'space' ? menuTarget.path : null,
  );

  const updateNote = $derived(manageable ? null : manageUpdateText(machineName));
  const items = $derived(
    menuItems(menuTarget, {
      manage: manageable,
      side: !sheet,
      reveal: onReveal && !sheet ? revealLabel(machine?.platform) : null,
    }),
  );

  const problemOf = (err: unknown): FileProblem =>
    err instanceof RequestError
      ? { code: err.code, message: err.message }
      : { code: 'ERROR', message: err instanceof Error ? err.message : String(err) };

  /** A failed action, in the app's words. */
  const actionText = (p: FileProblem): string => {
    switch (p.code) {
      case 'METHOD_NOT_FOUND':
        return manageUpdateText(machineName);
      case UNREACHABLE:
      case 'DISCONNECTED':
        return `${machineName} isn't connected.`;
      default:
        return p.message;
    }
  };

  const itemOf = (r: TreeEntry): Item => ({ path: r.path, name: r.name, kind: r.kind });

  const startRename = (it: Item): void => {
    if (!manageable) return;
    actionProblem = null;
    editProblem = null;
    editValue = it.name;
    editing = { mode: 'rename', ...it };
  };

  /** Where New file and New folder put the item: the selected folder, the selected file's, or the top. */
  const selectedFolder = (): string => {
    const r = entries.find((x) => x.path === files.cursor);
    if (!r) return '';
    return r.kind === 'folder' ? r.path : r.parent;
  };

  const startCreate = (parent: string, kind: 'file' | 'folder'): void => {
    if (!manageable) return;
    actionProblem = null;
    editProblem = null;
    editValue = '';
    if (parent !== '' && !filtering) files.expand(parent);
    editing = { mode: 'create', parent, kind };
  };

  /** The field goes; `focus`: the row that takes the focus (none when the user clicked away). */
  const closeField = (focus: string | null): void => {
    editing = null;
    editProblem = null;
    if (focus) void focusRow(focus);
  };

  const cancelEdit = (): void => {
    const e = editing;
    if (!e) return;
    closeField(e.mode === 'rename' ? e.path : e.parent || stop);
  };

  const renameTo = async (e: Item, value: string): Promise<string> => {
    const to = joinPath(parentOf(e.path), value);
    if (to === e.path) return to;
    // A folder can't go inside itself: refused before any tab moves.
    if (isUnder(to, e.path)) {
      throw new RequestError(FILES_ERRORS.invalidName, `${e.name} can't go inside itself.`);
    }
    // The tabs move first: the machine's notice that the old path is gone then finds none.
    // A tab with unsaved edits where one would land stops it, nothing changed.
    const move = retargetTabs(workspace, e.path, to);
    if ('blocked' in move) {
      throw new RequestError(
        'HELD',
        `${baseName(move.blocked)} is open with unsaved edits. Save or close it first.`,
      );
    }
    try {
      await files.renameItem(e.path, to);
    } catch (err) {
      move.undo();
      throw err;
    }
    move.commit();
    workspace.watchAgain();
    await files.moved(e.path, to);
    return to;
  };

  const createAt = async (parent: string, kind: 'file' | 'folder', value: string) => {
    const path = joinPath(parent, value);
    if (kind === 'folder') {
      await files.makeFolder(path);
    } else {
      const folder = parentOf(path);
      if (folder !== parent) {
        // `a/b.ts`: the folders on the way first (some may be there already).
        await files.makeFolder(folder).catch((err: unknown) => {
          if (!(err instanceof RequestError && err.code === FILES_ERRORS.exists)) throw err;
        });
      }
      await files.writeNew(path);
    }
    await files.created(path);
    return path;
  };

  /** Enter, or a click away (`blur`): the typed name is used. */
  const commitEdit = async (o: { blur?: boolean } = {}): Promise<void> => {
    const e = editing;
    if (!e || editBusy) return;
    const value = editValue.trim();
    if (e.mode === 'rename' && value === e.name) return closeField(o.blur ? null : e.path);
    const problem = nameProblem(value);
    if (problem) {
      // Clicking away from a name that can't be used: as Esc.
      if (o.blur) return closeField(null);
      editProblem = problem;
      return;
    }
    editBusy = true;
    try {
      if (e.mode === 'rename') {
        const to = await renameTo(e, value);
        if (editing === e) closeField(o.blur ? null : to);
      } else {
        const path = await createAt(e.parent, e.kind, value);
        if (editing === e) closeField(o.blur || e.kind === 'file' ? null : path);
        if (e.kind === 'file') openFile(path);
      }
      searchAgain++;
    } catch (err) {
      if (editing !== e) return;
      const p = problemOf(err);
      const taken =
        p.code === FILES_ERRORS.exists ||
        (e.mode === 'create' && p.code === FILES_ERRORS.changedOnDisk);
      editProblem = taken ? existsText(value) : actionText(p);
    } finally {
      editBusy = false;
    }
  };

  const onFieldKey = (e: KeyboardEvent): void => {
    // The tree's keys (arrows, Home, Enter, Space, F2, Del) stay out of the field.
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      void commitEdit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit();
    }
  };

  /** The field takes the focus, the name selected without its extension (a file's rename). */
  const focusField = (el: HTMLInputElement): void => {
    const e = untrack(() => editing);
    el.focus();
    if (e?.mode === 'rename' && e.kind !== 'folder') {
      const dot = e.name.lastIndexOf('.');
      el.setSelectionRange(0, dot > 0 ? dot : e.name.length);
    } else {
      el.select();
    }
  };

  const deleteProblem = (name: string, err: unknown): string =>
    `Couldn't delete ${name}: ${actionText(problemOf(err))}`;

  /** Why the bin refused, when `err` is the machine's `TRASH_FAILED`; else null. */
  const refusalOf = (err: unknown): string | null =>
    err instanceof RequestError && err.code === FILES_ERRORS.trashFailed
      ? binRefusal(err.message)
      : null;

  /**
   * Del or Delete: always asked first, saying where it goes and which unsaved
   * edits go with it; the delete then does what the question said. A bin that
   * refuses asks once more, plainly, before a delete for good.
   */
  const askDelete = async (it: Item): Promise<void> => {
    if (!manageable) return;
    actionProblem = null;
    const unsaved = (): string[] =>
      tabsUnder(workspace, it.path)
        .filter((t) => t.dirty)
        .map((t) => baseName(t.path));
    const cancelled = (): void => void focusRow(it.path);
    let refused: string | null = null;
    let trashed = false;
    try {
      ({ trashed } = await files.whereDeleted(it.path));
    } catch (err) {
      refused = refusalOf(err);
      if (refused === null) {
        actionProblem = deleteProblem(it.name, err);
        return;
      }
    }
    if (refused === null) {
      const ok = await workspaces.ask(
        deleteQuestion({
          name: it.name,
          folder: it.kind === 'folder',
          trashed,
          bin: binLabel(machine, cwd),
          unsaved: unsaved(),
        }),
      );
      if (!ok) return cancelled();
      try {
        await files.deleteItem(it.path, trashed);
      } catch (err) {
        refused = trashed ? refusalOf(err) : null;
        if (refused === null) {
          actionProblem = deleteProblem(it.name, err);
          return;
        }
      }
    }
    if (refused !== null) {
      const ok = await workspaces.ask(
        refusedQuestion({ name: it.name, reason: refused, unsaved: unsaved() }),
      );
      if (!ok) return cancelled();
      try {
        await files.deleteItem(it.path, false);
      } catch (err) {
        actionProblem = deleteProblem(it.name, err);
        return;
      }
    }
    closeTabsUnder(workspace, it.path);
    await files.removed(it.path);
    searchAgain++;
    const next = parentOf(it.path);
    if (next) void focusRow(next);
  };

  /** "Open to the side": in a new group beside the one it opens in. */
  const openSide = (path: string): void => {
    onOpen({ kind: 'file', path });
    const id = `file:${path}`;
    const g = workspace.layout.groupOf(id);
    if (g !== null && workspace.layout.canSplit(id, g, 'right')) workspace.splitTab(id, 'right');
  };

  /**
   * A right-click (a long press) in the tree: the row it was on, or the space
   * below the rows. `false`: no menu there.
   */
  const onMenuTarget = (e: MouseEvent): boolean => {
    const el = e.target instanceof Element ? e.target : null;
    // The Changed lists and the name field keep the system's menu.
    if (el?.closest('[data-no-tree-menu], input')) {
      e.stopPropagation();
      return false;
    }
    const row = el?.closest<HTMLElement>('[data-path]');
    const r = row ? entries.find((x) => x.path === row.dataset.path) : undefined;
    menuTarget = r ? itemOf(r) : { kind: 'space' };
    if (r) files.cursor = r.path;
    return true;
  };

  /** Shift+F10, the context-menu key: the menu of the focused row, beside it. */
  const openMenuAt = (path: string): void => {
    const el = [...(tree?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find(
      (x) => x.dataset.path === path,
    );
    if (!el) return;
    const box = el.getBoundingClientRect();
    el.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: box.left + 24,
        clientY: box.bottom,
      }),
    );
  };

  /** The menu went without an action: the row has the focus again. */
  const onMenuClosed = (): void => {
    if (menuTarget.kind !== 'space') void focusRow(menuTarget.path);
  };

  const onMenu = (action: MenuAction): void => {
    const t = menuTarget;
    const it: Item | null = t.kind === 'space' ? null : t;
    switch (action) {
      case 'open': {
        const r = it && entries.find((x) => x.path === it.path);
        if (r) void activate(r);
        else if (it) openFile(it.path);
        break;
      }
      case 'open-side':
        if (it) openSide(it.path);
        break;
      case 'new-file':
      case 'new-folder':
        startCreate(
          it === null ? '' : it.kind === 'folder' ? it.path : parentOf(it.path),
          action === 'new-file' ? 'file' : 'folder',
        );
        break;
      case 'rename':
        if (it) startRename(it);
        break;
      case 'delete':
        if (it) void askDelete(it);
        break;
      case 'copy-path':
        if (it) void copyText(absolutePath(cwd, it.path, machine?.platform)).catch(() => {});
        onMenuClosed();
        break;
      case 'copy-relative':
        if (it) void copyText(it.path).catch(() => {});
        onMenuClosed();
        break;
      case 'reveal':
        if (it) onReveal?.(it.path);
        break;
    }
  };

  /** The rows on show, with the new item's row (in its folder, first) while one is named. */
  type NewRow = { type: 'new'; key: string; depth: number; kind: 'file' | 'folder' };
  const shownRows = $derived.by((): (TreeRow | NewRow)[] => {
    const e = editing;
    if (e?.mode !== 'create') return rows;
    const out: (TreeRow | NewRow)[] = [...rows];
    const i =
      e.parent === '' ? -1 : out.findIndex((r) => r.type === 'entry' && r.path === e.parent);
    const depth = i < 0 ? 0 : out[i]!.depth + 1;
    out.splice(i + 1, 0, { type: 'new', key: '\u0000new', depth, kind: e.kind });
    return out;
  });

  // ── changed ─────────────────────────────────────────────────────────────

  /** Long lists show this many until "Show all". */
  const SHORT_LIST = 8;
  const collapsed = new SvelteSet<string>();
  const showAll = new SvelteSet<string>();
  const flip = (set: SvelteSet<string>, key: string): void => {
    if (set.has(key)) set.delete(key);
    else set.add(key);
  };

  const recentFirst = (list: ChangedFile[]): ChangedFile[] => [...list].sort((a, b) => b.at - a.at);
  const edited = $derived(recentFirst(files.changes?.edited ?? []));
  const sinceStart = $derived(files.changes?.sinceStart ?? null);
  const sinceFiles = $derived(recentFirst(sinceStart?.files ?? []));

  // The paths can match even when the diff baselines differ. Keep both sources available.
  const sameChanges = $derived.by(() => {
    if (!edited.length || edited.length !== sinceFiles.length) return false;
    const changes = new Map(edited.map((f) => [f.path, f.change]));
    return sinceFiles.every((f) => changes.get(f.path) === f.change);
  });
  let showSince = $state(false);

  const MARKS = {
    modified: { letter: 'M', label: 'Edited', tone: 'text-amber-700 dark:text-amber-300' },
    added: { letter: 'A', label: 'New', tone: 'text-success-700 dark:text-success-400' },
    deleted: { letter: 'D', label: 'Deleted', tone: 'text-destructive' },
  } as const;

  const dateText = (ms: number): string =>
    new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

  const sectionHeading =
    'text-muted-foreground flex w-full items-center gap-1 px-2 pt-2 pb-0.5 text-left text-[0.6875rem] font-semibold tracking-wide uppercase';
  const barButton =
    'bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center rounded border px-2 text-xs';
</script>

{#snippet changedList(key: string, list: ChangedFile[], source: 'edited' | 'sinceStart')}
  {@const shown = showAll.has(key) ? list : list.slice(0, SHORT_LIST)}
  <ul aria-labelledby="files-{key}-{chat.sessionId}" class="pb-1">
    {#each shown as f (f.path)}
      {@const mark = MARKS[f.change]}
      {@const git = marks.get(f.path)}
      {@const folder = parentOf(f.path)}
      {@const gone = f.change === 'deleted' || git?.tone === 'deleted'}
      <li class="group flex items-center pr-1.5">
        <button
          type="button"
          class={cn(
            'hover:bg-accent/60 focus-visible:bg-accent/60 flex min-w-0 flex-1 items-center gap-1.5 rounded py-0.5 pr-1 pl-3 text-left text-xs leading-5 outline-none',
            activePath === f.path && 'bg-accent/40',
          )}
          title="{f.path} · {mark.label}"
          aria-label="Changes to {f.path}, {mark.label.toLowerCase()}{git?.letter
            ? `, ${git.label.toLowerCase()} in git`
            : ''}"
          onclick={() => onOpen({ kind: 'diff', path: f.path, source })}
        >
          <span
            class={cn(
              'w-3 shrink-0 text-center font-mono text-[0.6875rem] font-semibold',
              mark.tone,
            )}
            aria-hidden="true">{mark.letter}</span
          >
          <FileTypeIcon path={f.path} class={cn(gone && 'opacity-70')} />
          <span class={cn('shrink-0', gone && 'line-through opacity-70')}>{baseName(f.path)}</span>
          {#if folder}
            <span class="text-muted-foreground min-w-0 truncate text-[0.6875rem]">{folder}</span>
          {/if}
          {#if git?.letter}
            {@render gitMark(git)}
          {/if}
        </button>
        {#if f.change !== 'deleted'}
          <IconButton
            label="Open {baseName(f.path)}"
            side="left"
            class="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
            onclick={() => openFile(f.path)}
          >
            <FileTextIcon />
          </IconButton>
        {/if}
      </li>
    {/each}
  </ul>
  {#if list.length > SHORT_LIST}
    <button
      type="button"
      class="text-primary px-3 pb-1 text-xs hover:underline"
      aria-expanded={showAll.has(key)}
      onclick={() => flip(showAll, key)}
      >{showAll.has(key) ? 'Show less' : `Show all ${list.length}`}</button
    >
  {/if}
{/snippet}

<!-- A file's git mark at the right of its row: its letter, or a warning for a conflict. -->
{#snippet gitMark(m: GitMarker)}
  <span
    data-git-mark
    class={cn(
      'ml-auto flex min-w-3 shrink-0 justify-center pl-1 font-mono text-[0.6875rem] font-semibold',
      TONE_CLASS[m.tone],
    )}
    title={markTitle(m)}
    aria-hidden="true"
  >
    {#if m.conflicted}<TriangleAlertIcon class="size-3" />{:else}{m.letter}{/if}
  </span>
{/snippet}

{#snippet section(
  key: string,
  title: string,
  count: number,
  body: Snippet,
  sub?: { text: string; title: string },
)}
  {@const open = !collapsed.has(key)}
  <h3 class="m-0">
    <button
      type="button"
      class={sectionHeading}
      id="files-{key}-{chat.sessionId}"
      aria-expanded={open}
      onclick={() => flip(collapsed, key)}
    >
      <ChevronRightIcon
        class={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')}
        aria-hidden="true"
      />
      <span class="truncate">{title}</span>
      <span class="font-normal tabular-nums">{count}</span>
    </button>
  </h3>
  {#if open}
    {#if sub}
      <p class="text-muted-foreground truncate px-3 pb-0.5 text-[0.6875rem]" title={sub.title}>
        {sub.text}
      </p>
    {/if}
    {@render body()}
  {/if}
{/snippet}

{#snippet rowIcon(r: Extract<TreeRow, { type: 'entry' }>)}
  {#if r.kind === 'symlink'}
    <FileSymlinkIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
  {:else}
    <FileTypeIcon path={r.path} folder={r.kind === 'folder'} open={r.expanded} />
  {/if}
{/snippet}

{#snippet nameField(label: string)}
  <input
    type="text"
    aria-label={label}
    aria-invalid={editProblem !== null}
    aria-describedby={editProblem ? `files-field-problem-${chat.sessionId}` : undefined}
    bind:value={editValue}
    {@attach focusField}
    spellcheck="false"
    autocomplete="off"
    autocapitalize="off"
    class={cn(
      'bg-background h-5 min-w-0 flex-1 rounded-sm border px-1 text-xs outline-none select-text',
      editProblem ? 'border-destructive' : 'border-ring',
    )}
    onkeydown={onFieldKey}
    oninput={() => (editProblem = null)}
    onblur={() => void commitEdit({ blur: true })}
    onclick={(e) => e.stopPropagation()}
    onpointerdown={(e) => e.stopPropagation()}
    oncontextmenu={(e) => e.stopPropagation()}
  />
{/snippet}

{#snippet fieldProblem(depth: number)}
  <li role="none" class="py-0.5 pr-2" style:padding-left="{1.5 + depth * 0.875}rem">
    <p
      role="alert"
      id="files-field-problem-{chat.sessionId}"
      class="bg-destructive/10 text-destructive rounded-sm px-1.5 py-0.5 text-xs"
    >
      {editProblem}
    </p>
  </li>
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  bind:this={element}
  aria-label="Files"
  role={sheet ? 'dialog' : undefined}
  data-state={sheet ? 'open' : undefined}
  data-overlay={overlay || undefined}
  data-files-panel
  class={cn(
    'flex min-h-0 flex-col',
    sheet
      ? 'bg-background absolute inset-0 z-30'
      : overlay
        ? 'bg-background absolute inset-y-0 right-0 z-30 w-[var(--side-panel-w,min(18rem,90%))] border-l shadow-lg'
        : 'bg-muted/20 w-[var(--side-panel-w,min(18rem,40%))] shrink-0 border-l',
  )}
  onkeydown={(e) => {
    if ((overlay || sheet) && e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      onClose();
    }
  }}
>
  <div class="flex h-8 shrink-0 items-center gap-0.5 border-b pr-1.5 pl-3">
    <h2 class="mr-auto shrink-0 text-xs font-semibold">Files</h2>
    {#if live && !files.rootProblem}
      <IconButton
        label={manageable ? 'New file' : `New file. ${updateNote}`}
        unavailable={!manageable}
        onclick={() => startCreate(selectedFolder(), 'file')}
      >
        <FilePlusIcon />
      </IconButton>
      <IconButton
        label={manageable ? 'New folder' : `New folder. ${updateNote}`}
        unavailable={!manageable}
        onclick={() => startCreate(selectedFolder(), 'folder')}
      >
        <FolderPlusIcon />
      </IconButton>
    {/if}
    {#if live}
      <IconButton
        label={settings.showHiddenFiles ? 'Hide ignored files' : 'Show hidden files'}
        pressed={settings.showHiddenFiles}
        onclick={() => settings.setShowHiddenFiles(!settings.showHiddenFiles)}
      >
        {#if settings.showHiddenFiles}<EyeIcon />{:else}<EyeOffIcon />{/if}
      </IconButton>
      <IconButton label="Refresh files" onclick={() => void files.refresh()}>
        <RefreshCwIcon />
      </IconButton>
    {/if}
    <IconButton
      label="Hide files"
      shortcut={sheet ? undefined : shortcut('files-toggle').combos[0]}
      side="left"
      onclick={onClose}
    >
      <XIcon />
    </IconButton>
  </div>

  {#if !supported}
    <p class="text-muted-foreground px-3 py-4 text-xs" role="status">
      {notSupportedText(machineName)}
    </p>
  {:else if away}
    <p class="text-muted-foreground px-3 py-4 text-xs" role="status">
      {machineName} isn't connected.
    </p>
  {:else if files.rootProblem}
    <div class="space-y-2 px-3 py-4 text-xs">
      <p class="text-muted-foreground" role="alert">
        {fileProblemText(files.rootProblem, machineName)}
      </p>
      <button type="button" class={barButton} onclick={() => void files.refresh()}>Try again</button
      >
    </div>
  {:else}
    <div class="shrink-0 px-2 pt-2 pb-1">
      <label class="relative block">
        <span class="sr-only">Filter files by name</span>
        <SearchIcon
          class="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
          aria-hidden="true"
        />
        <input
          type="search"
          placeholder="Filter"
          bind:value={files.filter}
          onkeydown={onFilterKey}
          class="border-input placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-7 w-full rounded-md border bg-transparent pr-2 pl-7 text-xs outline-none focus-visible:ring-2"
        />
      </label>
      {#if actionProblem}
        <p class="text-destructive flex items-start gap-1 pt-1.5 text-xs" role="alert">
          <span class="min-w-0 flex-1">{actionProblem}</span>
          <button
            type="button"
            class="text-muted-foreground hover:text-foreground shrink-0"
            aria-label="Dismiss"
            onclick={() => (actionProblem = null)}
          >
            <XIcon class="size-3.5" aria-hidden="true" />
          </button>
        </p>
      {/if}
    </div>

    <FileTreeMenu
      {items}
      note={updateNote}
      onSelect={onMenu}
      onTarget={onMenuTarget}
      onClosed={onMenuClosed}
      {sheet}
      bind:sheetOpen
      bind:menuOpen
      title={menuTarget.kind === 'space' ? baseName(cwd) || 'Folder' : menuTarget.name}
      class="min-h-0 flex-1 overflow-y-auto pb-2"
    >
      {#if !filtering}
        <div data-no-tree-menu>
          {#if files.changesStatus === 'error' && files.changesProblem}
            <p class="text-muted-foreground px-3 py-1 text-xs" role="status">
              Changes: {fileProblemText(files.changesProblem, machineName)}
            </p>
          {:else if files.changes}
            {#snippet editedBody()}
              {#if edited.length === 0}
                <p class="text-muted-foreground px-3 pb-1 text-xs">No edits yet.</p>
              {:else}
                {@render changedList('edited', edited, 'edited')}
              {/if}
            {/snippet}
            {#if sameChanges}
              <label class="flex items-center gap-2 px-2 pt-2 text-xs text-muted-foreground">
                Compare
                <select
                  class="min-w-0 flex-1 rounded-md border bg-background px-1 py-1 text-foreground"
                  bind:value={showSince}
                >
                  <option value={false}>Chat edits</option>
                  <option value={true}>Since start</option>
                </select>
              </label>
            {/if}
            {#if !sameChanges || !showSince}
              {@render section('edited', 'Edited in this chat', edited.length, editedBody)}
            {/if}
            {#if sinceStart && (!sameChanges || showSince)}
              {#snippet sinceBody()}
                {#if sinceFiles.length === 0}
                  <p class="text-muted-foreground px-3 pb-1 text-xs">No changes since then.</p>
                {:else}
                  {@render changedList('since', sinceFiles, 'sinceStart')}
                {/if}
              {/snippet}
              {@render section('since', 'Since this chat started', sinceFiles.length, sinceBody, {
                text: `Since ${dateText(sinceStart.since)} · ${sinceStart.commit.slice(0, 7)}`,
                title: `Compared with commit ${sinceStart.commit}, checked out on ${fullTime(sinceStart.since)}`,
              })}
            {/if}
          {/if}
        </div>
        <h3 class={cn(sectionHeading, 'pt-3')} id="files-tree-{chat.sessionId}">
          <span class="truncate normal-case" title={cwd}>{baseName(cwd) || 'Folder'}</span>
        </h3>
      {:else if filterProblem}
        <p class="text-muted-foreground px-3 py-1 text-xs" role="alert">{filterProblem}</p>
      {:else if matches === null}
        <p class="text-muted-foreground px-3 py-1 text-xs" role="status">Searching…</p>
      {:else if matches.length === 0}
        <p class="text-muted-foreground px-3 py-1 text-xs" role="status">No files match.</p>
      {/if}

      {#if shownRows.length > 0}
        <ul
          bind:this={tree}
          role="tree"
          aria-labelledby={filtering ? undefined : `files-tree-${chat.sessionId}`}
          aria-label={filtering ? 'Matching files' : undefined}
          class="outline-none"
          onkeydown={onTreeKey}
        >
          {#each shownRows as r (r.type === 'entry' ? r.path : r.key)}
            {#if r.type === 'entry'}
              {@const renaming = editing?.mode === 'rename' && editing.path === r.path}
              {@const mark = marks.get(r.path)}
              {@const dot = !mark && r.kind !== 'file' && changedFolders.has(r.path)}
              <!-- svelte-ignore a11y_click_events_have_key_events -->
              <!-- The git status is part of the row's name (its mark is only seen). -->
              <li
                role="treeitem"
                aria-label={renaming
                  ? undefined
                  : mark?.letter
                    ? `${r.name}, ${mark.label.toLowerCase()}`
                    : dot
                      ? `${r.name}, has changes`
                      : undefined}
                aria-level={r.depth + 1}
                aria-expanded={r.kind === 'file' ? undefined : r.expanded}
                aria-selected={activePath === r.path}
                tabindex={r.path === stop ? 0 : -1}
                data-path={r.path}
                title={r.path}
                class={cn(
                  'hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:ring-ring/50 flex h-6 cursor-default items-center gap-1 rounded-sm pr-2 text-xs outline-none select-none focus-visible:ring-2 focus-visible:ring-inset',
                  activePath === r.path && 'bg-accent text-accent-foreground',
                  menuRow === r.path && 'ring-ring ring-1 ring-inset',
                  (r.ignored || mark?.dim) && 'opacity-60',
                )}
                style:padding-left="{0.25 + r.depth * 0.875}rem"
                onclick={() => void activate(r)}
                onfocus={() => (files.cursor = r.path)}
              >
                <span class="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
                  {#if r.kind !== 'file'}
                    <ChevronRightIcon
                      class={cn(
                        'text-muted-foreground size-3 transition-transform',
                        r.expanded && 'rotate-90',
                      )}
                    />
                  {/if}
                </span>
                {@render rowIcon(r)}
                {#if renaming}
                  {@render nameField(`New name for ${r.name}`)}
                {:else}
                  <span class={cn('min-w-0 truncate', mark?.tone === 'deleted' && 'line-through')}
                    >{r.name}</span
                  >
                  {#if mark?.letter}
                    {@render gitMark(mark)}
                  {:else if dot}
                    <span
                      data-git-dot
                      class="ml-auto size-1.5 shrink-0 rounded-full bg-amber-600 dark:bg-amber-300"
                      title="Has changes"
                      aria-hidden="true"
                    ></span>
                  {/if}
                {/if}
              </li>
              {#if renaming && editProblem}
                {@render fieldProblem(r.depth)}
              {/if}
            {:else if r.type === 'new'}
              <li
                role="treeitem"
                aria-level={r.depth + 1}
                aria-selected="false"
                class="flex h-6 items-center gap-1 rounded-sm pr-2 text-xs"
                style:padding-left="{0.25 + r.depth * 0.875}rem"
              >
                <span class="size-3.5 shrink-0" aria-hidden="true"></span>
                <FileTypeIcon path={editValue || 'new'} folder={r.kind === 'folder'} />
                {@render nameField(
                  r.kind === 'folder' ? 'Name of the new folder' : 'Name of the new file',
                )}
              </li>
              {#if editProblem}
                {@render fieldProblem(r.depth)}
              {/if}
            {:else}
              <li
                role="treeitem"
                aria-level={r.depth + 1}
                aria-disabled="true"
                aria-selected="false"
                class={cn(
                  'flex min-h-6 items-center py-0.5 pr-2 text-xs',
                  r.problem ? 'text-destructive' : 'text-muted-foreground',
                )}
                style:padding-left="{1.25 + r.depth * 0.875}rem"
              >
                {r.text}
              </li>
            {/if}
          {/each}
        </ul>
      {:else if !filtering && files.rootReady}
        <p class="text-muted-foreground px-3 py-1 text-xs">This folder is empty.</p>
      {/if}
    </FileTreeMenu>
  {/if}
</section>
