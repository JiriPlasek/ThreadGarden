import type { ChatSummary } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { AGENTS_ORDER_KEY } from '../../src/lib/state/agents.svelte';
import { RpcFail } from '../service/fake-ws';
import { here, setup, summary } from '../layout/harness';

type ListParams = { place: { kind: string } };

/** A fake service listing these live chats in the strip's places, keeping `uiState` in a map. */
const strip = async (chats: ChatSummary[], o: { stored?: unknown; failGet?: boolean } = {}) => {
  let listed = chats;
  const store = new Map<string, unknown>();
  if (o.stored !== undefined) store.set(AGENTS_ORDER_KEY, o.stored);
  const ctx = await setup((server) => {
    server.handlers['sessions.list'] = (p) => {
      const kind = (p as ListParams).place.kind;
      if (kind === 'needsYou') return { items: listed.filter((c) => c.status === 'needsYou') };
      if (kind === 'running') return { items: listed.filter((c) => c.status !== 'needsYou') };
      return { items: [] };
    };
    server.handlers['uiState.get'] = (p) => {
      if (o.failGet) throw new RpcFail('INTERNAL');
      return { value: store.get((p as { key: string }).key) ?? null };
    };
    server.handlers['uiState.set'] = (p) => {
      const { key, value } = p as { key: string; value: unknown };
      store.set(key, value);
      return {};
    };
  });
  const shown = () => ctx.app.agents.items.map((a) => a.sessionId);
  const list = async (next: ChatSummary[]): Promise<void> => {
    listed = next;
    await ctx.app.agents.refresh();
  };
  return { ...ctx, store, shown, list };
};

const live = (id: string, status: 'needsYou' | 'working' | 'idle') =>
  summary(id, { status, live: true });

describe('the running-agents strip order', () => {
  it('is the automatic order until the user drags a chip', async () => {
    const { app, shown, list, store } = await strip([live('w', 'working'), live('i', 'idle')]);
    await app.agents.restoreOrder();
    await vi.waitFor(() => expect(shown()).toEqual(['w', 'i']));
    await list([live('w', 'working'), live('i', 'idle'), live('n', 'needsYou')]);
    expect(shown()).toEqual(['n', 'w', 'i']);
    expect(store.has(AGENTS_ORDER_KEY)).toBe(false);
  });

  it('keeps the dragged order, saves the whole strip on drop and puts new chats last', async () => {
    const { app, server, shown, list, store } = await strip([
      live('n', 'needsYou'),
      live('w', 'working'),
      live('i', 'idle'),
    ]);
    await vi.waitFor(() => expect(shown()).toEqual(['n', 'w', 'i']));
    app.agents.moveBefore(here('i'), here('n'));
    expect(shown()).toEqual(['i', 'n', 'w']);
    app.agents.moveBefore(here('i'), here('w'));
    expect(shown()).toEqual(['n', 'i', 'w']);
    const saves = () =>
      server
        .calls('uiState.set')
        .filter((c) => (c.params as { key: string }).key === AGENTS_ORDER_KEY);
    expect(saves()).toHaveLength(0);
    app.agents.saveOrder();
    await vi.waitFor(() => expect(saves()).toHaveLength(1));
    expect(store.get(AGENTS_ORDER_KEY)).toEqual([here('n'), here('i'), here('w')]);

    // A chat that newly needs you lands at the end; one that ended leaves.
    await list([live('x', 'needsYou'), live('n', 'needsYou'), live('i', 'idle')]);
    expect(shown()).toEqual(['n', 'i', 'x']);

    // The next drop saves what the strip shows now: the ended chat is gone from it.
    app.agents.moveBefore(here('x'), here('n'));
    app.agents.saveOrder();
    await vi.waitFor(() => expect(saves()).toHaveLength(2));
    expect(store.get(AGENTS_ORDER_KEY)).toEqual([here('x'), here('n'), here('i')]);
  });

  it('comes back after a restart', async () => {
    const { app, shown } = await strip(
      [live('n', 'needsYou'), live('w', 'working'), live('i', 'idle')],
      { stored: [here('i'), here('w')] },
    );
    await app.agents.restoreOrder();
    await vi.waitFor(() => expect(shown()).toEqual(['i', 'w', 'n']));
  });

  it('quietly keeps the automatic order when the stored one cannot be read', async () => {
    for (const o of [{ failGet: true }, { stored: 'nonsense' }, { stored: [1, null] }]) {
      const { app, shown } = await strip([live('w', 'working'), live('n', 'needsYou')], o);
      await app.agents.restoreOrder();
      await vi.waitFor(() => expect(shown()).toEqual(['n', 'w']));
    }
  });
});
