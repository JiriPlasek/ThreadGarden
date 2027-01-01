import { z } from 'zod';
import { PermissionModeSchema } from './permissions.js';

/**
 * Coordinator threads: a coordinator chat starts other chats (threads) once the
 * owner approves its plan. Design:
 * docs/superpowers/specs/2026-12-30-coordinator-threads-design.md.
 */

/** Advertised in `hello` by a service that serves `chatThreads.*` (added without a protocol bump). */
export const CHAT_THREADS_CAPABILITY = 'chat-threads';
/** Most threads one plan starts. */
export const THREADS_PER_PLAN = 8;
/** Most characters of a thread's report to its coordinator. */
export const THREAD_REPORT_MAX = 4000;
/** Most messages a coordinator may send one thread. */
export const THREAD_MESSAGES_MAX = 5;

export const CHAT_THREADS_ERRORS = {
  /** The coordinator's folder is in no git repository with a commit. */
  noGit: 'THREADS_NO_GIT',
  /** The thread has had all the messages its coordinator may send it. */
  limit: 'THREADS_LIMIT',
  /** The owner stopped the thread, so its coordinator may not message it. */
  stopped: 'THREADS_STOPPED',
  /** The thread works or waits for the owner, so it can't be committed. */
  working: 'THREADS_WORKING',
  /** The coordinator has threads running or queued, so it can't be archived. */
  running: 'THREADS_RUNNING',
} as const;

export const ThreadAgentSchema = z.enum(['claude', 'codex']);
export type ThreadAgent = z.infer<typeof ThreadAgentSchema>;

/** Provider-owned names. An approved thread without an effort uses its runtime's default. */
export const ThreadEffortSchema = z.string().min(1).max(64).regex(/^\S+$/);
export const ThreadEffortsSchema = z.partialRecord(ThreadAgentSchema, ThreadEffortSchema);
export type ThreadEfforts = z.infer<typeof ThreadEffortsSchema>;
export const ThreadEffortLevelsSchema = z.object({
  claude: z.array(ThreadEffortSchema),
  codex: z.array(ThreadEffortSchema),
});

export const ThreadPlanItemSchema = z.object({
  /** One line. */
  title: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[^\r\n\u2028\u2029]*$/),
  task: z.string().min(1).max(8000),
  agent: ThreadAgentSchema,
  /** Requested by the coordinator in a proposal. The owner can change or clear it at approval. */
  effort: ThreadEffortSchema.optional(),
});
export type ThreadPlanItem = z.infer<typeof ThreadPlanItemSchema>;

export const ThreadPlanSchema = z.object({
  threads: z.array(ThreadPlanItemSchema).min(1).max(THREADS_PER_PLAN),
  /** What the threads start in; never plan mode, where they could change nothing. */
  permissionMode: PermissionModeSchema.exclude(['plan']),
});
export type ThreadPlan = z.infer<typeof ThreadPlanSchema>;

/** What the plan card shows; the answer is a `ThreadPlan`. */
export const ThreadProposalSchema = ThreadPlanSchema.extend({
  /** The coordinator's folder has uncommitted changes. */
  uncommitted: z.boolean(),
  /** Files copied over to each thread's folder. */
  copies: z.array(z.string()),
  /** Why an agent can't be picked; absent for one that can. */
  unavailable: z.partialRecord(ThreadAgentSchema, z.string()),
  /** Levels offered by each agent's default model on the coordinator's machine. */
  effortLevels: ThreadEffortLevelsSchema.partial().optional(),
});
export type ThreadProposal = z.infer<typeof ThreadProposalSchema>;

export const ChatThreadStateSchema = z.enum([
  'queued',
  'working',
  'needsYou',
  'ready',
  'done',
  'stopped',
  'interrupted',
  'failed',
]);
export type ChatThreadState = z.infer<typeof ChatThreadStateSchema>;

const count = z.number().int().nonnegative();

export const ChatThreadSchema = z.object({
  sessionId: z.string(),
  coordinatorId: z.string(),
  title: z.string(),
  agent: ThreadAgentSchema,
  /** The initial choice. Later changes in the child chat are independent. */
  effort: ThreadEffortSchema.optional(),
  state: ChatThreadStateSchema,
  branch: z.string(),
  base: z.string(),
  /** Its place in the plan. */
  position: count,
  changes: z
    .object({ files: count, added: count, removed: count, uncommitted: z.boolean() })
    .optional(),
  worktree: z.enum(['present', 'removed']),
  /** The thread's chat is archived. Its worktree can still be present. */
  archived: z.boolean().optional(),
  /** Supplied by chat lists. A queued or failed thread may have no chat yet. */
  hasChat: z.boolean().optional(),
  /** A stopped queue entry without a chat that the service can archive or restore. */
  canArchive: z.boolean().optional(),
  /** Background agents and processes in this nested chat, as on a top-level row. */
  runningTasks: count.optional(),
  /** Last known archive outcome. A retained branch can outlive a removed worktree. */
  branchKept: z.boolean().optional(),
  error: z.string().optional(),
});
export type ChatThread = z.infer<typeof ChatThreadSchema>;

/** `chatThreads.diff`: the thread's changed files, and one file's diff when `path` is named. */
export const ChatThreadDiffSchema = z.object({
  files: z.array(z.object({ path: z.string(), added: count, removed: count })),
  diff: z.string().optional(),
});
export type ChatThreadDiff = z.infer<typeof ChatThreadDiffSchema>;
