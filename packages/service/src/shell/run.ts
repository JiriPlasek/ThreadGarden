import { SHELL_SCROLLBACK_CHARS, type EventMsg, type ShellRun } from '@threadgarden/protocol';
import type { Timers } from '../chat/live-session.js';
import type { PtyFactory } from './pty.js';
import {
  PtyCore,
  SHELL_CHUNK_MAX_CHARS,
  SHELL_COALESCE_MS,
  SHELL_RATE_CHARS_PER_S,
  SHELL_STOP_GRACE_MS,
  SKIP_MARKER,
  tailAtLine,
} from './pty-core.js';
import type { ShellLine } from './shell-line.js';
import { limitOutput, terminalText } from './terminal-text.js';

export const SHELL_TRANSCRIPT_TAIL_CHARS = 1_048_576;
export {
  SHELL_CHUNK_MAX_CHARS,
  SHELL_COALESCE_MS,
  SHELL_RATE_CHARS_PER_S,
  SHELL_STOP_GRACE_MS,
  SKIP_MARKER,
};

export type ShellRunEnd = {
  exitCode: number | null;
  reason: 'exit' | 'stopped' | 'session';
  durationMs: number;
  transcript: string;
};

type Init = {
  runId: string;
  sessionId: string;
  command: string;
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string | undefined>;
};

type Deps = {
  pty: PtyFactory;
  line: (command: string) => ShellLine;
  emit(e: EventMsg): void;
  now(): number;
  timers: Timers;
  onEnd(end: ShellRunEnd): void;
};

/** One `!` command in its own pseudo-terminal. Input goes to the PTY and nowhere else. */
export class PtyRun {
  private readonly run: ShellRun;
  private readonly core: PtyCore;
  private raw = '';
  private rawTotal = 0;

  constructor(
    init: Init,
    private readonly deps: Deps,
  ) {
    this.run = {
      runId: init.runId,
      sessionId: init.sessionId,
      command: init.command,
      cwd: init.cwd,
      cols: init.cols,
      rows: init.rows,
      startedAt: deps.now(),
      state: 'running',
    };
    this.core = new PtyCore(
      {
        command: init.command,
        cwd: init.cwd,
        cols: init.cols,
        rows: init.rows,
        env: init.env,
        scrollbackChars: SHELL_SCROLLBACK_CHARS,
      },
      {
        pty: deps.pty,
        line: deps.line,
        now: deps.now,
        timers: deps.timers,
        onChunk: (offset, data) =>
          deps.emit({
            event: 'shell.output',
            data: { runId: this.run.runId, sessionId: this.run.sessionId, offset, data },
          }),
        onRaw: (d) => this.onRaw(d),
        onState: () => {
          this.run.state = 'stopping';
          this.emitRun();
        },
        onExit: (exitCode, reason) =>
          this.finish(exitCode, reason === 'killed' ? 'session' : reason),
      },
    );
    this.emitRun();
  }

  get info(): ShellRun {
    return { ...this.run };
  }

  get running(): boolean {
    return this.core.running;
  }

  view(): { output: string; offset: number } {
    return this.core.view();
  }

  write(data: string): void {
    this.core.write(data);
  }

  resize(cols: number, rows: number): void {
    this.core.resize(cols, rows);
    this.run.cols = cols;
    this.run.rows = rows;
    this.emitRun();
  }

  stop(): void {
    this.core.stop();
  }

  kill(): void {
    this.core.kill();
  }

  /** The appended entries' item ids: the `! command` line and its output. */
  markAppended(entryId: string, outputId?: string): void {
    this.run.entryId = entryId;
    if (outputId !== undefined) this.run.outputId = outputId;
    this.emitRun();
  }

  private emitRun(): void {
    this.deps.emit({ event: 'shell.run', data: this.info });
  }

  private onRaw(data: string): void {
    this.raw += data;
    this.rawTotal += data.length;
    if (this.raw.length > 2 * SHELL_TRANSCRIPT_TAIL_CHARS) {
      this.raw = this.raw.slice(this.raw.length - SHELL_TRANSCRIPT_TAIL_CHARS);
    }
  }

  private finish(exitCode: number | null, reason: ShellRunEnd['reason']): void {
    const endedAt = this.deps.now();
    this.run.state = 'ended';
    this.run.endedAt = endedAt;
    this.run.exitCode = exitCode;
    this.run.endReason = reason;
    this.emitRun();
    const tail = tailAtLine(this.raw, SHELL_TRANSCRIPT_TAIL_CHARS);
    const text = terminalText(tail);
    // When the start was dropped, CUT_NOTE counts it too.
    const transcript = limitOutput(text, text.length + (this.rawTotal - tail.length));
    this.deps.onEnd({ exitCode, reason, durationMs: endedAt - this.run.startedAt, transcript });
  }
}
