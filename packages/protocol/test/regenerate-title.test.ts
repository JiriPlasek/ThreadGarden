import { expect, it } from 'vitest';
import {
  CAPABILITIES,
  methods,
  PROTOCOL_VERSION,
  TITLE_ERRORS,
  TITLE_SUGGEST_CAPABILITY,
} from '../src/index.js';

it('regenerates a history title using only its session id and reports an unchanged title', () => {
  expect(methods['chat.regenerateTitle'].params.parse({ sessionId: 'old-history' })).toEqual({
    sessionId: 'old-history',
  });
  expect(
    methods['chat.regenerateTitle'].result.parse({ title: 'Existing name', changed: false }),
  ).toEqual({
    title: 'Existing name',
    changed: false,
  });
  expect(methods['chat.regenerateTitle'].result.safeParse({ title: 'Name' }).success).toBe(false);
});

it('accepts an explicit suggestion-only request and rejects invalid apply values', () => {
  expect(methods['chat.regenerateTitle'].params.parse({ sessionId: 'a', apply: false })).toEqual({
    sessionId: 'a',
    apply: false,
  });
  expect(
    methods['chat.regenerateTitle'].params.safeParse({ sessionId: 'a', apply: 'false' }).success,
  ).toBe(false);
});

it('protocol 15 puts chat names on request behind the title-suggest capability', () => {
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(15);
  expect(TITLE_SUGGEST_CAPABILITY).toBe('title-suggest');
  // Added at runtime by the service that answers for it, like `shell` and `claude-login`.
  expect(CAPABILITIES as readonly string[]).not.toContain(TITLE_SUGGEST_CAPABILITY);
  expect(TITLE_ERRORS.failed).toBe('TITLE_GENERATION_FAILED');
  expect(TITLE_ERRORS.tooSoon).toBe('TITLE_TOO_SOON');
});
