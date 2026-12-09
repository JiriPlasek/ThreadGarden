import { describe, expect, it } from 'vitest';
import { fakeApi } from '../files/fake-api';
import {
  GIT_KEY,
  PROCESSES_KEY,
  SettingsState,
  type KeyStore,
} from '../../src/lib/state/settings.svelte';

const noKey = { get: async () => null } as unknown as KeyStore;

/** A settings store on a fake service whose `uiState` keeps what it is told. */
const settingsOn = (stored: Map<string, unknown>) => {
  const f = fakeApi({
    'uiState.get': (p) => ({ value: stored.get(p.key as string) ?? null }),
    'uiState.set': (p) => {
      stored.set(p.key as string, p.value);
      return {};
    },
  });
  const s = new SettingsState();
  s.init(f.api, noKey);
  return { s, ...f };
};

describe('the Processes panel setting', () => {
  it('opening processes closes Git (one side panel at a time), and the other way round', () => {
    const { s } = settingsOn(new Map());
    s.setGitOpen(true);
    s.setProcessesOpen(true);
    expect(s.processesOpen).toBe(true);
    expect(s.gitOpen).toBe(false);
    expect(s.activityOpen).toBe(false);
    expect(s.filesOpen).toBe(false);
    expect(s.lastPanel).toBe('processes');
    s.setGitOpen(true);
    expect(s.processesOpen).toBe(false);
    expect(s.lastPanel).toBe('git');
    s.setLastPanel('processes');
    expect(s.processesOpen).toBe(true);
    s.setLastPanel(null);
    expect(s.processesOpen).toBe(false);
    expect(s.lastPanel).toBeNull();
  });

  it('is remembered through uiState', async () => {
    const stored = new Map<string, unknown>();
    const { s } = settingsOn(stored);
    s.setProcessesOpen(true);
    await Promise.resolve();
    expect(stored.get(PROCESSES_KEY)).toBe(true);
    expect(stored.get(GIT_KEY) ?? false).toBe(false);

    const { s: again } = settingsOn(stored);
    await again.restoreActivity();
    expect(again.processesOpen).toBe(true);
    expect(again.lastPanel).toBe('processes');
  });
});
