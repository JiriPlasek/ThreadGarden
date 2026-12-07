/**
 * `files.watch` and the `files.changed` event: each connection says which
 * files of a chat it has open, and is told when one of them changes on disk.
 *
 * - On Linux each watched file's folder is watched (`fs.watch` on the folder
 *   sees a save by rename, a delete and a re-create alike).
 * - On Windows and macOS the chat's folder is watched once, recursively,
 *   and its events are matched to the watched files. A watch on a folder
 *   holds it open on Windows, so that its parents can't be renamed or
 *   deleted (an agent's `rm -rf`, a checkout); only the chat's folder is
 *   held this way.
 *
 * A connection also names the files its Files panel lists as changed: they
 * are watched alike, but aren't open (`openPaths`), and get at most half of
 * the connection's folders, so its tabs keep the rest.
 *
 * A watch is shared by every connection watching a file under it, and closed
 * when the last one stops or disconnects, and when the chat ends, moves,
 * goes to the archive or is deleted (`dropChat`, and `sweep` for the rest).
 * A connection's calls are applied one at a time.
 */
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { EventMsg } from '@threadgarden/protocol';
import { currentVersion } from './content.js';

/** How long a watched folder stays quiet before its watched files are looked at. */
const DEBOUNCE_MS = 150;
/** Folders watched at once, service-wide; files under folders past it are not watched. */
const MAX_DIRS = 1000;
/** Folders one connection has watched at most: one can't take them all. */
const MAX_DIRS_PER_CLIENT = 200;
/** How often chats that are gone are let go of. */
const SWEEP_MS = 60_000;

type Send = (e: EventMsg) => void;
type Sub = {
  clientId: string;
  sessionId: string;
  cwd: string;
  rel: string;
  abs: string;
  /** The watched folder it is under. */
  dir: string;
  /** Its path below `dir`: `/`-separated, lower case where the OS ignores case. */
  key: string;
  version: string | null;
  send: Send;
  /** Under a watch now (not past a cap). */
  hooked: boolean;
  /** Open in a tab; else only on the Changed list. */
  open: boolean;
};
type Folder = {
  watcher: FSWatcher | null;
  subs: Set<Sub>;
  timer?: NodeJS.Timeout;
  /** Paths below the folder named by events since the last look; `all`: look at every file. */
  touched: Set<string> | 'all';
};

export type FileWatchesDeps = {
  /**
   * The file `rel` of the chat folder `cwd` (missing allowed), with the
   * folder's real path; throws for a path not allowed.
   */
  resolve(cwd: string, rel: string): Promise<{ abs: string; rel: string; root?: string }>;
  version?: (abs: string, previous?: string | null) => Promise<string | null>;
  /** Starts a watch of `dir`: `onChange` gets the changed path below it, when known. */
  watch?: (dir: string, recursive: boolean, onChange: (file: string | null) => void) => FSWatcher;
  /** One recursive watch of the chat folder (default: on Windows and macOS). */
  recursive?: boolean;
  platform?: NodeJS.Platform;
  debounceMs?: number;
  maxDirs?: number;
  maxDirsPerClient?: number;
  /** Whether a chat's watches stay (it is still here, in `cwd`); asked by `sweep`. */
  keep?(sessionId: string, cwd: string): Promise<boolean>;
  sweepMs?: number;
  onError?(err: unknown, context: string): void;
};

export class FileWatches {
  /** By connection, then chat, then path. */
  private readonly clients = new Map<string, Map<string, Map<string, Sub>>>();
  private readonly folders = new Map<string, Folder>();
  /** By connection: the folders it has watched, with how many of its files each. */
  private readonly clientDirs = new Map<string, Map<string, number>>();
  /** By connection: its `set` calls, one after another. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly version: (abs: string, previous?: string | null) => Promise<string | null>;
  private readonly platform: NodeJS.Platform;
  private readonly recursive: boolean;
  private sweeper: NodeJS.Timeout | undefined;

  constructor(private readonly deps: FileWatchesDeps) {
    this.version = deps.version ?? currentVersion;
    this.platform = deps.platform ?? process.platform;
    this.recursive = deps.recursive ?? (this.platform === 'win32' || this.platform === 'darwin');
  }

  /** Folders being watched now (tests). */
  watchedFolders(): string[] {
    return [...this.folders].filter(([, f]) => f.watcher).map(([dir]) => dir);
  }

