/**
 * `files.watch` and the `files.changed` event: each connection says which
 * files of a chat it has open, and is told when one of them changes on disk.
 * Only those files are watched, through their folders (`fs.watch` on the
 * folder sees a save by rename, a delete and a re-create alike); a folder's
 * watcher is shared by every connection watching a file in it, and closed
 * when the last one stops or disconnects.
 */
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { EventMsg } from '@threadgarden/protocol';
import { currentVersion } from './content.js';

/** How long a folder stays quiet before its watched files are looked at. */
const DEBOUNCE_MS = 150;
/** Folders watched at once, service-wide; files in folders past it are not watched. */
const MAX_DIRS = 1000;

type Send = (e: EventMsg) => void;
type Sub = {
  sessionId: string;
  rel: string;
  abs: string;
  dir: string;
  version: string | null;
  send: Send;
};
type Folder = { watcher: FSWatcher | null; subs: Set<Sub>; timer?: NodeJS.Timeout };

export type FileWatchesDeps = {
  /** The file `rel` of the chat folder `cwd` (missing allowed); throws for a path not allowed. */
  resolve(cwd: string, rel: string): Promise<{ abs: string; rel: string }>;
  version?: (abs: string, previous?: string | null) => Promise<string | null>;
  watch?: (dir: string, onChange: () => void) => FSWatcher;
  debounceMs?: number;
  maxDirs?: number;
  onError?(err: unknown, context: string): void;
};

export class FileWatches {
  /** By connection, then chat, then path. */
  private readonly clients = new Map<string, Map<string, Map<string, Sub>>>();
  private readonly folders = new Map<string, Folder>();
  private readonly version: (abs: string, previous?: string | null) => Promise<string | null>;

  constructor(private readonly deps: FileWatchesDeps) {
    this.version = deps.version ?? currentVersion;
  }

  /** Folders being watched now (tests). */
  watchedFolders(): string[] {
    return [...this.folders].filter(([, f]) => f.watcher).map(([dir]) => dir);
  }

  /**
   * The files `clientId` has open in the chat: replaces its earlier set for
   * that chat (empty clears it). A path that isn't allowed rejects the whole
   * call and changes nothing; one whose folder is gone is skipped.
   */
  async set(
    clientId: string,
    send: Send,
    sessionId: string,
    cwd: string,
    rels: readonly string[],
  ): Promise<void> {
    const resolved: { abs: string; rel: string }[] = [];
    for (const rel of rels) {
      try {
        resolved.push(await this.deps.resolve(cwd, rel));
      } catch (err) {
        if ((err as { code?: string }).code === 'NOT_FOUND') continue;
        throw err;
      }
    }
    const chats = this.clients.get(clientId) ?? new Map<string, Map<string, Sub>>();
    this.clients.set(clientId, chats);
    const before = chats.get(sessionId) ?? new Map<string, Sub>();
    const after = new Map<string, Sub>();
    for (const r of resolved) {
      const kept = before.get(r.rel);
      if (kept && kept.abs === r.abs) {
        after.set(r.rel, kept);
        before.delete(r.rel);
        continue;
      }
      after.set(r.rel, {
        sessionId,
        rel: r.rel,
        abs: r.abs,
        dir: path.dirname(r.abs),
        version: await this.version(r.abs),
        send,
      });
    }
    for (const sub of before.values()) this.unhook(sub);
    if (after.size === 0) chats.delete(sessionId);
    else chats.set(sessionId, after);
    if (chats.size === 0) this.clients.delete(clientId);
    for (const sub of after.values()) this.hook(sub);
  }

  /** A connection closed: everything it watched stops. */
  drop(clientId: string): void {
    const chats = this.clients.get(clientId);
    if (!chats) return;
    this.clients.delete(clientId);
    for (const subs of chats.values()) for (const sub of subs.values()) this.unhook(sub);
  }

  close(): void {
    for (const id of [...this.clients.keys()]) this.drop(id);
  }

  private hook(sub: Sub): void {
    let folder = this.folders.get(sub.dir);
    if (!folder) {
      if (this.folders.size >= (this.deps.maxDirs ?? MAX_DIRS)) return;
      folder = { watcher: null, subs: new Set() };
      this.folders.set(sub.dir, folder);
    }
    folder.subs.add(sub);
    if (!folder.watcher) folder.watcher = this.start(sub.dir, folder);
  }

  private unhook(sub: Sub): void {
    const folder = this.folders.get(sub.dir);
    if (!folder?.subs.delete(sub) || folder.subs.size > 0) return;
    clearTimeout(folder.timer);
    folder.watcher?.close();
    this.folders.delete(sub.dir);
  }

  private start(dir: string, folder: Folder): FSWatcher | null {
    const changed = (): void => {
      clearTimeout(folder.timer);
      folder.timer = setTimeout(() => void this.check(folder), this.deps.debounceMs ?? DEBOUNCE_MS);
      folder.timer.unref?.();
    };
    try {
      const w = this.deps.watch
        ? this.deps.watch(dir, changed)
        : fsWatch(dir, { persistent: false }, changed);
      // The folder went away (or the watch broke): look once more, then wait for a new `set`.
      w.on('error', () => {
        w.close();
        if (folder.watcher === w) folder.watcher = null;
        changed();
      });
      return w;
    } catch (err) {
      this.deps.onError?.(err, `files: watching ${dir}`);
      return null;
    }
  }

  private async check(folder: Folder): Promise<void> {
    const versions = new Map<string, Promise<string | null>>();
    for (const sub of [...folder.subs]) {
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
