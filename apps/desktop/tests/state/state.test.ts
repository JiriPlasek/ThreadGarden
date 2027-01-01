import type { ChatItem, ChatSummary } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceClient } from '../../src/lib/service/client';
import { ChatsState } from '../../src/lib/state/chats.svelte';
import { ConnectionState } from '../../src/lib/state/connection.svelte';
import { InteractionState } from '../../src/lib/state/interaction.svelte';
import { PlacesState } from '../../src/lib/state/places.svelte';
import { SessionsState } from '../../src/lib/state/sessions.svelte';
import {
  COLUMNS_SAVE_DELAY_MS,
  SIDE_PANEL_KEY,
  SettingsState,
} from '../../src/lib/state/settings.svelte';
import { ANALYTICS_TAB, TabsState } from '../../src/lib/state/tabs.svelte';
import { FakeServer, RpcFail } from '../service/fake-ws';

const summary = (sessionId: string): ChatSummary => ({
  sessionId,
  title: sessionId,
  projectId: 'p',
  cwd: '/w',
  status: 'idle',
  preview: '',
  lastActivity: 0,
  pinned: false,
  live: true,
  external: null,
  unread: false,
  bucket: 'active',
  backFromHold: false,
});
const text = (id: string, markdown: string, streaming = false): ChatItem => ({
  kind: 'assistantText',
  id,
  markdown,
  streaming,
});

let server: FakeServer;
let client: ServiceClient;
const flushAsync = () => vi.advanceTimersByTimeAsync(0);

beforeEach(async () => {
  vi.useFakeTimers();
  server = new FakeServer();
  client = new ServiceClient({ WebSocketImpl: server.Impl });
  const p = client.connect('ws://x:1', 't');
  await flushAsync();
  await p;
});
afterEach(() => {
  client.close();
  vi.useRealTimers();
});

