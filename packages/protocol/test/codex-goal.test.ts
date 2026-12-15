import { expect, it } from 'vitest';
import { CAPABILITIES, CODEX_GOAL_CAPABILITY, methods } from '../src/index.js';

const { params } = methods['codex.goal'];
const sessionId = 'codex-11111111-1111-4111-8111-111111111111';

it('keeps native Codex goal controls optional and scopes them to one chat', () => {
  expect(CODEX_GOAL_CAPABILITY).toBe('codex-goal');
  expect(CAPABILITIES).not.toContain(CODEX_GOAL_CAPABILITY);
  for (const action of ['get', 'pause', 'resume', 'clear'])
    expect(params.parse({ sessionId, action })).toEqual({ sessionId, action });
  const set = { sessionId, action: 'set' };
  expect(params.parse({ ...set, objective: '  fix it  ' })).toEqual({
    ...set,
    objective: 'fix it',
  });
  expect(params.safeParse({ ...set, objective: '🙂'.repeat(4000) }).success).toBe(true);
  for (const bad of [
    { action: 'get' },
    { sessionId, action: 'bogus' },
    { sessionId, action: 'pause', objective: 'hidden' },
    { sessionId, action: 'clear', origin: 'automatic' },
    { sessionId, action: 'get', threadId: 'other' },
    set,
    { ...set, objective: '  ' },
    { ...set, objective: 'x'.repeat(4001) },
  ])
    expect(params.safeParse(bad).success).toBe(false);
});