  /**
   * The files `clientId` has open in the chat: replaces its earlier set for
   * that chat (empty clears it). A path that isn't allowed rejects the whole
   * call and changes nothing; one whose folder is gone is skipped. `listed`:
   * files of the Changed list, any not allowed skipped. Calls of one
   * connection apply in the order made.
   */
  set(
    clientId: string,
    send: Send,
    sessionId: string,
    cwd: string,
    rels: readonly string[],
    o: { listed?: readonly string[] } = {},
  ): Promise<void> {
    const before = this.queues.get(clientId) ?? Promise.resolve();
    const run = before.then(() => this.apply(clientId, send, sessionId, cwd, rels, o.listed ?? []));
    const tail = run.catch(() => {});
    this.queues.set(clientId, tail);
    void tail.then(() => {
      if (this.queues.get(clientId) === tail) this.queues.delete(clientId);
    });
    return run;
  }

  private async apply(
    clientId: string,
    send: Send,
    sessionId: string,
    cwd: string,
    rels: readonly string[],
    listed: readonly string[],
  ): Promise<void> {
    const resolved: { abs: string; rel: string; root?: string; open: boolean }[] = [];
    for (const rel of rels) {
      try {
        resolved.push({ ...(await this.deps.resolve(cwd, rel)), open: true });
      } catch (err) {
        if ((err as { code?: string }).code === 'NOT_FOUND') continue;
        throw err;
      }
    }
    for (const rel of listed) {
      try {
        resolved.push({ ...(await this.deps.resolve(cwd, rel)), open: false });
      } catch {
        // Gone, outside the folder: not watched.
      }
    }
    const placed = resolved.map((r) => ({ ...r, ...this.placeOf(r.abs, r.root ?? cwd) }));
    const known = this.clients.get(clientId)?.get(sessionId) ?? new Map<string, Sub>();
    const after = new Map<string, Sub>();
    const fresh: Sub[] = [];
    for (const r of placed) {
      // Tabs come first: a path in both lists is open.
      if (after.has(r.rel)) continue;
      const kept = known.get(r.rel);
      if (kept && kept.abs === r.abs && kept.dir === r.dir) {
        kept.open = r.open;
        after.set(r.rel, kept);
        continue;
      }
      const sub: Sub = {
        clientId,
        sessionId,
        cwd,
        rel: r.rel,
        abs: r.abs,
        dir: r.dir,
        key: r.key,
        version: null,
        send,
        hooked: false,
        open: r.open,
      };
      after.set(r.rel, sub);
      fresh.push(sub);
    }
    await Promise.all(fresh.map(async (s) => (s.version = await this.version(s.abs))));
    // Read again after the waits: only what is there now is replaced.
    const chats = this.clients.get(clientId) ?? new Map<string, Map<string, Sub>>();
    for (const sub of (chats.get(sessionId) ?? new Map<string, Sub>()).values()) {
      if (after.get(sub.rel) !== sub) this.unhook(sub);
    }
    if (after.size === 0) chats.delete(sessionId);
    else chats.set(sessionId, after);
    if (chats.size === 0) this.clients.delete(clientId);
    else this.clients.set(clientId, chats);
    for (const sub of after.values()) this.hook(sub);
  }

