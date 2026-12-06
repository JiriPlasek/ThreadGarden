import { FILES_ERRORS, type FileChanges, type FileEntry } from '@threadgarden/protocol';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { RequestError } from '../service/client';
import type { Api } from '../state/api';
import { coalesced } from './coalesce';
import { UNREACHABLE, type FileProblem } from './file-doc.svelte';
import { ancestorsOf, baseName, isUnder, joinPath, movedPath, parentOf } from './paths';

type Folder =
  | { status: 'loading' }
  | { status: 'ready'; entries: FileEntry[]; truncated: boolean }
  | { status: 'error'; problem: FileProblem };

/** A row of the tree: an entry, or a note under a folder (loading, empty, cut, failed). */
export type TreeRow =
  | {
      type: 'entry';
      path: string;
      name: string;
      kind: FileEntry['kind'];
      depth: number;
      /** A folder (or a link to one) shown open. */
      expanded: boolean;
      ignored: boolean;
      /** Its parent's path (`''`: the project). */
      parent: string;
    }
  | { type: 'note'; key: string; depth: number; text: string; problem?: FileProblem };

/** How long change notices settle before the changes are asked for again. */
const CHANGES_SETTLE_MS = 300;

const problemOf = (err: unknown): FileProblem =>
  err instanceof RequestError
    ? { code: err.code, message: err.message }
    : { code: 'ERROR', message: err instanceof Error ? err.message : String(err) };

/** What a folder's note says when it can't be listed. */
export const folderProblemText = (p: FileProblem): string => {
  switch (p.code) {
    case FILES_ERRORS.outsideProject:
      return "Points outside the chat's folder.";
    case FILES_ERRORS.permission:
      return "Threadgarden isn't allowed to read this folder.";
    case FILES_ERRORS.notFound:
      return 'This folder is gone.';
    default:
      return p.message;
  }
};

/**
 * A chat's Files panel: its folder as a tree, listed a folder at a time as
 * it opens, and what the chat changed (`files.changes`). Kept per chat while
 * the app runs, so the open folders stay as they were.
 *
 * The changes are asked for again each time the panel opens, when a turn
 * ends (the panel), on Refresh, and, while the panel shows, a moment after
 * a file it lists or a tab shows changes on disk (`files.changed`): its
 * files are watched (`listed`), so a change undone leaves the list.
 */
export class FilesBrowser {
  readonly sessionId: string;
  readonly folders = new SvelteMap<string, Folder>();
  readonly expanded = new SvelteSet<string>();
  /** The row with the keyboard cursor (and the tree's one tab stop). */
  cursor = $state<string | null>(null);
  changes = $state.raw<FileChanges | null>(null);
  changesStatus = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
  changesProblem = $state<FileProblem | null>(null);
  /** The filter box. */
  filter = $state('');
  /** The panel shows (its listed files are watched). */
  shown = false;

  private readonly api: () => Api | null;
  /** The files to watch changed (`listed`). */
  private readonly onListed: () => void;
  /** What the chat changed was asked for again (open files' blame may be stale). */
  private readonly onChanges: () => void;
  private settle: ReturnType<typeof setTimeout> | undefined;

  constructor(o: {
    api: () => Api | null;
    sessionId: string;
    onListed?: () => void;
    onChanges?: () => void;
  }) {
    this.api = o.api;
    this.sessionId = o.sessionId;
    this.onListed = o.onListed ?? (() => {});
    this.onChanges = o.onChanges ?? (() => {});
  }

  /** The panel opened: the project's folder is listed unless it is already, the changes again. */
  start = (): void => {
    this.shown = true;
    if (!this.folders.has('')) void this.list('');
    void this.loadChanges();
    this.onListed();
  };

  /** The panel closed: its files aren't watched any more. */
  stop = (): void => {
    this.shown = false;
    clearTimeout(this.settle);
    this.onListed();
  };

  /** The files the lists show, once each, while the panel shows. */
  listed = (): string[] => {
    const c = this.changes;
    if (!this.shown || !c) return [];
    return [...new Set([...c.edited, ...(c.sinceStart?.files ?? [])].map((f) => f.path))];
  };

  /** A watched file changed on disk: the changes are asked for again once the notices settle. */
  diskChanged = (): void => {
    if (!this.shown) return;
    clearTimeout(this.settle);
    this.settle = setTimeout(() => void this.loadChanges(), CHANGES_SETTLE_MS);
  };