describe('chats', () => {
  const setup = () => {
    const frames: (() => void)[] = [];
    const chats = new ChatsState();
    chats.init(client, { schedule: (cb) => frames.push(cb) });
    server.handlers['chat.open'] = (p) => ({
      summary: summary((p as { sessionId: string }).sessionId),
      header: { model: 'm' },
      items: [text('a', 'start')],
      hasMore: true,
      seq: 10,
    });
    return { chats, frames, runFrame: () => frames.splice(0).forEach((f) => f()) };
  };

  it('loads a prediction from chat.open and recovers a newer one through chat.since', async () => {
    const { chats } = setup();
    const open = server.handlers['chat.open']!;
    server.handlers['chat.open'] = (p) => ({
      ...(open(p) as object),
      promptSuggestion: { id: 'p1', text: 'Run tests' },
    });
    await chats.open('s1');
    const chat = chats.get('s1')!;
    expect(chat.promptSuggestion).toEqual({ id: 'p1', text: 'Run tests' });
    chat.dismissSuggestion();
    server.handlers['chat.since'] = () => ({
      events: [
        {
          sessionId: 's1',
          seq: 11,
          status: 'idle',
          promptSuggestion: { id: 'p1', text: 'Run tests' },
        },
      ],
      seq: 11,
    });
    await chats.resync();
    expect(chat.promptSuggestion).toBeNull();
    server.handlers['chat.since'] = () => ({
      events: [
        {
          sessionId: 's1',
          seq: 12,
          status: 'idle',
          promptSuggestion: { id: 'p2', text: 'Review changes' },
        },
      ],
      seq: 12,
    });
    await chats.resync();
    expect(chat.promptSuggestion).toEqual({ id: 'p2', text: 'Review changes' });
  });

  it('chats batches streaming updates per frame', async () => {
    const { chats, frames, runFrame } = setup();
    await chats.open('s1');
    for (let i = 1; i <= 50; i++) {
      server.push('chat.items', {
        sessionId: 's1',
        seq: 10 + i,
        items: [text('b', 'x'.repeat(i), true)],
      });
    }
    server.push('chat.items', { sessionId: 's1', seq: 61, items: [text('c', 'new')] });
    const chat = chats.get('s1')!;
    // Nothing applied yet, exactly one frame requested for 51 events.
    expect(chat.items.map((i) => i.id)).toEqual(['a']);
    expect(frames).toHaveLength(1);
    const before = chat.items;
    runFrame();
    expect(chat.items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect((chat.items[1] as { markdown: string }).markdown).toHaveLength(50);
    expect(chat.items).not.toBe(before);
    expect(chat.seq).toBe(61);
  });

  it('upserts replaced items in place and keeps order', async () => {
    const { chats, runFrame } = setup();
    await chats.open('s1');
    server.push('chat.items', {
      sessionId: 's1',
      seq: 11,
      items: [text('b', '1', true), text('c', 'c')],
    });
    runFrame();
    server.push('chat.items', {
      sessionId: 's1',
      seq: 12,
      items: [text('b', 'final')],
      replace: true,
    });
    runFrame();
    expect(chats.get('s1')!.items.map((i) => (i as { markdown: string }).markdown)).toEqual([
      'start',
      'final',
      'c',
    ]);
  });

  it('ignores events at or below the current seq', async () => {
    const { chats, frames } = setup();
    await chats.open('s1');
    server.push('chat.items', { sessionId: 's1', seq: 10, items: [text('z', 'dup')] });
    expect(frames).toHaveLength(0);
    expect(chats.get('s1')!.items.map((i) => i.id)).toEqual(['a']);
  });

  it('applies status events immediately and merges header', async () => {
    const { chats } = setup();
    await chats.open('s1');
    server.push('chat.status', {
      sessionId: 's1',
      seq: 11,
      status: 'needsYou',
      waitingFor: 'permission',
      header: { effort: 'high' },
    });
    const chat = chats.get('s1')!;
    expect(chat.status).toBe('needsYou');
    expect(chat.waitingFor).toBe('permission');
    expect(chat.header).toEqual({ model: 'm', effort: 'high' });
  });

  it('a message leaving the queue is in the items the moment it leaves', async () => {
    const { chats } = setup();
    await chats.open('s1');
    const chat = chats.get('s1')!;
    const queued = [{ id: 'q1', text: 'also this', ts: 1 }];
    server.push('chat.status', { sessionId: 's1', seq: 11, status: 'working', queued });
    expect(chat.queuedMessages).toEqual(queued);
    // Claude reads it: the service sends its item, then a status without it.
    const user: ChatItem = { kind: 'user', id: 'q1', text: 'also this', ts: 1 };
    server.push('chat.items', { sessionId: 's1', seq: 12, items: [user] });
    server.push('chat.status', { sessionId: 's1', seq: 13, status: 'working', queued: [] });
    // No frame has run: it would otherwise be in neither place until the next one.
    expect(chat.queuedMessages).toEqual([]);
    expect(chat.items.map((i) => i.id)).toEqual(['a', 'q1']);
  });

  it('keeps events that arrive while chat.open is in flight', async () => {
    const { chats, runFrame } = setup();
    server.silent.add('chat.open');
    const opening = chats.open('s1');
    await flushAsync();
    server.push('chat.items', { sessionId: 's1', seq: 9, items: [text('old', 'old')] }); // below snapshot
    server.push('chat.items', { sessionId: 's1', seq: 11, items: [text('late', 'late')] });
    server.live!.deliver({
      id: server.calls('chat.open')[0]!.id,
      result: {
        summary: summary('s1'),
        header: {},
        items: [text('a', 'a')],
        hasMore: false,
        seq: 10,
      },
    });
    await opening;
    runFrame();
    expect(chats.get('s1')!.items.map((i) => i.id)).toEqual(['a', 'late']);
    expect(chats.get('s1')!.seq).toBe(11);
  });

  it('sync opens missing chats as they are activated and drops closed ones', async () => {
    const { chats } = setup();
    server.handlers['sessions.summaries'] = () => ({ items: [] });
    chats.sync(['s1', 's2'], ['s1']);
    chats.sync(['s1', 's2'], ['s2']);
    await flushAsync();
    expect([...chats.byId.keys()].sort()).toEqual(['s1', 's2']);
    chats.sync(['s2'], ['s2']);
    expect([...chats.byId.keys()]).toEqual(['s2']);
    server.push('chat.items', { sessionId: 's1', seq: 99, items: [text('x', 'x')] });
    expect(chats.get('s1')).toBeUndefined();
  });

  it('chats side by side are all opened; the other tabs only summarised', async () => {
    const { chats } = setup();
    server.handlers['sessions.summaries'] = (p) => ({
      items: (p as { sessionIds: string[] }).sessionIds.map(summary),
    });
    chats.sync(['s1', 's2', 's3'], ['s1', 's3']);
    await flushAsync();
    expect(
      server.calls('chat.open').map((c) => (c.params as { sessionId: string }).sessionId),
    ).toEqual(['s1', 's3']);
    expect(server.calls('sessions.summaries').map((c) => c.params)).toEqual([
      { sessionIds: ['s2'] },
    ]);
  });

  it('restored tabs: only the active chat is opened; the others load when activated', async () => {
    const { chats } = setup();
    server.handlers['sessions.summaries'] = (p) => ({
      items: (p as { sessionIds: string[] }).sessionIds.map((id) => ({
        ...summary(id),
        title: `Title ${id}`,
        status: 'working',
      })),
    });
    chats.sync(['s1', 's2', 's3'], ['s2']);
    await flushAsync();
    expect(
      server.calls('chat.open').map((c) => (c.params as { sessionId: string }).sessionId),
    ).toEqual(['s2']);
    // Background tabs still show a title and status, from one light summaries request.
    expect(server.calls('sessions.summaries').map((c) => c.params)).toEqual([
      { sessionIds: ['s1', 's3'] },
    ]);
    expect(chats.summaryOf('s1')).toMatchObject({ title: 'Title s1', status: 'working' });
    // Their status follows events without loading them.
    server.push('chat.status', { sessionId: 's3', seq: 5, status: 'needsYou', waitingFor: 'Bash' });
    expect(chats.summaryOf('s3')).toMatchObject({ status: 'needsYou', waitingFor: 'Bash' });
    expect(chats.get('s3')).toBeUndefined();

    chats.sync(['s1', 's2', 's3'], ['s3']);
    await flushAsync();
    expect(
      server.calls('chat.open').map((c) => (c.params as { sessionId: string }).sessionId),
    ).toEqual(['s2', 's3']);
    // A chat that was shown stays resident (switching back is instant).
    expect([...chats.byId.keys()].sort()).toEqual(['s2', 's3']);
    expect(server.calls('sessions.summaries')).toHaveLength(1);
  });

  it('derives pending permission requests, including those older than the initial page', async () => {
    const { chats, runFrame } = setup();
    const req = (id: string, state: 'pending' | 'allowed'): ChatItem => ({
      kind: 'permissionRequest',
      id,
      requestId: id,
      toolName: 'Bash',
      input: {},
      suggestions: [],
      state,
      variant: 'tool',
    });
    const open = server.handlers['chat.open']!;
    server.handlers['chat.open'] = (p) => ({
      ...(open(p) as object),
      pendingBeforeTail: [req('old', 'pending')],
    });
    await chats.open('s1');
    const chat = chats.get('s1')!;
    expect(chat.pendingRequests.map((r) => r.id)).toEqual(['old']);
    server.push('chat.items', {
      sessionId: 's1',
      seq: 11,
      items: [req('r1', 'pending'), req('r2', 'allowed')],
    });
    runFrame();
    expect(chat.pendingRequests.map((r) => r.id)).toEqual(['old', 'r1']);
    server.handlers['chat.older'] = () => ({ items: [req('old', 'pending')], hasMore: false });
    await chats.loadOlder('s1');
    expect(server.calls('chat.older')[0]!.params).toMatchObject({ beforeItemId: 'a' });
    expect(chat.pendingRequests.map((r) => r.id)).toEqual(['old', 'r1']);
    server.push('chat.items', { sessionId: 's1', seq: 12, items: [req('old', 'allowed')] });
    runFrame();
    expect(chat.pendingRequests.map((r) => r.id)).toEqual(['r1']);
  });

  it('loadOlder prepends without duplicates', async () => {
    const { chats } = setup();
    await chats.open('s1');
    server.handlers['chat.older'] = () => ({
      items: [text('o1', 'o1'), text('a', 'a')],
      hasMore: false,
    });
    await chats.loadOlder('s1');
    expect(chats.get('s1')!.items.map((i) => i.id)).toEqual(['o1', 'a']);
    expect(chats.get('s1')!.hasMore).toBe(false);
  });

  it('concurrent loadOlder callers wait for the same page', async () => {
    const { chats } = setup();
    await chats.open('s1');
    let finish!: (value: unknown) => void;
    server.handlers['chat.older'] = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const first = chats.loadOlder('s1');
    let secondFinished = false;
    const second = chats.loadOlder('s1').then(() => {
      secondFinished = true;
    });
    await flushAsync();
    expect(server.calls('chat.older')).toHaveLength(1);
    expect(secondFinished).toBe(false);
    finish({ items: [text('old', 'Older')], hasMore: false });
    await Promise.all([first, second]);
    expect(chats.get('s1')!.items[0]?.id).toBe('old');
  });

  describe('loadWhole', () => {
    /** Older pages p5 … p1, one item each. */
    const pages = (o: { until?: (n: number) => unknown } = {}) => {
      const open = server.handlers['chat.open']!;
      server.handlers['chat.open'] = (p) => ({ ...(open(p) as object), historyBytes: 1000 });
      server.handlers['chat.older'] = async (p) => {
        const before = (p as { beforeItemId: string }).beforeItemId;
        const n = before === 'a' ? 5 : Number(before.slice(1)) - 1;
        await o.until?.(n);
        return { items: [text(`p${n}`, 'x')], hasMore: n > 1, leftBytes: (n - 1) * 200 };
      };
    };
    const idsOf = (chats: ChatsState) => chats.get('s1')!.items.map((i) => i.id);

    it('loads every page to the first message', async () => {
      const { chats } = setup();
      const seen: (string | null)[] = [];
      pages({ until: () => void seen.push(chats.get('s1')!.whole?.done?.toFixed(1) ?? null) });
      await chats.open('s1');
      await chats.loadWhole('s1');
      expect(idsOf(chats)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'a']);
      expect(seen).toEqual([null, '0.2', '0.4', '0.6', '0.8']);
      expect(chats.get('s1')).toMatchObject({ hasMore: false, whole: null, loadingOlder: false });
    });

    it('keeps what it read when stopped, and goes on from there', async () => {
      const { chats } = setup();
      pages({ until: (n) => n === 3 && chats.stopWhole('s1') });
      await chats.open('s1');
      await chats.loadWhole('s1');
      expect(idsOf(chats)).toEqual(['p3', 'p4', 'p5', 'a']);
      expect(chats.get('s1')).toMatchObject({ hasMore: true, whole: null });
      await chats.loadWhole('s1');
      expect(idsOf(chats)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'a']);
    });

    it('keeps what it read when a page fails, and says so', async () => {
      const { chats } = setup();
      pages({
        until: (n) => {
          if (n === 3) throw new RpcFail('INTERNAL', 'gone');
        },
      });
      await chats.open('s1');
      await chats.loadWhole('s1');
      expect(idsOf(chats)).toEqual(['p4', 'p5', 'a']);
      expect(chats.get('s1')).toMatchObject({ hasMore: true, whole: null });
      expect(chats.get('s1')!.error).toBeTruthy();
    });

    it('adds nothing to a chat that was reloaded meanwhile', async () => {
      const { chats } = setup();
      pages({
        until: (n) => {
          if (n === 4) chats.get('s1')!.items = [text('new', 'after a reload')];
        },
      });
      await chats.open('s1');
      await chats.loadWhole('s1');
      expect(idsOf(chats)).toEqual(['new']);
      expect(chats.get('s1')).toMatchObject({ whole: null, loadingOlder: false });
    });
  });
});