  /** Where `abs` is watched from: its folder, or the chat's (recursive). */
  private placeOf(abs: string, root: string): { dir: string; key: string } {
    const fold = (p: string): string =>
      this.platform === 'win32' || this.platform === 'darwin' ? p.toLowerCase() : p;
    if (!this.recursive) return { dir: path.dirname(abs), key: fold(path.basename(abs)) };
    const below = path.relative(root, abs);
    // Not below the chat folder (its real path differs, say): its own folder, recursively.
    if (!below || below.startsWith('..') || path.isAbsolute(below)) {
      return { dir: path.dirname(abs), key: fold(path.basename(abs)) };
    }
    return { dir: root, key: fold(below.split(path.sep).join('/')) };
  }

  /**
   * The paths of a chat's files some connection has open (its file and diff
   * tabs), once each and sorted: the `threadgarden` tools' `open_tabs`.
   */
  openPaths(sessionId: string): string[] {
    const paths = new Set<string>();
    for (const chats of this.clients.values()) {
      for (const sub of chats.get(sessionId)?.values() ?? []) if (sub.open) paths.add(sub.rel);
    }
    return [...paths].sort();
  }

  /**
   * The service itself renamed, deleted or made `rels` (`files-manage`): the
   * watched files at them, or under them, are looked at now, without waiting
   * for the folder's watch (which may not see a parent folder renamed).
   */
  async touch(sessionId: string, rels: readonly string[]): Promise<void> {
    const fold = (p: string): string =>
      this.platform === 'win32' || this.platform === 'darwin' ? p.toLowerCase() : p;
    const roots = rels.map(fold);
    const hit = (rel: string): boolean => {
      const r = fold(rel);
      return roots.some((t) => r === t || r.startsWith(`${t}/`));
    };
    const subs: Sub[] = [];
    for (const chats of this.clients.values()) {
      for (const sub of chats.get(sessionId)?.values() ?? []) if (hit(sub.rel)) subs.push(sub);
    }
    for (const sub of subs) {
      const now = await this.version(sub.abs, sub.version);
      if (now === sub.version) continue;
      sub.version = now;
      try {
        sub.send({
          event: 'files.changed',
          data: { sessionId: sub.sessionId, path: sub.rel, version: now },
        });
      } catch (err) {
        this.deps.onError?.(err, 'files: change notice');
      }
    }
  }

  /** A connection closed: everything it watched stops. */
  drop(clientId: string): void {
    const chats = this.clients.get(clientId);
    if (!chats) return;
    this.clients.delete(clientId);
    for (const subs of chats.values()) for (const sub of subs.values()) this.unhook(sub);
  }

  /** The chat ended, moved, was archived or deleted: no connection watches its files. */
  dropChat(sessionId: string): void {
    for (const [clientId, chats] of [...this.clients]) {
      const subs = chats.get(sessionId);
      if (!subs) continue;
      chats.delete(sessionId);
      if (chats.size === 0) this.clients.delete(clientId);
      for (const sub of subs.values()) this.unhook(sub);
    }
  }

  /** Lets go of the chats `keep` says are gone (deleted, moved to another folder). */
  async sweep(): Promise<void> {
    const keep = this.deps.keep;
    if (!keep) return;
    const chats = new Map<string, string>();
    for (const byChat of this.clients.values()) {
      for (const [sessionId, subs] of byChat) {
        const any = subs.values().next().value;
        if (any) chats.set(sessionId, any.cwd);
      }
    }
    for (const [sessionId, cwd] of chats) {
      const stays = await keep(sessionId, cwd).catch(() => true);
      if (!stays) this.dropChat(sessionId);
    }
  }

  close(): void {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
    for (const id of [...this.clients.keys()]) this.drop(id);
  }

