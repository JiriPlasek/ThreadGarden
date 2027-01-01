import { z } from 'zod';
import { ChatThreadSchema } from './chat-threads.js';
import { PermissionModeSchema } from './permissions.js';

export const ChatStatusSchema = z.enum([
  'needsYou',
  'working',
  'idle',
  'paused',
  'failed',
  'history',
  'unknown',
]);
export type ChatStatus = z.infer<typeof ChatStatusSchema>;

/**
 * Advertised in `hello` by a service whose `chat.create` with empty text and no
 * images starts the chat without a first message: the agent is asked nothing
 * until the user writes in the chat. An older service would send the empty text.
 */
export const CHAT_CREATE_EMPTY_CAPABILITY = 'chat-create-empty';

/** A transient prediction of the next user prompt, never part of the transcript. */
export const PromptSuggestionSchema = z.object({ id: z.string(), text: z.string() });
export type PromptSuggestion = z.infer<typeof PromptSuggestionSchema>;

export const ExternalInfoSchema = z.object({
  shortId: z.string().optional(),
  kind: z.string(),
  state: z.string().optional(),
  status: z.string().optional(),
  waitingFor: z.string().optional(),
  pid: z.number().optional(),
  name: z.string().optional(),
});
export type ExternalInfo = z.infer<typeof ExternalInfoSchema>;

// ── v1.2 B1: buckets ──────────────────────────────────────────────────────────

/**
 * v1.2: every chat is in exactly one bucket — Threadgarden's own metadata, never
 * written into Claude Code's data. `active` is the default.
 */
export const BucketSchema = z.enum(['active', 'onHold', 'archived']);
export type Bucket = z.infer<typeof BucketSchema>;

/** Most characters of an on-hold note ("waiting for review from Petr"). */
export const HOLD_NOTE_MAX = 200;

// ──────────────────────────────────────────────────────────────────────────────

export const ChatSummarySchema = z.object({
  agentPair: z
    .object({ peerId: z.string(), activeId: z.string(), firstId: z.string().optional() })
    .optional(),
  sessionId: z.string(),
  title: z.string(),
  projectId: z.string(),
  cwd: z.string(),
  status: ChatStatusSchema,
  preview: z.string(),
  lastActivity: z.number(),
  /**
   * What lists sort by (`sidebarTime`): the chat's last user message or
   * handoff (a turn that ended, a permission request or question), never
   * lowered by seeing or answering it and never moved by streamed output.
   * `lastActivity` is still what the row's time shows. Absent from older services.
   */
  sortAt: z.number().optional(),
  /**
   * Tokens the chat's replies processed: input, output, cache reads and cache
   * writes summed (cache reads count again on every turn). Subagents' replies
   * are in it. Changes after a turn, once the chat is indexed again and once
   * more when its subagents' transcripts were read. Absent when the history
   * reports no usage.
   */
  totalTokens: z.number().int().nonnegative().optional(),
  /**
   * What those tokens would cost at API list prices: a rough figure, not what
   * a subscription costs. `unpricedModels` names the chat's models without a
   * known price, which it leaves out. Only in `chat.open` and
   * `sessions.summaries`; absent without a priced model, until the chat's
   * statistics are complete, and from older services.
   */
  estimatedCost: z
    .object({ usd: z.number().nonnegative(), unpricedModels: z.array(z.string()).optional() })
    .optional(),
  /**
   * A team chat (`agentPair`): both agents' `totalTokens` and `estimatedCost`
   * together, as its list row and header show them. The fields above stay the
   * session's own (the team controls show each agent's). `estimatedCost` only
   * where the session's own is sent, once both agents' statistics are
   * complete. Absent outside a team and from older services.
   */
  teamUsage: z
    .object({
      totalTokens: z.number().int().nonnegative().optional(),
      estimatedCost: z
        .object({ usd: z.number().nonnegative(), unpricedModels: z.array(z.string()).optional() })
        .optional(),
    })
    .optional(),
  pinned: z.boolean(),
  live: z.boolean(),
  external: ExternalInfoSchema.nullable(),
  waitingFor: z.string().optional(),
  /**
   * v1.1 "Your turn": a turn ended since the chat was last seen, and it is
   * neither waiting on the user nor working (Threadgarden-side state, never Claude Code's).
   */
  unread: z.boolean().default(false),
  /**
   * Ruling R29: background tasks (agents, processes) running in a live Threadgarden
   * chat; absent when none. Such a chat counts as Running even while its turn
   * is idle (its status stays idle).
   */
  runningTasks: z.number().int().nonnegative().optional(),
  /**
   * A live Threadgarden chat has a `/loop` or scheduled prompts: they go on after
   * the service restarts, and end when the chat is ended. Absent when it has none.
   */
  loop: z.boolean().optional(),
  /**
   * Of `runningTasks`, the background agents: not background shells or
   * monitors, and not a running `!` command (a dev server uses no plan). Absent
   * when none, and from older services.
   */
  backgroundAgents: z.number().int().nonnegative().optional(),
  // ── v1.2 B1: buckets ──
  /** The chat's bucket; a value this version does not know reads as `active`. */
  bucket: BucketSchema.default('active').catch('active'),
  /** On hold until this time (epoch ms); absent when on hold indefinitely or not on hold. */
  holdUntil: z.number().optional(),
  /** The on-hold note; absent when none or not on hold. */
  holdNote: z.string().optional(),
  /**
   * The hold timer ran out: the chat is back in Active and listed under Needs
   * you (after the chats waiting on the user, alongside unread ones) until it
   * is seen (`chat.markSeen`) or sent a message. Like `unread`, false while the
   * chat waits on the user or works.
   */
  backFromHold: z.boolean().default(false),
  /** A coordinator's threads, in plan order; absent for other chats. */
  threads: z.array(ChatThreadSchema).optional(),
  /** A thread's own state and worktree, including the archive outcome when known. */
  chatThread: ChatThreadSchema.optional(),
  /** A thread's coordinator, with its title; absent for other chats. */
  threadOf: z.object({ coordinatorId: z.string(), title: z.string() }).optional(),
});
export type ChatSummary = z.infer<typeof ChatSummarySchema>;

