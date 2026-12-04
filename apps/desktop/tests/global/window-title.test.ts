import { afterEach, describe, expect, it, vi } from 'vitest';
import { followWindowTitle, windowTitle } from '../../src/lib/window-title.svelte';
import { setup, summary } from '../layout/harness';

const flush = () => new Promise((r) => setTimeout(r, 0));
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const start = async () => {
  const env = await setup((server) => {
    server.handlers['sessions.summaries'] = (p) => ({
      items: (p as { sessionIds: string[] }).sessionIds.map((id) =>
        summary(id, { title: `Title ${id}` }),
      ),
    });
    server.handlers['chat.open'] = (p) => {
      const id = (p as { sessionId: string }).sessionId;
      return {
        summary: summary(id, { title: `Title ${id}` }),
        header: {},
        items: [],
        hasMore: false,
        seq: 1,
      };
    };
  });
  const set = vi.fn();
  stops.push(followWindowTitle({ tabs: env.app.tabs, scopes: env.app.scopes, set }));
  const last = () => set.mock.calls.at(-1)?.[0] as string | undefined;
  return { ...env, set, last };
};

describe('the window title', () => {
  it('names the chat, then the app', () => {
    expect(windowTitle('Fix the build')).toBe('Fix the build — Threadgarden');
    expect(windowTitle(null)).toBe('Threadgarden');
  });

  it('follows the active chat, the focused group’s with groups; plain without one', async () => {
    const env = await start();
    await flush();
    expect(env.last()).toBe('Threadgarden');
    env.app.tabs.openTab('s1');
    await vi.waitFor(() => expect(env.last()).toBe('Title s1 — Threadgarden'));
    env.app.tabs.openTab('s2');
    await vi.waitFor(() => expect(env.last()).toBe('Title s2 — Threadgarden'));
    env.app.tabs.splitTab('s2', 'right');
    env.app.tabs.activate('s1');
    await vi.waitFor(() => expect(env.last()).toBe('Title s1 — Threadgarden'));
    // The Analytics view is not a chat.
    env.app.tabs.showAnalytics();
    await vi.waitFor(() => expect(env.last()).toBe('Threadgarden'));
    env.app.tabs.closeAnalytics();
    await vi.waitFor(() => expect(env.last()).toBe('Title s1 — Threadgarden'));
    env.app.tabs.close('s2');
    env.app.tabs.closeAll('s1');
    await vi.waitFor(() => expect(env.last()).toBe('Threadgarden'));
  });

  it('a title that does not change is not set again', async () => {
    const env = await start();
    env.app.tabs.openTab('s1');
    await vi.waitFor(() => expect(env.last()).toBe('Title s1 — Threadgarden'));
    const calls = env.set.mock.calls.length;
    env.app.tabs.openTab('s2');
    env.app.tabs.activate('s1');
    await flush();
    await flush();
    expect(env.set.mock.calls.slice(calls).map((c) => c[0])).not.toContain(
      'Title s1 — Threadgarden',
    );
  });
});