  private hook(sub: Sub): void {
    if (sub.hooked) return;
    const mine = this.clientDirs.get(sub.clientId) ?? new Map<string, number>();
    const cap = this.deps.maxDirsPerClient ?? MAX_DIRS_PER_CLIENT;
    if (!mine.has(sub.dir) && mine.size >= (sub.open ? cap : Math.floor(cap / 2))) return;
    let folder = this.folders.get(sub.dir);
    if (!folder) {
      const max = this.deps.maxDirs ?? MAX_DIRS;
      // Changed-list files get half the service's folders: tabs keep the rest.
      if (this.folders.size >= (sub.open ? max : Math.floor(max / 2))) return;
      folder = { watcher: null, subs: new Set(), touched: new Set() };
      this.folders.set(sub.dir, folder);
    }
    folder.subs.add(sub);
    sub.hooked = true;
    mine.set(sub.dir, (mine.get(sub.dir) ?? 0) + 1);
    this.clientDirs.set(sub.clientId, mine);
    if (!folder.watcher) folder.watcher = this.start(sub.dir, folder);
    if (this.deps.keep && !this.sweeper) {
      this.sweeper = setInterval(() => void this.sweep(), this.deps.sweepMs ?? SWEEP_MS);
      this.sweeper.unref?.();
    }
  }

  private unhook(sub: Sub): void {
    if (!sub.hooked) return;
    sub.hooked = false;
    const mine = this.clientDirs.get(sub.clientId);
    const n = (mine?.get(sub.dir) ?? 1) - 1;
    if (n > 0) mine?.set(sub.dir, n);
    else {
      mine?.delete(sub.dir);
      if (mine?.size === 0) this.clientDirs.delete(sub.clientId);
    }
    const folder = this.folders.get(sub.dir);
    if (!folder?.subs.delete(sub) || folder.subs.size > 0) return;
    clearTimeout(folder.timer);
    folder.watcher?.close();
    this.folders.delete(sub.dir);
    if (this.folders.size === 0) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }

  /** `file` as a `Sub.key`: `/`-separated, folded where the OS ignores case. */
  private keyOf(file: string): string {
    const slashes = this.platform === 'win32' ? file.replace(/\\/g, '/') : file;
    const fold = this.platform === 'win32' || this.platform === 'darwin';
    return (fold ? slashes.toLowerCase() : slashes).replace(/^\.\/|\/+$/g, '');
  }

  private start(dir: string, folder: Folder): FSWatcher | null {
    const changed = (file: string | null): void => {
      // Per folder, every event looks at its few files; recursively, only at those named.
      if (!this.recursive || file === null || folder.touched === 'all') folder.touched = 'all';
      else folder.touched.add(this.keyOf(file));
      clearTimeout(folder.timer);
      folder.timer = setTimeout(() => void this.check(folder), this.deps.debounceMs ?? DEBOUNCE_MS);
      folder.timer.unref?.();
    };
    const recursive = this.recursive && dir !== path.dirname(dir);
    try {
      const w = this.deps.watch
        ? this.deps.watch(dir, this.recursive, changed)
        : fsWatch(dir, { persistent: false, recursive }, (_event, file) =>
            changed(file ? String(file) : null),
          );
      // The folder went away (or the watch broke): look once more, then wait for a new `set`.
      w.on('error', () => {
        w.close();
        if (folder.watcher === w) folder.watcher = null;
        changed(null);
      });
      return w;
    } catch (err) {
      this.deps.onError?.(err, `files: watching ${dir}`);
      return null;
    }
  }

  private async check(folder: Folder): Promise<void> {
    const touched = folder.touched;
    folder.touched = new Set();
    const named = (sub: Sub): boolean => {
      if (touched === 'all') return true;
      for (const t of touched) if (sub.key === t || sub.key.startsWith(`${t}/`)) return true;
      return false;
    };
    const versions = new Map<string, Promise<string | null>>();
    for (const sub of [...folder.subs]) {
      if (!named(sub)) continue;
      let v = versions.get(sub.abs);
      if (!v) {
        v = this.version(sub.abs, sub.version);
        versions.set(sub.abs, v);
      }
      const now = await v;
      if (now === sub.version || !folder.subs.has(sub)) continue;
      sub.version = now;
      try {
        sub.send({
          event: 'files.changed',
          data: { sessionId: sub.sessionId, path: sub.rel, version: now },
        });
      } catch (err) {
        this.deps.onError?.(err, 'files: change notice');
      }
    }
  }
}
