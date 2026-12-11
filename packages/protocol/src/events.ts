import { z } from 'zod';
import { ClaudeAccountSchema } from './claude-login.js';
import { ContinuationLinksSchema } from './continuation.js';
import { FileChangedEventSchema } from './files.js';
import { GitChangedEventSchema } from './git.js';
import { MachineStatsSchema } from './machine-stats.js';
import { McpStateSchema } from './mcp.js';
import { ShellRunSchema } from './shell.js';
import { ProcessRunSchema } from './processes.js';
import { AwayItemSchema, AwayStateSchema } from './away.js';
import { ChatHeaderInfoSchema, ChatStatusSchema, PromptSuggestionSchema } from './chat.js';
import { ChatItemSchema, QueuedMessageSchema, ReturnedMessageSchema } from './items.js';
import { PairedMachineSchema, PhoneAccessSchema } from './machines.js';
import { MachinePowerStatusSchema } from './power.js';
import { ChatTaskSchema } from './tasks.js';
import { UpdateStatusSchema } from './update.js';
import { ScheduledSendSchema, UsageStateSchema } from './usage.js';

export const ChatItemsEventSchema = z.object({
  sessionId: z.string(),
  seq: z.number(),
  items: z.array(ChatItemSchema),
  replace: z.boolean().optional(),
});
export type ChatItemsEvent = z.infer<typeof ChatItemsEventSchema>;

export const ChatStatusEventSchema = z.object({
  sessionId: z.string(),
  seq: z.number(),
  status: ChatStatusSchema,
  header: ChatHeaderInfoSchema.optional(),
  waitingFor: z.string().optional(),
  /** Current prediction; null clears it. Optional for older services. */
  promptSuggestion: PromptSuggestionSchema.nullable().optional(),
  /**
   * Messages sent while Claude was working that it has not read yet, oldest
   * first (the whole list, replacing the last one). Absent from services that
   * predate it; empty when nothing waits.
   */
  queued: z.array(QueuedMessageSchema).optional(),
  /**
   * The chat's new `sortAt`, on the first `chat.status` after a user message
   * or a request in this run raised it (only that one), so a list can move the
   * chat without asking for its pages again. Absent otherwise, and from
   * services that predate it.
   */
  sortAt: z.number().optional(),
});
export type ChatStatusEvent = z.infer<typeof ChatStatusEventSchema>;

/**
 * The full task list of a chat Threadgarden runs (replaces the previous one). It is
 * sequenced in the same per-session log as `chat.items` / `chat.status`, so
 * `chat.since` replays it.
 */
export const ChatTasksEventSchema = z.object({
  sessionId: z.string(),
  seq: z.number(),
  tasks: z.array(ChatTaskSchema),
});
export type ChatTasksEvent = z.infer<typeof ChatTasksEventSchema>;