  /** Lists every open folder again, and the changes. */
  refresh = async (): Promise<void> => {
    const open = ['', ...[...this.expanded].filter((p) => this.folders.has(p))];
    await Promise.all([...open.map((p) => this.list(p)), this.loadChanges()]);
  };

  /** Lists a folder (its entries replace the ones shown). */
  list = async (path: string): Promise<void> => {
    const api = this.api();
    if (!api) {
      this.folders.set(path, {
        status: 'error',
        problem: { code: UNREACHABLE, message: "The chat's machine isn't connected." },
      });
      return;
    }
    if (!this.folders.has(path)) this.folders.set(path, { status: 'loading' });
    try {
      const l = await api.request('files.list', { sessionId: this.sessionId, path });
      this.folders.set(path, { status: 'ready', entries: l.entries, truncated: l.truncated });
    } catch (err) {
      this.folders.set(path, { status: 'error', problem: problemOf(err) });
    }
  };

  /** Asks for the changes (one request at a time, at most one more queued). */
  loadChanges = (): Promise<void> => this.loadOnce();

  private readonly loadOnce = coalesced(async () => {
    const api = this.api();
    if (!api) return;
    if (this.changesStatus !== 'ready') this.changesStatus = 'loading';
    try {
      this.changes = await api.request('files.changes', { sessionId: this.sessionId });
      this.changesProblem = null;
      this.changesStatus = 'ready';
      this.onChanges();
    } catch (err) {
      this.changesProblem = problemOf(err);
      this.changesStatus = 'error';
    }
    this.onListed();
  });

  /** The project's own listing failed: the whole panel says why. */
  get rootProblem(): FileProblem | null {
    const root = this.folders.get('');
    return root?.status === 'error' ? root.problem : null;
  }

  get rootReady(): boolean {
    return this.folders.get('')?.status === 'ready';
  }

  expand = (path: string): void => {
    this.expanded.add(path);
    const f = this.folders.get(path);
    if (!f || f.status === 'error') void this.list(path);
  };

  collapse = (path: string): void => {
    this.expanded.delete(path);
  };

  toggle = (path: string): void => {
    if (this.expanded.has(path)) this.collapse(path);
    else this.expand(path);
  };

  /**
   * `from` was renamed to `to` (the Files tree): open folders under it stay
   * open at their new place, its row has the cursor, and the folders it left
   * and joined are listed again.
   */
  moved = async (from: string, to: string): Promise<void> => {
    for (const p of [...this.expanded]) {
      const m = movedPath(p, from, to);
      if (m === null) continue;
      this.expanded.delete(p);
      this.expanded.add(m);
    }
    for (const p of [...this.folders.keys()]) {
      if (movedPath(p, from, to) !== null) this.folders.delete(p);
    }
    for (const a of ancestorsOf(to)) this.expanded.add(a);
    if (this.cursor !== null) this.cursor = movedPath(this.cursor, from, to) ?? this.cursor;
    await this.relist([
      parentOf(from),
      ...ancestorsOf(to),
      ...[...this.expanded].filter((p) => isUnder(p, to)),
    ]);
  };

  /** `path` was deleted: forgotten with what was under it, its folder listed again. */
  removed = async (path: string): Promise<void> => {
    for (const p of [...this.expanded]) if (isUnder(p, path)) this.expanded.delete(p);
    for (const p of [...this.folders.keys()]) if (isUnder(p, path)) this.folders.delete(p);
    if (this.cursor !== null && isUnder(this.cursor, path)) this.cursor = parentOf(path) || null;
    await this.relist([parentOf(path)]);
  };

  /** `path` was made: the folders down to it open and are listed again, and it has the cursor. */
  created = async (path: string): Promise<void> => {
    const folders = ancestorsOf(path);
    for (const a of folders) this.expanded.add(a);
    this.cursor = path;
    await this.relist(['', ...folders]);
  };

  // ── file actions (`files-manage`): requests to the chat's machine ─────────

  private client = (): Api => {
    const api = this.api();
    if (!api) throw new RequestError(UNREACHABLE, "The chat's machine isn't connected.");
    return api;
  };

  renameItem = (from: string, to: string): Promise<unknown> =>
    this.client().request('files.rename', { sessionId: this.sessionId, from, to });

  /** Asks where `path` would go if deleted: the bin (`trashed`) or for good. */
  whereDeleted = (path: string): Promise<{ trashed: boolean }> =>
    this.client().request('files.delete', { sessionId: this.sessionId, path, dryRun: true });

