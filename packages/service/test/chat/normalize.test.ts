import { projectTimeline } from '../../src/chat/timeline.js';
import { describe, expect, it } from 'vitest';
import { parseTaskNotification, type ChatItem } from '@threadgarden/protocol';
import {
  MAX_OBSERVATIONS,
  Normalizer,
  deriveStatus,
  type PushResult,
} from '../../src/chat/normalize.js';
import type { SDKMessage, SessionMessage } from '../../src/sdk/adapter.js';

// Test fixtures are built as plain objects and cast: the SDK types reference the
// Anthropic API types, which the tests deliberately do not need to satisfy in full.
const sdk = (m: Record<string, unknown>): SDKMessage => m as unknown as SDKMessage;

const assistant = (
  uuid: string,
  content: unknown[],
  opts: { msgId?: string; parent?: string | null } = {},
): SDKMessage =>
  sdk({
    type: 'assistant',
    uuid,
    session_id: 's',
    parent_tool_use_id: opts.parent ?? null,
    message: { id: opts.msgId ?? `msg_${uuid}`, role: 'assistant', content },
  });

const user = (uuid: string, content: unknown, parent: string | null = null): SDKMessage =>
  sdk({
    type: 'user',
    uuid,
    session_id: 's',
    parent_tool_use_id: parent,
    message: { role: 'user', content },
  });

const streamEvent = (uuid: string, event: Record<string, unknown>): SDKMessage =>
  sdk({ type: 'stream_event', uuid, session_id: 's', parent_tool_use_id: null, event });

/** Applies push results the way a consumer must: upsert by id when `replace`, else append. */
const apply = (list: ChatItem[], r: PushResult): ChatItem[] => {
  const out = [...list];
  for (const item of r.items) {
    const at = r.replace ? out.findIndex((x) => x.id === item.id) : -1;
    if (at >= 0) out[at] = item;
    else out.push(item);
  }
  return out;
};

const run = (n: Normalizer, msgs: (SDKMessage | SessionMessage)[]): ChatItem[] =>
  msgs.reduce<ChatItem[]>((list, m) => apply(list, n.push(m)), []);

