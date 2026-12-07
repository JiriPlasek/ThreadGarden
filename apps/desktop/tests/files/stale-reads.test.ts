import type { FileContent } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { DiffDoc } from '../../src/lib/files/diff-doc.svelte';
import { FileDoc } from '../../src/lib/files/file-doc.svelte';
import { RequestError } from '../../src/lib/service/client';
import { fakeApi } from './fake-api';

/**
 * Reads that answer late: a file tab never takes an answer about a file that
 * isn't the one it shows (moved, saved or typed in meanwhile), never drops
 * unsaved text when a refresh fails, and never piles up checks.
 */

type Pending = { resolve: () => void; reject: (e: unknown) => void };

/** A machine whose reads are held while `hold` is on (`pending`, oldest first). */
const machine = (content: string, version: string) => {
  const state = { content, version, hold: false };
  const pending: Pending[] = [];
  const now = (): FileContent => ({
    kind: 'text',
    content: state.content,
    version: state.version,
    size: state.content.length,
    eol: 'lf',
    lossy: false,
  });
  const f = fakeApi({
    'files.read': () => {
      if (!state.hold) return now();
      const answer = now();
      return new Promise<FileContent>((resolve, reject) =>
        pending.push({ resolve: () => resolve(answer), reject }),
      );
    },
    'files.baseline': () => ({ kind: 'text', content: 'base\n', lossy: false }),
    'files.write': (p) => {
      state.content = p.content as string;
      state.version = `${state.version}+`;
      return { version: state.version };
    },
  });
  return { ...f, state, pending };
};

const docOn = (api: () => ReturnType<typeof machine>['api'] | null) =>
  new FileDoc({ api, sessionId: 's1', path: 'a.ts', ask: async () => true });

const settle = () => new Promise((r) => setTimeout(r, 5));

describe('reads that answer late', () => {
  it('a refresh that fails while edits are typed keeps them; the reconnect does not read over them', async () => {
    const m = machine('one\n', 'v1');
    const doc = docOn(() => m.api);
    await doc.load();
    // A change on disk starts a quiet reload of the clean tab...
    m.state.hold = true;
    m.state.content = 'two\n';
    m.state.version = 'v2';
    doc.diskChanged('v2');
    await vi.waitFor(() => expect(m.pending).toHaveLength(1));
    // ...the owner types, and the link drops before it answers.
    doc.edit('mine\n');
    m.pending.shift()!.reject(new RequestError('DISCONNECTED', 'Connection dropped'));
    await settle();
    expect(doc.status).toBe('ready');
    expect(String(doc.text)).toBe('mine\n');
    expect(doc.dirty).toBe(true);
    // Back: the file is checked, the edits stay, and the newer file shows the bar.
    m.state.hold = false;
    await doc.reconnected();
    expect(String(doc.text)).toBe('mine\n');
    expect(doc.dirty).toBe(true);
    expect(doc.disk).toBe('changed');
  });

  it("a read still out on the old machine when the chat moves: the new machine's file wins", async () => {
    const old = machine('old\n', 'v-old');
    const now = machine('new\n', 'v-new');
    const doc = docOn(() => old.api);
    old.state.hold = true;
    const first = doc.load();
    await vi.waitFor(() => expect(old.pending).toHaveLength(1));
    doc.moveTo({ api: () => now.api, canFormat: () => false });
    old.pending.shift()!.resolve();
    await first;
    await vi.waitFor(() => expect(String(doc.text)).toBe('new\n'));
    expect(doc.version).toBe('v-new');
    expect(doc.status).toBe('ready');
    doc.edit('mine\n');
    expect(await doc.save()).toBe(true);
    expect(now.state.content).toBe('mine\n');
    expect(old.calls('files.write')).toEqual([]);
  });

  it('a check that answers after a save and more typing raises no false Changed on disk', async () => {
    const m = machine('one\n', 'v1');
    const doc = docOn(() => m.api);
    await doc.load();
    m.state.hold = true;
    const checking = doc.revalidate();
    await vi.waitFor(() => expect(m.pending).toHaveLength(1));
    m.state.hold = false;
    doc.edit('two\n');
    expect(await doc.save()).toBe(true);
    doc.edit('three\n');
    // The check's answer: the file before the save.
    m.pending.shift()!.resolve();
    await checking;
    expect(doc.disk).toBe('same');
    expect(String(doc.text)).toBe('three\n');
    expect(doc.dirty).toBe(true);
  });

  it('checks never pile up: one at a time, and at most one more after it', async () => {
    const m = machine('one\n', 'v1');
    const doc = docOn(() => m.api);
    await doc.load();
    const reads = () => m.calls('files.read').length;
    const before = reads();
    m.state.hold = true;
    const all = [doc.revalidate(), doc.revalidate(), doc.reconnected(), doc.revalidate()];
    await vi.waitFor(() => expect(m.pending).toHaveLength(1));
    m.state.hold = false;
    m.pending.shift()!.resolve();
    await Promise.all(all);
    expect(reads() - before).toBe(2);
  });

  it("a diff's new side is read once at a time too", async () => {
    const m = machine('one\n', 'v1');
    const diff = new DiffDoc({ api: () => m.api, sessionId: 's1', path: 'a.ts', source: 'edited' });
    await diff.load();
    const before = m.calls('files.read').length;
    m.state.hold = true;
    const all = [diff.reloadCurrent(), diff.reloadCurrent(), diff.reconnected()];
    await vi.waitFor(() => expect(m.pending).toHaveLength(1));
    m.state.hold = false;
    m.pending.shift()!.resolve();
    await Promise.all(all);
    expect(m.calls('files.read').length - before).toBe(2);
  });
});
