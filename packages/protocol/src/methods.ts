import { z } from 'zod';
import { AnalyticsRangeSchema, AnalyticsSchema } from './analytics.js';
import { ChecklistSchema } from './checklist.js';
import {
  AwayItemSchema,
  AwayStateSchema,
  ChatCopySchema,
  CopyItemSchema,
  MachineCopySchema,
} from './away.js';
import {
  BucketSchema,
  ChatHeaderInfoSchema,
  HOLD_NOTE_MAX,
  ChatSummarySchema,
  PlaceSchema,
  PromptSuggestionSchema,
  ProjectSchema,
  SettingsPatchSchema,
  SettingsSchema,
} from './chat.js';
import {
  ChatThreadDiffSchema,
  ChatThreadSchema,
  ThreadEffortsSchema,
  ThreadEffortLevelsSchema,
} from './chat-threads.js';
import { ChatItemsEventSchema, ChatStatusEventSchema, ChatTasksEventSchema } from './events.js';
import {
  ChatItemSchema,
  ImageRefSchema,
  QueuedMessageSchema,
  ReturnedMessageSchema,
} from './items.js';
import {
  MCP_LIMITS,
  MCP_SERVER_NAME,
  McpScopeSchema,
  McpServerConfigSchema,
  McpStateSchema,
} from './mcp.js';
import { CodexAccountSchema, CodexChallengeSchema } from './codex-login.js';
import { CodexGoalParamsSchema, CodexGoalResultSchema } from './codex-goal.js';
import { CodexCatalogParamsSchema, CodexCatalogResultSchema } from './codex-catalog.js';
import { ClaudeAccountSchema } from './claude-login.js';
import {
  BaselineSourceSchema,
  FILE_TEXT_MAX,
  FILE_WATCH_MAX,
  FileBaselineSchema,
  FileChangesSchema,
  FileContentSchema,
  FileListingSchema,
  FilePathSchema,
  FileVersionSchema,
  FileBlameSchema,
  FileFormatResultSchema,
  FileResolveResultSchema,
  FileDefinitionResultSchema,
} from './files.js';
import { ContinuationLinksSchema } from './continuation.js';
import { gitMethods } from './git.js';
import {
  EntryRefSchema,
  ProcessListSchema,
  ProcessRunSchema,
  ProcessViewSchema,
  SavedCommandSchema,
  ScriptEntrySchema,
  PROCESS_NAME_MAX,
} from './processes.js';
import {
  ShellRunSchema,
  ShellSizeSchema,
  ShellViewSchema,
  SHELL_COMMAND_MAX,
  SHELL_INPUT_MAX,
} from './shell.js';
import {
  DeviceSchema,
  DeviceTokenSchema,
  MachineAddressSchema,
  MachineAddressesSchema,
  MachineInfoSchema,
  MachinePortSchema,
  PairedMachineSchema,
  PhoneAccessSchema,
} from './machines.js';
import { GitStateSchema, MoveBusySchema, MoveKeySchema, MovePeerSchema } from './move.js';
import {
  KeepAwakeSchema,
  MachinePowerStatusSchema,
  PlugReadingSchema,
  PowerConfigSchema,
  ProbeResultSchema,
  SwitchDeviceSchema,
} from './power.js';
import {
  CloneJobSchema,
  FolderListingSchema,
  GithubStatusSchema,
  PullRequestsSchema,
  ProjectNameSchema,
  RepoSchema,
} from './projects.js';
import { ChatTaskSchema } from './tasks.js';
import { MachineHistorySchema } from './machine-history.js';
import { MachineStatsSchema } from './machine-stats.js';
import { MemoryLimitSchema } from './memory-limit.js';
import { RegenerateTitleResultSchema } from './titles.js';
import { TimelineBlockSchema } from './timeline.js';
import { UpdateStartResultSchema, UpdateStatusSchema } from './update.js';
import { ScheduledSendSchema, UsageAccountSchema, UsageStateSchema } from './usage.js';

const empty = z.object({});
const NewChatSessionIdSchema = z.union([
  z.string().uuid(),
  z
    .string()
    .startsWith('codex-')
    .refine((value) => z.string().uuid().safeParse(value.slice(6)).success),
]);

const TeamSendSchema = z.object({
  sessionId: z.string(),
  text: z.string().trim().min(1),
  images: z.array(ImageRefSchema).optional(),
  mode: z.enum(['both', 'mentions', 'delegate', 'smart', 'goal']),
  goalTurns: z.number().int().min(2).max(100).optional(),
  rounds: z.number().int().min(1).max(10),
  claudeRole: z.string().max(500).optional(),
  codexRole: z.string().max(500).optional(),
});

/** One agent of a new team: its client-made id and the choices it starts with. */
const TeamAgentSchema = z.object({
  sessionId: NewChatSessionIdSchema,
  model: z.string().optional(),
  effort: z.string().optional(),
  permissionMode: z.string().optional(),
});

const sessionIdOnly = z.object({ sessionId: z.string() });
const setValue = z.object({ sessionId: z.string(), value: z.string() });
export const YAP_CAPABILITY = 'yap';
export const YAP_TIMEOUT_MS = 180_000;

const lookupScope = z.object({ sessionId: z.string().optional(), cwd: z.string().optional() });

const machineIdOnly = z.object({ machineId: z.string() });
const powerAuth = z.object({ address: z.string().min(1), password: z.string() });

const scheduledId = z.object({ id: z.string() });
/** A scheduled send's time: a moment, or when the usage limit resets (plus a margin). */
const when = {
  sendAt: z.number().optional(),
  whenLimitResets: z.literal(true).optional(),
};

const def = <P extends z.ZodType, R extends z.ZodType>(params: P, result: R) => ({
  params,
  result,
});