export const ProjectSchema = z.object({
  projectId: z.string(),
  path: z.string(),
  displayName: z.string(),
  pinned: z.boolean(),
  hidden: z.boolean(),
  lastActivity: z.number(),
  /** The newest `sortAt` of its chats (what the project list sorts by); absent from older services. */
  sortAt: z.number().optional(),
  counts: z.object({ needsYou: z.number(), running: z.number() }),
  /** v1.1: whether the project folder exists on disk (cached stat; "Missing folders" when false). */
  exists: z.boolean().default(true),
});
export type Project = z.infer<typeof ProjectSchema>;

/**
 * A place in the left column. v1.2: `active`, `onHold` and `archived` list
 * the chats of one bucket (hidden projects left out, like `all` was). `all`
 * stays accepted as an alias of `active`, so stored UI state and older UIs
 * keep working. A project lists its active chats; `include` adds the chats of
 * other buckets. Needs you and Running span every bucket.
 */
export const PlaceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('needsYou') }),
  z.object({ kind: z.literal('running') }),
  /** Alias of `active` (v1.2). */
  z.object({ kind: z.literal('all') }),
  z.object({
    kind: z.literal('project'),
    projectId: z.string(),
    /** v1.2: other buckets to list too (default: active chats only). */
    include: z.array(z.enum(['onHold', 'archived'])).optional(),
  }),
  // ── v1.2 B1: buckets ──
  z.object({ kind: z.literal('active') }),
  z.object({ kind: z.literal('onHold') }),
  z.object({ kind: z.literal('archived') }),
]);
export type Place = z.infer<typeof PlaceSchema>;

