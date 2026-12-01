import { describe, expect, it } from 'vitest';
import { CAPABILITIES, CODEX_FORK_CAPABILITY } from '../src/index.js';

describe('Codex forks', () => {
  it("CODEX_FORK_CAPABILITY is 'codex-fork', advertised by the service itself", () => {
    expect(CODEX_FORK_CAPABILITY).toBe('codex-fork');
    expect(CAPABILITIES).not.toContain('codex-fork');
  });
});
