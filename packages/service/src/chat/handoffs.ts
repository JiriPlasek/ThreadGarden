/**
 * The history files `chat.continue` writes for a target chat to read on its first
 * turn: `<dataDir>/handoffs/<target>/history.md`, the folder and file readable by
 * this user only. Each target has a folder of its own so a Claude target can be
 * given exactly that folder (`additionalDirectories`) and read the file without a
 * permission prompt, and without seeing any other chat's history.
 *
 * The file holds a copy of a conversation, so it is kept no longer than needed:
 * it goes once the target's first turn ends, and a sweep (at start, then hourly)
 * removes any left behind (a target that never started, a crash) after an hour.
 */
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { realTimers, type Timers } from './live-session.js';

/** A handoff no running target is reading is removed after this long. */
export const HANDOFF_STALE_MS = 60 * 60_000;
/** How often the sweep runs while the service runs. */
export const HANDOFF_SWEEP_MS = 60 * 60_000;

export type HandoffsDeps = {
  /** `<dataDir>/handoffs`. */
  dir: string;
  now?: () => number;
  timers?: Pick<Timers, 'setInterval' | 'clearInterval'>;
  onError: (err: unknown, context: string) => void;
  /** True while the host runs the target: its file may still be read. */
  inUse?: (target: string) => boolean;
};

export class Handoffs {
  /** Targets whose first turn has not ended yet. */
  private readonly waiting = new Set<string>();
  private sweeper: unknown;

  constructor(private readonly deps: HandoffsDeps) {}

  /** The folder a target's file lives in (the only one a Claude target is given). */
  dirOf(target: string): string {
    return path.join(this.deps.dir, target);
  }

  fileOf(target: string): string {
    return path.join(this.dirOf(target), 'history.md');
  }

  /** Writes (or replaces) the target's file; it is removed after the target's first turn. */
  async write(target: string, text: string): Promise<string> {
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    await mkdir(this.dirOf(target), { recursive: true, mode: 0o700 });
    const file = this.fileOf(target);
    await writeFile(file, text, { encoding: 'utf8', mode: 0o600 });
    this.waiting.add(target);
    return file;
  }

  /** Removes the target's folder; a failure is reported, never thrown. */
  async remove(target: string): Promise<void> {
    this.waiting.delete(target);
    await rm(this.dirOf(target), { recursive: true, force: true }).catch((err: unknown) =>
      this.deps.onError(err, `remove handoff of ${target}`),
    );
  }

  /** A chat's turn ended: a target that has read its history no longer needs the file. */
  turnEnded(sessionId: string): void {
    if (this.waiting.has(sessionId)) void this.remove(sessionId);
  }

  /**
   * Removes handoffs older than `HANDOFF_STALE_MS` that no running target holds,
   * including the single files an earlier build wrote (`<target>.md`).
   */
  async sweep(): Promise<void> {
    const now = (this.deps.now ?? Date.now)();
    let names: string[];
    try {
      names = await readdir(this.deps.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.deps.onError(err, 'list handoffs');
      return;
    }
    for (const name of names) {
      const target = name.endsWith('.md') ? name.slice(0, -3) : name;
      if (this.waiting.has(target) && this.deps.inUse?.(target)) continue;
      const full = path.join(this.deps.dir, name);
      const info = await stat(full).catch(() => null);
      if (!info || now - info.mtimeMs < HANDOFF_STALE_MS) continue;
      this.waiting.delete(target);
      await rm(full, { recursive: true, force: true }).catch((err: unknown) =>
        this.deps.onError(err, `remove stale handoff ${name}`),
      );
    }
  }

  /** Sweeps now and every `HANDOFF_SWEEP_MS` until `dispose`. */
  start(): void {
    const timers = this.deps.timers ?? realTimers;
    void this.sweep();
    this.sweeper = timers.setInterval(() => void this.sweep(), HANDOFF_SWEEP_MS);
  }

  dispose(): void {
    if (this.sweeper === undefined) return;
    (this.deps.timers ?? realTimers).clearInterval(this.sweeper);
    this.sweeper = undefined;
  }
}