export const ChatHeaderInfoSchema = z.object({
  runtime: z.enum(['claude', 'codex']).optional(),
  /** Applies only to this live coordinator. Omitted on older services and child chats. */
  threadStart: z
    .object({
      mode: z.enum(['ask', 'auto', 'off']),
      /** Changes with the process and every permission change. */
      revision: z.string().min(1),
    })
    .optional(),
  /**
   * The to-do tool the chat's Claude Code session offers, from the tools its
   * start (`system/init`) lists: `tasks` (TaskCreate), `todos` (TodoWrite) or
   * `none`. Absent until a session started here reports it, and for Codex,
   * whose plan tool is always there. A plain string, so a later value reads as
   * unknown rather than failing an older UI.
   */
  todoTool: z.string().optional(),
  runtimeVersion: z.string().optional(),
  model: z.string().optional(),
  /** Effective named effort when reported; an empty string clears a previously reported level. */
  effort: z.string().optional(),
  /**
   * Why `effort` names no level, when the runtime said: `off` (no effort is
   * sent: a model without effort, or effort unset), `custom` (a numeric
   * thinking budget rather than a level) or `default` (the model's default,
   * not reported by name). An empty string clears it. A plain string so a
   * later value reads as unreported rather than failing an older UI.
   */
  effortState: z.string().optional(),
  permissionMode: z.string().optional(),
  claudeVersion: z.string().optional(),
  auth: z
    .object({ kind: z.enum(['subscription', 'apiKey', 'other']), label: z.string() })
    .optional(),
  contextUsage: z.object({ used: z.number(), max: z.number() }).optional(),
  /** Tokens the context holds, for when its window size (`contextUsage.max`) is not known. */
  contextTokens: z.number().optional(),
  /**
   * The last main-thread reply: when it arrived, and how long the prompt cache
   * it used lives (5 min or 1 h). Past `at + cacheTtlMs` the next message
   * re-reads the whole context uncached, unless a compaction came after it
   * (`compacted`: Claude Code's idle compaction, `/compact`), when it sends
   * the summary instead.
   */
  lastReply: z
    .object({ at: z.number(), cacheTtlMs: z.number(), compacted: z.literal(true).optional() })
    .optional(),
  costUsd: z.number().optional(),
});
export type ChatHeaderInfo = z.infer<typeof ChatHeaderInfoSchema>;

// ── v1.3 E: appearance ──
/** Accent colours; `graphite` is the neutral look Threadgarden had before v1.3 and stays the default. */
export const ACCENTS = ['graphite', 'blue', 'teal', 'green', 'violet', 'rose', 'amber'] as const;
/**
 * Dark and light styles: the built-in ones, named themes after popular editor
 * colour schemes, then Threadgarden's own palettes. A value this build does
 * not know reads as `default` (`SettingsSchema`), so new names need no
 * protocol bump.
 */
export const DARK_STYLES = [
  'default',
  'dim',
  'midnight',
  'github-dark',
  'one-dark',
  'dracula',
  'nord',
  'tokyo-night',
  'catppuccin-mocha',
  'gruvbox-dark',
  'synthwave',
  'cyberpunk',
  'retro-terminal',
  'forest',
  'ocean',
  'autumn',
] as const;
export const LIGHT_STYLES = [
  'default',
  'warm',
  'github-light',
  'solarized-light',
  'catppuccin-latte',
  'desert',
  'sakura',
  'matcha',
  'lavender',
  'peach',
] as const;
/** `inter` is the bundled Inter Variable; `system` the platform's UI font. */
export const UI_FONTS = ['inter', 'system'] as const;
/** Longest code font value a patch may carry (before sanitising). */
export const CODE_FONT_MAX = 256;
const FONT_NAME_MAX = 64;
const FONT_NAMES_MAX = 4;

/**
 * Reduces a user-typed font family list to names that are safe inside a
 * double-quoted CSS string: letters, digits, spaces, `_`, `-` and `.` only
 * (quotes, backslashes, semicolons, braces, slashes and control characters
 * become spaces), at most four comma-separated names of 64 characters.
 * Returns null when nothing usable is left.
 */
export const sanitizeFontFamily = (raw: string): string | null => {
  const names = raw
    .split(',')
    .map((n) =>
      n
        .replace(/[^\p{L}\p{N} _.-]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, FONT_NAME_MAX)
        .trim(),
    )
    .filter((n) => n.length > 0)
    .slice(0, FONT_NAMES_MAX);
  return names.length > 0 ? names.join(', ') : null;
};

