import { parseTaskNotification, type ChatItem, type ChatTask } from '@threadgarden/protocol';
import { agentRowStatus } from './activity';
import { buildRows, type Row, type ShellRow, type ToolCallItem } from './rows';

export type CompletedTaskSummary = {
  id: string;
  description: string;
  status: 'completed' | 'failed' | 'stopped' | 'unknown';
  summary: string;
  model?: string;
  tokens?: number;
  durationMs?: number;
};
export type ConciseRow =
  Row | { kind: 'taskSummary'; key: string; task: CompletedTaskSummary; itemIds: string[] };

/**
 * The replies after one user message, until the next: one bounded box that
 * scrolls on its own. The message itself is the row before it, so a page of
 * older history that brings a turn's prompt adds a row above the box rather
 * than growing it at its top. `label` names the box for assistive tech.
 */
export type ConciseTurn = {
  kind: 'turn';
  key: string;
  rows: ConciseRow[];
  itemIds: string[];
  label: string;
};

/** A row of the Turns list: a user message, a turn's box, or the `!` command's block. */
export type TurnsRow = ConciseRow | ShellRow | ConciseTurn;

const LABEL_CHARS = 60;

/** "Replies to “Fix the parser…”": every box gets a name of its own. */
const turnLabel = (user: ConciseRow | undefined): string => {
  if (user?.kind !== 'item' || user.item.kind !== 'user') return 'Replies to an earlier message';
  const words = user.item.text.replace(/\s+/g, ' ').trim();
  if (!words) return 'Replies to a message';
  const cut = words.length > LABEL_CHARS ? `${words.slice(0, LABEL_CHARS - 1)}…` : words;
  return `Replies to “${cut}”`;
};

const isUserRow = (row: ConciseRow | ShellRow): boolean =>
  row.kind === 'item' && row.item.kind === 'user';

/**
 * Groups Turns rows: each user message, then one box with the replies up to
 * the next user message (a page that starts midway through a turn starts with
 * a box). The `!` command's live block stands on its own row.
 *
 * Box keys are stable: a box keeps the key it had (`previous`, row key → turn
 * key) as long as any of its rows was in it before, so neither an older page
 * that brings its prompt and earlier replies nor a reply streaming in changes
 * it; its height, inner scroll and the list's anchor stay put. `keys` maps the
 * rows there are now, nothing else, for the next call.
 */
export const groupConciseTurns = (
  rows: readonly (ConciseRow | ShellRow)[],
  previous: ReadonlyMap<string, string> = new Map(),
): { rows: TurnsRow[]; keys: Map<string, string> } => {
  const out: TurnsRow[] = [];
  const keys = new Map<string, string>();
  const used = new Set<string>();
  let user: ConciseRow | undefined;
  let box: ConciseRow[] = [];
  const close = (): void => {
    if (box.length > 0) {
      const own = [...(user ? [user.key] : []), ...box.map((r) => r.key)];
      const kept = own.map((k) => previous.get(k)).find((k) => k !== undefined && !used.has(k));
      let key = kept ?? `concise-turn:${own[0]!}`;
      for (let n = 2; used.has(key); n++) key = `concise-turn:${own[0]!}#${n}`;
      used.add(key);
      for (const k of own) keys.set(k, key);
      out.push({
        kind: 'turn',
        key,
        rows: box,
        itemIds: [...new Set(box.flatMap((r) => [r.key, ...r.itemIds]))],
        label: turnLabel(user),
      });
    }
    user = undefined;
    box = [];
  };
  for (const row of rows) {
    if (row.kind === 'shell') {
      close();
      out.push(row);
    } else if (isUserRow(row)) {
      close();
      user = row;
      out.push(row);
    } else box.push(row);
  }
  close();
  return { rows: out, keys };
};

type Completion = {
  task: CompletedTaskSummary;
  itemIds: string[];
  position?: number;
  notificationPosition?: number;
  at?: number;
};
const rec = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const string = (value: unknown): string => (typeof value === 'string' ? value : '');
const TERMINAL = new Set(['completed', 'failed', 'stopped', 'unknown']);
const terminal = (status: string): status is CompletedTaskSummary['status'] => TERMINAL.has(status);
const AGENT_TOOLS = new Set(['Agent', 'Task', 'collabAgentToolCall']);
const main = (item: ChatItem): boolean => !('parentToolUseId' in item && item.parentToolUseId);
const identity = (id: string): string => id.replace(/^codex-agent-/, '');
/** A Codex call that starts child agents names their threads. */
const receivers = (call: ToolCallItem): string[] => {
  const ids = rec(call.input).receiverThreadIds;
  return call.name === 'collabAgentToolCall' && Array.isArray(ids)
    ? ids.filter((id): id is string => typeof id === 'string')
    : [];
};

