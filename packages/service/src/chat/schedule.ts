/**
 * Timers a Claude Code process holds in memory: a `/loop` wake-up
 * (`ScheduleWakeup`) and scheduled prompts (`CronCreate`). They fire only while
 * that process runs, so a chat holding one must not be closed between turns
 * (idle reclaim, a restart for MCP changes) and keeps its machine awake. What
 * this reads is also kept, so a loop outlives its process (`Loops`).
 *
 * Read from the stream: the assistant's `tool_use` blocks give the tool's name,
 * and the user message answering one carries the tool's structured output in
 * `tool_use_result` (`ScheduleWakeupOutput`, `CronCreateOutput`,
 * `CronDeleteOutput` in the SDK's tool types).
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

/** A wake-up counts this long after its time: it can fire late, e.g. right after a turn. */
export const WAKE_GRACE_MS = 5 * 60_000;
/** Claude Code before 2.1.330 ends a recurring job after 7 days; later ones say when (`maxAgeMs`). */
export const CRON_MAX_MS = 7 * 24 * 60 * 60_000;
/** `ScheduleWakeup` clamps its delay to [60, 3600] seconds. */
const WAKE_MIN_S = 60;
const WAKE_MAX_S = 3600;

const TOOLS = new Set(['ScheduleWakeup', 'CronCreate', 'CronDelete']);

type Job = { until: number };

/** What the model did with the timers of its process. */
export type ScheduleChange =
  /** The loop's next wake-up (there is one per process: a new one replaces it). */
  | { kind: 'wake'; prompt: string; at: number }
  | { kind: 'wakeStopped' }
  | {
      kind: 'job';
      id: string;
      cron: string;
      prompt: string;
      recurring: boolean;
      /** Kept by Claude Code in the project's folder; any of its sessions there runs it. */
      durable: boolean;
      nextAt?: number;
      maxAgeMs?: number;
    }
  | { kind: 'jobGone'; id: string };

const isRec = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
const num = (x: unknown): number | undefined =>
  typeof x === 'number' && Number.isFinite(x) ? x : undefined;

export class ScheduleTracker {
  /** Open calls of the tools above, by `tool_use` id. */
  private readonly calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  private wakeAt: number | null = null;
  private readonly jobs = new Map<string, Job>();

  constructor(
    private readonly now: () => number,
    private readonly tell?: (change: ScheduleChange) => void,
  ) {}

  /** Reads one stream message. */
  apply(m: SDKMessage): void {
    const x: unknown = m;
    if (!isRec(x) || !isRec(x.message)) return;
    const content = x.message.content;
    if (!Array.isArray(content)) return;
    if (x.type === 'assistant') {
      for (const b of content) {
        if (!isRec(b) || b.type !== 'tool_use' || typeof b.id !== 'string') continue;
        if (typeof b.name !== 'string' || !TOOLS.has(b.name)) continue;
        this.calls.set(b.id, { name: b.name, input: isRec(b.input) ? b.input : {} });
        if (b.name === 'ScheduleWakeup') this.wakeCalled(b.input);
      }
    } else if (x.type === 'user') {
      for (const b of content) {
        if (!isRec(b) || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
        const call = this.calls.get(b.tool_use_id);
        if (call === undefined) continue;
        this.calls.delete(b.tool_use_id);
        if (b.is_error === true) continue;
        this.answered(call.name, call.input, x.tool_use_result);
      }
    }
  }

  /** A timer is waiting to fire in this process. */
  get pending(): boolean {
    const now = this.now();
    if (this.wakeAt !== null && now >= this.wakeAt + WAKE_GRACE_MS) this.wakeAt = null;
    for (const [id, j] of this.jobs) if (now >= j.until) this.jobs.delete(id);
    return this.wakeAt !== null || this.jobs.size > 0;
  }

  /** The process is gone: its timers went with it. */
  clear(): void {
    this.calls.clear();
    this.wakeAt = null;
    this.jobs.clear();
  }

  /** From the call itself, in case the output carries no time. */
  private wakeCalled(input: unknown): void {
    if (!isRec(input)) return;
    if (input.stop === true) {
      this.wakeAt = null;
      return;
    }
    const delay = num(input.delaySeconds);
    if (delay === undefined) return;
    const s = Math.min(WAKE_MAX_S, Math.max(WAKE_MIN_S, delay));
    this.wakeAt = this.now() + s * 1000;
  }

  private answered(name: string, input: Record<string, unknown>, out: unknown): void {
    if (!isRec(out)) return;
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    if (name === 'ScheduleWakeup') {
      if (out.stopped === true) {
        this.wakeAt = null;
        this.tell?.({ kind: 'wakeStopped' });
        return;
      }
      const at = num(out.scheduledFor);
      if (at !== undefined) this.wakeAt = at;
      if (this.wakeAt !== null && prompt !== '')
        this.tell?.({ kind: 'wake', prompt, at: this.wakeAt });
    } else if (name === 'CronCreate') {
      if (typeof out.id !== 'string') return;
      const next = num(out.nextFireAt);
      const maxAgeMs = num(out.maxAgeMs);
      const recurring = out.recurring !== false;
      // A one-shot job ends when it fires; a recurring one when deleted or at its age limit.
      const until =
        !recurring && next !== undefined
          ? next + WAKE_GRACE_MS
          : this.now() + (maxAgeMs ?? CRON_MAX_MS);
      this.jobs.set(out.id, { until });
      if (prompt !== '' && typeof input.cron === 'string')
        this.tell?.({
          kind: 'job',
          id: out.id,
          cron: input.cron,
          prompt,
          recurring,
          durable: out.durable === true,
          ...(next === undefined ? {} : { nextAt: next }),
          ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
        });
    } else if (name === 'CronDelete') {
      if (typeof out.id !== 'string') return;
      this.jobs.delete(out.id);
      this.tell?.({ kind: 'jobGone', id: out.id });
    }
  }
}
