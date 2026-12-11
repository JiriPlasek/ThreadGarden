import {
  parseTaskNotification,
  type ChatItem,
  type ChatTask,
  type TimelineBlock,
} from '@threadgarden/protocol';
import { WORKFLOW, WORKFLOW_AGENT, transcriptId } from './tasks.js';
import { timelineActivity, type TimelineObservation } from './timeline-activity.js';

const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const preview = (v: string): string => v.replace(/\s+/g, ' ').trim().slice(0, 240);
const time = (v: number | undefined): number | undefined =>
  v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined;
const tokenCount = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
const usageTokens = (v: unknown): number | undefined => {
  const usage = record(v);
  const counts = [
    'input_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
    'output_tokens',
  ].map((k) => tokenCount(usage[k]));
  return counts.some((n) => n !== undefined)
    ? tokenCount(counts.reduce<number>((sum, n) => sum + (n ?? 0), 0))
    : undefined;
};
const agentCall = (i: ChatItem): i is Extract<ChatItem, { kind: 'toolCall' }> =>
  i.kind === 'toolCall' && ['Agent', 'Task', 'collabAgentToolCall'].includes(i.name);

export type TimelineProjection = {
  blocks: TimelineBlock[];
  items: Map<string, ChatItem[]>;
  agents: Map<string, string>;
};