/**
 * A main-thread projection only; all source items remain available in Chat.
 * Runs on every update of a streaming chat, so every lookup is a map.
 */
export const buildConciseRows = (
  items: readonly ChatItem[],
  tasks: readonly ChatTask[],
  hasMore = false,
): ConciseRow[] => {
  const aliases = new Map<string, Completion>();
  const completions = new Set<Completion>();
  const visible: ChatItem[] = [];
  const positions = new Map<string, number>();
  /** Main-thread calls by tool use id, and by the agent (or Codex thread) they started. */
  const sources = new Map<string, ToolCallItem>();
  const sourceOfAgent = new Map<string, ToolCallItem>();
  for (const item of items) {
    if (!main(item) || item.kind !== 'toolCall') continue;
    sources.set(item.toolUseId, item);
    if (item.agentId && !sourceOfAgent.has(identity(item.agentId)))
      sourceOfAgent.set(identity(item.agentId), item);
    for (const id of receivers(item))
      if (!sourceOfAgent.has(identity(id))) sourceOfAgent.set(identity(id), item);
  }
  const get = (keys: (string | undefined)[], initial: CompletedTaskSummary): Completion => {
    const ids = keys.filter((key): key is string => !!key).map(identity);
    const found = ids.map((id) => aliases.get(id)).filter((v): v is Completion => !!v);
    const entry = found[0] ?? { task: initial, itemIds: [] };
    completions.add(entry);
    for (const other of found.slice(1)) {
      if (other === entry) continue;
      entry.itemIds.push(...other.itemIds);
      entry.notificationPosition = other.notificationPosition ?? entry.notificationPosition;
      entry.position = entry.position ?? other.position;
      for (const [key, value] of aliases) if (value === other) aliases.set(key, entry);
      completions.delete(other);
    }
    for (const id of ids) aliases.set(id, entry);
    return entry;
  };
  const rootTasks = tasks.filter((t) => !t.parentTaskId);
  const taskOfCall = new Map(rootTasks.map((t) => [t.toolUseId, t]));
  const taskOfAgent = new Map<string, ChatTask>();
  for (const t of rootTasks)
    if (!taskOfAgent.has(identity(t.taskId))) taskOfAgent.set(identity(t.taskId), t);
  /** The previous main-thread item: a `! command` line's output follows it. */
  let before: ChatItem | undefined;
  for (const [index, item] of items.entries()) {
    if (!main(item)) continue;
    const prev = before;
    before = item;
    positions.set(item.id, index);
    if (item.kind === 'toolCall' && AGENT_TOOLS.has(item.name)) {
      const task =
        taskOfCall.get(item.toolUseId) ??
        (item.agentId ? taskOfAgent.get(identity(item.agentId)) : undefined);
      const status = agentRowStatus(item, task);
      const input = rec(item.input);
      const nativeLaunch =
        item.name === 'collabAgentToolCall' && Array.isArray(input.receiverThreadIds);
      if (
        status.text === 'Running' ||
        status.text === 'Paused' ||
        status.text === 'Started in background' ||
        (nativeLaunch && !task)
      )
        continue;
      const entry = get([item.toolUseId, item.agentId, task?.taskId], {
        id: task?.taskId ?? item.toolUseId,
        description: string(input.description) || string(input.prompt) || item.name,
        status:
          status.text === 'Failed' ? 'failed' : status.text === 'Stopped' ? 'stopped' : 'completed',
        summary: item.resultText ?? '',
        ...(string(input.model) ? { model: string(input.model) } : {}),
        ...(item.tokens === undefined ? {} : { tokens: item.tokens }),
        ...(item.startedAt !== undefined &&
        item.endedAt !== undefined &&
        item.endedAt >= item.startedAt
          ? { durationMs: item.endedAt - item.startedAt }
          : {}),
      });
      entry.itemIds.push(item.id);
      entry.position = index;
      entry.at = item.endedAt;
      continue;
    }
    if (item.kind === 'system') {
      // Only `detail`: the service keeps a notification's whole envelope there. A
      // command's output that reads like one is just output (its `text`).
      const notification =
        item.detail === undefined ? undefined : parseTaskNotification(item.detail);
      if (
        notification &&
        (!notification.status || !['running', 'pending', 'paused'].includes(notification.status))
      ) {
        const status =
          notification.status && terminal(notification.status) ? notification.status : 'unknown';
        const entry = get([notification.toolUseId, notification.taskId], {
          id: notification.taskId ?? notification.toolUseId ?? item.id,
          description: item.text,
          status,
          summary: notification.summary,
        });
        // The persisted completion is authoritative over a launch acknowledgement.
        entry.task.status = status;
        entry.task.summary = notification.summary;
        entry.itemIds.push(item.id);
        entry.notificationPosition = index;
        entry.at = item.ts;
        const source = notification.toolUseId ? sources.get(notification.toolUseId) : undefined;
        if (source) {
          entry.itemIds.unshift(source.id);
          const input = rec(source.input);
          entry.task.description =
            string(input.description) || string(input.prompt) || entry.task.description;
          if (string(input.model)) entry.task.model = string(input.model);
        }
        continue;
      }
      // Notes are noise here, except what a `! command` printed: that is its answer.
      const shellOutput = prev?.kind === 'user' && prev.text.startsWith('! ');
      if (item.level === 'info' && !shellOutput) continue;
    }
    // Unrecognised items stay, as one compact row per run (as in Chat).
    if (item.kind === 'thinking' || item.kind === 'todo') continue;
    if (item.kind === 'toolCall') continue;
    if (item.kind === 'permissionRequest' && item.state !== 'pending') continue;
    visible.push(item);
  }
  for (const task of rootTasks) {
    if (
      (task.spawnDepth ?? 1) > 1 ||
      !terminal(task.status) ||
      (task.status === 'unknown' && task.endedAt === undefined)
    )
      continue;
    const entry = get([task.toolUseId, task.taskId], {
      id: task.taskId,
      description: task.description,
      status: task.status,
      summary: '',
    });
    entry.task = {
      ...entry.task,
      id: task.taskId,
      description: task.description || entry.task.description,
      status: task.status,
      summary: task.error ?? task.summary ?? entry.task.summary,
      ...(task.model === undefined ? {} : { model: task.model }),
      ...(task.tokens === undefined ? {} : { tokens: task.tokens }),
      ...(task.durationMs === undefined ? {} : { durationMs: task.durationMs }),
    };
    entry.at = task.endedAt ?? entry.at;
    const source = task.toolUseId
      ? sources.get(task.toolUseId)
      : sourceOfAgent.get(identity(task.taskId));
    if (source) {
      entry.itemIds.unshift(source.id);
      entry.position ??= positions.get(source.id);
      const input = rec(source.input);
      if (!entry.task.model && string(input.model)) entry.task.model = string(input.model);
      entry.task.tokens ??= source.tokens;
    }
    if (
      entry.task.durationMs === undefined &&
      task.endedAt !== undefined &&
      task.endedAt >= task.startedAt
    ) {
      entry.task.durationMs = task.endedAt - task.startedAt;
    }
  }
  /** Timestamped user messages and turn ends, in order: where a time falls among them. */
  const anchors: { index: number; at: number }[] = [];
  for (const [index, item] of items.entries()) {
    if (main(item) && (item.kind === 'user' || item.kind === 'result') && item.ts !== undefined)
      anchors.push({ index, at: item.ts });
  }
  const firstAt = anchors[0]?.at;
  /** Just before the first anchor at or after `at`; 'older' when it is before the loaded page. */
  const timePosition = (at: number): number | 'older' | undefined => {
    if (hasMore && firstAt !== undefined && at < firstAt) return 'older';
    if (!anchors.length) return undefined;
    let lo = 0;
    let hi = anchors.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (anchors[mid]!.at >= at) hi = mid;
      else lo = mid + 1;
    }
    return lo < anchors.length ? anchors[lo]!.index - 0.5 : items.length;
  };
  const output: { position: number; row: ConciseRow }[] = buildRows(visible).map((row) => ({
    position: positions.get(row.itemIds[0]!)!,
    row,
  }));
  for (const entry of completions) {
    const timed = entry.at === undefined ? undefined : timePosition(entry.at);
    const position =
      entry.notificationPosition ??
      (typeof timed === 'number' ? Math.max(timed, entry.position ?? -1) : entry.position) ??
      // Nothing places it (no call, no note, no time among the messages): the
      // latest turn, rather than nowhere. One that ended before the loaded page
      // shows with its own turn, once that page is loaded.
      (timed === 'older' ? undefined : items.length);
    if (position === undefined) continue;
    output.push({
      position,
      row: {
        kind: 'taskSummary',
        key: `task-summary:${entry.task.id}`,
        task: entry.task,
        itemIds: [...new Set(entry.itemIds)],
      },
    });
  }
  return output.sort((a, b) => a.position - b.position).map(({ row }) => row);
};
