import { expect, it } from 'vitest';
import type { ChatItem } from '@threadgarden/protocol';
import { agentContext, withoutAgentContext } from '../../src/chat/agent-context.js';

const source = { sessionId: 'a', title: 'Review', cwd: '/work', agent: 'Claude' } as const;

it('syncs file edits and tool outcomes, skipping thoughts and oversized output', () => {
  const history: ChatItem[] = [
    { kind: 'thinking', id: 'secret', text: 'private reasoning' },
    {
      kind: 'toolCall',
      id: 'edit',
      toolUseId: 'e',
      name: 'Edit',
      input: { file_path: 'src/example.ts', new_string: 'fixed' },
      parentToolUseId: null,
      status: 'ok',
      resultText: 'first line\n' + 'X'.repeat(10000) + '\nlast line',
    },
  ];
  const sync = agentContext(source, history)!;
  expect(sync.text).toContain('src/example.ts');
  expect(sync.text).toContain('fixed');
  expect(sync.text).toContain('first line');
  expect(sync.text).toContain('last line');
  expect(sync.text).not.toContain('private reasoning');
  expect(sync.text).not.toContain('X'.repeat(1300));
  expect(withoutAgentContext('Review now' + sync.text)).toBe('Review now');
  expect(agentContext(source, history, sync.cursor)).toBeUndefined();
  history.push({ kind: 'assistantText', id: 'done', streaming: false, markdown: 'All tests pass' });
  const next = agentContext(source, history, sync.cursor)!;
  expect(next.text).toContain('All tests pass');
  expect(next.text).not.toContain('src/example.ts');
});

it('summarizes large deltas and includes the latest work without pasting images', () => {
  const history = Array.from({ length: 110 }, (_, i): ChatItem => ({
    kind: 'user',
    id: String(i),
    text: `step ${i}:` + 'x'.repeat(3000),
    images: [{ mediaType: 'image/png', data: 'private bytes' }],
  }));
  const result = agentContext(source, history)!;
  expect(result.text).toContain('Brief history');
  expect(result.text).toContain('step 0:');
  expect(result.text).toContain('step 109:');
  expect(result.text).not.toContain('private bytes');
  expect(result.text.length).toBeLessThan(30000);
});