  /**
   * Deletes `path` as the confirm promised: `trash`, to the bin (refused with
   * `TRASH_FAILED` when the bin can't take it), else for good.
   */
  deleteItem = (path: string, trash: boolean): Promise<{ trashed: boolean }> =>
    this.client().request('files.delete', { sessionId: this.sessionId, path, trash });

  makeFolder = (path: string): Promise<unknown> =>
    this.client().request('files.mkdir', { sessionId: this.sessionId, path });

  /** Makes an empty file; refused (`CHANGED_ON_DISK`) when anything is there. */
  writeNew = (path: string): Promise<unknown> =>
    this.client().request('files.write', {
      sessionId: this.sessionId,
      path,
      content: '',
      version: null,
    });

  /** Lists these folders again (once each); one never listed is left until it opens. */
  private relist = async (paths: string[]): Promise<void> => {
    const open = [...new Set(paths)].filter((p) => p === '' || this.expanded.has(p));
    await Promise.all(open.map((p) => this.list(p)));
  };

  /** Opens every folder above `path`, so its row shows (the file of a tab, say). */
  reveal = (path: string): void => {
    for (const a of ancestorsOf(path)) this.expand(a);
  };

  /** The rows on show, top to bottom; `showHidden` adds the ignored entries. */
  rows = (showHidden: boolean): TreeRow[] => {
    const out: TreeRow[] = [];
    const walk = (folder: string, depth: number): void => {
      const f = this.folders.get(folder);
      if (!f || f.status === 'loading') {
        out.push({ type: 'note', key: `${folder}\u0000loading`, depth, text: 'Loading…' });
        return;
      }
      if (f.status === 'error') {
        out.push({
          type: 'note',
          key: `${folder}\u0000error`,
          depth,
          text: folderProblemText(f.problem),
          problem: f.problem,
        });
        return;
      }
      const entries = showHidden ? f.entries : f.entries.filter((e) => !e.ignored);
      if (entries.length === 0 && depth > 0) {
        out.push({ type: 'note', key: `${folder}\u0000empty`, depth, text: 'Empty' });
      }
      for (const e of entries) {
        const path = joinPath(folder, e.name);
        const open = e.kind !== 'file' && this.expanded.has(path);
        out.push({
          type: 'entry',
          path,
          name: e.name,
          kind: e.kind,
          depth,
          expanded: open,
          ignored: e.ignored,
          parent: folder,
        });
        if (open) walk(path, depth + 1);
      }
      if (f.truncated) {
        out.push({
          type: 'note',
          key: `${folder}\u0000cut`,
          depth,
          text: `Only the first ${f.entries.length} entries are shown.`,
        });
      }
    };
    if (this.folders.has('')) walk('', 0);
    return out;
  };
}

/**
 * The filter's matches as a tree: each match under its folders, every folder
 * open. `results` are paths relative to the project (`files.suggest`).
 */
export const matchRows = (results: { path: string; kind: 'file' | 'dir' }[]): TreeRow[] => {
  const kinds = new Map<string, 'file' | 'folder'>();
  for (const r of results) {
    const path = r.path.replace(/\/+$/, '');
    if (!path) continue;
    for (const a of ancestorsOf(path)) if (!kinds.has(a)) kinds.set(a, 'folder');
    kinds.set(path, r.kind === 'dir' ? 'folder' : 'file');
  }
  const children = new Map<string, string[]>();
  for (const path of kinds.keys()) {
    const parent = parentOf(path);
    const list = children.get(parent) ?? [];
    list.push(path);
    children.set(parent, list);
  }
  const byKindThenName = (a: string, b: string): number => {
    const ka = kinds.get(a) === 'folder' ? 0 : 1;
    const kb = kinds.get(b) === 'folder' ? 0 : 1;
    return ka - kb || baseName(a).localeCompare(baseName(b));
  };
  const out: TreeRow[] = [];
  const walk = (folder: string, depth: number): void => {
    for (const path of (children.get(folder) ?? []).sort(byKindThenName)) {
      const kind = kinds.get(path)!;
      out.push({
        type: 'entry',
        path,
        name: baseName(path),
        kind,
        depth,
        expanded: kind === 'folder' && children.has(path),
        ignored: false,
        parent: folder,
      });
      walk(path, depth + 1);
    }
  };
  walk('', 0);
  return out;
};