describe('Normalizer', () => {
  it('merges partial stream events into one streaming assistantText then finalises', () => {
    const n = new Normalizer();
    expect(n.push(streamEvent('e1', { type: 'message_start', message: { id: 'msg_1' } }))).toEqual({
      items: [],
      replace: false,
    });
    const start = n.push(
      streamEvent('e2', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
    );
    expect(start).toEqual({
      items: [{ kind: 'assistantText', id: 'e2', markdown: '', streaming: true }],
      replace: false,
    });
    n.push(
      streamEvent('e3', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Hel' },
      }),
    );
    const delta = n.push(
      streamEvent('e4', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'lo' },
      }),
    );
    expect(delta).toEqual({
      items: [{ kind: 'assistantText', id: 'e2', markdown: 'Hello', streaming: true }],
      replace: true,
    });
    expect(n.push(streamEvent('e5', { type: 'content_block_stop', index: 0 })).items).toEqual([]);

    const final = n.push(assistant('a1', [{ type: 'text', text: 'Hello' }], { msgId: 'msg_1' }));
    expect(final).toEqual({
      items: [{ kind: 'assistantText', id: 'e2', markdown: 'Hello', streaming: false }],
      replace: true,
    });
  });

  it('correlates later streamed blocks of the same API message by block index', () => {
    const n = new Normalizer();
    const items = run(n, [
      streamEvent('e1', { type: 'message_start', message: { id: 'msg_1' } }),
      streamEvent('e2', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} },
      }),
      streamEvent('e3', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"command":' },
      }),
      streamEvent('e4', { type: 'content_block_stop', index: 0 }),
      assistant(
        'a1',
        [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }],
        {
          msgId: 'msg_1',
        },
      ),
      streamEvent('e5', {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      }),
      streamEvent('e6', {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'Done' },
      }),
      streamEvent('e7', { type: 'content_block_stop', index: 1 }),
      assistant('a2', [{ type: 'text', text: 'Done' }], { msgId: 'msg_1' }),
      streamEvent('e8', { type: 'message_stop' }),
    ]);
    expect(items).toEqual([
      {
        kind: 'toolCall',
        id: 'a1',
        toolUseId: 'toolu_1',
        name: 'Bash',
        input: { command: 'ls' },
        status: 'running',
        startedAt: expect.any(Number),
        parentToolUseId: null,
      },
      { kind: 'assistantText', id: 'e5', markdown: 'Done', streaming: false },
    ]);
  });

  it('uses <uuid> for single-block and <uuid>:<index> for multi-block messages', () => {
    const n = new Normalizer();
    expect(n.push(assistant('a1', [{ type: 'text', text: 'one' }])).items).toEqual([
      { kind: 'assistantText', id: 'a1', markdown: 'one', streaming: false },
    ]);
    expect(
      n.push(
        assistant('a2', [
          { type: 'thinking', thinking: 'hmm', signature: 'sig' },
          { type: 'text', text: 'two' },
        ]),
      ),
    ).toEqual({
      items: [
        { kind: 'thinking', id: 'a2:0', text: 'hmm' },
        { kind: 'assistantText', id: 'a2:1', markdown: 'two', streaming: false },
      ],
      replace: false,
    });
  });

  it('pairs tool_use with tool_result and truncates result over 20000 chars', () => {
    const n = new Normalizer();
    n.push(
      assistant('a1', [
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
      ]),
    );
    const long = 'x'.repeat(20_001);
    const r = n.push(
      user('u1', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: long, is_error: false }]),
    );
    expect(r.replace).toBe(true);
    expect(r.items).toEqual([
      {
        kind: 'toolCall',
        id: 'a1',
        toolUseId: 'toolu_1',
        name: 'Bash',
        input: { command: 'ls' },
        status: 'ok',
        startedAt: expect.any(Number),
        endedAt: expect.any(Number),
        resultText: 'x'.repeat(20_000),
        resultTruncated: true,
        parentToolUseId: null,
      },
    ]);

    n.push(assistant('a2', [{ type: 'tool_use', id: 'toolu_2', name: 'Read', input: {} }]));
    const err = n.push(
      user('u2', [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_2',
          content: [{ type: 'text', text: 'boom' }],
          is_error: true,
        },
      ]),
    );
    expect(err.items).toEqual([
      expect.objectContaining({
        id: 'a2',
        status: 'error',
        resultText: 'boom',
        resultTruncated: false,
      }),
    ]);
  });

  it('preserves known Agent token totals from structured results and historical trailers', () => {
    for (const metadata of [
      { tool_use_result: { agentId: 'agent-one', totalTokens: 4700000 }, report: 'Done' },
      {
        report:
          'Done\nagentId: agent-one (for resuming to continue this agent)\n<usage>total_tokens: 4700000\ntool_uses: 12\n</usage>',
      },
      { report: 'No usage recorded' },
    ]) {
      const n = new Normalizer();
      n.push(assistant('launch', [{ type: 'tool_use', id: 'call', name: 'Agent', input: {} }]));
      const result = n.push(
        sdk({
          type: 'user',
          uuid: 'done',
          ...metadata,
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'call', content: metadata.report }],
          },
        }),
      );
      const call = result.items[0];
      expect(call?.kind).toBe('toolCall');
      if (call?.kind === 'toolCall')
        expect(call.tokens).toBe(metadata.report === 'No usage recorded' ? undefined : 4700000);
    }
  });

  it('marks a tool call waiting on its permission check, and clears it on done or its result', () => {
    const n = new Normalizer();
    const check = (status: string, toolUseId = 'toolu_1'): SDKMessage =>
      sdk({
        type: 'system',
        subtype: 'permission_check_status',
        tool_use_id: toolUseId,
        status,
        uuid: `pc_${status}`,
        session_id: 's',
      });
    n.push(
      assistant('a1', [
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
      ]),
    );

    const checking = n.push(check('checking'));
    expect(checking.replace).toBe(true);
    expect(checking.items).toEqual([
      expect.objectContaining({ id: 'a1', status: 'running', checkingPermission: true }),
    ]);

    const done = n.push(check('done'));
    expect(done.replace).toBe(true);
    expect(done.items).toHaveLength(1);
    expect(done.items[0]).not.toHaveProperty('checkingPermission');

    n.push(check('checking'));
    const result = n.push(
      user('u1', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }]),
    );
    expect(result.items[0]).toMatchObject({ id: 'a1', status: 'ok' });
    expect(result.items[0]).not.toHaveProperty('checkingPermission');

    // A frame for a call that is not (or no longer) running is display-only: nothing to show.
    expect(n.push(check('checking', 'toolu_unknown'))).toEqual({ items: [], replace: false });
    expect(n.push(check('checking'))).toEqual({ items: [], replace: false });
  });

  it('renders TodoWrite as todo', () => {
    const n = new Normalizer();
    const r = n.push(
      assistant('a1', [
        {
          type: 'tool_use',
          id: 'toolu_t',
          name: 'TodoWrite',
          input: {
            todos: [
              { content: 'Write tests', status: 'completed', activeForm: 'Writing tests' },
              { content: 'Implement', status: 'in_progress', activeForm: 'Implementing' },
            ],
          },
        },
      ]),
    );
    expect(r).toEqual({
      items: [
        {
          kind: 'todo',
          id: 'a1',
          todos: [
            { content: 'Write tests', status: 'completed' },
            { content: 'Implement', status: 'in_progress' },
          ],
        },
      ],
      replace: false,
    });
    // Its tool_result is absorbed by the todo item, not surfaced as an orphan.
    expect(
      n.push(user('u1', [{ type: 'tool_result', tool_use_id: 'toolu_t', content: 'ok' }])).items,
    ).toEqual([]);
  });

  it('keeps parentToolUseId for subagent messages', () => {
    const n = new Normalizer();
    const items = run(n, [
      assistant('a1', [{ type: 'text', text: 'sub says' }], { parent: 'toolu_agent' }),
      assistant('a2', [{ type: 'tool_use', id: 'toolu_s', name: 'Grep', input: {} }], {
        parent: 'toolu_agent',
      }),
      user('u1', [{ type: 'tool_result', tool_use_id: 'toolu_s', content: 'hit' }], 'toolu_agent'),
    ]);
    expect(items).toEqual([
      {
        kind: 'assistantText',
        id: 'a1',
        markdown: 'sub says',
        streaming: false,
        parentToolUseId: 'toolu_agent',
      },
      expect.objectContaining({
        kind: 'toolCall',
        id: 'a2',
        status: 'ok',
        resultText: 'hit',
        parentToolUseId: 'toolu_agent',
      }),
    ]);
  });

  it('maps unknown message type to unknown item with raw', () => {
    const n = new Normalizer();
    const future = sdk({ type: 'holo_future', uuid: 'x1', session_id: 's', payload: { a: 1 } });
    expect(n.push(future)).toEqual({
      items: [{ kind: 'unknown', id: 'x1', sdkType: 'holo_future', raw: future }],
      replace: false,
    });
    const sys = sdk({ type: 'system', subtype: 'hologram_sync', uuid: 'x2', session_id: 's' });
    expect(n.push(sys).items).toEqual([
      { kind: 'unknown', id: 'x2', sdkType: 'system:hologram_sync', raw: sys },
    ]);
    // A known type with a malformed shape is unknown too.
    const noSubtype = sdk({ type: 'system', uuid: 'x3', session_id: 's' });
    expect(n.push(noSubtype).items).toEqual([
      { kind: 'unknown', id: 'x3', sdkType: 'system', raw: noSubtype },
    ]);
    // No uuid: still an item, with a unique local id.
    const a = n.push(sdk({ type: 'mystery' })).items[0];
    const b = n.push(sdk({ type: 'mystery' })).items[0];
    expect(a?.kind).toBe('unknown');
    expect(a?.id).not.toBe(b?.id);
  });

  it('maps unknown content block to unknown item', () => {
    const n = new Normalizer();
    const block = { type: 'hologram', beam: 42 };
    expect(n.push(assistant('a1', [{ type: 'text', text: 'hi' }, block])).items).toEqual([
      { kind: 'assistantText', id: 'a1:0', markdown: 'hi', streaming: false },
      { kind: 'unknown', id: 'a1:1', sdkType: 'block:hologram', raw: block },
    ]);
    const userBlock = { type: 'video', src: 'x' };
    expect(n.push(user('u1', [userBlock])).items).toEqual([
      { kind: 'unknown', id: 'u1', sdkType: 'block:video', raw: userBlock },
    ]);
  });

  it('never throws on malformed input', () => {
    const n = new Normalizer();
    const bad = [null, 42, 'str', {}, { type: 'assistant' }, { type: 'user', message: null }];
    for (const m of bad) {
      const r = n.push(m as unknown as SDKMessage);
      expect(r.items.length).toBeGreaterThan(0);
      expect(r.items.every((i) => i.kind === 'unknown')).toBe(true);
    }
  });

  it('maps known system and result messages', () => {
    const n = new Normalizer();
    expect(
      n.push(
        sdk({
          type: 'system',
          subtype: 'compact_boundary',
          uuid: 'c1',
          session_id: 's',
          compact_metadata: { trigger: 'auto', pre_tokens: 1 },
        }),
      ).items,
    ).toEqual([{ kind: 'compactBoundary', id: 'c1' }]);
    const usage = { input_tokens: 1, output_tokens: 2 };
    expect(
      n.push(
        sdk({
          type: 'result',
          subtype: 'success',
          uuid: 'r1',
          session_id: 's',
          is_error: false,
          duration_ms: 1234,
          total_cost_usd: 0.05,
          usage,
        }),
      ).items,
    ).toEqual([
      {
        kind: 'result',
        // No reply this turn: the result's own uuid.
        id: 'r1',
        ts: expect.any(Number),
        isError: false,
        durationMs: 1234,
        costUsd: 0.05,
        usage,
      },
    ]);
    expect(
      n.push(
        sdk({
          type: 'system',
          subtype: 'api_retry',
          uuid: 'y1',
          session_id: 's',
          attempt: 2,
          max_retries: 10,
          retry_delay_ms: 3000,
          error_status: 529,
          error: 'overloaded',
        }),
      ).items,
    ).toEqual([
      {
        kind: 'system',
        id: 'y1',
        level: 'warning',
        text: 'API error (529), retrying in 3 s (attempt 2 of 10)',
      },
    ]);
    expect(
      n.push(
        sdk({
          type: 'system',
          subtype: 'informational',
          uuid: 'i1',
          session_id: 's',
          content: 'Stop hook blocked',
          level: 'warning',
        }),
      ).items,
    ).toEqual([{ kind: 'system', id: 'i1', level: 'warning', text: 'Stop hook blocked' }]);
    expect(
      n.push(
        sdk({
          type: 'system',
          subtype: 'notification',
          uuid: 'n1',
          session_id: 's',
          key: 'k',
          text: 'Heads up',
          priority: 'low',
        }),
      ).items,
    ).toEqual([{ kind: 'system', id: 'n1', level: 'info', text: 'Heads up' }]);
  });

  it('produces no items for every non-visual SDK 0.3.314 message type', () => {
    const n = new Normalizer();
    const topLevel = [
      'tool_progress',
      'rate_limit_event',
      'tool_use_summary',
      'prompt_suggestion',
      'auth_status',
      // Not in the SDK's SDKMessage union, but CLI 2.1.314 emits ~3 per turn (Ruling R9).
      'command_lifecycle',
    ];
    const systemSubtypes = [
      'init',
      'session_state_changed',
      'commands_changed',
      'status',
      'thinking_tokens',
      'hook_started',
      'hook_progress',
      'task_started',
      'task_updated',
      'task_progress',
      'background_tasks_changed',
      'control_request_progress',
      'files_persisted',
      'memory_recall',
      'worker_shutting_down',
      'plugin_install',
      'elicitation_complete',
    ];
    const samples = [
      ...topLevel.map((type, i) => ({ type, uuid: `t${i}`, session_id: 's' })),
      ...systemSubtypes.map((subtype, i) => ({
        type: 'system',
        subtype,
        uuid: `s${i}`,
        session_id: 's',
      })),
      // Content-bearing types whose instance has nothing user-visible.
      {
        type: 'system',
        subtype: 'hook_response',
        hook_name: 'fmt',
        hook_event: 'PostToolUse',
        output: '',
        stdout: '',
        stderr: '',
        outcome: 'success',
        uuid: 'h1',
        session_id: 's',
      },
      // A successful hook never renders, even with output (Ruling R10): SessionStart
      // hooks routinely print whole context documents.
      {
        type: 'system',
        subtype: 'hook_response',
        hook_name: 'SessionStart:startup',
        hook_event: 'SessionStart',
        output: '{"hookSpecificOutput":{"additionalContext":"a very long document"}}',
        stdout: '{"hookSpecificOutput":{"additionalContext":"a very long document"}}',
        stderr: '',
        exit_code: 0,
        outcome: 'success',
        uuid: 'h2',
        session_id: 's',
      },
      {
        type: 'system',
        subtype: 'hook_response',
        hook_name: 'slow',
        hook_event: 'PreToolUse',
        output: 'partial',
        stdout: 'partial',
        stderr: '',
        outcome: 'cancelled',
        uuid: 'h3',
        session_id: 's',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        status: 'completed',
        summary: 'watcher',
        skip_transcript: true,
        uuid: 'tn',
        session_id: 's',
      },
    ];
    for (const m of samples) {
      expect(n.push(sdk(m)), JSON.stringify(m)).toEqual({ items: [], replace: false });
    }
  });

  it('maps content-bearing system messages to readable system items', () => {
    const n = new Normalizer({ now: () => 42 });
    const sys = (subtype: string, fields: Record<string, unknown>, uuid = subtype) =>
      n.push(sdk({ type: 'system', subtype, uuid, session_id: 's', ...fields })).items;
    expect(sys('local_command_output', { content: 'Total cost: $0.12' })).toEqual([
      { kind: 'system', id: 'local_command_output', level: 'info', text: 'Total cost: $0.12' },
    ]);
    expect(
      sys('permission_denied', {
        tool_name: 'Bash',
        tool_use_id: 't',
        message: 'Denied by rule',
        decision_reason: 'deny rule Bash(rm:*)',
      }),
    ).toEqual([
      {
        kind: 'system',
        id: 'permission_denied',
        level: 'warning',
        text: 'Permission denied: Bash — Denied by rule (deny rule Bash(rm:*))',
      },
    ]);
    expect(sys('task_notification', { status: 'failed', summary: 'Tests broke' }, 'tn1')).toEqual([
      { kind: 'system', id: 'tn1', level: 'error', text: 'Task failed: Tests broke', ts: 42 },
    ]);
    expect(sys('task_notification', { status: 'completed', summary: 'Indexed' }, 'tn2')).toEqual([
      { kind: 'system', id: 'tn2', level: 'info', text: 'Task completed: Indexed', ts: 42 },
    ]);
    expect(sys('task_notification', { status: 'stopped', summary: '' }, 'tn3')).toEqual([
      { kind: 'system', id: 'tn3', level: 'warning', text: 'Task stopped', ts: 42 },
    ]);
    expect(
      sys(
        'hook_response',
        { hook_name: 'lint', output: '', stderr: 'eslint exploded', outcome: 'error' },
        'hr1',
      ),
    ).toEqual([
      { kind: 'system', id: 'hr1', level: 'warning', text: 'Hook lint failed: eslint exploded' },
    ]);
    expect(
      sys('hook_response', { hook_name: 'greet', output: 'Hello', outcome: 'success' }, 'hr2'),
    ).toEqual([]);
    expect(
      sys(
        'hook_response',
        {
          hook_name: 'fmt',
          output: '',
          stderr: 'prettier: bad syntax',
          exit_code: 2,
          outcome: 'error',
        },
        'hr3',
      ),
    ).toEqual([
      {
        kind: 'system',
        id: 'hr3',
        level: 'warning',
        text: 'Hook fmt failed (exit code 2): prettier: bad syntax',
      },
    ]);
    expect(
      sys(
        'hook_response',
        { hook_name: 'gate', output: '', stderr: '', exit_code: 1, outcome: 'error' },
        'hr4',
      ),
    ).toEqual([
      { kind: 'system', id: 'hr4', level: 'warning', text: 'Hook gate failed (exit code 1)' },
    ]);
    const [long] = sys(
      'hook_response',
      { hook_name: 'big', output: '', stderr: `${'x'.repeat(5_000)}TAIL`, outcome: 'error' },
      'hr5',
    );
    expect(long).toMatchObject({ kind: 'system', level: 'warning' });
    const longText = (long as { text: string }).text;
    expect(longText.length).toBeLessThan(1_100);
    expect(longText).toMatch(/^Hook big failed: x+…$/);
    // An outcome this Threadgarden does not know stays visible as raw JSON.
    expect(sys('hook_response', { hook_name: 'h', outcome: 'timed_out' }, 'hr6')).toEqual([
      expect.objectContaining({ kind: 'unknown', id: 'hr6', sdkType: 'system:hook_response' }),
    ]);
    expect(sys('model_refusal_fallback', { content: 'Retried on Sonnet' }, 'mf')).toEqual([
      { kind: 'system', id: 'mf', level: 'warning', text: 'Retried on Sonnet' },
    ]);
    expect(sys('model_refusal_no_fallback', { content: 'Refused' }, 'mn')).toEqual([
      { kind: 'system', id: 'mn', level: 'error', text: 'Refused' },
    ]);
    expect(sys('mirror_error', { error: 'disk full' }, 'me')).toEqual([
      { kind: 'system', id: 'me', level: 'warning', text: 'Transcript mirror error: disk full' },
    ]);
  });

  it('maps conversation_reset to a system item and resets tool and stream state', () => {
    const n = new Normalizer();
    n.push(assistant('a1', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }]));
    n.push(streamEvent('e1', { type: 'message_start', message: { id: 'msg_1' } }));
    n.push(
      streamEvent('e2', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: 'par' },
      }),
    );
    const reset = sdk({
      type: 'conversation_reset',
      uuid: 'cr',
      session_id: 's',
      trigger: 'clear',
    });
    expect(n.push(reset)).toEqual({
      items: [
        { kind: 'assistantText', id: 'e2', markdown: 'par', streaming: false },
        { kind: 'system', id: 'cr', level: 'info', text: 'Conversation cleared' },
      ],
      replace: true,
    });
    // The old tool call is forgotten: a late result for it is an orphan.
    expect(
      n.push(user('u1', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x' }])).items,
    ).toEqual([expect.objectContaining({ kind: 'unknown', sdkType: 'block:tool_result' })]);
  });

  it('closes a stream without a final message on the next message_start (API retry)', () => {
    const n = new Normalizer();
    const items = run(n, [
      streamEvent('e1', { type: 'message_start', message: { id: 'msg_1' } }),
      streamEvent('e2', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      streamEvent('e3', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Hel' },
      }),
      // Retry: a new API message starts; msg_1 never got its final assistant message.
      streamEvent('e4', { type: 'message_start', message: { id: 'msg_2' } }),
      streamEvent('e5', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      streamEvent('e6', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Hello' },
      }),
      assistant('a1', [{ type: 'text', text: 'Hello' }], { msgId: 'msg_2' }),
    ]);
    expect(items).toEqual([
      { kind: 'assistantText', id: 'e2', markdown: 'Hel', streaming: false },
      { kind: 'assistantText', id: 'e5', markdown: 'Hello', streaming: false },
    ]);
  });

  it('result closes open streams', () => {
    const n = new Normalizer();
    n.push(streamEvent('e1', { type: 'message_start', message: { id: 'msg_1' } }));
    n.push(
      streamEvent('e2', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: 'cut' },
      }),
    );
    const result = sdk({ type: 'result', subtype: 'error_during_execution', uuid: 'r1' });
    expect(n.push(result)).toEqual({
      items: [
        { kind: 'assistantText', id: 'e2', markdown: 'cut', streaming: false },
        { kind: 'result', id: 'r1', ts: expect.any(Number), isError: true },
      ],
      replace: true,
    });
  });

  it('resolveItemId maps SDK uuids to the item ids rendering them', () => {
    const n = new Normalizer();
    run(n, [
      streamEvent('e1', { type: 'message_start', message: { id: 'msg_1' } }),
      streamEvent('e2', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      assistant('a1', [{ type: 'text', text: 'Hi' }], { msgId: 'msg_1' }),
      assistant('a2', [{ type: 'text', text: 'plain' }]),
      assistant('a3', [
        { type: 'thinking', thinking: 't', signature: 's' },
        { type: 'text', text: 'x' },
      ]),
    ]);
    expect(n.resolveItemId('a1')).toBe('e2');
    expect(n.resolveItemId('a2')).toBe('a2');
    expect(n.resolveItemId('a3')).toBe('a3:0');
    expect(n.resolveItemId('a3:1')).toBe('a3:1');
    expect(n.resolveItemId('never')).toBeUndefined();
  });

  it('messageUuidOf maps an item id back to the SDK message uuid (for fork)', () => {
    const n = new Normalizer();
    run(n, [
      streamEvent('e1', { type: 'message_start', message: { id: 'msg_1' } }),
      streamEvent('e2', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      assistant('a1', [{ type: 'text', text: 'Hi' }], { msgId: 'msg_1' }),
      assistant('a3', [
        { type: 'thinking', thinking: 't', signature: 's' },
        { type: 'text', text: 'x' },
      ]),
    ]);
    expect(n.messageUuidOf('e2')).toBe('a1'); // streamed item → its final message
    expect(n.messageUuidOf('a3:1')).toBe('a3');
    expect(n.messageUuidOf('u9')).toBe('u9'); // never seen: the id is the uuid
  });

  it('maps user prompts with text and images to one user item', () => {
    const n = new Normalizer({ now: () => 777 });
    expect(n.push(user('u1', 'plain prompt')).items).toEqual([
      { kind: 'user', id: 'u1', text: 'plain prompt', ts: 777 },
    ]);
    const withTs = sdk({
      type: 'user',
      uuid: 'u2',
      session_id: 's',
      parent_tool_use_id: null,
      timestamp: '2026-10-30T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
        ],
      },
    });
    expect(n.push(withTs).items).toEqual([
      {
        kind: 'user',
        id: 'u2',
        text: 'look',
        images: [{ mediaType: 'image/png', data: 'AA==' }],
        ts: Date.parse('2026-10-30T10:00:00.000Z'),
      },
    ]);
  });

  it("gives each image its tag's number: as sent from here, else only when the tags leave no doubt", () => {
    const png = (data: string) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data },
    });
    const prompt = (uuid: string, text: string, images: string[]) =>
      user(uuid, [{ type: 'text', text }, ...images.map(png)]);
    const sent: Record<string, number[]> = { mine: [2, 9] };
    const n = new Normalizer({ now: () => 1, imageNumbers: (uuid) => sent[uuid] });
    const imagesOf = (r: PushResult) => (r.items[0] as Extract<ChatItem, { kind: 'user' }>).images;

    // Sent from here: the stored numbers, even with a hand-typed tag in the text.
    expect(
      imagesOf(n.push(prompt('mine', '[Image #2] then [Image #5] [Image #9]', ['A', 'B']))),
    ).toEqual([
      { mediaType: 'image/png', data: 'A', number: 2 },
      { mediaType: 'image/png', data: 'B', number: 9 },
    ]);
    // The terminal's: one distinct tag per image, in order (its only image may be #2).
    expect(imagesOf(n.push(prompt('cli', 'see [Image #2]', ['A'])))).toEqual([
      { mediaType: 'image/png', data: 'A', number: 2 },
    ]);
    // More tags than images: no guessing, the images show as they are.
    expect(imagesOf(n.push(prompt('typed', '[Image #1] and [Image #2]', ['A'])))).toEqual([
      { mediaType: 'image/png', data: 'A' },
    ]);
  });

  it('normalizes SessionMessage history equivalently to live messages', () => {
    const live: SDKMessage[] = [
      user('u1', 'list files'),
      assistant('a1', [
        { type: 'thinking', thinking: 'plan', signature: 's' },
        { type: 'text', text: 'Sure' },
      ]),
      assistant('a2', [
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
      ]),
      user('u2', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }]),
      assistant('a3', [{ type: 'text', text: 'One file.' }]),
    ];
    const history: SessionMessage[] = live.map((m) => {
      const x = m as unknown as {
        type: 'user' | 'assistant';
        uuid: string;
        message: unknown;
        parent_tool_use_id: string | null;
      };
      return {
        type: x.type,
        uuid: x.uuid,
        session_id: 's',
        message: x.message,
        parent_tool_use_id: x.parent_tool_use_id,
        parent_agent_id: null,
      };
    });
    const now = () => 1;
    const fromLive = run(new Normalizer({ now }), live);
    const fromHistory = run(new Normalizer({ now }), history);
    expect(fromHistory).toEqual(fromLive);
    expect(fromLive.map((i) => i.kind)).toEqual([
      'user',
      'thinking',
      'assistantText',
      'toolCall',
      'assistantText',
    ]);
  });
});