const settingsFields = {
  defaultPermissionMode: PermissionModeSchema,
  claudePath: z.string().nullable(),
  codexPath: z.string().nullable(),
  codexHome: z.string().nullable(),
  idleReclaimMinutes: z.number(),
  /** v1.4 power: a headless machine shuts down after this many idle minutes; null is never. */
  idleShutdownMinutes: z.number().int().min(5).max(1440).nullable(),
  notifications: z.boolean(),
  enterToSend: z.boolean(),
  theme: z.enum(['system', 'light', 'dark']),
  startOnLogin: z.boolean(),
  externalPolling: z.boolean(),
  /** v1.1: desktop notification when a chat finishes a turn while not looked at. */
  notifyOnFinish: z.boolean(),
  // ── v1.2 C1: chat titles ──
  /**
   * Name new chats automatically: after a chat's first turn a small model
   * (Claude Code's `haiku`) suggests a short title, shown until the user
   * renames the chat. Off: the chat keeps its provisional title (its first
   * sentence).
   */
  autoTitles: z.boolean(),
  /**
   * Suggest my next reply: sessions started while it is on pass the SDK's
   * `promptSuggestions`, so Claude Code predicts the next message after every
   * finished turn. Each prediction is an extra model call, also in chats nobody
   * watches, so it is off unless the user turns it on.
   */
  promptSuggestions: z.boolean(),
  /**
   * Continue chats after a usage limit: a chat whose turn a limit refused is sent
   * `AUTO_RESUME_TEXT` once the limit resets. Off removes the ones waiting.
   */
  autoResume: z.boolean(),
  /**
   * Claude Code's to-do tools (TaskCreate, TaskUpdate, …): sessions
   * Threadgarden starts get `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, so the agent can
   * keep a to-do list the Tasks panel shows. Only those sessions: Claude Code's
   * own settings and its terminal sessions stay as they are.
   */
  claudeTodoTools: z.boolean(),
  /**
   * Nudge me to use unused agents: in the bottom bar, the usage chip of an
   * account that has usage left and no chat working calls for attention. A
   * look of this desktop only; off unless the user turns it on.
   */
  nudgeIdleAgents: z.boolean(),
  /** Coordinator threads: a chat may propose threads, started once the owner approves. */
  chatThreads: z.boolean(),
  /** How many of a coordinator's threads work at once; the rest wait in line. */
  chatThreadsAtOnce: z.number().int().min(1).max(6),
  // ── v1.3 E: appearance ──
  /** Drives the primary, ring and selection colours in both themes. */
  accent: z.enum(ACCENTS),
  /** The dark theme's look: today's, a softer grey, true black (OLED), or a named theme. */
  darkStyle: z.enum(DARK_STYLES),
  /** The light theme's look: today's white, a warm paper tint, or a named theme. */
  lightStyle: z.enum(LIGHT_STYLES),
  uiFont: z.enum(UI_FONTS),
  /** A custom code font family list (sanitised, see `sanitizeFontFamily`); null is the default monospace stack. */
  codeFont: z
    .string()
    .max(CODE_FONT_MAX)
    .nullable()
    .transform((v) => (v === null ? null : sanitizeFontFamily(v))),
};

export const SettingsSchema = z.object({
  defaultPermissionMode: settingsFields.defaultPermissionMode.catch('default'),
  claudePath: settingsFields.claudePath.default(null),
  codexPath: settingsFields.codexPath.optional(),
  codexHome: settingsFields.codexHome.optional(),
  idleReclaimMinutes: settingsFields.idleReclaimMinutes.default(15),
  idleShutdownMinutes: settingsFields.idleShutdownMinutes.default(60),
  notifications: settingsFields.notifications.default(true),
  enterToSend: settingsFields.enterToSend.default(true),
  theme: settingsFields.theme.default('system'),
  startOnLogin: settingsFields.startOnLogin.default(false),
  externalPolling: settingsFields.externalPolling.default(true),
  notifyOnFinish: settingsFields.notifyOnFinish.default(true),
  // ── v1.2 C1: chat titles ──
  autoTitles: settingsFields.autoTitles.default(true),
  promptSuggestions: settingsFields.promptSuggestions.default(false),
  autoResume: settingsFields.autoResume.default(true),
  claudeTodoTools: settingsFields.claudeTodoTools.default(false),
  nudgeIdleAgents: settingsFields.nudgeIdleAgents.default(false),
  chatThreads: settingsFields.chatThreads.default(false),
  chatThreadsAtOnce: settingsFields.chatThreadsAtOnce.default(3),
  // ── v1.3 E: appearance ──
  // Read leniently (`.catch`): a stored value this build does not know (a newer
  // accent, a corrupt row) reads as the default instead of failing the object.
  accent: settingsFields.accent.catch('graphite'),
  darkStyle: settingsFields.darkStyle.catch('default'),
  lightStyle: settingsFields.lightStyle.catch('default'),
  uiFont: settingsFields.uiFont.catch('inter'),
  // Any length reads: the value is sanitised (and capped) anyway.
  codeFont: z
    .string()
    .nullable()
    .transform((v) => (v === null ? null : sanitizeFontFamily(v)))
    .catch(null),
});
export type Settings = z.infer<typeof SettingsSchema>;

/** Partial update payload; unlike SettingsSchema it never injects defaults. */
export const SettingsPatchSchema = z.object(settingsFields).partial();
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;

export const settingsDefaults: Settings = SettingsSchema.parse({});
