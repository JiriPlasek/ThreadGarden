/** Codex wire items translated once for live output and imported history. */
import type { SDKMessage, SessionMessage } from './adapter.js';
import { codexProcessTool, processToolName } from '../chat/process-tools.js';
import { codexThreadTool } from '../chat/thread-tools.js';
import { OUTPUT_TAIL, TailText } from './codex-partials.js';

export type Rec = Record<string, unknown>;
export const rec = (value: unknown): Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Rec) : {};
export const str = (value: unknown): string => (typeof value === 'string' ? value : '');
export const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
export const millis = (value: unknown): number => {
  const n = finite(value);
  return n === undefined ? 0 : n < 1e11 ? n * 1000 : n;
};
export const envelope = (
  sessionId: string,
  uuid: string,
  message: Rec,
  timestamp?: number,
): SDKMessage =>
  ({
    session_id: sessionId,
    uuid,
    parent_tool_use_id: null,
    parent_agent_id: null,
    ...(timestamp ? { timestamp: new Date(timestamp).toISOString() } : {}),
    ...message,
  }) as unknown as SDKMessage;

const tailOf = (text: string): string => {
  const tail = new TailText(OUTPUT_TAIL);
  tail.append(text);
  return tail.text();
};

export const itemMessages = (
  sessionId: string,
  item: Rec,
  model: string | undefined,
  completed = true,
  at = 0,
): SDKMessage[] => {
  const id = str(item.id);
  if (!id) return [];
  const start = finite(item.startedAtMs) ?? at;
  const end = finite(item.completedAtMs) ?? start;
  const assistant = (content: Rec[]): SDKMessage =>
    envelope(
      sessionId,
      id,
      {
        type: 'assistant',
        ...(finite(item.startedAtMs) !== undefined && finite(item.completedAtMs) !== undefined
          ? {
              codex_item_started_at_ms: item.startedAtMs,
              codex_item_completed_at_ms: item.completedAtMs,
            }
          : {}),
        message: { id, role: 'assistant', model, content },
      },
      end,
    );
  switch (item.type) {
    case 'userMessage': {
      if (!completed) return [];
      const blocks = Array.isArray(item.content) ? item.content : [];
      const content = blocks.flatMap((value): Rec[] => {
        const block = rec(value);
        if (block.type === 'text') return [{ type: 'text', text: str(block.text) }];
        if (block.type === 'image') {
          const match = /^data:([^;]+);base64,([\s\S]*)$/.exec(str(block.url));
          if (match)
            return [
              { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } },
            ];
          return [{ type: 'text', text: '[Image attachment]' }];
        }
        if (block.type === 'localImage')
          return [{ type: 'text', text: `[Image: ${str(block.path)}]` }];
        if (block.type === 'skill') {
          // A native reference normally accompanies the marker already in the text.
          const marker = `$${str(block.name)}`;
          return blocks.some((b) => rec(b).type === 'text' && str(rec(b).text).includes(marker))
            ? []
            : [{ type: 'text', text: marker }];
        }
        if (block.type === 'mention')
          return [{ type: 'text', text: `${str(block.name)} (${str(block.path)})` }];
        return [];
      });
      return [
        envelope(
          sessionId,
          str(item.clientId) || id,
          { type: 'user', message: { role: 'user', content } },
          start,
        ),
      ];
    }
    case 'enteredReviewMode':
      // The command is already shown as the user's own input.
      return [];
    case 'exitedReviewMode':
      return completed && str(item.review)
        ? [assistant([{ type: 'text', text: str(item.review) }])]
        : [];
    case 'agentMessage':
    case 'plan':
      return completed ? [assistant([{ type: 'text', text: str(item.text) }])] : [];
    case 'reasoning': {
      const summary = (Array.isArray(item.summary) ? item.summary : []).map(str).join('\n');
      return completed && summary ? [assistant([{ type: 'thinking', thinking: summary }])] : [];
    }
    case 'subAgentActivity':
      if (item.kind === 'started')
        return [
          assistant([
            {
              type: 'tool_use',
              id,
              name: 'Agent',
              input: {
                description: str(item.agentPath) || 'Codex agent',
                subagent_type: 'Codex agent',
                ...(item.model ? { model: item.model } : {}),
              },
            },
          ]),
        ];
      return completed
        ? [
            envelope(
              sessionId,
              id,
              {
                type: 'system',
                subtype: item.kind === 'interacted' ? 'task_progress' : 'task_notification',
                task_id: `codex-agent-${str(item.agentThreadId)}`,
                status: item.kind === 'interrupted' ? 'stopped' : str(item.kind),
                summary: `Codex agent ${str(item.kind)}`,
                output_file: '',
              },
              end,
            ),
          ]
        : [];
    case 'contextCompaction':
      return completed
        ? [envelope(sessionId, id, { type: 'system', subtype: 'compact_boundary' }, end)]
        : [];
    case 'commandExecution':
    case 'fileChange':
    case 'mcpToolCall':
    case 'webSearch':
    case 'collabAgentToolCall':
    case 'dynamicToolCall':
    case 'imageView': {
      const own =
        item.type === 'dynamicToolCall' && item.namespace == null
          ? (codexProcessTool(str(item.tool)) ?? codexThreadTool(str(item.tool)))
          : undefined;
      const name = own
        ? processToolName(own)
        : item.type === 'commandExecution'
          ? 'Bash'
          : item.type === 'fileChange'
            ? 'CodexPatch'
            : item.type === 'mcpToolCall'
              ? `mcp__${str(item.server)}__${str(item.tool)}`
              : str(item.type);
      const call = envelope(
        sessionId,
        id,
        {
          type: 'assistant',
          message: {
            id,
            role: 'assistant',
            model,
            content: [{ type: 'tool_use', id, name, input: own ? rec(item.arguments) : item }],
          },
        },
        start,
      );
      if (!completed) return [call];
      // A command's output keeps its end, as it did while running (`TailText`): the
      // normalizer would keep a long text's start, and the end is where it failed or finished.
      const output =
        own && Array.isArray(item.contentItems)
          ? item.contentItems.map((part) => str(rec(part).text)).join('\n')
          : str(item.aggregatedOutput)
            ? tailOf(str(item.aggregatedOutput))
            : JSON.stringify(item.result ?? item.changes ?? item);
      return [
        call,
        envelope(
          sessionId,
          `${id}-result`,
          {
            type: 'user',
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: id,
                  content: output,
                  is_error:
                    item.status === 'failed' ||
                    item.status === 'declined' ||
                    item.error != null ||
                    item.success === false,
                },
              ],
            },
          },
          end,
        ),
      ];
    }
    default:
      return completed ? [envelope(sessionId, id, { type: 'codex_item', item }, end)] : [];
  }
};