describe('deriveStatus', () => {
  const state = (s: string) =>
    sdk({ type: 'system', subtype: 'session_state_changed', state: s, uuid: 'x', session_id: 's' });

  it('deriveStatus maps session_state_changed values', () => {
    expect(deriveStatus(state('running'), 'idle')).toBe('working');
    expect(deriveStatus(state('idle'), 'working')).toBe('idle');
    expect(deriveStatus(state('requires_action'), 'working')).toBe('needsYou');
    expect(deriveStatus(state('teleporting'), 'working')).toBe('unknown');
  });

  it('maps result to idle and leaves other messages alone', () => {
    expect(deriveStatus(sdk({ type: 'result', subtype: 'success', uuid: 'r' }), 'working')).toBe(
      'idle',
    );
    expect(deriveStatus(assistant('a', [{ type: 'text', text: 'x' }]), 'working')).toBe('working');
  });
});

// Shapes observed from Claude Code 2.1.314 (live stream and getSessionMessages history).
describe('Normalizer: user messages the CLI writes itself', () => {
  const special = (uuid: string, content: unknown, extra: Record<string, unknown> = {}) =>
    sdk({ ...(user(uuid, content) as unknown as Record<string, unknown>), ...extra });
  const boundary = (uuid: string) =>
    sdk({ type: 'system', subtype: 'compact_boundary', uuid, session_id: 's' });
  const summary = 'This session is being continued from a previous conversation…';

  it('shows a live compaction as one boundary, without the summary message', () => {
    const items = run(new Normalizer(), [
      boundary('b1'),
      special('s1', summary, { isSynthetic: true, isReplay: false }),
      special('o1', '<local-command-stdout>Compacted </local-command-stdout>', { isReplay: true }),
      sdk({ type: 'result', subtype: 'success', uuid: 'r1', session_id: 's' }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(['compactBoundary', 'system', 'result']);
    expect(items[1]).toEqual({ kind: 'system', id: 'o1', level: 'info', text: 'Compacted' });
  });

  it('turns a history compaction summary (no boundary message) into the boundary', () => {
    const items = run(new Normalizer(), [
      special('s1', summary, { isCompactSummary: true, is_meta: true }),
    ]);
    expect(items).toEqual([{ kind: 'compactBoundary', id: 's1' }]);
  });

  it('keeps synthetic user messages that do not follow a boundary', () => {
    const items = run(new Normalizer(), [special('x1', 'injected', { isSynthetic: true })]);
    expect(items).toMatchObject([{ kind: 'user', id: 'x1', text: 'injected' }]);
  });

  // A loaded skill's instructions, as the live stream carries them (CLI 2.1.319:
  // `isSynthetic`; history drops these entries, which the transcript marks `isMeta`).
  const skillText = [
    'Base directory for this skill: C:\\Users\\me\\.claude\\plugins\\cache\\superpowers\\7.0.0\\skills\\brainstorming',
    '',
    '# Brainstorming',
    '',
    'You are very good at building.',
  ].join('\n');

  it('collapses a loaded skill to a labelled system item with the instructions as detail', () => {
    const items = run(new Normalizer(), [
      special('k1', [{ type: 'text', text: skillText }], { isSynthetic: true }),
    ]);
    expect(items).toEqual([
      { kind: 'system', id: 'k1', level: 'info', text: 'Skill: brainstorming', detail: skillText },
    ]);
  });

  it('collapses a skill the transcript marks isMeta, with a forward-slash path', () => {
    const text = 'Base directory for this skill: /home/me/proj/.claude/skills/work/\n\n# Work';
    const items = run(new Normalizer(), [special('k2', text, { isMeta: true })]);
    expect(items).toEqual([
      { kind: 'system', id: 'k2', level: 'info', text: 'Skill: work', detail: text },
    ]);
  });

  it('nests a subagent’s skill under the subagent that loaded it', () => {
    const items = run(new Normalizer(), [
      sdk({
        ...(user('k3', [{ type: 'text', text: skillText }], 'toolu_agent') as unknown as Record<
          string,
          unknown
        >),
        isSynthetic: true,
      }),
    ]);
    expect(items).toEqual([
      {
        kind: 'system',
        id: 'k3',
        level: 'info',
        text: 'Skill: brainstorming',
        detail: skillText,
        parentToolUseId: 'toolu_agent',
      },
    ]);
  });

  it('keeps skill-like text the user typed as their message', () => {
    const items = run(new Normalizer(), [special('k4', skillText)]);
    expect(items).toMatchObject([{ kind: 'user', id: 'k4', text: skillText }]);
  });

  it('renders slash command entries as the command the user typed', () => {
    const items = run(new Normalizer(), [
      special(
        'c1',
        '<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>',
        { isCompletedLocalCommand: true },
      ),
      special('c2', [
        {
          type: 'text',
          text: '<command-message>work</command-message>\n<command-name>/work</command-name>\n<command-args>fix the build</command-args>',
        },
      ]),
      special('c3', '<command-name>model</command-name><command-args>opus</command-args>'),
    ]);
    expect(items.map((i) => (i.kind === 'user' ? [i.id, i.text] : i.kind))).toEqual([
      ['c1', '/compact'],
      ['c2', '/work fix the build'],
      ['c3', '/model opus'],
    ]);
  });

  it('renders shell input and command output like the terminal', () => {
    const items = run(new Normalizer(), [
      special('i1', '<bash-input>git status</bash-input>'),
      special(
        'o1',
        '<bash-stdout>\u001b[32mclean\u001b[0m</bash-stdout><bash-stderr></bash-stderr>',
      ),
      special('o2', '<bash-stdout></bash-stdout><bash-stderr>fatal: no repo</bash-stderr>'),
      special('o3', '<local-command-stdout></local-command-stdout>'),
    ]);
    expect(items).toEqual([
      expect.objectContaining({ kind: 'user', id: 'i1', text: '! git status' }),
      { kind: 'system', id: 'o1', level: 'info', text: 'clean' },
      { kind: 'system', id: 'o2', level: 'warning', text: 'fatal: no repo' },
    ]);
  });

  it('renders the two entries a ! command appends as the line and its output', () => {
    // As `bashEntry` writes them (ENTRY_SHAPE 'two'), each its own message.
    const items = run(new Normalizer(), [
      special('a1', [{ type: 'text', text: '<bash-input>ls</bash-input>' }]),
      special('a2', [
        {
          type: 'text',
          text: '<bash-stdout>a.txt\nb.txt</bash-stdout><bash-stderr></bash-stderr>',
        },
      ]),
    ]);
    expect(items).toEqual([
      expect.objectContaining({ kind: 'user', id: 'a1', text: '! ls' }),
      { kind: 'system', id: 'a2', level: 'info', text: 'a.txt\nb.txt' },
    ]);
  });

  it('renders a ! entry with its output in one message', () => {
    const items = run(new Normalizer(), [
      special('e1', [
        { type: 'text', text: '<bash-input>ls</bash-input>' },
        { type: 'text', text: '<bash-stdout>a.txt</bash-stdout><bash-stderr>oops</bash-stderr>' },
      ]),
    ]);
    expect(items).toEqual([
      expect.objectContaining({ kind: 'user', id: 'e1', text: '! ls' }),
      { kind: 'system', id: 'e1:out', level: 'warning', text: 'a.txt\noops' },
    ]);
  });

  it('output containing </bash-stdout> is kept whole', () => {
    const items = run(new Normalizer(), [
      // Escaped, as the CLI and `bashEntry` write it.
      special(
        'x1',
        '<bash-stdout>a &lt;/bash-stdout&gt; b</bash-stdout><bash-stderr></bash-stderr>',
      ),
      // Unescaped: the match still runs to the last </bash-stdout>.
      special('x2', '<bash-stdout>c </bash-stdout> d</bash-stdout><bash-stderr></bash-stderr>'),
      special('x3', '<bash-input>echo </bash-input></bash-input>'),
      special('x4', '<bash-input>p</bash-input>\n<bash-stdout>e </bash-stdout> f</bash-stdout>'),
    ]);
    expect(items).toEqual([
      { kind: 'system', id: 'x1', level: 'info', text: 'a </bash-stdout> b' },
      { kind: 'system', id: 'x2', level: 'info', text: 'c </bash-stdout> d' },
      expect.objectContaining({ kind: 'user', id: 'x3', text: '! echo </bash-input>' }),
      expect.objectContaining({ kind: 'user', id: 'x4', text: '! p' }),
      { kind: 'system', id: 'x4:out', level: 'info', text: 'e </bash-stdout> f' },
    ]);
  });

  it('an empty output gives only the ! line', () => {
    const items = run(new Normalizer(), [
      special(
        'y1',
        '<bash-input>true</bash-input><bash-stdout></bash-stdout><bash-stderr></bash-stderr>',
      ),
      special('y2', '<bash-stdout>\n</bash-stdout><bash-stderr></bash-stderr>'),
    ]);
    expect(items).toEqual([expect.objectContaining({ kind: 'user', id: 'y1', text: '! true' })]);
  });

  it('leaves ordinary text that merely contains such tags alone', () => {
    const text = 'Why does <local-command-stdout>x</local-command-stdout> show up?';
    const items = run(new Normalizer(), [special('u1', text)]);
    expect(items).toMatchObject([{ kind: 'user', id: 'u1', text }]);
  });

  // Ruling R27. The envelopes below have the shape Claude Code 2.1.x records in
  // history (tag names as listed in SDK 0.3.314; contents shortened).
  const taskNotification = [
    '<task-notification>',
    '<task-id>bx7k2m9qa</task-id>',
    '<tool-use-id>toolu_01AbCdEfGh</tool-use-id>',
    '<output-file>/tmp/claude/tasks/bx7k2m9qa.output</output-file>',
    '<status>completed</status>',
    '<summary>Background command "Run the test suite" completed (exit code 0)</summary>',
    '</task-notification>',
  ].join('\n');
  const handBack = [
    '<agent-message from="a1000e95cdfadce59">',
    '[Subagent hand-back] The text below is the final report of a subagent this session delegated to.',
    '',
    'All 12 tests pass; the fix is in src/parser.ts.',
    '</agent-message>',
  ].join('\n');

  it('renders a background-task notification as a collapsed system item (R27)', () => {
    const items = run(new Normalizer({ now: () => 42 }), [special('t1', taskNotification)]);
    expect(items).toEqual([
      {
        kind: 'system',
        id: 't1',
        level: 'info',
        text: 'Background command "Run the test suite" completed (exit code 0)',
        detail: taskNotification,
        ts: 42,
      },
    ]);
  });

  it('times a background-task notification in history by its timestamp, and none without one', () => {
    const at = '2026-11-18T10:00:00.000Z';
    const items = run(new Normalizer({ turnEnds: true, now: () => 42 }), [
      special('t1', taskNotification, { timestamp: at }),
      special('t2', taskNotification),
      special('h1', handBack, { isMeta: true, timestamp: at }),
    ]);
    expect(items.map((i) => (i.kind === 'system' ? i.ts : i.kind))).toEqual([
      Date.parse(at),
      undefined,
      undefined,
    ]);
  });

  it('decodes the XML entities some CLI versions put in the summary', () => {
    const text =
      '<task-notification>\n<status>completed</status>\n<summary>Background command &quot;cd x &amp;&amp; make &gt; log&quot; completed</summary>\n</task-notification>';
    const [item] = run(new Normalizer(), [special('t3', text)]);
    expect(item).toMatchObject({
      kind: 'system',
      text: 'Background command "cd x && make > log" completed',
    });
  });

  it('labels a notification without a summary by its status', () => {
    const text =
      '<task-notification>\n<task-id>b1</task-id>\n<status>killed</status>\n</task-notification>';
    const [item] = run(new Normalizer(), [special('t2', [{ type: 'text', text }])]);
    expect(item).toMatchObject({ kind: 'system', text: 'Background task killed', detail: text });
  });

  it('takes an envelope with attributes as a notification, which the shared parser reads too', () => {
    const text =
      '<task-notification origin="cli">\n<tool-use-id>t9</tool-use-id>\n<status>failed</status>\n<summary>Build &#39;x&#39; failed</summary>\n</task-notification>';
    const [item] = run(new Normalizer(), [special('t4', text)]);
    expect(item).toMatchObject({ kind: 'system', text: "Build 'x' failed", detail: text });
    const detail = item?.kind === 'system' ? item.detail : undefined;
    expect(parseTaskNotification(detail ?? '')).toEqual({
      toolUseId: 't9',
      status: 'failed',
      summary: "Build 'x' failed",
    });
  });

  it('renders a subagent hand-back as a collapsed system item (R27)', () => {
    const items = run(new Normalizer(), [special('h1', handBack, { isMeta: true })]);
    expect(items).toEqual([
      {
        kind: 'system',
        id: 'h1',
        level: 'info',
        text: 'Report from a subagent',
        detail: [
          '[Subagent hand-back] The text below is the final report of a subagent this session delegated to.',
          '',
          'All 12 tests pass; the fix is in src/parser.ts.',
        ].join('\n'),
      },
    ]);
  });

  it('labels the other injected envelopes of the closed list', () => {
    const items = run(new Normalizer(), [
      special('m1', '<teammate-message teammate_id="ops">deploy done</teammate-message>'),
      special('m2', '<cross-session-message>from the other chat</cross-session-message>'),
      special('m3', '<coordinator-relay>status?</coordinator-relay>'),
    ]);
    expect(items.map((i) => (i.kind === 'system' ? [i.text, i.detail] : i.kind))).toEqual([
      ['Message from a teammate', 'deploy done'],
      ['Message from another session', 'from the other chat'],
      ['Message relayed by the coordinator', 'status?'],
    ]);
  });

  it('hides the local-command caveat, as the terminal does', () => {
    const caveat =
      '<local-command-caveat>Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these messages or otherwise consider them in your response unless the user explicitly asks you to.</local-command-caveat>';
    expect(run(new Normalizer(), [special('c1', caveat, { isMeta: true })])).toEqual([]);
  });

  it('keeps user text that only starts with such a tag, and unknown tags, as typed', () => {
    const texts = [
      `${taskNotification}\nand what does this mean?`,
      '<agent-message from="x">unterminated',
      '<my-own-tag>hello</my-own-tag>',
      'see <task-notification>x</task-notification>',
    ];
    const items = run(
      new Normalizer(),
      texts.map((t, i) => special(`u${i}`, t)),
    );
    expect(items.map((i) => (i.kind === 'user' ? i.text : i.kind))).toEqual(texts);
  });
});

describe('Normalizer: turn ends', () => {
  const T0 = Date.parse('2026-11-09T04:00:00.000Z');
  const at = (ms: number): string => new Date(T0 + ms).toISOString();
  const usage = (
    input: number,
    write: number,
    read: number,
    output: number,
    ttl: '1h' | '5m' = '5m',
  ) => ({
    input_tokens: input,
    cache_creation_input_tokens: write,
    cache_read_input_tokens: read,
    output_tokens: output,
    cache_creation: {
      ephemeral_1h_input_tokens: ttl === '1h' ? write : 0,
      ephemeral_5m_input_tokens: ttl === '5m' ? write : 0,
    },
  });
  /** A history entry (`getSessionMessages`): a timestamp, no `result`. */
  const entry = (m: Record<string, unknown>, ms: number): SessionMessage =>
    ({
      session_id: 's',
      parent_tool_use_id: null,
      ...m,
      timestamp: at(ms),
    }) as unknown as SessionMessage;
  const prompt = (uuid: string, text: string, ms: number, extra: Record<string, unknown> = {}) =>
    entry({ type: 'user', uuid, message: { role: 'user', content: text }, ...extra }, ms);
  const reply = (
    uuid: string,
    msgId: string,
    content: unknown[],
    u: Record<string, unknown>,
    ms: number,
    parent: string | null = null,
  ) =>
    entry(
      {
        type: 'assistant',
        uuid,
        parent_tool_use_id: parent,
        message: { id: msgId, role: 'assistant', model: 'claude-test', content, usage: u },
      },
      ms,
    );
  const toolResult = (uuid: string, toolUseId: string, ms: number) =>
    entry(
      {
        type: 'user',
        uuid,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }],
        },
      },
      ms,
    );

  it("in history, ends each turn with a footer: finish time, duration and the turn's summed usage", () => {
    const n = new Normalizer({ turnEnds: true });
    const items = run(n, [
      prompt('u1', 'hi', 0),
      reply(
        'a1',
        'm1',
        [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }],
        usage(10, 1000, 5000, 50, '1h'),
        5_000,
      ),
      toolResult('r1', 't1', 6_000),
      reply('a2', 'm2', [{ type: 'thinking', thinking: 'hm' }], usage(5, 200, 6000, 30), 11_000),
      // The same API message's next block repeats its usage: counted once.
      reply('a3', 'm2', [{ type: 'text', text: 'done' }], usage(5, 200, 6000, 30), 12_000),
      // A subagent's reply is not the main loop's.
      reply('s1', 'm9', [{ type: 'text', text: 'sub' }], usage(1, 1, 1, 1), 12_500, 't1'),
      prompt('u2', 'again', 60_000),
    ]);
    expect(items.find((i) => i.kind === 'result')).toEqual({
      kind: 'result',
      id: 'turn-end:a3',
      isError: false,
      durationMs: 12_000,
      ts: T0 + 12_000,
      usage: {
        input_tokens: 15,
        cache_creation_input_tokens: 1200,
        cache_read_input_tokens: 11_000,
        output_tokens: 80,
      },
    });
    // The footer comes right before the next prompt.
    expect(items.map((i) => i.id).slice(-2)).toEqual(['turn-end:a3', 'u2']);
    // The last turn has had no reply yet: finish() ends nothing.
    expect(n.finish()).toEqual({ items: [], replace: false });
  });

  it('a compaction after the last reply marks it: the next message sends the summary, not that context', () => {
    const n = new Normalizer({ turnEnds: true });
    run(n, [
      prompt('u1', 'hi', 0),
      reply('a1', 'm1', [{ type: 'text', text: 'x' }], usage(10, 1000, 250_000, 50, '1h'), 5_000),
      // Idle compaction (or /compact) in history: the summary entry, no boundary message.
      entry(
        {
          type: 'user',
          uuid: 'c1',
          isCompactSummary: true,
          message: { role: 'user', content: 'This session is being continued…' },
        },
        3_300_000,
      ),
    ]);
    expect(n.lastReply()).toMatchObject({ at: T0 + 5_000, compacted: true });
    // A reply after it is the context again.
    run(n, [prompt('u2', 'go on', 4_000_000)]);
    run(n, [reply('a2', 'm2', [{ type: 'text', text: 'y' }], usage(5, 9000, 0, 40), 4_010_000)]);
    expect(n.lastReply()).not.toHaveProperty('compacted');

    // Live: the boundary message.
    const live = new Normalizer({ now: () => 7 });
    live.push(
      sdk({
        type: 'assistant',
        uuid: 'a1',
        session_id: 's',
        parent_tool_use_id: null,
        message: { id: 'm1', role: 'assistant', content: [], usage: usage(1, 2, 3, 4) },
      }),
    );
    live.push(
      sdk({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'b1',
        session_id: 's',
        compact_metadata: { trigger: 'auto', pre_tokens: 250_000 },
      }),
    );
    expect(live.lastReply()).toMatchObject({ compacted: true });
  });

  it('history without timestamps has no times: never the time it was read', () => {
    const n = new Normalizer({ turnEnds: true, now: () => 5 });
    const bare = (m: Record<string, unknown>) =>
      ({ session_id: 's', parent_tool_use_id: null, ...m }) as unknown as SessionMessage;
    run(n, [
      bare({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } }),
      bare({
        type: 'assistant',
        uuid: 'a1',
        message: { id: 'm1', role: 'assistant', content: [], usage: usage(1, 2, 3, 4) },
      }),
    ]);
    const [footer] = n.finish().items;
    expect(footer).toMatchObject({ id: 'turn-end:a1' });
    expect(footer).not.toHaveProperty('ts');
    expect(footer).not.toHaveProperty('durationMs');
    expect(n.lastReply()).toEqual({ contextTokens: 10, cacheTtlMs: 5 * 60_000 });
  });

  it('finish() ends the last turn; a queued message does not split a turn', () => {
    const n = new Normalizer({ turnEnds: true });
    const items = run(n, [
      prompt('u1', 'hi', 0),
      reply('a1', 'm1', [{ type: 'text', text: 'one' }], usage(1, 10, 0, 5), 2_000),
      prompt('q1', 'also this', 3_000, { isQueuedCommand: true }),
      reply('a2', 'm2', [{ type: 'text', text: 'two' }], usage(1, 10, 10, 5), 4_000),
    ]);
    expect(items.filter((i) => i.kind === 'result')).toEqual([]);
    expect(n.finish().items).toEqual([
      expect.objectContaining({ id: 'turn-end:a2', durationMs: 4_000, ts: T0 + 4_000 }),
    ]);
  });

  it('a completed Codex history turn keeps its original completion time when opened later', () => {
    const n = new Normalizer({ turnEnds: true, now: () => Date.parse('2026-11-23T07:48:00Z') });
    const r = n.push(
      sdk({
        type: 'result',
        uuid: 'old-result',
        subtype: 'success',
        timestamp: '2026-11-20T15:00:00Z',
        duration_ms: 269000,
      }),
    );
    expect(r.items).toEqual([
      expect.objectContaining({
        kind: 'result',
        ts: Date.parse('2026-11-20T15:00:00Z'),
        durationMs: 269000,
      }),
    ]);
  });

  it('a history result without a timestamp never uses the time it was read', () => {
    const n = new Normalizer({ turnEnds: true, now: () => 999 });
    const r = n.push(sdk({ type: 'result', uuid: 'old-result', subtype: 'success' }));
    expect(r.items[0]).toMatchObject({ kind: 'result' });
    expect(r.items[0]).not.toHaveProperty('ts');
  });

  it('live, a result is the footer of its turn, with the id history gives it, and when it came', () => {
    const n = new Normalizer({ now: () => 999 });
    run(n, [
      assistant('a1', [{ type: 'text', text: 'hi' }]),
      assistant('s1', [{ type: 'text', text: 'sub' }], { parent: 'toolu_x' }),
    ]);
    const r = n.push(
      sdk({
        type: 'result',
        subtype: 'success',
        uuid: 'res1',
        session_id: 's',
        duration_ms: 1234,
        is_error: false,
        usage: { input_tokens: 1, output_tokens: 2 },
      }),
    );
    expect(r.items).toEqual([
      expect.objectContaining({ kind: 'result', id: 'turn-end:a1', durationMs: 1234, ts: 999 }),
    ]);
    // A prompt never ends a turn live: the result does.
    expect(n.push(user('u2', 'next')).items.map((i) => i.kind)).toEqual(['user']);
  });

  it('knows the last main-thread reply: when, how big the context is, its model and cache lifetime', () => {
    const n = new Normalizer({ turnEnds: true });
    expect(n.lastReply()).toBeUndefined();
    run(n, [
      prompt('u1', 'hi', 0),
      reply('a1', 'm1', [{ type: 'text', text: 'x' }], usage(10, 1000, 5000, 50, '1h'), 5_000),
      // Only cache reads: the cache keeps the lifetime it was written with.
      reply('a2', 'm2', [{ type: 'text', text: 'y' }], usage(2, 0, 6060, 40), 9_000),
      reply('s1', 'm9', [{ type: 'text', text: 'sub' }], usage(1, 1, 1, 1), 9_500, 'toolu_x'),
    ]);
    expect(n.lastReply()).toEqual({
      at: T0 + 9_000,
      contextTokens: 2 + 6060 + 40,
      model: 'claude-test',
      cacheTtlMs: 3_600_000,
    });
  });
});