export const events = {
  'chat.items': ChatItemsEventSchema,
  'chat.status': ChatStatusEventSchema,
  'chat.tasks': ChatTasksEventSchema,
  'sessions.changed': z.object({ sessionIds: z.array(z.string()) }),
  'projects.changed': z.object({}),
  'external.changed': z.object({}),
  'index.progress': z.object({ done: z.number(), total: z.number() }),
  needsYou: z.object({
    sessionId: z.string(),
    title: z.string(),
    projectName: z.string(),
    what: z.string(),
  }),
  // ── v1.1 T2: "Your turn" ──────────────────────────────────────────────────
  /**
   * A Threadgarden chat ended a turn (once per turn), or the wait for its
   * background agents after one ended is over; the UI decides whether to notify.
   */
  chatFinished: z.object({
    sessionId: z.string(),
    title: z.string(),
    projectName: z.string(),
  }),
  /**
   * Queued messages Claude will never read came back (Stop cancelled them, or
   * the process ended), oldest first: the UI puts them back into the chat's
   * message box, as the terminal does. The service has already put their text
   * in front of the chat's saved draft (`withReturned`), so a UI that has not
   * loaded that draft has nothing to do.
   */
  messagesReturned: z.object({
    sessionId: z.string(),
    messages: z.array(ReturnedMessageSchema),
  }),
  // ── v1.2 B1: buckets ──────────────────────────────────────────────────────
  /**
   * An on-hold chat's time ran out: it is back in Active and under Needs you
   * (`backFromHold`). Sent once, when the service notices; the UI decides
   * whether to notify.
   */
  chatBackFromHold: z.object({
    sessionId: z.string(),
    title: z.string(),
    projectName: z.string(),
  }),
  // ── v1.3 B: usage limits and scheduled sends ───────────────────────────────
  /** The account's usage state changed (a rate-limit event, a reading, a refused chat). */
  'usage.changed': UsageStateSchema,
  /** Every scheduled send (as `scheduled.list` without a chat), after any change. */
  'scheduled.changed': z.object({ items: z.array(ScheduledSendSchema) }),
  /** A scheduled message went out; `late` when it was due while the service was not running. */
  scheduledSent: z.object({
    sessionId: z.string(),
    title: z.string(),
    projectName: z.string(),
    late: z.boolean(),
    dueAt: z.number(),
    /** The service's own, continuing a chat a usage limit cut off. */
    auto: z.boolean().optional(),
  }),
  // ── v1.4: machines ─────────────────────────────────────────────────────────
  /** Every paired machine (as `machines.list`), after any change; local clients only. */
  'machines.changed': z.array(PairedMachineSchema),
  /** Let my phone connect changed (as `phoneAccess.get`); local clients only. */
  'phoneAccess.changed': PhoneAccessSchema,
  /** Power: this machine's power status changed (machines that advertise `power`). */
  'power.changed': MachinePowerStatusSchema,
  /** Protocol 10: this machine's update changed stage or ended. */
  'update.progress': UpdateStatusSchema,
  /** Protocol 11, local only: every waiting message and machine being started (as `away.list` without a machine). */
  'away.changed': z.object({ items: z.array(AwayItemSchema), states: z.array(AwayStateSchema) }),
  /** Protocol 12: a chat's MCP servers changed (as `mcp.list`). */
  'mcp.changed': McpStateSchema,
  /** Protocol 13: a `!` command started, changed state or ended. */
  'shell.run': ShellRunSchema,
  /** Protocol 13: more of a command's output; `offset` is how many emitted characters came before `data`. */
  'shell.output': z.object({
    runId: z.string(),
    sessionId: z.string(),
    offset: z.number().int().nonnegative(),
    data: z.string(),
  }),
  /** `processes` capability: a process started, changed state or ended. */
  'process.run': ProcessRunSchema,
  /** `processes` capability: more of a process's output; `offset` is how many emitted characters came before `data`. */
  'process.output': z.object({
    runId: z.string(),
    offset: z.number().int().nonnegative(),
    data: z.string(),
  }),
  /** `processes` capability: saved commands changed, or a run was dismissed. */
  'processes.changed': z.object({}),
  /** Protocol 14: the Claude account or its sign-in changed (as `claude.account`). */
  'claude.account': ClaudeAccountSchema,
  /** Protocol 17: a file a client watches (`files.watch`) changed on disk; `version` null: deleted. */
  'files.changed': FileChangedEventSchema,
  /** `git` capability: the chat's repository changed; ask `git.status` again. */
  'git.changed': GitChangedEventSchema,
  /** Protocol 16: a chat's continuation links changed (`chat.continue` started its target). */
  'chat.continuation': z.object({ sessionId: z.string(), links: ContinuationLinksSchema }),
  /** `machine-stats` capability: a fresh reading, every few seconds while a client is connected. */
  'machine.stats': MachineStatsSchema,
} as const;

export type EventName = keyof typeof events;
export type EventData<E extends EventName> = z.infer<(typeof events)[E]>;
