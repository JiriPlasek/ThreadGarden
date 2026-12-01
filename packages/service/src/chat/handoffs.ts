/**
 * The history files `chat.continue` writes for a target chat to read on its first
 * turn: `<dataDir>/handoffs/<target>/history.md`, the folder and file readable by
 * this user only. Each target has a folder of its own so a Claude target can be
 * given exactly that folder (`additionalDirectories`) and read the file without a
 * permission prompt, and without seeing any other chat's history.
 *
 * The file holds a copy of a conversation, so it is kept no longer than needed:
 * it goes once the target finishes a turn that succeeded. A turn that failed (a
 * usage limit, a sign-in, an overloaded API) leaves it for the retry, since the
 * target's first message still points at it. A sweep (at start, then hourly)
 * removes a file whose target this machine doesn't know after an hour (it never
 * started, or a crash came first), and any file after a week.
 */
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { realTimers, type Timers } from './live-session.js';

/** A handoff whose target this machine doesn't know is removed after this long. */
export const HANDOFF_STALE_MS = 60 * 60_000;
/** Any handoff is removed after this long, its target's turns failing or not. */
export const HANDOFF_MAX_MS = 7 * 24 * 60 * 60_000;
/** How often the sweep runs while the service runs. */
export const HANDOFF_SWEEP_MS = 60 * 60_000;

export type HandoffsDeps = {
  /** `<dataDir>/handoffs`. */
  dir: string;
  now?: () => number;
  timers?: Pick<Timers, 'setInterval' | 'clearInterval'>;
  onError: (err: unknown, context: string) => void;
  /** This machine knows the chat (running, or indexed): it may still read its file. */
  exists?: (target: string) => boolean;
};

export class Handoffs {
  /** Targets with a file on disk: written here, or found by a sweep. */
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

  /** The folder a target may read while its history waits for it; undefined once it is gone. */
  readableDirs(target: string): string[] | undefined {
    return this.waiting.has(target) ? [this.dirOf(target)] : undefined;
  }

  /** Writes (or replaces) the target's file; it is removed after the target's first good turn. */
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

  /** A chat finished a turn that succeeded: a target has read its history by then. */
  turnEnded(sessionId: string): void {
    if (this.waiting.has(sessionId)) void this.remove(sessionId);
  }

  /**
   * Removes handoffs whose target this machine doesn't know, after
   * `HANDOFF_STALE_MS`, and every one after `HANDOFF_MAX_MS`; the others are
   * remembered, so a target's good turn removes its file after a restart too.
   * Also removes the single files an earlier build wrote (`<target>.md`).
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
      const legacy = name.endsWith('.md');
      const target = legacy ? name.slice(0, -3) : name;
      const full = path.join(this.deps.dir, name);
      const info = await stat(full).catch(() => null);
      if (!info) continue;
      const age = now - info.mtimeMs;
      const known = this.deps.exists?.(target) ?? false;
      if (legacy || age >= HANDOFF_MAX_MS || (!known && age >= HANDOFF_STALE_MS)) {
        this.waiting.delete(target);
        await rm(full, { recursive: true, force: true }).catch((err: unknown) =>
          this.deps.onError(err, `remove stale handoff ${name}`),
        );
      } else this.waiting.add(target);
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
