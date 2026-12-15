import { expect, it } from 'vitest';
import { CAPABILITIES, CODEX_CATALOG_CAPABILITY, methods } from '../src/index.js';

it('scopes read-only Codex catalog requests and bounds their display rows', () => {
  expect(CODEX_CATALOG_CAPABILITY).toBe('codex-catalog');
  expect(CAPABILITIES).not.toContain(CODEX_CATALOG_CAPABILITY);
  const { params, result } = methods['codex.catalog'];
  const sessionId = 'codex-11111111-1111-4111-8111-111111111111';
  for (const kind of ['mcp', 'plugins', 'apps', 'hooks'])
    expect(params.parse({ sessionId, kind })).toEqual({ sessionId, kind });
  expect(params.safeParse({ sessionId, kind: 'mcp', cwd: '/elsewhere' }).success).toBe(false);
  expect(params.safeParse({ sessionId, kind: 'other' }).success).toBe(false);
  expect(params.safeParse({ kind: 'hooks' }).success).toBe(false);
  const item = { name: 'Git', detail: 'x'.repeat(512) };
  const valid = { items: Array(200).fill(item), truncated: true };
  expect(result.parse(valid)).toEqual(valid);
  expect(result.safeParse({ ...valid, items: [...valid.items, item] }).success).toBe(false);
  expect(
    result.safeParse({ ...valid, items: [{ ...item, detail: item.detail + '!' }] }).success,
  ).toBe(false);
});
