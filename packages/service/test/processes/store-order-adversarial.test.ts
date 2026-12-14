/** The saved commands' order (`position`) under odd histories: older builds, case, failures. */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ServiceError } from '../../src/errors.js';
import { migrate } from '../../src/history/migrations.js';
import { ProcessStore } from '../../src/processes/store.js';

const open = (platform: NodeJS.Platform = 'linux') => {
  const raw = new DatabaseSync(':memory:');
  migrate(raw);
  return { raw, store: new ProcessStore(raw, platform) };
};
const names = (store: ProcessStore, folder = '/p/app') => store.commands(folder).map((c) => c.name);

/** A command as an older build adds it: no position. */
const oldInsert = (raw: DatabaseSync, id: string, name: string, folder = '/p/app') =>
  raw
    .prepare(
      'INSERT INTO process_commands (id, folder_key, folder, name, command, at) VALUES (?, ?, ?, ?, ?, 1)',
    )
    .run(id, folder, folder, name, 'echo');

describe('ProcessStore order: adversarial', () => {
  it('opening the store twice on one database adds the column once', () => {
    const { raw } = open();
    expect(() => new ProcessStore(raw, 'linux')).not.toThrow();
    const cols = (raw.prepare('PRAGMA table_info(process_commands)').all() as { name: string }[])
      .map((c) => c.name)
      .filter((n) => n === 'position');
    expect(cols).toEqual(['position']);
  });

  it('a delete leaves a gap; the next new command still goes last', () => {
    const { store } = open();
    const ids = ['a', 'b', 'c'].map((n) => store.saveCommand('/p/app', { name: n, command: n }).id);
    store.orderCommands('/p/app', [ids[2]!, ids[1]!, ids[0]!]);
    store.deleteCommand('/p/app', ids[1]!);
    store.saveCommand('/p/app', { name: 'aa', command: 'x' });
    expect(names(store)).toEqual(['c', 'a', 'aa']);
    store.deleteCommand('/p/app', store.commands('/p/app').find((c) => c.name === 'aa')!.id);
    store.saveCommand('/p/app', { name: 'z', command: 'x' });
    expect(names(store)).toEqual(['c', 'a', 'z']);
  });

  it('once every command is deleted, new ones sort A to Z again', () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    store.orderCommands('/p/app', [a.id]);
    store.deleteCommand('/p/app', a.id);
    store.saveCommand('/p/app', { name: 'm', command: 'x' });
    store.saveCommand('/p/app', { name: 'b', command: 'x' });
    expect(names(store)).toEqual(['b', 'm']);
  });

  it('a rename by the panel keeps the place', () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    const b = store.saveCommand('/p/app', { name: 'b', command: 'x' });
    store.orderCommands('/p/app', [b.id, a.id]);
    store.saveCommand('/p/app', { id: b.id, name: 'zzz', command: 'x' });
    expect(names(store)).toEqual(['zzz', 'a']);
  });

  it("an older build's command among ordered ones sorts after them, and ordering takes it in", () => {
    const { raw, store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    const b = store.saveCommand('/p/app', { name: 'b', command: 'x' });
    store.orderCommands('/p/app', [b.id, a.id]);
    oldInsert(raw, 'old', 'old');
    expect(names(store)).toEqual(['b', 'a', 'old']);
    store.orderCommands('/p/app', ['old']);
    expect(names(store)).toEqual(['old', 'b', 'a']);
  });

  it('a new command goes last even after an older build added one without a position', () => {
    const { raw, store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    store.orderCommands('/p/app', [a.id]);
    oldInsert(raw, 'old', 'old');
    store.saveCommand('/p/app', { name: 'new', command: 'x' });
    // Was a bug (fixed): the design says a new command goes last (max(position) + 1), but a null-position
    // command (left by an older build, e.g. after a downgrade and upgrade) sorts after every
    // positioned one, so "new" lands before "old". Store: saveCommand's MAX(position) + 1,
    // with `ORDER BY position IS NULL, position, name`. Low impact: only after a downgrade.
    expect(names(store)).toEqual(['a', 'old', 'new']);
  });

  it('win32: two spellings of one folder share the order', () => {
    const { store } = open('win32');
    const a = store.saveCommand('C:\\Proj', { name: 'a', command: 'x' });
    const b = store.saveCommand('c:\\proj', { name: 'b', command: 'x' });
    store.orderCommands('C:\\PROJ', [b.id, a.id]);
    expect(names(store, 'c:\\Proj')).toEqual(['b', 'a']);
    const c = store.saveCommand('C:\\proj', { name: 'c', command: 'x' });
    expect(names(store, 'C:\\Proj')).toEqual(['b', 'a', 'c']);
    expect(() => store.saveCommand('C:\\PROJ', { name: 'c', command: 'y' })).toThrow(ServiceError);
    void c;
  });

  it('linux: another case of a folder is another folder; its ids are refused', () => {
    const { store } = open('linux');
    const a = store.saveCommand('/p/App', { name: 'a', command: 'x' });
    store.saveCommand('/p/app', { name: 'b', command: 'x' });
    expect(() => store.orderCommands('/p/app', [a.id])).toThrow(ServiceError);
  });

  it('an unknown id refuses and changes nothing, even after valid ones', () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    const b = store.saveCommand('/p/app', { name: 'b', command: 'x' });
    store.orderCommands('/p/app', [b.id, a.id]);
    expect(() => store.orderCommands('/p/app', [a.id, 'nope'])).toThrow(ServiceError);
    expect(names(store)).toEqual(['b', 'a']);
  });

  it('an empty order fixes the current order without changing it', () => {
    const { store } = open();
    store.saveCommand('/p/app', { name: 'b', command: 'x' });
    store.saveCommand('/p/app', { name: 'a', command: 'x' });
    store.orderCommands('/p/app', []);
    store.saveCommand('/p/app', { name: '0', command: 'x' });
    expect(names(store)).toEqual(['a', 'b', '0']);
  });

  it('ordering an empty folder does nothing and throws nothing', () => {
    const { store } = open();
    expect(() => store.orderCommands('/p/none', [])).not.toThrow();
    expect(() => store.orderCommands('/p/none', ['x'])).toThrow(ServiceError);
  });

  it('a failure in the middle rolls the whole order back, and the store still works', () => {
    const { raw, store } = open();
    const ids = ['a', 'b', 'c'].map((n) => store.saveCommand('/p/app', { name: n, command: n }).id);
    store.orderCommands('/p/app', [ids[2]!, ids[1]!, ids[0]!]);
    raw.exec(`CREATE TRIGGER no_b BEFORE UPDATE OF position ON process_commands
      WHEN NEW.name = 'b' BEGIN SELECT RAISE(ABORT, 'nope'); END`);
    expect(() => store.orderCommands('/p/app', [ids[0]!, ids[2]!, ids[1]!])).toThrow(/nope/);
    expect(names(store)).toEqual(['c', 'b', 'a']);
    expect(raw.isTransaction).toBe(false);
    raw.exec('DROP TRIGGER no_b');
    store.orderCommands('/p/app', [ids[0]!]);
    expect(names(store)).toEqual(['a', 'c', 'b']);
  });

  it("another folder's positions are untouched by an order", () => {
    const { store } = open();
    const x = store.saveCommand('/p/other', { name: 'x', command: 'x' });
    const y = store.saveCommand('/p/other', { name: 'y', command: 'x' });
    store.orderCommands('/p/other', [y.id, x.id]);
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    store.orderCommands('/p/app', [a.id]);
    expect(names(store, '/p/other')).toEqual(['y', 'x']);
    // A new command of /p/app goes after /p/app's own, not after /p/other's.
    store.saveCommand('/p/app', { name: 'b', command: 'x' });
    expect(names(store)).toEqual(['a', 'b']);
  });

  it('an id of this folder edited with the name of another of its commands is refused', () => {
    const { store } = open();
    const a = store.saveCommand('/p/app', { name: 'a', command: 'x' });
    store.saveCommand('/p/app', { name: 'b', command: 'x' });
    expect(() => store.saveCommand('/p/app', { id: a.id, name: 'b', command: 'y' })).toThrow(
      ServiceError,
    );
  });
});
