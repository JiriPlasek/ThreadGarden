import { DatabaseSync } from 'node:sqlite';
import type { ProcessRun } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { ServiceError } from '../../src/errors.js';
import { migrate } from '../../src/history/migrations.js';
import { ProcessStore, folderKey } from '../../src/processes/store.js';

const open = (platform: NodeJS.Platform = 'linux') => {
  const raw = new DatabaseSync(':memory:');
  migrate(raw);
  return { raw, store: new ProcessStore(raw, platform) };
};

const run = (key: string, over: Partial<ProcessRun> = {}): ProcessRun => ({
  runId: `r-${key}`,
  key,
  name: 'dev',
  command: 'pnpm dev',
  runFolder: '/p/app',
  entry: { kind: 'saved', id: 'c1' },
  cols: 80,
  rows: 24,
  startedAt: 1,
  state: 'running',
  ...over,
});

describe('ProcessStore agent access', () => {
  it('persists only an explicit grant for the exact folder and can revoke it', () => {
    const { raw, store } = open();
    expect(store.agentEnabled('/work')).toBe(false);
    store.setAgentAccess('/work', true);
    const reopened = new ProcessStore(raw, 'linux');
    expect(reopened.agentEnabled('/work/')).toBe(true);
    expect(reopened.agentEnabled('/work/another')).toBe(false);
    expect(reopened.agentEnabled('/other')).toBe(false);
    reopened.setAgentAccess('/work', false);
    expect(store.agentEnabled('/work')).toBe(false);
  });

  it('follows Windows folder matching', () => {
    const { store } = open('win32');
    store.setAgentAccess('/Work', true);
    expect(store.agentEnabled('/work')).toBe(true);
  });
});

describe('ProcessStore commands', () => {
  it('saves and lists by name', () => {
    const { store } = open();
    const b = store.saveCommand('/p/app', { name: 'b', command: 'echo b' });
    store.saveCommand('/p/app', { name: 'a', command: 'echo a' });
    expect(store.commands('/p/app').map((c) => c.name)).toEqual(['a', 'b']);
    expect(store.command('/p/app', b.id)).toEqual(b);
    expect(b.kind).toBe('saved');
  });

  it('edits a command by id, refuses a taken name, allows it in another folder', () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'echo a' });
    store.saveCommand('/p/app', { name: 'b', command: 'echo b' });
    const edited = store.saveCommand('/p/app', { id: a.id, name: 'a', command: 'echo A' });
    expect(edited).toEqual({ ...a, command: 'echo A' });
    expect(store.commands('/p/app')).toHaveLength(2);
    let err: unknown;
    try {
      store.saveCommand('/p/app', { name: 'a', command: 'x' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).code).toBe('NAME_TAKEN');
    expect((err as ServiceError).message).toBe('a is already a command here.');
    expect(() => store.saveCommand('/p/app', { id: a.id, name: 'b', command: 'x' })).toThrow(
      /already a command/,
    );
    expect(() => store.saveCommand('/p/other', { name: 'a', command: 'x' })).not.toThrow();
  });

  it('does not edit a command of another folder', () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    const o = store.saveCommand('/p/other', { id: a.id, name: 'z', command: 'y' });
    expect(o.id).not.toBe(a.id);
    expect(store.command('/p/app', a.id)?.name).toBe('a');
  });

  it('deletes', () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    expect(store.deleteCommand('/p/other', a.id)).toBe(false);
    expect(store.deleteCommand('/p/app', a.id)).toBe(true);
    expect(store.deleteCommand('/p/app', a.id)).toBe(false);
    expect(store.command('/p/app', a.id)).toBeUndefined();
  });

  it('shares commands between cases of a path on win32 only', () => {
    const w = open('win32').store;
    w.saveCommand('C:\\P\\App', { name: 'a', command: 'x' });
    expect(w.commands('c:\\p\\app')).toHaveLength(1);
    expect(folderKey('C:\\P\\App', 'win32')).toBe('c:\\p\\app');
    const l = open('linux').store;
    l.saveCommand('/P/App', { name: 'a', command: 'x' });
    expect(l.commands('/p/app')).toHaveLength(0);
  });
});

