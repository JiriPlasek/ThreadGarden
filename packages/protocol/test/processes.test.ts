import { describe, expect, it } from 'vitest';
import {
  EntryRefSchema,
  PROCESSES_CAPABILITY,
  PROCESS_CONFIG_FILES,
  PROCESS_ERRORS,
  PROCESS_NAME_MAX,
  PROCESS_SCROLLBACK_CHARS,
  ProcessRunSchema,
  SavedCommandSchema,
  UpdateStartResultSchema,
} from '../src/index.js';

describe('processes', () => {
  it('has the agreed constants', () => {
    expect(PROCESSES_CAPABILITY).toBe('processes');
    expect(PROCESS_SCROLLBACK_CHARS).toBe(1_048_576);
    expect(PROCESS_NAME_MAX).toBe(64);
    expect(PROCESS_CONFIG_FILES).toContain('package.json');
    expect(PROCESS_ERRORS.entryGone).toBe('ENTRY_GONE');
  });

  it('EntryRef rejects a file outside the config list', () => {
    expect(EntryRefSchema.safeParse({ kind: 'script', file: '../x', name: 'a' }).success).toBe(
      false,
    );
    expect(
      EntryRefSchema.safeParse({ kind: 'script', file: 'package.json', name: 'a' }).success,
    ).toBe(true);
    expect(EntryRefSchema.safeParse({ kind: 'saved', id: 'x' }).success).toBe(true);
  });

  it('SavedCommand trims and bounds the name', () => {
    const ok = SavedCommandSchema.parse({
      kind: 'saved',
      id: 'i',
      name: '  dev  ',
      command: ' ls ',
    });
    expect(ok.name).toBe('dev');
    expect(ok.command).toBe('ls');
    expect(
      SavedCommandSchema.safeParse({ kind: 'saved', id: 'i', name: '  ', command: 'ls' }).success,
    ).toBe(false);
    expect(
      SavedCommandSchema.safeParse({ kind: 'saved', id: 'i', name: 'a'.repeat(65), command: 'ls' })
        .success,
    ).toBe(false);
  });

  it('ProcessRun round-trips endReason restart', () => {
    const run = {
      runId: 'r',
      key: 'k',
      name: 'dev',
      command: 'npm run dev',
      runFolder: '/tmp/wobble',
      entry: { kind: 'script' as const, file: 'package.json', name: 'dev' },
      cols: 100,
      rows: 24,
      startedAt: 1,
      state: 'ended' as const,
      endedAt: 2,
      exitCode: null,
      endReason: 'restart' as const,
      port: 3000,
      url: 'http://localhost:3000',
    };
    expect(ProcessRunSchema.parse(run)).toEqual(run);
  });

  it('UpdateStartResult keeps processes', () => {
    expect(UpdateStartResultSchema.parse({ started: false, busy: 1, processes: 2 })).toEqual({
      started: false,
      busy: 1,
      processes: 2,
    });
  });
});