describe('Normalizer: timeline timing', () => {
  const reply = (uuid: string) => assistant(uuid, [{ type: 'text', text: `Reply ${uuid}` }]);

  it('records nothing unless asked (a history chat opened in the Chat view pays nothing)', () => {
    const n = new Normalizer({ now: () => 120_000 });
    run(n, [reply('a'), reply('b')]);
    expect(n.activityTimes().size).toBe(0);
  });

  it('records from the start for the Timeline’s own reads', () => {
    const n = new Normalizer({ turnEnds: true, observe: true });
    run(n, [sdk({ ...reply('a'), timestamp: '2026-11-20T09:00:30Z' })]);
    expect(n.activityTimes().get('a')).toMatchObject({
      firstAt: Date.parse('2026-11-20T09:00:30Z'),
      minutes: new Set([Date.parse('2026-11-20T09:00:00Z')]),
    });
  });

  it('live, records into a map the session keeps, bounded', () => {
    const kept = new Map();
    const first = new Normalizer({ now: () => 600_000, observe: true, observations: kept });
    first.push(reply('before'));
    // The process restarted: a new normalizer keeps recording into the same map.
    const next = new Normalizer({ now: () => 660_000, observe: true, observations: kept });
    next.push(reply('after'));
    expect([...kept.keys()]).toEqual(['before', 'after']);
    const many = new Normalizer({ now: () => 600_000, observe: true });
    for (let i = 0; i <= MAX_OBSERVATIONS; i++) many.push(reply(`r${i}`));
    expect(many.activityTimes().size).toBe(MAX_OBSERVATIONS);
    expect(many.activityTimes().has('r0')).toBe(false);
  });

  it('keeps at most `maxMinutes` minutes per item', () => {
    let clock = 600_000;
    const n = new Normalizer({ now: () => clock, observe: true, maxMinutes: 3 });
    for (let i = 0; i < 10; i++) {
      n.push(reply('long'));
      clock += 60_000;
    }
    const o = n.activityTimes().get('long')!;
    expect(o.minutes?.size).toBe(3);
    expect(o.lastAt).toBe(600_000 + 9 * 60_000);
  });

  it('gives a history prompt saved without a timestamp no time; live, the time it was pushed', () => {
    const [saved] = run(new Normalizer({ turnEnds: true, now: () => 42 }), [user('u', 'Hello')]);
    expect(saved).toMatchObject({ kind: 'user', text: 'Hello' });
    expect(saved).not.toHaveProperty('ts');
    const [live] = run(new Normalizer({ now: () => 42 }), [user('u', 'Hello')]);
    expect(live).toMatchObject({ kind: 'user', ts: 42 });
  });
});

it('keeps the team header and peer context out of normalized messages and timeline titles', () => {
  const token = '00000000-0000-4000-8000-000000000001';
  const hidden = '[Threadgarden team · Claude · round 1]\nRole: reviewer\n[/Threadgarden team]\n';
  const context =
    '\n\n<threadgarden-context id="' +
    token +
    '">\nprior task\n</threadgarden-context id="' +
    token +
    '">';
  const items = new Normalizer().push(user('u', hidden + 'Review the parser' + context)).items;
  expect(items).toMatchObject([{ kind: 'user', text: 'Review the parser' }]);
  expect(projectTimeline(items, []).blocks[0]?.title).toBe('Review the parser');
});