describe('ProcessStore order', () => {
  const names = (store: ProcessStore) => store.commands('/p/app').map((c) => c.name);

  it('orders the commands as given; the ones left out follow in their order', () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'echo a' });
    const b = store.saveCommand('/p/app', { name: 'b', command: 'echo b' });
    const c = store.saveCommand('/p/app', { name: 'c', command: 'echo c' });
    store.orderCommands('/p/app', [c.id, a.id]);
    expect(names(store)).toEqual(['c', 'a', 'b']);
    store.orderCommands('/p/app', [b.id]);
    expect(names(store)).toEqual(['b', 'c', 'a']);
  });

  it('puts a new command last once an order is set; A to Z before that', () => {
    const { store } = open();
    store.saveCommand('/p/app', { name: 'm', command: 'x' });
    store.saveCommand('/p/app', { name: 'b', command: 'x' });
    expect(names(store)).toEqual(['b', 'm']);
    const m = store.commands('/p/app').find((c) => c.name === 'm')!;
    store.orderCommands('/p/app', [m.id]);
    store.saveCommand('/p/app', { name: 'a', command: 'x' });
    expect(names(store)).toEqual(['m', 'b', 'a']);
  });

  it('keeps a command in its place when it is edited', () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    const b = store.saveCommand('/p/app', { name: 'b', command: 'x' });
    store.orderCommands('/p/app', [b.id, a.id]);
    store.saveCommand('/p/app', { id: b.id, name: 'b', command: 'y' });
    expect(names(store)).toEqual(['b', 'a']);
  });

  it("refuses an id that isn't this folder's, and changes nothing", () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    const b = store.saveCommand('/p/app', { name: 'b', command: 'x' });
    const other = store.saveCommand('/p/other', { name: 'o', command: 'x' });
    expect(() => store.orderCommands('/p/app', [b.id, other.id])).toThrow(ServiceError);
    expect(() => store.orderCommands('/p/app', [b.id, b.id])).toThrow(ServiceError);
    expect(names(store)).toEqual(['a', 'b']);
    void a;
  });

  it('adds its column to a database made before it', () => {
    const raw = new DatabaseSync(':memory:');
    migrate(raw);
    raw
      .prepare(
        "INSERT INTO process_commands (id, folder_key, folder, name, command, at) VALUES ('x', '/p/app', '/p/app', 'old', 'echo', 1)",
      )
      .run();
    const store = new ProcessStore(raw, 'linux');
    expect(store.commands('/p/app').map((c) => c.name)).toEqual(['old']);
    const n = store.saveCommand('/p/app', { name: 'new', command: 'x' });
    store.orderCommands('/p/app', [n.id]);
    expect(store.commands('/p/app').map((c) => c.name)).toEqual(['new', 'old']);
  });
});

describe('ProcessStore runs', () => {
  it('putRun replaces by key, dropRun removes', () => {
    const { store } = open();
    store.putRun(run('k1'));
    store.putRun(run('k1', { state: 'ended', endReason: 'exit', exitCode: 0, endedAt: 2 }));
    store.putRun(run('k2'));
    expect(store.runs()).toHaveLength(2);
    expect(store.runs().find((r) => r.key === 'k1')?.state).toBe('ended');
    store.dropRun('k1');
    expect(store.runs().map((r) => r.key)).toEqual(['k2']);
  });

  it('skips damaged rows', () => {
    const { raw, store } = open();
    store.putRun(run('k1'));
    raw.prepare("INSERT INTO process_runs (key, run_json, at) VALUES ('bad', '{nope', 1)").run();
    raw.prepare("INSERT INTO process_runs (key, run_json, at) VALUES ('odd', '{}', 1)").run();
    expect(store.runs().map((r) => r.key)).toEqual(['k1']);
  });
});
