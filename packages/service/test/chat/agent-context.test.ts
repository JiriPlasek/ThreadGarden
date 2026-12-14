import { expect, it } from 'vitest';
import type { ChatItem } from '@threadgarden/protocol';
import { agentContext, quoteForClaude, withoutAgentContext } from '../../src/chat/agent-context.js';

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

const user = (text: string, id = text, ts = 1): ChatItem => ({ kind: 'user', text, id, ts });

it('resumes after the same streamed reply is read from disk with new identifiers and timings', () => {
  const first = agentContext(source, [
    user('first'),
    { kind: 'assistantText', id: 'stream:1', markdown: 'saved answer', streaming: false },
  ])!;
  const reloaded: ChatItem[] = [
    user('first', 'disk', 37),
    { kind: 'assistantText', id: 'uuid', markdown: 'saved answer', streaming: false },
  ];
  for (const history of [reloaded, reloaded.slice(1), [user('restored'), ...reloaded]]) {
    expect(agentContext(source, history, first.cursor)).toBeUndefined();
    const next = agentContext(source, [...history, user('next task')], first.cursor)!;
    expect(next.text).toContain('next task');
    expect(next.text).not.toContain('saved answer');
  }
  const tool = {
    kind: 'toolCall',
    id: 't',
    input: {},
    name: 'Edit',
    toolUseId: 'call',
    status: 'ok',
    parentToolUseId: null,
    startedAt: 1,
    endedAt: 2,
  } as const;
  const sent = agentContext(source, [tool])!;
  expect(
    agentContext(source, [{ ...tool, id: 'new', startedAt: 38, endedAt: 39 }], sent.cursor),
  ).toBeUndefined();
  expect(agentContext(source, [user('changed')], first.cursor)?.text).toContain('changed');
});

it('matches the previous turn across a shorter disk view with repeated replies', () => {
  const done: ChatItem = { kind: 'assistantText', id: 'a', streaming: false, markdown: 'Done.' };
  const shared = [user('fix it'), done];
  const { cursor } = agentContext(source, [user('x'), user('y'), ...shared])!;
  const disk = [...shared, user('also rename foo'), { ...done, id: 'b' }];
  const next = agentContext(source, disk, cursor)!;
  expect(next.text).toContain('also rename foo');
  expect(next.text).not.toContain('fix it');
  expect(agentContext(source, disk, next.cursor)).toBeUndefined();
  // Losing the anchor altogether must replay rather than dropping the new request.
  expect(agentContext(source, disk.slice(2), cursor)?.text).toContain('also rename foo');
});

it('prefers the closest complete anchor when the same pair occurs again', () => {
  const pair = [user('continue'), user('done')];
  const { cursor } = agentContext(source, [user('x'), user('y'), ...pair])!;
  const disk = [...pair, user('older-marker'), ...pair, user('newer-marker')];
  const next = agentContext(source, disk, cursor)!;
  expect(next.text).toContain('newer-marker');
  expect(next.text).not.toContain('older-marker');
});

it('summarizes only the omitted items, including gaps caused by transcript limits', () => {
  for (const [length, size] of [
    [70, 0],
    [12, 3500],
  ] as const) {
    const messages = Array.from({ length }, (_, i) => user(`unique-step-${i}:` + 'x'.repeat(size)));
    const text = agentContext(source, messages)!.text;
    expect(text).toContain('Brief history');
    for (let i = 0; i < length; i++) expect(text.split(`unique-step-${i}:`)).toHaveLength(2);
    expect(text).not.toMatch(/this file|original chat/i);
  }
});

it('includes omitted middle steps of a single oversized turn only once', () => {
  const replies = Array.from({ length: 10 }, (_, i): ChatItem => ({
    kind: 'assistantText',
    id: String(i),
    streaming: false,
    markdown: 'part-' + i + ':' + 'x'.repeat(3900),
  }));
  const text = agentContext(source, [user('opening task'), ...replies])!.text;
  expect(text.split('opening task')).toHaveLength(2);
  for (let i = 0; i < 10; i++) expect(text.split('part-' + i + ':')).toHaveLength(2);
});

it('cleans control codes and never splits a non-BMP character at the summary boundary', () => {
  const text = agentContext(source, [
    user('\u001b[31m\u202e' + 'a'.repeat(193) + '😀'),
    ...Array.from({ length: 60 }, (_, i) => user('step ' + i)),
  ])!.text;
  expect(text).toContain('User: ' + 'a'.repeat(193) + '\n');
  expect(text).not.toContain('\u202e');
  expect(text).not.toContain('\u001b');
  expect(Buffer.from(text).toString('utf8')).toBe(text);
});

it('only escapes file mentions at a token boundary in quoted Claude input', () => {
  const literal = 'me@example.com /srv/app@v2 "@types/node" (@Component) @ alone';
  expect(quoteForClaude(literal)).toBe(literal);
  expect(quoteForClaude('@file.ts and @src/test.ts\n@another.ts')).toBe(
    '＠file.ts and ＠src/test.ts\n＠another.ts',
  );
});

it('quotes Claude CLI triggers in history while preserving the new message and Codex input', () => {
  const triggers = '@sample.txt ULTRATHINK';
  const history = [user(triggers)];
  const team = agentContext({ ...source, agent: 'Codex' }, history)!;
  expect(team.text).not.toMatch(/@|ultrathink/i);
  expect(team.text).toContain('＠sample.txt');
  expect(team.text).toContain('ASCII at sign');
  expect(withoutAgentContext(triggers + team.text)).toBe(triggers);
  expect(agentContext(source, history)?.text).toContain(triggers);
});