export const turnMessages = (sessionId: string, turn: Rec, model?: string): SessionMessage[] => {
  const at = millis(turn.startedAt);
  const native = (Array.isArray(turn.items) ? turn.items : []).map(rec);
  // Turn timestamps have second precision. A history sort must keep the
  // result after its reply, including a review or goal with no user row.
  let end = millis(turn.completedAt) || at;
  // Codex can repeat the review in a separate agentMessage with a new id.
  const output = native.find((item) => item.type === 'exitedReviewMode')?.review;
  const items: SDKMessage[] = native.flatMap((item) => {
    end = Math.max(end, finite(item.completedAtMs) ?? finite(item.startedAtMs) ?? at);
    if (turn.status === 'interrupted') {
      // On cancellation the agentMessage explains the interruption and the
      // review item is a generic failure produced because there was no answer.
      if (item.type === 'exitedReviewMode') return [];
    } else if (output && item.type === 'agentMessage' && item.text === output) return [];
    return itemMessages(sessionId, item, model, true, at).map((message) => ({
      ...message,
      codex_turn_id: str(turn.id),
    }));
  });
  if (turn.status !== 'inProgress') {
    const failed = turn.status === 'failed';
    if (failed)
      items.push(
        envelope(
          sessionId,
          `${str(turn.id)}-error`,
          {
            type: 'assistant',
            message: {
              id: `${str(turn.id)}-error`,
              role: 'assistant',
              model: '<synthetic>',
              content: [
                { type: 'text', text: str(rec(turn.error).message) || 'Codex turn failed' },
              ],
            },
          },
          end,
        ),
      );
    items.push(
      envelope(
        sessionId,
        `${str(turn.id)}-result`,
        {
          type: 'result',
          subtype: failed ? 'error_during_execution' : 'success',
          is_error: failed,
          ...(finite(turn.durationMs) !== undefined ? { duration_ms: turn.durationMs } : {}),
        },
        end,
      ),
    );
  }
  return items as unknown as SessionMessage[];
};
