import { SHELL_ERRORS } from '@threadgarden/protocol';
import type { Timers } from '../chat/live-session.js';
import { ServiceError } from '../server/router.js';
import type { PtyFactory, PtyProcess } from './pty.js';
import type { ShellLine } from './shell-line.js';

export const SHELL_COALESCE_MS = 50;
export const SHELL_CHUNK_MAX_CHARS = 65_536;
export const SHELL_RATE_CHARS_PER_S = 524_288;
export const SHELL_STOP_GRACE_MS = 3_000;
/** node-pty throws when `kill` gets a signal on Windows. */
const IS_WINDOWS = process.platform === 'win32';
export const SKIP_MARKER = '\r\n\u001b[2m[… output skipped here: too fast to show …]\u001b[0m\r\n';

export type PtyCoreInit = {
  command: string;
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string | undefined>;
  scrollbackChars: number;
};

export type PtyCoreDeps = {
  pty: PtyFactory;
  line: (c: string) => ShellLine;
  now(): number;
  timers: Timers;
  /** Coalesced, rate-limited, at most SHELL_CHUNK_MAX_CHARS. */
  onChunk(offset: number, data: string): void;
  /** Every byte as it came. */
  onRaw?(data: string): void;
  onExit(exitCode: number | null, reason: 'exit' | 'stopped' | 'killed'): void;
  /** Called when `stop()` begins ('stopping'), before Ctrl+C is sent. */
  onState?(state: 'stopping'): void;
  /** Second and final stop step; default: today's pty.kill() then pty.kill('SIGKILL'). */
  terminate?(pty: PtyProcess, final: boolean): void;
};

/** `text` cut to its last `max` characters, starting at a line start when there is a line break. */
export const tailAtLine = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const kept = text.slice(text.length - max);
  const lineBreak = kept.indexOf('\n');
  return lineBreak >= 0 ? kept.slice(lineBreak + 1) : kept;
};

const defaultTerminate = (pty: PtyProcess, final: boolean): void => {
  if (!final) pty.kill();
  else if (!IS_WINDOWS) pty.kill('SIGKILL');
};

/** A PTY with coalesced, rate-limited output, a scrollback and the stop sequence. Emits nothing itself. */
export class PtyCore {
  private readonly pty: PtyProcess;
  private pending = '';
  private flushTimer: unknown;
  private graceTimer: unknown;
  private finalTimer: unknown;
  private emitted = 0;
  private scrollback = '';
  private windowStart: number;
  private windowChars = 0;
  private skipping = false;
  private stopRequested = false;
  private over = false;

  constructor(
    private readonly init: PtyCoreInit,
    private readonly deps: PtyCoreDeps,
  ) {
    this.windowStart = deps.now();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.env)) if (v !== undefined) env[k] = v;
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';
    try {
      const { file, args } = deps.line(init.command);
      this.pty = deps.pty(file, args, {
        cwd: init.cwd,
        cols: init.cols,
        rows: init.rows,
        env,
        name: 'xterm-256color',
      });
    } catch (err) {
      throw new ServiceError(SHELL_ERRORS.failed, err instanceof Error ? err.message : String(err));
    }
    this.pty.onData((d) => this.onData(d));
    this.pty.onExit((e) =>
      this.finish(e.signal ? null : e.exitCode, this.stopRequested ? 'stopped' : 'exit'),
    );
  }

  get pid(): number {
    return this.pty.pid;
  }

  get running(): boolean {
    return !this.over;
  }

  view(): { output: string; offset: number } {
    return { output: this.scrollback, offset: this.emitted - this.scrollback.length };
  }

  write(data: string): void {
    this.assertRunning();
    this.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    this.assertRunning();
    this.pty.resize(cols, rows);
  }

  stop(): void {
    this.assertRunning();
    if (this.stopRequested) return;
    this.stopRequested = true;
    this.deps.onState?.('stopping');
    const terminate = this.deps.terminate ?? defaultTerminate;
    this.graceTimer = this.deps.timers.setTimeout(() => {
      this.graceTimer = undefined;
      if (this.over) return;
      try {
        terminate(this.pty, false);
      } catch {
        // already gone, or can't be signalled: the final timer ends the run
      }
      this.finalTimer = this.deps.timers.setTimeout(() => {
        this.finalTimer = undefined;
        if (this.over) return;
        try {
          terminate(this.pty, true);
        } catch {
          // already gone
        }
        this.finish(null, 'stopped');
      }, SHELL_STOP_GRACE_MS);
    }, SHELL_STOP_GRACE_MS);
    // After arming the timer, so a PTY that throws here still ends.
    this.pty.write('\x03');
  }

  kill(): void {
    if (this.over) return;
    try {
      if (this.deps.terminate) this.deps.terminate(this.pty, true);
      else this.pty.kill();
    } catch {
      // already gone
    }
    this.finish(null, 'killed');
  }

  private assertRunning(): void {
    if (this.over) throw new ServiceError(SHELL_ERRORS.notRunning, 'The command has ended');
  }

  private onData(data: string): void {
    if (this.over) return;
    this.deps.onRaw?.(data);
    const now = this.deps.now();
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.windowChars = 0;
    }
    const take = Math.max(0, Math.min(data.length, SHELL_RATE_CHARS_PER_S - this.windowChars));
    if (take > 0) {
      this.pending += take === data.length ? data : data.slice(0, take);
      this.windowChars += take;
      if (take === data.length) this.skipping = false;
    }
    if (take < data.length && !this.skipping) {
      this.skipping = true;
      this.pending += SKIP_MARKER;
    }
    if (this.pending && this.flushTimer === undefined) {
      this.flushTimer = this.deps.timers.setTimeout(() => {
        this.flushTimer = undefined;
        this.flush();
      }, SHELL_COALESCE_MS);
    }
  }

  private flush(): void {
    if (this.flushTimer !== undefined) {
      this.deps.timers.clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    while (this.pending) {
      const data = this.pending.slice(0, SHELL_CHUNK_MAX_CHARS);
      this.pending = this.pending.slice(data.length);
      this.deps.onChunk(this.emitted, data);
      this.emitted += data.length;
      this.scrollback += data;
      if (this.scrollback.length > this.init.scrollbackChars) {
        this.scrollback = tailAtLine(this.scrollback, this.init.scrollbackChars);
      }
    }
  }

  private finish(exitCode: number | null, reason: 'exit' | 'stopped' | 'killed'): void {
    if (this.over) return;
    this.flush();
    this.over = true;
    if (this.graceTimer !== undefined) this.deps.timers.clearTimeout(this.graceTimer);
    if (this.finalTimer !== undefined) this.deps.timers.clearTimeout(this.finalTimer);
    this.graceTimer = undefined;
    this.finalTimer = undefined;
    this.deps.onExit(exitCode, reason);
  }
}