describe('interaction', () => {
  it('queued messages given back go in front of a loaded draft, with no composer on screen', async () => {
    const saved: { key: string; text: string; images?: unknown[] }[] = [];
    server.handlers['drafts.set'] = (p) => {
      saved.push(p as { key: string; text: string; images?: unknown[] });
      return {};
    };
    const interaction = new InteractionState();
    interaction.init(client);
    interaction.saveDraft('s1', { text: 'mine', images: [] });
    server.push('messagesReturned', { sessionId: 's1', messages: [{ text: 'one' }] });
    // A draft not loaded here: the service put the text into the saved one already.
    server.push('messagesReturned', { sessionId: 's2', messages: [{ text: 'two' }] });
    await flushAsync();
    expect(interaction.cachedDraft('s1')).toEqual({ text: 'one\nmine', images: [] });
    expect(interaction.cachedDraft('s2')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(saved).toEqual([{ key: 's1', text: 'one\nmine', images: [] }]);
  });

  it('a given-back message keeps its images, numbered past the draft’s own', async () => {
    const interaction = new InteractionState();
    interaction.init(client);
    const mine = { mediaType: 'image/png', data: 'MINE', number: 1 };
    const theirs = { mediaType: 'image/png', data: 'THEIRS', number: 1 };
    interaction.saveDraft('s1', { text: 'see [Image #1]', images: [mine] });
    interaction.saveAttachments('s1', {
      text: 'stale',
      attachments: { images: {}, pastes: {}, nextImage: 1, nextPaste: 1 },
    });
    server.push('messagesReturned', {
      sessionId: 's1',
      messages: [{ text: 'look at [Image #1]', images: [theirs] }],
    });
    await flushAsync();
    expect(interaction.cachedDraft('s1')).toEqual({
      text: 'look at [Image #2]\nsee [Image #1]',
      images: [{ ...theirs, number: 2 }, mine],
    });
    // The next composer restores from the draft, not from the composer state it had.
    expect(interaction.cachedAttachments('s1')).toBeUndefined();
  });
});

describe('tabs', () => {
  /** Without a known local machine id, a bare session id is This PC's ('local'). */
  const k = (sessionId: string): string => `local/${sessionId}`;
  const store = new Map<string, unknown>();
  beforeEach(() => {
    store.clear();
    server.handlers['uiState.get'] = (p) => ({
      value: store.get((p as { key: string }).key) ?? null,
    });
    server.handlers['uiState.set'] = (p) => {
      const { key, value } = p as { key: string; value: unknown };
      store.set(key, value);
      return {};
    };
  });

  it('tabs persist and restore', async () => {
    const a = new TabsState();
    a.init(client);
    a.openTab('s1');
    a.openTab('s2');
    a.openTab('s3');
    a.move('s3', 0);
    a.activate('s2');
    a.close('s1');
    await flushAsync();
    expect(store.get('tabs')).toMatchObject({ open: [k('s3'), k('s2')], active: k('s2') });

    const b = new TabsState();
    b.init(client);
    const seen: string[][] = [];
    b.subscribe(() => seen.push([...b.open]));
    await b.restore();
    expect(b.open).toEqual([k('s3'), k('s2')]);
    expect(b.active).toBe(k('s2'));
    expect(b.restored).toBe(true);
    expect(seen).toEqual([[k('s3'), k('s2')]]);
  });

  it('move puts a tab at a place and saves; moving it nowhere saves nothing', async () => {
    const t = new TabsState();
    t.init(client);
    for (const id of ['s1', 's2', 's3']) t.openTab(id);
    await flushAsync();
    const saves = () => server.calls('uiState.set').length;
    const before = saves();
    t.move('s1', 1);
    expect(t.open).toEqual([k('s2'), k('s1'), k('s3')]);
    t.move('s1', 9);
    expect(t.open).toEqual([k('s2'), k('s3'), k('s1')]);
    t.move('s1', -1);
    expect(t.open).toEqual([k('s1'), k('s2'), k('s3')]);
    await flushAsync();
    expect(saves()).toBe(before + 3);
    expect(store.get('tabs')).toMatchObject({
      open: [k('s1'), k('s2'), k('s3')],
      active: k('s1'),
    });
    t.move('s1', 0);
    t.move('nope', 1);
    await flushAsync();
    expect(saves()).toBe(before + 3);
    // A moved tab comes forward, as a drag shows it.
    expect(t.active).toBe(k('s1'));
  });

  it('retarget swaps a tab to another machine in place, keeps it active and persists', async () => {
    const t = new TabsState();
    t.init(client);
    t.openTab({ machineId: 'pc', sessionId: 's1' });
    t.openTab({ machineId: 'pc', sessionId: 's2' });
    t.activate({ machineId: 'pc', sessionId: 's1' });
    t.retarget({ machineId: 'pc', sessionId: 's1' }, { machineId: 'ubuntu', sessionId: 's1' });
    expect(t.open).toEqual(['ubuntu/s1', 'pc/s2']);
    expect(t.active).toBe('ubuntu/s1');
    await flushAsync();
    expect(store.get('tabs')).toMatchObject({ open: ['ubuntu/s1', 'pc/s2'], active: 'ubuntu/s1' });
  });

  it('retarget onto a tab already open leaves one tab', () => {
    const t = new TabsState();
    t.init(client);
    t.openTab({ machineId: 'ubuntu', sessionId: 's1' });
    t.openTab({ machineId: 'pc', sessionId: 's1' });
    t.retarget({ machineId: 'pc', sessionId: 's1' }, { machineId: 'ubuntu', sessionId: 's1' });
    expect(t.open).toEqual(['ubuntu/s1']);
    expect(t.active).toBe('ubuntu/s1');
  });

  it('closing the active tab activates a neighbour', () => {
    const t = new TabsState();
    t.init(client);
    ['a', 'b', 'c'].forEach(t.openTab);
    t.activate('b');
    t.close('b');
    expect(t.active).toBe(k('c'));
    t.close('c');
    expect(t.active).toBe(k('a'));
    t.close('a');
    expect(t.active).toBeNull();
  });

  it('close others keeps one tab, shows it and persists', async () => {
    const t = new TabsState();
    t.init(client);
    ['a', 'b', 'c', 'd'].forEach(t.openTab);
    t.activate('a');
    t.closeOthers('c');
    expect(t.open).toEqual([k('c')]);
    expect(t.active).toBe(k('c'));
    await flushAsync();
    expect(store.get('tabs')).toMatchObject({ open: [k('c')], active: k('c') });
  });

  it('close others also closes the Analytics tab', () => {
    const t = new TabsState();
    t.init(client);
    ['a', 'b'].forEach(t.openTab);
    t.showAnalytics();
    t.closeOthers('a');
    expect(t.open).toEqual([k('a')]);
    expect(t.active).toBe(k('a'));
    expect(t.analyticsOpen).toBe(false);
    expect(t.analyticsShown).toBe(false);
  });

  it('close to the right keeps the active tab when it stays, else shows the clicked one', () => {
    const t = new TabsState();
    t.init(client);
    ['a', 'b', 'c', 'd'].forEach(t.openTab);
    t.activate('a');
    t.closeToRight('c');
    expect(t.open).toEqual([k('a'), k('b'), k('c')]);
    expect(t.active).toBe(k('a'));
    t.activate('c');
    t.closeToRight('a');
    expect(t.open).toEqual([k('a')]);
    expect(t.active).toBe(k('a'));
  });

  it('close to the right of the last tab changes nothing', () => {
    const t = new TabsState();
    t.init(client);
    ['a', 'b'].forEach(t.openTab);
    const changes = vi.fn();
    t.subscribe(changes);
    t.closeToRight('b');
    expect(t.open).toEqual([k('a'), k('b')]);
    expect(changes).not.toHaveBeenCalled();
  });

  it('close to the right behind the Analytics view brings back the clicked tab after', () => {
    const t = new TabsState();
    t.init(client);
    ['a', 'b', 'c'].forEach(t.openTab);
    t.showAnalytics();
    t.closeToRight('a');
    expect(t.open).toEqual([k('a')]);
    expect(t.analyticsShown).toBe(true);
    expect(t.active).toBeNull();
    t.closeAnalytics();
    expect(t.active).toBe(k('a'));
  });

  it('close others on the Analytics tab keeps it and shows it', () => {
    const t = new TabsState();
    t.init(client);
    ['a', 'b'].forEach(t.openTab);
    t.showAnalytics();
    t.activate('b');
    t.closeOthers(ANALYTICS_TAB);
    expect(t.open).toEqual([]);
    expect(t.active).toBeNull();
    expect(t.analyticsShown).toBe(true);
    t.closeAnalytics();
    expect(t.active).toBeNull();
  });

  it('close all closes every tab, the Analytics tab too', async () => {
    const t = new TabsState();
    t.init(client);
    ['a', 'b'].forEach(t.openTab);
    t.showAnalytics();
    t.closeAll('a');
    expect(t.open).toEqual([]);
    expect(t.active).toBeNull();
    expect(t.analyticsOpen).toBe(false);
    expect(t.analyticsShown).toBe(false);
    await flushAsync();
    expect(store.get('tabs')).toMatchObject({ open: [], active: null });
  });

  it('restore tolerates empty or malformed state', async () => {
    store.set('tabs', { open: ['x', 5, 'x'], active: 'gone' });
    const t = new TabsState();
    t.init(client);
    await t.restore();
    expect(t.open).toEqual([k('x')]);
    expect(t.active).toBe(k('x'));
  });

  it('column widths persist through uiState, debounced', async () => {
    const s = new SettingsState();
    s.init(client);
    s.setColumnWidth('places', 200);
    s.setColumnWidth('places', 211.4);
    await flushAsync();
    expect(s.columnWidths).toEqual({ places: 211 });
    expect(store.has('columns')).toBe(false);
    await vi.advanceTimersByTimeAsync(COLUMNS_SAVE_DELAY_MS);
    expect(store.get('columns')).toEqual({ places: 211 });
    expect(
      server.calls('uiState.set').filter((c) => (c.params as { key: string }).key === 'columns'),
    ).toHaveLength(1);
    s.setCollapsed('list', true);
    await flushAsync();
    const s2 = new SettingsState();
    s2.init(client);
    await s2.restoreColumns();
    expect(s2.columnWidths).toEqual({ places: 211 });
    expect(s2.collapsed).toEqual({ list: true });
  });

  it("the side panel's width persists through uiState, debounced; null is the default", async () => {
    const s = new SettingsState();
    s.init(client);
    expect(s.sidePanelWidth).toBeNull();
    s.setSidePanelWidth(400);
    s.setSidePanelWidth(420.6);
    await flushAsync();
    expect(s.sidePanelWidth).toBe(421);
    expect(store.has(SIDE_PANEL_KEY)).toBe(false);
    await vi.advanceTimersByTimeAsync(COLUMNS_SAVE_DELAY_MS);
    expect(store.get(SIDE_PANEL_KEY)).toBe(421);

    const s2 = new SettingsState();
    s2.init(client);
    await s2.restoreActivity();
    expect(s2.sidePanelWidth).toBe(421);

    s2.setSidePanelWidth(null);
    await vi.advanceTimersByTimeAsync(COLUMNS_SAVE_DELAY_MS);
    expect(store.get(SIDE_PANEL_KEY)).toBeNull();

    // Something else stored there: the default.
    store.set(SIDE_PANEL_KEY, 'wide');
    const s3 = new SettingsState();
    s3.init(client);
    await s3.restoreActivity();
    expect(s3.sidePanelWidth).toBeNull();
  });
});

describe('places and sessions', () => {
  it('places refreshes counts on change events, coalescing bursts', async () => {
    let n = 0;
    server.handlers['places.counts'] = () => ({ needsYou: ++n, running: 0, all: 9 });
    server.handlers['projects.list'] = () => [];
    const places = new PlacesState();
    places.init(client);
    await flushAsync();
    expect(places.counts.needsYou).toBe(1);
    for (let i = 0; i < 5; i++) server.push('sessions.changed', { sessionIds: ['s'] });
    await flushAsync();
    await flushAsync();
    expect(server.calls('places.counts').length).toBeLessThanOrEqual(3);
    expect(places.counts.needsYou).toBe(server.calls('places.counts').length);
  });

  it('counts follow the first index as it goes, not only when it ends', async () => {
    let indexed = 250;
    server.handlers['places.counts'] = () => ({ needsYou: 0, running: 0, all: indexed });
    server.handlers['projects.list'] = () => [];
    const places = new PlacesState();
    places.init(client);
    await flushAsync();
    expect(places.counts.all).toBe(250);
    // A full sync announces its chats in one sessions.changed at the very end;
    // until then only its progress says the index grew.
    indexed = 600;
    server.push('index.progress', { done: 600, total: 1001 });
    await flushAsync();
    await flushAsync();
    expect(places.counts.all).toBe(600);
  });

  it('a long index refreshes the counts about once a second, with a last one at the end', async () => {
    let indexed = 0;
    server.handlers['places.counts'] = () => ({ needsYou: 0, running: 0, all: indexed });
    server.handlers['projects.list'] = () => [];
    const places = new PlacesState();
    places.init(client);
    await flushAsync();
    const before = server.calls('places.counts').length;
    // Fifty batches in under a second.
    for (let i = 1; i <= 50; i++) {
      indexed = i * 20;
      server.push('index.progress', { done: indexed, total: 1000 });
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(server.calls('places.counts').length - before).toBeLessThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(places.counts.all).toBe(1000);
  });

  it('sessions list follows the selected place, query and paging', async () => {
    server.handlers['places.counts'] = () => ({ needsYou: 0, running: 0, all: 0 });
    server.handlers['projects.list'] = () => [];
    server.handlers['sessions.list'] = (p) => {
      const q = p as { cursor?: string; query?: string; place: { kind: string } };
      if (q.cursor) return { items: [summary('s3')] };
      return {
        items: [summary(`${q.place.kind}-${q.query ?? ''}-1`), summary('s2')],
        nextCursor: 'c1',
      };
    };
    const places = new PlacesState();
    const sessions = new SessionsState();
    places.init(client);
    sessions.init(client, places);
    await flushAsync();
    // v1.2 §3: Active is the first place (it replaced All chats).
    expect(sessions.items.map((s) => s.sessionId)).toEqual(['active--1', 's2']);
    places.select({ kind: 'running' });
    await flushAsync();
    expect(sessions.items[0]?.sessionId).toBe('running--1');
    await sessions.setQuery('foo');
    expect(sessions.items[0]?.sessionId).toBe('running-foo-1');
    await sessions.loadMore();
    expect(sessions.items.map((s) => s.sessionId)).toEqual(['running-foo-1', 's2', 's3']);
    expect(sessions.nextCursor).toBeUndefined();
    server.push('chat.status', { sessionId: 's2', seq: 1, status: 'working' });
    expect(sessions.items[1]?.status).toBe('working');
  });
});

describe('connection', () => {
  it('tracks status, version drift and indexing progress', async () => {
    const c = new ConnectionState();
    c.init(client, { serviceVersion: '0.0.9', appVersion: '0.1.0' });
    expect(c.status).toBe('open');
    expect(c.restartNeeded).toBe(true);
    server.push('index.progress', { done: 1, total: 4 });
    expect(c.indexing).toEqual({ done: 1, total: 4 });
    server.push('index.progress', { done: 4, total: 4 });
    expect(c.indexing).toBeNull();
    server.drop();
    expect(c.status).toBe('reconnecting');
    expect(c.offline).toBe(true);
  });
});