/** History and live snapshots share one projection; unknown times are never fabricated. */
export const projectTimeline = (
  items: readonly ChatItem[],
  tasks: readonly ChatTask[],
  working = false,
  observations: ReadonlyMap<string, TimelineObservation> = new Map(),
  now = Date.now(),
): TimelineProjection => {
  const out: TimelineProjection = { blocks: [], items: new Map(), agents: new Map() };
  const calls = new Map<string, TimelineBlock>();
  const nativeAgents = new Map<string, TimelineBlock>();
  const countedAgents = new Set<string>();
  let turn: TimelineBlock | undefined;
  /** The current turn has done something (a reply, reasoning or a tool) and not ended yet. */
  let underWay = false;
  const countAgent = (id: string): void => {
    if (!turn) return;
    const key = `${turn.id}:${id}`;
    if (!countedAgents.has(key)) {
      countedAgents.add(key);
      turn.agentCount++;
    }
  };
  const newTurn = (id: string, title: string, startedAt?: number): TimelineBlock => {
    const block: TimelineBlock = {
      id,
      kind: 'turn',
      title: preview(title) || 'Earlier activity',
      outcome: '',
      status: 'unknown',
      toolCount: 0,
      agentCount: 0,
      ...(time(startedAt) === undefined ? {} : { startedAt, promptAt: startedAt }),
    };
    out.blocks.push(block);
    out.items.set(id, []);
    underWay = false;
    return block;
  };
  for (const item of items) {
    const parent = 'parentToolUseId' in item ? item.parentToolUseId : undefined;
    // A prompt sent while the turn was under way is read by that same turn (Claude
    // Code takes queued messages mid-turn; one `result` ends both), so it does not
    // split it: only a prompt after a turn ended, or before it did anything, starts one.
    if (item.kind === 'user' && !parent && !underWay)
      turn = newTurn(`turn:${item.id}`, item.text, item.ts);
    if (!turn && !parent) turn = newTurn(`turn:${item.id}`, 'Earlier activity');
    if (turn && !parent) {
      out.items.get(turn.id)!.push(item);
      if (item.kind === 'assistantText' || item.kind === 'thinking' || item.kind === 'toolCall')
        underWay = true;
      if (item.kind === 'assistantText') turn.outcome = preview(item.markdown);
      if (item.kind === 'toolCall') turn.toolCount++;
      if (item.kind === 'result') {
        underWay = false;
        const tokens = usageTokens(item.usage);
        if (tokens !== undefined) turn.tokens = tokens;
        turn.status = item.isError ? 'failed' : 'completed';
        const end = time(item.ts);
        if (end !== undefined) turn.endedAt = end;
        if (
          turn.startedAt === undefined &&
          end !== undefined &&
          item.durationMs !== undefined &&
          item.durationMs >= 0
        ) {
          turn.startedAt = time(end - item.durationMs);
        }
      }
    }
    if (agentCall(item)) {
      const input = record(item.input);
      // A background launch result is not the agent's completion.
      const receivers = Array.isArray(input.receiverThreadIds)
        ? input.receiverThreadIds.filter(
            (id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id),
          )
        : [];
      const nativeAgentId =
        item.name === 'collabAgentToolCall' && receivers.length === 1 ? receivers[0] : undefined;
      const background = input.run_in_background === true || nativeAgentId !== undefined;
      const existing = nativeAgentId ? nativeAgents.get(nativeAgentId) : undefined;
      if (existing) {
        calls.set(item.toolUseId, existing);
        countAgent(existing.id);
      } else {
        const block: TimelineBlock = {
          id: `agent:${item.toolUseId}`,
          kind: 'agent',
          title: preview(text(input.description) || text(input.prompt) || item.name),
          outcome: background ? '' : preview(item.resultText ?? ''),
          status:
            item.status === 'error'
              ? 'failed'
              : item.status === 'ok' && !background
                ? 'completed'
                : 'unknown',
          toolCount: 0,
          agentCount: 0,
          ...(item.tokens === undefined ? {} : { tokens: item.tokens }),
          ...(time(item.startedAt) === undefined ? {} : { startedAt: item.startedAt }),
          ...(!background && time(item.endedAt) !== undefined ? { endedAt: item.endedAt } : {}),
          ...(text(input.model) ? { model: text(input.model) } : {}),
        };
        calls.set(item.toolUseId, block);
        out.blocks.push(block);
        out.items.set(block.id, [item]);
        if (item.agentId) out.agents.set(block.id, item.agentId);
        if (nativeAgentId) out.agents.set(block.id, nativeAgentId);
        if (nativeAgentId) nativeAgents.set(nativeAgentId, block);
        countAgent(block.id);
      }
    }
    if (parent) {
      const block = calls.get(parent);
      if (block) {
        out.items.get(block.id)!.push(item);
        if (item.kind === 'toolCall') block.toolCount++;
      }
    }
  }
  // Notifications persisted by Claude are authoritative for background agents.
  for (const item of items) {
    // Only `detail`: normalisation keeps a notification's whole envelope there. A
    // label, or a command's output, that happens to read like one is not one.
    if (item.kind !== 'system' || item.detail === undefined) continue;
    const notification = parseTaskNotification(item.detail);
    if (!notification) continue;
    const toolId = notification.toolUseId;
    const block = toolId ? calls.get(toolId) : undefined;
    if (!block) continue;
    const status = notification.status;
    if (status === 'completed' || status === 'failed' || status === 'stopped')
      block.status = status;
    const end = time(item.ts);
    if (end !== undefined) block.endedAt = end;
    block.outcome = preview(notification.summary || item.text);
    out.items.get(block.id)!.push(item);
    const agentId = notification.taskId;
    if (agentId) out.agents.set(block.id, agentId);
  }
  /** Agent blocks by the id their transcript is read by: the first block of each. */
  const byAgent = new Map<string, TimelineBlock>();
  const plainId = (id: string): string => id.replace(/^codex-agent-/, '');
  const named = (block: TimelineBlock, agentId: string): void => {
    out.agents.set(block.id, agentId);
    if (block.kind === 'agent' && !byAgent.has(plainId(agentId)))
      byAgent.set(plainId(agentId), block);
  };
  for (const b of out.blocks) {
    const agentId = out.agents.get(b.id);
    if (agentId !== undefined) named(b, agentId);
  }
  for (const task of tasks) {
    // A workflow is listed with the agents though its kind is `other`.
    if (task.kind !== 'agent' && task.taskType !== WORKFLOW) continue;
    // A queued agent of a workflow has not started: nothing to draw yet.
    if (task.taskType === WORKFLOW_AGENT && task.status === 'pending') continue;
    let block = task.toolUseId ? calls.get(task.toolUseId) : byAgent.get(plainId(task.taskId));
    if (!block) {
      block = {
        id: `task:${task.taskId}`,
        kind: 'agent',
        title: preview(task.description),
        outcome: '',
        status: 'unknown',
        toolCount: 0,
        agentCount: 0,
      };
      out.blocks.push(block);
      out.items.set(block.id, []);
    }
    block.status = task.status === 'pending' || task.status === 'paused' ? 'running' : task.status;
    const taskStart = time(task.startedAt);
    block.startedAt =
      taskStart === undefined ? block.startedAt : Math.min(block.startedAt ?? taskStart, taskStart);
    block.endedAt = time(task.endedAt) ?? block.endedAt;
    if (block.status === 'running' && task.endedAt === undefined) delete block.endedAt;
    block.outcome = preview(task.error ?? task.summary ?? block.outcome);
    block.model = task.model ?? block.model;
    block.toolCount = task.toolUses ?? block.toolCount;
    block.tokens = tokenCount(task.tokens) ?? block.tokens;
    const agentId = transcriptId(task);
    if (agentId !== undefined) named(block, agentId);
  }
  if (working && turn && turn.status === 'unknown') turn.status = 'running';
  // Bad clocks must not turn a block into a negative duration.
  for (const block of out.blocks) {
    if (
      block.startedAt !== undefined &&
      block.endedAt !== undefined &&
      block.endedAt < block.startedAt
    )
      delete block.startedAt;
    const activityItems = (out.items.get(block.id) ?? []).filter(
      (i) => block.kind !== 'agent' || i.kind !== 'toolCall' || `agent:${i.toolUseId}` !== block.id,
    );
    block.activity = timelineActivity(
      activityItems,
      observations,
      block.startedAt,
      block.endedAt,
      block.status === 'running' ? now : undefined,
    );
  }
  return out;
};