export const methods = {
  hello: def(
    z.object({
      protocolVersion: z.number(),
      client: z.string(),
      /**
       * A paired device's socket only: the events it wants (the phone's alert
       * links: `needsYou`, `chatFinished`). Absent: every event, as before.
       * Answers come either way. An older service ignores it and sends all.
       */
      events: z.array(z.string().max(64)).max(64).optional(),
    }),
    z.object({
      serviceVersion: z.string(),
      protocolVersion: z.number(),
      /** Optional so a protocol-4 service still parses. */
      machine: MachineInfoSchema.optional(),
    }),
  ),
  /** v1.4: this machine's identity. */
  'machine.get': def(empty, MachineInfoSchema),
  /** `machine-stats` capability: the machine's usage right now. */
  'machine.stats': def(empty, MachineStatsSchema),
  /** `machine-history` capability: the usage this machine recorded over its last 24 hours. */
  'machine.history': def(empty, MachineHistorySchema),
  /** `memory-limit` capability: how much memory the service and its agents may use together. */
  'machine.memoryLimit': def(empty, MemoryLimitSchema),
  /** `memory-limit` capability: changes it, at once and for good; null takes the limit away. */
  'machine.setMemoryLimit': def(
    z.object({ percent: z.number().int().min(1).max(100).nullable() }),
    MemoryLimitSchema,
  ),
  'machine.rename': def(z.object({ name: z.string().trim().min(1).max(40) }), MachineInfoSchema),
  /** v1.4, local only: a one-time code (`XXXX-XXXX-XXXX`, 5 minutes) that pairs one device. */
  'pairing.create': def(empty, z.object({ code: z.string(), expiresAt: z.number() })),
  /** v1.4, local only: the devices paired with this machine. */
  'devices.list': def(empty, z.array(DeviceSchema)),
  /**
   * v1.4: unpairs a device; its open connections close with 4403. Local
   * callers may revoke any device; a paired device only itself (`FORBIDDEN`
   * otherwise), so it can be unpaired from either side.
   */
  'devices.revoke': def(z.object({ deviceId: z.string() }), z.object({ revoked: z.boolean() })),
  /**
   * v1.4, pairing: HMAC-SHA256 of `<certificate fingerprint>
<nonce>` keyed by
   * the live pairing code, so the client can check it reached the machine that
   * showed the code before sending it. `proof` is null when no code is live.
   */
  'pair.proof': def(
    z.object({ nonce: z.string().regex(/^[0-9a-f]{64}$/) }),
    z.object({ proof: z.string().nullable(), machine: MachineInfoSchema }),
  ),
  /** v1.4, pairing: spends the code on a device token. Errors: `PAIRING_INVALID`, `PAIRING_EXPIRED`. */
  'pair.claim': def(
    z.object({ code: z.string().max(64), deviceName: z.string().trim().min(1).max(60) }),
    z.object({ deviceId: z.string(), token: z.string(), machine: MachineInfoSchema }),
  ),
  // ── v1.4: machines this one connects to (all local only) ──────────────────
  /** The paired machines, in their order. */
  'machines.list': def(empty, z.array(PairedMachineSchema)),
  /**
   * Pairs with the machine at `address` (default port 47380) with the code it
   * showed: the code is sent only once the machine proved it knows it for the
   * certificate it presented, which is then pinned. Stores the machine and
   * unlocks it; the token is returned this once, for the keychain. Errors:
   * `PAIRING_UNREACHABLE`, `PAIRING_PROOF_FAILED` (nothing was sent: a wrong
   * code or another machine at the address), `PAIRING_INVALID`,
   * `PAIRING_EXPIRED`, `PAIRING_SELF` (this machine), `PAIRING_DUPLICATE`
   * (already paired; the message names it).
   */
  'machines.pair': def(
    z.object({
      address: MachineAddressSchema,
      port: MachinePortSchema.optional(),
      code: z.string().max(64),
      deviceName: z.string().trim().min(1).max(60),
    }),
    z.object({ machine: PairedMachineSchema, token: z.string() }),
  ),
  /** Hands over a machine's token (from the keychain); in memory until the service stops. `NOT_FOUND`. */
  'machines.unlock': def(z.object({ machineId: z.string(), token: DeviceTokenSchema }), empty),
  /** Renames or moves a machine; the pin stays. A move closes its relays (4502). `NOT_FOUND`. */
  'machines.update': def(
    z.object({
      machineId: z.string(),
      name: z.string().trim().min(1).max(40).optional(),
      address: MachineAddressSchema.optional(),
      addresses: MachineAddressesSchema.optional(),
      port: MachinePortSchema.optional(),
    }),
    PairedMachineSchema,
  ),
  /**
   * Forgets a machine (its relays close with 4404). With `revoke`, it then
   * asks the machine to revoke this device, when reachable; a failure is
   * ignored. `revoked`: the machine confirmed it (false when not asked: no
   * `revoke`, the machine locked or unknown, or it could not be reached).
   */
  'machines.remove': def(
    z.object({ machineId: z.string(), revoke: z.boolean() }),
    z.object({ revoked: z.boolean() }),
  ),
  // ── Let my phone connect (local only, no protocol bump) ────────────────────
  /** Whether this desktop listens for paired devices, and where. */
  'phoneAccess.get': def(empty, PhoneAccessSchema),
  /**
   * Turns listening on (a certificate is made the first time) or off (every
   * device socket closes at once; pairings stay). `HEADLESS` on a headless
   * machine, which always listens.
   */
  'phoneAccess.set': def(z.object({ enabled: z.boolean() }), PhoneAccessSchema),
  /** v1.2: `active`, `onHold`, `archived` per bucket; `all` (= `active`) stays for older UIs. */
  'places.counts': def(
    // Match sessions.list when the client displays threads under their coordinator.
    z.object({ nest: z.boolean().optional() }),
    z.object({
      needsYou: z.number(),
      running: z.number(),
      all: z.number(),
      active: z.number(),
      onHold: z.number(),
      archived: z.number(),
    }),
  ),
  'projects.list': def(empty, z.array(ProjectSchema)),
  'projects.update': def(
    z.object({
      projectId: z.string(),
      pinned: z.boolean().optional(),
      hidden: z.boolean().optional(),
    }),
    empty,
  ),
  /**
   * v1.3: the project's icon (its favicon or logo, found in the project
   * folder) as a `data:` URL, or null when it has none or its folder is gone.
   * Cached by the service; ask lazily, for the projects on screen.
   */
  'projects.icon': def(
    z.object({ projectId: z.string() }),
    z.object({ dataUrl: z.string().nullable() }),
  ),
  'sessions.list': def(
    z.object({
      place: PlaceSchema,
      query: z.string().optional(),
      limit: z.number(),
      cursor: z.string().optional(),
      /**
       * `STABLE_ORDER` lists by `sortAt` (`compareChats`); absent (or a value
       * this service does not know), the status-first order of older desktops
       * (`compareChatsByStatus`). A service that predates it ignores it.
       */
      order: z.string().optional(),
      /**
       * Lists a coordinator's threads under it (`ChatSummary.threads`). Without
       * it, or on a service that predates it, the list is as before.
       */
      nest: z.boolean().optional(),
    }),
    z.object({ items: z.array(ChatSummarySchema), nextCursor: z.string().optional() }),
  ),
  /** Summaries of the named chats (e.g. restored tabs), unknown ids left out; no history is read. */
  'sessions.summaries': def(
    z.object({ sessionIds: z.array(z.string()) }),
    z.object({ items: z.array(ChatSummarySchema) }),
  ),
  'search.quick': def(
    z.object({ query: z.string(), limit: z.number() }),
    z.object({
      items: z.array(
        z.object({
          sessionId: z.string(),
          title: z.string(),
          projectName: z.string(),
          /** v1.3: the chat's project (for its icon); absent from older services. */
          projectId: z.string().optional(),
          snippet: z.string().optional(),
          score: z.number(),
          /**
           * v1.2: an archived chat. Archived matches come after every other
           * match and get up to 3 reserved slots, never more than half the
           * results (the UI groups them last); absent for the others.
           */
          archived: z.boolean().optional(),
        }),
      ),
    }),
  ),
  'chat.open': def(
    z.object({ sessionId: z.string(), tail: z.number() }),
    z.object({
      summary: ChatSummarySchema,
      header: ChatHeaderInfoSchema,
      items: z.array(ChatItemSchema),
      /** Unanswered requests older than the first item, separate to preserve pagination. */
      pendingBeforeTail: z.array(ChatItemSchema).optional(),
      hasMore: z.boolean(),
      /** The size of the chat's saved history on disk; absent from older services and when not known. */
      historyBytes: z.number().optional(),
      seq: z.number(),
      /** Tasks of the chat's running process (empty unless Threadgarden runs it). */
      tasks: z.array(ChatTaskSchema),
      promptSuggestion: PromptSuggestionSchema.nullable().optional(),
      /** Messages Claude has not read yet (see `chat.status`); absent from older services. */
      queued: z.array(QueuedMessageSchema).optional(),
      /** Protocol 9: where the chat went when it was moved away; absent or null otherwise. */
      movedTo: MovePeerSchema.nullable().optional(),
      /** Protocol 13: the chat's `!` command, running or the last one that ended; absent when none. */
      shell: ShellViewSchema.optional(),
      /** Protocol 16: the chats this one continued from and in (`chat.continue`); absent from older services. */
      continuationLinks: ContinuationLinksSchema.optional(),
      /**
       * The agent's to-do list folded from the chat's whole history (null: it
       * never made one), so a list begun before the tail is complete. Absent
       * from older services: the app folds the items it holds instead.
       */
      checklist: ChecklistSchema.nullable().optional(),
    }),
  ),
  'chat.older': def(
    z.object({ sessionId: z.string(), beforeItemId: z.string(), limit: z.number() }),
    z.object({
      items: z.array(ChatItemSchema),
      hasMore: z.boolean(),
      /**
       * About how much of the saved history is still before the stretch this page is from.
       * Only for pages from before what `chat.open` read (a compaction, a very long chat).
       */
      leftBytes: z.number().optional(),
    }),
  ),
  'chat.timeline': def(
    // Coordinator views only need each thread's turns, without its own subagent transcripts.
    sessionIdOnly.extend({ turnsOnly: z.boolean().optional() }),
    z.object({
      blocks: z.array(TimelineBlockSchema),
      /**
       * Some agents' activity is still being read: ask again shortly (while the
       * Timeline is shown) for the rest. Absent when everything is in.
       */
      pending: z.literal(true).optional(),
    }),
  ),
  'chat.timelineDetail': def(
    z.object({
      sessionId: z.string(),
      blockId: z.string(),
      offset: z.number().int().nonnegative().default(0),
    }),
    z.object({ items: z.array(ChatItemSchema), hasMore: z.boolean() }),
  ),
  /**
   * The user left the chat's Timeline: its agent reads still waiting are
   * dropped and its paged details freed. A machine without it answers
   * METHOD_NOT_FOUND, which the desktop ignores (its reads stop within 30 s).
   */
  'chat.timelineClose': def(sessionIdOnly, empty),
  'chat.since': def(
    z.object({ sessionId: z.string(), seq: z.number() }),
    z.object({
      events: z.array(z.union([ChatItemsEventSchema, ChatStatusEventSchema, ChatTasksEventSchema])),
      seq: z.number(),
    }),
  ),
  'chat.create': def(
    z.object({
      cwd: z.string(),
      /**
       * The first message. Empty, with no images, on a service with
       * `chat-create-empty`: the chat starts without one.
       */
      text: z.string(),
      images: z.array(ImageRefSchema).optional(),
      model: z.string().optional(),
      permissionMode: z.string().optional(),
      effort: z.string().optional(),
      /** Protocol 11: the chat's id (uuid), made by the desktop that wrote it while the machine was away. */
      sessionId: NewChatSessionIdSchema.optional(),
    }),
    z.object({ sessionId: z.string() }),
  ),
  /**
   * Protocol 16, behind the `continuation` capability: ends the source chat and
   * starts the other agent in the same folder on a readable, trimmed export of it.
   * `targetSessionId` is the client's, so a retry returns the same chat.
   */
  'chat.continue': def(
    z.object({
      sessionId: z.string(),
      targetSessionId: NewChatSessionIdSchema,
      stopSource: z.literal(true),
    }),
    z.object({ sessionId: z.string() }),
  ),
  'chat.teamSend': def(TeamSendSchema, empty),
  'chat.teamStatus': def(
    sessionIdOnly,
    z.object({
      running: z.boolean(),
      queued: z.array(QueuedMessageSchema).optional(),
      current: z.enum(['claude', 'codex']).optional(),
      parallel: z.array(z.enum(['claude', 'codex'])).optional(),
      stopped: z.array(z.enum(['claude', 'codex'])).optional(),
      round: z.number().int().optional(),
      goal: z.enum(['working', 'verifying', 'complete', 'stopped']).optional(),
      error: z.string().optional(),
    }),
  ),
  'chat.teamStop': def(
    z.object({
      sessionId: z.string(),
      agent: z.enum(['claude', 'codex']).optional(),
    }),
    empty,
  ),
  /**
   * Behind `agent-team-create`: starts a new Claude + Codex team in `cwd`. Both
   * agents wait to start until the first team turn (the message here). The ids
   * are the client's, so a retry returns the same chat. Answers the lead's id.
   */
  'chat.createTeam': def(
    TeamSendSchema.omit({ sessionId: true }).extend({
      cwd: z.string(),
      claude: TeamAgentSchema,
      codex: TeamAgentSchema,
      lead: z.enum(['claude', 'codex']),
    }),
    z.object({ sessionId: z.string() }),
  ),
  'chat.switchAgent': def(
    z.object({
      sessionId: z.string(),
      targetSessionId: NewChatSessionIdSchema,
      interrupt: z.boolean().optional(),
    }),
    z.object({ sessionId: z.string() }),
  ),
  'chat.send': def(
    z.object({
      sessionId: z.string(),
      text: z.string(),
      images: z.array(ImageRefSchema).optional(),
      /** Protocol 11: the message's id (uuid); sending the same one again changes nothing. */
      messageId: z.string().uuid().optional(),
    }),
    z.object({ queued: z.boolean() }),
  ),
  /** Stops the running turn; queued messages Claude has not read come back (`messagesReturned`). */
  'chat.interrupt': def(sessionIdOnly, empty),
  /**
   * Takes a queued message back before Claude reads it (by its `queued` id),
   * to remove or edit it. `NOT_QUEUED` when Claude has already taken it up.
   * Every service that lists `queued` has it.
   */
  'chat.withdraw': def(
    z.object({ sessionId: z.string(), messageId: z.string() }),
    ReturnedMessageSchema,
  ),
  'chat.end': def(sessionIdOnly, empty),
  'chat.setModel': def(setValue, empty),
  'chat.setPermissionMode': def(setValue, empty),
  'chat.setEffort': def(setValue, empty),
  'chat.respond': def(
    z.object({
      sessionId: z.string(),
      requestId: z.string(),
      decision: z.enum(['allow', 'allowAlways', 'deny']),
      reason: z.string().optional(),
      suggestionIndex: z.number().optional(),
      updatedInput: z.unknown().optional(),
    }),
    empty,
  ),
  'codex.goal': def(CodexGoalParamsSchema, CodexGoalResultSchema),
  'codex.catalog': def(CodexCatalogParamsSchema, CodexCatalogResultSchema),
  'chat.fork': def(
    z.object({ sessionId: z.string(), upToItemId: z.string() }),
    z.object({ sessionId: z.string() }),
  ),
  'chat.resumeCheck': def(
    sessionIdOnly,
    z.object({
      status: z.enum(['ok', 'blocked', 'unverified']),
      reason: z.string(),
      recentlyModified: z.boolean(),
      /** Fresh holder has a usable pid or background short id; absent on older services. */
      canStop: z.boolean().optional(),
    }),
  ),
  'chat.commands': def(
    lookupScope,
    z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        argumentHint: z.string(),
        /**
         * A skill's full name, with its plugin where it has one (`plugin:skill`);
         * null: not a skill. Absent when the service doesn't know: an older one,
         * or Claude Code has not listed its skills yet.
         */
        skill: z.string().nullable().optional(),
      }),
    ),
  ),
  /** Format a complete local dictation in isolation, without starting a conversation. */
  'chat.yap': def(
    z.object({
      cwd: z.string().min(1),
      sessionId: z.string().min(1).optional(),
      model: z.string().trim().min(1).max(256),
      transcript: z.string().trim().min(1).max(240_000),
      format: z.enum(['notes', 'prompt']),
    }),
    z.object({ text: z.string() }),
  ),
  /** Explicitly save reviewed Markdown on the recording's machine. The service chooses the name. */
  'chat.yapSave': def(
    z.object({
      cwd: z.string().min(1).max(4096),
      sessionId: z.string().min(1).optional(),
      content: z
        .string()
        .min(1)
        .max(FILE_TEXT_MAX)
        .refine((text) => !!text.trim() && !text.includes('\0')),
    }),
    z.object({ path: FilePathSchema }),
  ),
  'chat.models': def(
    lookupScope,
    z.array(
      z.object({
        value: z.string(),
        resolvedModel: z.string().optional(),
        displayName: z.string(),
        description: z.string(),
        supportedEffortLevels: z.array(z.string()).optional(),
        /**
         * The model its runtime uses when none is named: one per runtime at most.
         * Absent from older services, which also send Claude's `default` row.
         */
        isDefault: z.boolean().optional(),
      }),
    ),
  ),
  'chat.resumeCommand': def(sessionIdOnly, z.object({ command: z.string() })),
  /**
   * Stops one task of a chat Threadgarden runs (SDK `stopTask`); its `stopped`
   * status arrives as `chat.tasks`. Errors: `NOT_LIVE` (Threadgarden does not run the
   * chat), `UNKNOWN_TASK`, `STOP_FAILED`.
   */
  'chat.stopTask': def(z.object({ sessionId: z.string(), taskId: z.string() }), empty),
  /**
   * Stops a chat running outside Threadgarden: a background session with
   * `claude stop <id>`, one another Claude Code process holds by ending that
   * process. Errors: `EXTERNAL_UNAVAILABLE`, `NOT_EXTERNAL`, `NOT_STOPPABLE`,
   * `STOP_FAILED`, `STOP_PENDING` (signal sent, exit not yet confirmed).
   */
  'external.stop': def(sessionIdOnly, z.object({})),
  'files.suggest': def(
    z.object({ cwd: z.string(), query: z.string(), limit: z.number() }),
    z.array(z.object({ path: z.string(), kind: z.enum(['file', 'dir']) })),
  ),
  'meta.update': def(
    z.object({
      sessionId: z.string(),
      customTitle: z.string().nullable().optional(),
      pinned: z.boolean().optional(),
    }),
    empty,
  ),
  'drafts.get': def(
    z.object({ key: z.string() }),
    z.object({ text: z.string(), images: z.array(ImageRefSchema).optional() }),
  ),
  /**
   * `text` as the message would send it (pastes expanded); `images` each with
   * its tag's number. Without `images` the draft keeps its own, unless `text`
   * is empty: then the draft is cleared.
   */
  'drafts.set': def(
    z.object({ key: z.string(), text: z.string(), images: z.array(ImageRefSchema).optional() }),
    empty,
  ),
  'uiState.get': def(z.object({ key: z.string() }), z.object({ value: z.unknown() })),
  'uiState.set': def(z.object({ key: z.string(), value: z.unknown() }), empty),
  'settings.get': def(empty, SettingsSchema),
  'settings.set': def(SettingsPatchSchema, SettingsSchema),
  'auth.setApiKey': def(z.object({ key: z.string().nullable() }), empty),
  'work.stopAll': def(empty, z.object({ stopped: z.number() })),
  /**
   * Stops all work, then the service. `quit`: the owner is quitting for good, so
   * chats waiting to continue after a usage limit don't; without it (a restart or
   * an update) they do once the service is back. An older service ignores it.
   */
  'service.shutdown': def(
    z.object({ stopAll: z.literal(true), quit: z.literal(true).optional() }),
    empty,
  ),
  'ui.visibility': def(z.object({ visible: z.boolean() }), empty),
  /** An error the window could not handle, for the service's log (local only). */
  'ui.error': def(
    z.object({
      where: z.string().max(100),
      message: z.string().max(2000),
      stack: z.string().max(8000).optional(),
    }),
    empty,
  ),
  'system.status': def(
    empty,
    z.object({
      codex: z
        .object({
          found: z.boolean(),
          problem: z.string().optional(),
          path: z.string().optional(),
          home: z.string().optional(),
          historyProblem: z.string().optional(),
          externalAvailable: z.boolean().optional(),
        })
        .optional(),
      claude: z.object({
        found: z.boolean(),
        path: z.string().optional(),
        version: z.string().optional(),
        problem: z.string().optional(),
      }),
      externalAvailable: z.boolean(),
      indexing: z.object({ done: z.number(), total: z.number() }),
    }),
  ),
  // ── v1.1 T2: "Your turn" ──────────────────────────────────────────────────
  /** The user has seen the chat's latest turn (idempotent); clears `unread`. */
  'chat.markSeen': def(sessionIdOnly, empty),
  // ── v1.2 B1: buckets ──────────────────────────────────────────────────────
  /**
   * Moves chats into a bucket (bulk). `holdUntil` (epoch ms) and `holdNote`
   * apply to `onHold` and replace the previous ones; other buckets clear
   * them, and every move clears `backFromHold`. Archiving also marks the
   * chats seen (Ruling R32: they leave Needs you unless they wait on the
   * user); a hold keeps them unread. Refused per chat, listed in
   * `skipped`: `NOT_FOUND` (unknown chat), `LIVE` (archiving a chat Threadgarden is
   * running — the UI asks to end it first, then retries), `RUNNING`
   * (archiving a chat that runs outside Threadgarden; it would come right back),
   * `THREADS_RUNNING` (archiving a coordinator with threads at work or queued).
   * An archived coordinator takes its other threads along; `updated` counts them.
   */
  'chat.setBucket': def(
    z.object({
      sessionIds: z.array(z.string()),
      bucket: BucketSchema,
      holdUntil: z.number().optional(),
      holdNote: z.string().max(HOLD_NOTE_MAX).optional(),
      /** Only move stopped queue entries. Never apply this request to a real chat. */
      stoppedThreadsOnly: z.boolean().optional(),
    }),
    z.object({
      updated: z.number(),
      skipped: z.array(z.object({ sessionId: z.string(), reason: z.string() })),
    }),
  ),
  /**
   * Archives the active chats whose last activity is older than
   * `olderThanDays` days (one project, or the Active place: hidden projects
   * left out), in one transaction. Chats that run, wait on the user, are
   * pinned (Ruling R35), unread or back from hold are skipped. `dryRun` only counts them (for the
   * confirmation).
   */
  'chat.archiveOlder': def(
    z.object({
      projectId: z.string().optional(),
      olderThanDays: z.number().nonnegative(),
      dryRun: z.boolean().optional(),
    }),
    z.object({ archived: z.number() }),
  ),
  // ── v1.3 B: usage limits and scheduled sends ───────────────────────────────
  /**
   * The account's latest known plan usage (from the sessions' rate-limit
   * events, persisted). `refresh` (the Usage view is open) also asks a running
   * chat for a fresh reading, at most once a minute and never by starting a
   * Claude process; a failed reading falls back silently.
   */
  'usage.get': def(z.object({ refresh: z.boolean().optional() }), UsageStateSchema),
  /**
   * Schedules a message (`chat.send` later): at `sendAt`, or when the usage
   * limit resets (its reset time plus `LIMIT_RESET_MARGIN_MS`; `NO_RESET_TIME`
   * when that is not known). `NOT_FOUND` for an unknown chat.
   */
  'scheduled.create': def(
    z
      .object({
        sessionId: z.string(),
        text: z.string(),
        images: z.array(ImageRefSchema).optional(),
        /** Protocol 9: the id to use; creating the same id again (a move) changes nothing. */
        id: z.string().optional(),
        /**
         * Continue the chat by itself at the reset after all (`RefusedChat.canResume`):
         * the service's own message, whatever the text. `NO_RESET_TIME` when nothing
         * is there to continue. An older service makes a plain scheduled message of it.
         */
        auto: z.literal(true).optional(),
        ...when,
      })
      .refine((p) => p.sendAt !== undefined || p.whenLimitResets === true, {
        message: 'sendAt or whenLimitResets is required',
      }),
    ScheduledSendSchema,
  ),
  /** The chat's scheduled sends (every chat's without `sessionId`), oldest due first. */
  'scheduled.list': def(
    z.object({ sessionId: z.string().optional() }),
    z.object({ items: z.array(ScheduledSendSchema) }),
  ),
  /** One scheduled send with its images (Edit). `NOT_FOUND` once it was sent or cancelled. */
  'scheduled.get': def(
    scheduledId,
    ScheduledSendSchema.extend({ images: z.array(ImageRefSchema).optional() }),
  ),
  /** Changes a scheduled send's text, images or time; a failed one becomes pending again. */
  'scheduled.update': def(
    z.object({
      id: z.string(),
      text: z.string().optional(),
      images: z.array(ImageRefSchema).optional(),
      ...when,
    }),
    ScheduledSendSchema,
  ),
  'scheduled.cancel': def(scheduledId, empty),
  /** Sends it now through `chat.send` (its errors, e.g. `RESUME_BLOCKED`, are this call's). */
  'scheduled.sendNow': def(scheduledId, empty),
  // ── v1.3 C: analytics ─────────────────────────────────────────────────────
  /**
   * Usage statistics of the range, for one project or all, aggregated in SQL
   * from Threadgarden's own per-session statistics (design §4).
   */
  'analytics.get': def(
    z.object({
      range: AnalyticsRangeSchema,
      projectId: z.string().optional(),
      detailed: z.boolean().optional(),
    }),
    AnalyticsSchema,
  ),
  /**
   * Local only: turns sorting this machine's chats into topics on or off. Off
   * stops a running call at once; what is sorted stays stored. Only a service
   * that sends `byTopic` has it.
   */
  'analytics.setTopics': def(z.object({ enabled: z.boolean() }), empty),
  // ── power (protocol 6) ─────────────────────────────────────────────────────
  // Client side, local only: the switch is reached from the desktop's service.
  /** Reads the Tasmota switch at `address`: version, kind, devices. Errors: `POWER_*`. */
  'power.probe': def(powerAuth, ProbeResultSchema),
  /** Opens Zigbee pairing and waits at most 60 s for a plug to join; null when none did. */
  'power.pairPlug': def(powerAuth, SwitchDeviceSchema.nullable()),
  /** Stores (or with null, clears) a machine's switch configuration; the password goes to the keychain. */
  'power.configure': def(
    z.object({
      machineId: z.string(),
      config: PowerConfigSchema.nullable(),
      password: z.string().optional(),
    }),
    PowerConfigSchema.nullable(),
  ),
  /** Hands over a machine's switch password (from the keychain) at unlock. */
  'power.unlock': def(z.object({ machineId: z.string(), password: z.string() }), empty),
  'power.list': def(empty, z.array(z.object({ machineId: z.string(), config: PowerConfigSchema }))),
  'power.reading': def(machineIdOnly, PlugReadingSchema),
  /** Turns the machine on; `cycled`: it had to cut and restore power first. */
  'power.turnOn': def(machineIdOnly, z.object({ cycled: z.boolean(), waitMs: z.number() })),
  'power.rename': def(powerAuth.extend({ id: z.string(), name: z.string() }), empty),
  'power.noteMeasurement': def(
    z.object({ machineId: z.string(), kind: z.enum(['running', 'standby']), watts: z.number() }),
    empty,
  ),
  // Machine side, open to paired devices.
  /** Hands the machine its switch configuration (null clears it) and password. */
  'power.adopt': def(
    z.object({ config: PowerConfigSchema.nullable(), password: z.string().optional() }),
    empty,
  ),
  'power.status': def(empty, MachinePowerStatusSchema),
  'power.keepAwake': def(KeepAwakeSchema, MachinePowerStatusSchema),
  /**
   * `force`: despite unpushed work. `despiteSignedIn`: despite someone signed in at a
   * Windows worker (`SIGNED_IN`), closing their apps; optional, so a machine from
   * before it strips it and a desktop from before it never sends it.
   */
  'power.shutdown': def(
    z.object({ force: z.boolean(), despiteSignedIn: z.boolean().optional() }),
    MachinePowerStatusSchema,
  ),
  // ── projects (protocol 7) ──────────────────────────────────────────────────
  // All run on the machine the project lives on, open to paired devices.
  /** Lists the sub-folders of `path` (`~` allowed). Errors: `NOT_FOUND`, `NOT_A_FOLDER`, `PERMISSION`. */
  'folders.list': def(z.object({ path: z.string().min(1).max(4096) }), FolderListingSchema),
  /** Completes a partly typed path to the folders that continue it (at most 50). */
  'folders.complete': def(
    z.object({ partial: z.string().min(1).max(4096) }),
    z.object({ matches: z.array(z.string()).max(50) }),
  ),
  /** Makes the folder `name` in `parent`. Errors: `INVALID_NAME`, `NOT_FOUND`, `EXISTS`, `PERMISSION`. */
  'folders.create': def(
    z.object({ parent: z.string().min(1).max(4096), name: ProjectNameSchema }),
    z.object({ path: z.string() }),
  ),
  /** Where new projects go: the one used last, else the default. */
  'projects.createIn': def(empty, z.object({ path: z.string() })),
  /**
   * Creates the project folder `name` in `createIn`, runs `git init`, and with
   * `github` also a private GitHub repository. `repo` is its full name; `problem`
   * says why the GitHub part was skipped or failed while the folder stays.
   * Errors: `INVALID_NAME`, `NOT_FOUND`, `EXISTS`, `PERMISSION`, `GIT_FAILED`, `GH_NOT_READY`.
   */
  'projects.create': def(
    z.object({
      createIn: z.string().min(1).max(4096),
      name: ProjectNameSchema,
      github: z.boolean(),
      model: z.string().optional(),
    }),
    z.object({ path: z.string(), repo: z.string().nullable(), problem: z.string().nullable() }),
  ),
  /**
   * Starts cloning `repo` (`owner/name`) into `createIn`; poll `projects.job`.
   * `existing`: the machine already has it, at `path`.
   * Errors: `GH_NOT_READY`, `NOT_FOUND`, `PERMISSION`, `REPO_EXISTS`, `GH_FAILED`.
   */
  'projects.clone': def(
    z.object({
      createIn: z.string().min(1).max(4096),
      repo: z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
      model: z.string().optional(),
    }),
    z.discriminatedUnion('status', [
      z.object({ status: z.literal('started'), job: CloneJobSchema }),
      z.object({ status: z.literal('existing'), path: z.string() }),
    ]),
  ),
  /** A clone job's state; `failed` carries `error` (a git or `gh` failure, `GIT_FAILED`/`GH_FAILED`). */
  'projects.job': def(z.object({ jobId: z.string() }), CloneJobSchema),
  /** Stops a running clone and removes what it had fetched. */
  'projects.cancel': def(z.object({ jobId: z.string() }), empty),
  /** Lower-case `owner/name` of the GitHub origins of this machine's projects. */
  'projects.origins': def(empty, z.object({ repos: z.array(z.string()) })),
  /** Whether `gh` is installed and signed in on this machine. */
  'github.status': def(empty, GithubStatusSchema),
  /** The signed-in account's repositories, most recently updated first. Errors: `GH_NOT_READY`, `GH_FAILED`. */
  'github.repos': def(empty, z.object({ repos: z.array(RepoSchema) })),
  /** Open PRs on the chat's GitHub remote, most recently updated first (github-pull-requests). */
  'github.pullRequests': def(z.object({ sessionId: z.string() }), PullRequestsSchema),
  // ── move (protocol 9) ──────────────────────────────────────────────────────
  // Open to paired devices; the desktop drives the move. Errors: `MOVE_ERRORS`.
  /** The chat's folder: its git state and whether the chat is busy. */
  'move.check': def(
    sessionIdOnly,
    z.object({ cwd: z.string(), busy: MoveBusySchema.nullable(), git: GitStateSchema }),
  ),
  /** Where a chat of this repository would go on the target: the folder, and whether it is already there. */
  'move.target': def(
    z.object({
      origin: z.string().nullable(),
      repoName: z.string(),
      branch: z.string().nullable(),
    }),
    z.object({
      folder: z.string(),
      matched: z.boolean(),
      inUse: z.object({ branch: z.string().nullable(), running: z.number().int() }).nullable(),
    }),
  ),
  /**
   * Source: starts an export and locks the chat (`chat.send` answers `MOVING`).
   * The desktop makes `exportId` (uuid): the same one again (a lost answer)
   * gives the same answer. `begunAt` (optional, no protocol bump; an older
   * service leaves it out) is when the export locked the chat, by the source's
   * own clock: the desktop sends it back in `move.markMoved`.
   */
  'move.exportBegin': def(
    z.object({ sessionId: z.string(), exportId: z.string() }),
    z.object({
      exportId: z.string(),
      parts: z.number().int(),
      bytes: z.number(),
      begunAt: z.number().optional(),
    }),
  ),
  'move.exportPart': def(
    z.object({ exportId: z.string(), index: z.number().int() }),
    z.object({ keys: z.array(MoveKeySchema) }),
  ),
  /** Source: ends the export and unlocks the chat. */
  'move.abort': def(z.object({ exportId: z.string() }), empty),
  /** Target: one part of the import; `importId` is made by the desktop. */
  'move.importPart': def(
    z.object({
      importId: z.string(),
      sessionId: z.string(),
      index: z.number().int(),
      parts: z.number().int(),
      keys: z.array(MoveKeySchema),
    }),
    empty,
  ),
  /**
   * Target: makes the chat's folder when it is missing (empty) and stores the
   * chat as `here`. Refused (`ALREADY_HERE`) when the chat lives here, or is a
   * local chat here that never moved away. `summary` is null when the chat is
   * not indexed yet (a busy index queue); it is listed once it is.
   */
  'move.commit': def(
    z.object({
      importId: z.string(),
      sessionId: z.string(),
      cwd: z.string(),
      from: MovePeerSchema,
    }),
    z.object({ summary: ChatSummarySchema.nullable() }),
  ),
  /**
   * Source: the chat is away for good (`chat.send` answers `MOVED`); ends the
   * lock. Works without the export (after a restart, or past the hour):
   * `begunAt` is when the move began. A chat that came back here since is
   * left as it is (`{}`); one that went on here after the lock ran out
   * answers `EXPIRED`.
   */
  'move.markMoved': def(
    z.object({
      exportId: z.string(),
      sessionId: z.string(),
      begunAt: z.number(),
      to: MovePeerSchema,
    }),
    empty,
  ),
  // ── update (protocol 10) ── frozen: only optional additions ───────────────
  // Errors: `UPDATE_ERRORS`. All that is frozen with these: the comment in `update.ts`.
  /**
   * Local only: the latest release version, asked of GitHub by this machine's
   * service. The phone's core adds `url`: the release's APK, when it has one.
   */
  'update.latest': def(empty, z.object({ version: z.string(), url: z.string().optional() })),
  /** Updates this machine to `version`; `force` goes on although chats run (`busy` says how many). */
  'update.start': def(
    z.object({ version: z.string(), force: z.boolean() }),
    UpdateStartResultSchema,
  ),
  'update.status': def(empty, UpdateStatusSchema),
  // ── away (protocol 11) ─────────────────────────────────────────────────────
  // All local only: the desktop's own service keeps what a machine had, and the
  // messages written while it is off.
  /** Keeps the machine's lists (replacing the last copy). */
  'copies.saveLists': def(
    z.object({
      machineId: z.string(),
      info: MachineInfoSchema.nullable(),
      projects: z.array(ProjectSchema),
      chats: z.array(ChatSummarySchema),
    }),
    empty,
  ),
  /** Keeps one chat of the machine (replacing its last copy). */
  'copies.saveChat': def(
    z.object({
      machineId: z.string(),
      sessionId: z.string(),
      summary: ChatSummarySchema,
      items: z.array(CopyItemSchema),
    }),
    empty,
  ),
  'copies.get': def(machineIdOnly, MachineCopySchema.nullable()),
  'copies.chat': def(
    z.object({ machineId: z.string(), sessionId: z.string() }),
    ChatCopySchema.nullable(),
  ),
  /** Each copied chat's `lastActivity`, by session id: what the copy already has. */
  'copies.tails': def(machineIdOnly, z.record(z.string(), z.number())),
  /** Writes down a message for a machine that is away; `create` makes a new chat once it is on. */
  'away.queue': def(
    z.object({
      machineId: z.string(),
      sessionId: z.string(),
      kind: z.enum(['send', 'create']),
      text: z.string(),
      images: z.array(ImageRefSchema).optional(),
      cwd: z.string().optional(),
      model: z.string().optional(),
      permissionMode: z.string().optional(),
      effort: z.string().optional(),
    }),
    AwayItemSchema,
  ),
  /** The waiting messages and the machines being started (one machine's, or every one's). */
  'away.list': def(
    z.object({ machineId: z.string().optional() }),
    z.object({ items: z.array(AwayItemSchema), states: z.array(AwayStateSchema) }),
  ),
  'away.cancel': def(z.object({ id: z.string() }), empty),
  /** Tries the machine's failed messages again. */
  'away.retry': def(machineIdOnly, empty),
  // ── MCP servers in the chat (protocol 12) ──────────────────────────────────
  // Open to paired devices. Errors: `MCP_ERRORS`, plus `NOT_LIVE`, `NOT_FOUND`,
  // `INVALID_PARAMS` and `RESUME_BLOCKED`.
  'mcp.list': def(sessionIdOnly, McpStateSchema),
  /** Approves a project server (`unapproved`) for this chat's folder. */
  'mcp.approve': def(z.object({ sessionId: z.string(), name: z.string() }), empty),
  /** The sign-in URL to open; null when there is nothing to open (already signed in). */
  'mcp.signIn': def(
    z.object({ sessionId: z.string(), name: z.string() }),
    z.object({ url: z.string().nullable() }),
  ),
  /** Hands over the address the browser ended up at after sign-in. */
  'mcp.submitCallback': def(
    z.object({ sessionId: z.string(), name: z.string(), url: z.string().url() }),
    empty,
  ),
  'mcp.act': def(
    z.object({
      sessionId: z.string(),
      name: z.string(),
      action: z.enum(['reconnect', 'enable', 'disable', 'clearAuth']),
    }),
    empty,
  ),
  // Behind the `mcp-config` capability. Refusals are `MCP_FAILED`, in Claude Code's words.
  'mcp.add': def(
    z.object({
      sessionId: z.string(),
      name: z.string().max(MCP_LIMITS.name).regex(MCP_SERVER_NAME),
      scope: McpScopeSchema,
      config: McpServerConfigSchema,
    }),
    z.object({ restartPending: z.boolean() }),
  ),
  'mcp.remove': def(
    z.object({
      sessionId: z.string(),
      name: z.string().min(1).max(MCP_LIMITS.name),
      scope: McpScopeSchema,
    }),
    z.object({ restartPending: z.boolean() }),
  ),
  /** Starts the chat's Claude Code process (resumes it) without sending a message. */
  'chat.wake': def(sessionIdOnly, empty),
  // ── ! commands (protocol 13) ───────────────────────────────────────────────
  // Open to paired devices. Errors: `SHELL_ERRORS`, plus `NOT_FOUND` and `INVALID_PARAMS`.
  'shell.start': def(
    z
      .object({ sessionId: z.string(), command: z.string().trim().min(1).max(SHELL_COMMAND_MAX) })
      .merge(ShellSizeSchema),
    ShellRunSchema,
  ),
  /** Keystrokes for the running command; goes to the PTY and nowhere else. */
  'shell.input': def(z.object({ runId: z.string(), data: z.string().max(SHELL_INPUT_MAX) }), empty),
  'shell.resize': def(z.object({ runId: z.string() }).merge(ShellSizeSchema), empty),
  'shell.stop': def(z.object({ runId: z.string() }), empty),
  /** The chat's command (running or the last one that ended) with its scrollback; null when none. */
  'shell.get': def(sessionIdOnly, z.object({ view: ShellViewSchema.nullable() })),
  // ── files in a chat (protocol 17) ──────────────────────────────────────────
  // Behind the `files` capability; open to paired devices. Paths are relative to
  // the chat's working folder (`/` separators, `''` the folder). Errors: `FILES_ERRORS`.
  /** A folder's entries, folders first. */
  'files.list': def(z.object({ sessionId: z.string(), path: FilePathSchema }), FileListingSchema),
  /** A file's content: text (up to `FILE_TEXT_MAX`), an image, or a binary note. */
  'files.read': def(z.object({ sessionId: z.string(), path: FilePathSchema }), FileContentSchema),
  /**
   * Saves text (in the read's line ending). Refused with `CHANGED_ON_DISK` unless the
   * file is still at `version` (null: the file must not exist). Atomic.
   */
  'files.write': def(
    z.object({
      sessionId: z.string(),
      path: FilePathSchema,
      content: z.string().max(FILE_TEXT_MAX),
      version: FileVersionSchema.nullable(),
    }),
    z.object({ version: FileVersionSchema }),
  ),
  /** The files the chat changed, and (in a git repo) everything changed since it started. */
  'files.changes': def(sessionIdOnly, FileChangesSchema),
  /** The earlier version a diff compares with. */
  'files.baseline': def(
    z.object({ sessionId: z.string(), path: FilePathSchema, source: BaselineSourceSchema }),
    FileBaselineSchema,
  ),
  /**
   * The files this connection has open in the chat: replaces the set (empty clears it).
   * Each change on disk to one of them sends `files.changed`. `changed`: the
   * files the Files panel lists as changed, watched the same way so the list
   * can catch up, but not open (not the agent's `open_tabs`); one that isn't
   * allowed is skipped.
   */
  'files.watch': def(
    z.object({
      sessionId: z.string(),
      paths: z.array(FilePathSchema).max(FILE_WATCH_MAX),
      changed: z.array(FilePathSchema).max(FILE_WATCH_MAX).optional(),
    }),
    empty,
  ),
  /**
   * Formats `content` (not yet saved) with the project's own formatter and
   * ESLint, without writing it; behind `files-format`. Errors: `FORMAT_FAILED`.
   */
  'files.format': def(
    z.object({
      sessionId: z.string(),
      path: FilePathSchema,
      content: z.string().max(FILE_TEXT_MAX),
      eol: z.enum(['lf', 'crlf']),
    }),
    FileFormatResultSchema,
  ),
  /**
   * Finds the files whose path ends with `path`, by whole parts: a link that
   * named a file from a subfolder. Behind `files-resolve`.
   */
  'files.resolve': def(
    z.object({ sessionId: z.string(), path: FilePathSchema }),
    FileResolveResultSchema,
  ),
  /**
   * Where the name at `line`/`column` (1-based) of `path` is defined; `content`
   * is the file's unsaved text. Behind `files-definition`.
   */
  'files.definition': def(
    z.object({
      sessionId: z.string(),
      path: FilePathSchema,
      line: z.number().int().positive(),
      column: z.number().int().positive(),
      content: z.string().max(FILE_TEXT_MAX).optional(),
    }),
    FileDefinitionResultSchema,
  ),
  /**
   * Who last changed each line of the file on disk (`git blame`); behind
   * `files-blame`. Errors: `BLAME_FAILED`.
   */
  'files.blame': def(z.object({ sessionId: z.string(), path: FilePathSchema }), FileBlameSchema),
  // Behind `files-manage` (0.15.2, no protocol bump). Nothing outside the chat's
  // folder is touched, and the folder itself is never renamed or deleted
  // (`OUTSIDE_PROJECT`); a symlink is renamed or deleted as the link itself.
  /**
   * Renames or moves `from` to `to` (into another folder inside the chat's, its
   * missing folders made). Never overwrites: `EXISTS` when `to` is taken. Only a
   * change of case is allowed onto the same item (Windows, macOS).
   */
  'files.rename': def(
    z.object({ sessionId: z.string(), from: FilePathSchema, to: FilePathSchema }),
    empty,
  ),
  /**
   * Deletes a file or a folder with its contents. `dryRun`: only says where
   * it would go (`trashed`), deleting nothing. `trash`: what the confirm
   * promised. `true`: into the system's bin, or `TRASH_FAILED` when the bin
   * can't take it now. `false`: for good. Not given: the bin where the
   * machine has one there, else for good. A bin that refuses is
   * `TRASH_FAILED`, never a permanent delete.
   */
  'files.delete': def(
    z.object({
      sessionId: z.string(),
      path: FilePathSchema,
      dryRun: z.boolean().optional(),
      trash: z.boolean().optional(),
    }),
    z.object({ trashed: z.boolean() }),
  ),
  /** Makes a folder, and its missing parents. `EXISTS` when anything is at `path`. */
  'files.mkdir': def(z.object({ sessionId: z.string(), path: FilePathSchema }), empty),
  // ── processes (`processes` capability, no protocol bump) ───────────────────
  // Open to paired devices. `sessionId` resolves the chat's folder; `folder` is
  // relative to it. Errors: `PROCESS_ERRORS`, plus `NOT_FOUND` and `INVALID_PARAMS`.
  'processes.list': def(sessionIdOnly, ProcessListSchema),
  // Only offered when processes.list returns agentAccess. The session, never a caller path,
  // chooses the folder on this machine. Each agent action still needs approval.
  'processes.setAgentAccess': def(
    z.strictObject({ sessionId: z.string().min(1), enabled: z.boolean() }),
    empty,
  ),
  'processes.detect': def(
    z.object({ sessionId: z.string(), path: FilePathSchema }),
    z.object({ entries: z.array(ScriptEntrySchema) }),
  ),
  'processes.all': def(empty, z.object({ runs: z.array(ProcessRunSchema) })),
  'processes.start': def(
    z
      .object({ sessionId: z.string(), folder: FilePathSchema, entry: EntryRefSchema })
      .merge(ShellSizeSchema),
    ProcessRunSchema,
  ),
  /** Keystrokes for the process; goes to the PTY and nowhere else. */
  'processes.input': def(
    z.object({ runId: z.string(), data: z.string().max(SHELL_INPUT_MAX) }),
    empty,
  ),
  'processes.resize': def(z.object({ runId: z.string() }).merge(ShellSizeSchema), empty),
  'processes.stop': def(z.object({ runId: z.string() }), empty),
  'processes.restart': def(
    z.object({ runId: z.string() }).merge(ShellSizeSchema),
    ProcessRunSchema,
  ),
  'processes.dismiss': def(z.object({ runId: z.string() }), empty),
  /** The run with its scrollback; also starts watching it for this connection. */
  'processes.get': def(z.object({ runId: z.string() }), ProcessViewSchema),
  'processes.unwatch': def(z.object({ runId: z.string() }), empty),
  'processes.saveCommand': def(
    z.object({
      sessionId: z.string(),
      id: z.string().optional(),
      name: z.string().trim().min(1).max(PROCESS_NAME_MAX),
      command: z.string().trim().min(1).max(SHELL_COMMAND_MAX),
    }),
    SavedCommandSchema,
  ),
  'processes.deleteCommand': def(z.object({ sessionId: z.string(), id: z.string() }), empty),
  // ── git in a chat (0.16.0, no protocol bump) ───────────────────────────────
  // Behind the `git` capability; open to paired devices. Paths are relative to
  // the repository's top. Errors: `GIT_ERRORS` (see `git.ts`).
  ...gitMethods,
  // ── sign in to Codex (no protocol bump) ────────────────────────────────────
  // Behind the `codex-login` capability. Errors: `CODEX_LOGIN_ERRORS`.
  'codex.account': def(empty, CodexAccountSchema),
  'codex.signIn': def(z.object({ method: z.enum(['browser', 'device']) }), CodexChallengeSchema),
  'codex.signInKey': def(z.object({ apiKey: z.string().trim().min(1).max(4096) }), empty),
  'codex.signInStatus': def(
    z.object({ attempt: z.string().uuid() }),
    z.object({ status: z.enum(['pending', 'success', 'failed']) }),
  ),
  'codex.signInCancel': def(z.object({ attempt: z.string().uuid().optional() }).strict(), empty),
  'codex.signOut': def(empty, empty),

  // ── sign in to Claude (protocol 14) ────────────────────────────────────────
  // Behind the `claude-login` capability. Errors: `CLAUDE_LOGIN_ERRORS`.
  'claude.account': def(empty, ClaudeAccountSchema),
  /** Starts a sign-in; `sessionId` runs it on that chat's process. */
  'claude.signIn': def(
    z.object({ sessionId: z.string().optional() }),
    z.object({ url: z.string() }),
  ),
  'claude.signInCode': def(
    z.object({ code: z.string().min(1).max(4096) }),
    z.object({ account: UsageAccountSchema.nullable() }),
  ),
  'claude.signInCancel': def(empty, empty),
  // ── chat names (protocol 15) ───────────────────────────────────────────────
  // Behind the `title-suggest` capability. Errors: `TITLE_ERRORS`, plus
  // `NOT_FOUND` and `MOVE_ERRORS.moving` / `.moved`.
  /**
   * Asks the chat's own provider for a fresh name (a small model), on request
   * only. Suggests by default; `apply: true` also saves it: as the generated
   * name of a chat named automatically, or as the custom name of one the user
   * named (so automatic naming stays off for it). Answers the current name with
   * `changed: false` when nothing new came.
   */
  'chat.regenerateTitle': def(
    sessionIdOnly.extend({ apply: z.boolean().optional() }),
    RegenerateTitleResultSchema,
  ),
  /** Claude Code's `/logout`: signs it out on the machine (and ends a sign-in in progress). */
  'claude.signOut': def(empty, empty),
  // ── coordinator threads (no protocol bump) ────────────────────────────────
  // Behind the `chat-threads` capability. Errors: `CHAT_THREADS_ERRORS`.
  /** A coordinator's threads, in plan order. */
  'chatThreads.list': def(sessionIdOnly, z.object({ items: z.array(ChatThreadSchema) })),
  /** Available with header.threadStart, on the coordinator's own machine. */
  'chatThreads.effortLevels': def(sessionIdOnly, ThreadEffortLevelsSchema),
  /** Owner opt-in for this live coordinator only. */
  'chatThreads.setAutoStart': def(
    sessionIdOnly.extend({
      revision: z.string().min(1),
      enabled: z.boolean(),
      efforts: ThreadEffortsSchema.optional(),
    }),
    empty,
  ),
  /** Stops one thread; `sessionId` is the thread's. */
  'chatThreads.stop': def(sessionIdOnly, empty),
  /** Stops all of a coordinator's threads; `sessionId` is the coordinator's. */
  'chatThreads.stopAll': def(sessionIdOnly, empty),
  /** The owner has looked over the thread's work; `sessionId` is the thread's. */
  'chatThreads.reviewed': def(sessionIdOnly, empty),
  /** A thread's changed files, and with `path` that file's diff. */
  'chatThreads.diff': def(
    sessionIdOnly.extend({ path: z.string().optional() }),
    ChatThreadDiffSchema,
  ),
  // ── the phone (no protocol bump: local to the phone's core only) ──────────
  /**
   * The chat on the phone's screen, which the core's alert links leave out;
   * null (or a null in it) when none is (the app is in the background).
   */
  'alerts.setActive': def(
    z.object({ machineId: z.string().nullable(), sessionId: z.string().nullable() }).nullable(),
    empty,
  ),
} as const;

export type MethodName = keyof typeof methods;
export type Params<M extends MethodName> = z.infer<(typeof methods)[M]['params']>;
export type Result<M extends MethodName> = z.infer<(typeof methods)[M]['result']>;
