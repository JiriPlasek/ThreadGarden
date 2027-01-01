import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ThreadStore, type ThreadRow } from '../../src/coordinator/store.js';
import { openDb } from '../../src/history/db.js';
import { migrate } from '../../src/history/migrations.js';
import { tempDb, tempDir } from '../temp.js';

const row = (sessionId: string, over: Partial<ThreadRow> = {}): ThreadRow => ({
  sessionId,
  coordinatorId: 'lead',
  position: 0,
  title: `Title ${sessionId}`,
  task: 'Do it.\nAll of it.',
  agent: 'claude',
  effort: null,
  permissionMode: 'acceptEdits',
  state: 'queued',
  branch: `threads/${sessionId}`,
  base: 'main',
  repo: '/repo',
  dir: `/worktrees/${sessionId}`,
  cwd: `/worktrees/${sessionId}/app`,
  projectId: 'project',
  worktree: 'present',
  archiveBranch: null,
  messagesLeft: 5,
  ownerStopped: false,
  error: null,
  nextMessage: null,
  turnBy: null,
  ...over,
});

/** Every field away from what `row` gives it, the nullable ones filled. */
const changed: Partial<ThreadRow> = {
  agent: 'codex',
  effort: 'xhigh',
  permissionMode: 'bypassPermissions',
  state: 'failed',
  worktree: 'removed',
  archiveBranch: 'kept',
  messagesLeft: 0,
  ownerStopped: true,
  error: 'No folder.',
  nextMessage: 'And the tests.',
  turnBy: 'owner',
};

const store = (): ThreadStore => new ThreadStore(tempDb('tg-threads-').raw);

describe('ThreadStore', () => {
  it('gives rows back by position with every field equal', () => {
    const s = store();
    const second = row('b', { position: 1, ...changed });
    const first = row('a');
    const other = row('c', { coordinatorId: 'other', turnBy: 'coordinator' });
    s.add([second, first, other]);
    expect(s.of('lead')).toEqual([first, second]);
    expect(s.get('b')).toEqual(second);
    expect(s.get('c')).toEqual(other);
    expect(s.get('nobody')).toBeUndefined();
    expect(s.of('nobody')).toEqual([]);
    expect(s.all()).toHaveLength(3);
    expect(s.all()).toEqual(expect.arrayContaining([first, second, other]));
  });

  it('marks a stale row removed when another thread claims its folder', () => {
    const s = store();
    const first = row('a');
    const next = row('b', { dir: first.dir, cwd: first.cwd });
    s.add([first]);
    s.add([next]);
    expect(s.get('a')?.worktree).toBe('removed');
    expect(s.get('b')?.worktree).toBe('present');
  });

  it('adds all of a plan or none of it', () => {
    const s = store();
    s.add([row('a')]);
    expect(() => s.add([row('b'), row('a')])).toThrow();
    expect(s.all()).toEqual([row('a')]);
    s.add([row('b')]);
    expect(s.all()).toHaveLength(2);
  });

  it('updates only the named fields of one row', () => {
    const s = store();
    s.add([row('a'), row('b', { position: 1 })]);
    s.update('a', changed);
    expect(s.get('a')).toEqual(row('a', changed));
    expect(s.get('b')).toEqual(row('b', { position: 1 }));
    s.update('a', { error: null, nextMessage: null, turnBy: null, ownerStopped: false });
    expect(s.get('a')).toEqual(
      row('a', { ...changed, error: null, nextMessage: null, turnBy: null, ownerStopped: false }),
    );
    s.update('a', {});
    expect(s.get('a')?.state).toBe('failed');
  });

  it('marks a thread interrupted together with its report, or neither', () => {
    const { raw } = tempDb('tg-threads-');
    const s = new ThreadStore(raw);
    const running = row('a', { state: 'working', turnBy: 'coordinator' });
    s.add([running, row('b', { position: 1, state: 'needsYou' })]);
    s.addReport('lead', { sessionId: 'a', wake: false, text: 'Before.' });
    for (const write of ['INSERT ON chat_thread_reports', 'UPDATE ON chat_threads']) {
      raw.exec(`CREATE TRIGGER full BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'full'); END`);
      expect(() => s.interrupt('a', { wake: true, text: 'Cut off.' })).toThrow('full');
      raw.exec('DROP TRIGGER full');
      expect(s.get('a')).toEqual(running);
      expect(s.reports('lead').map((r) => r.text)).toEqual(['Before.']);
    }
    s.interrupt('a', { wake: true, text: 'Cut off.' });
    s.interrupt('b');
    expect(s.get('a')).toEqual({ ...running, state: 'interrupted', turnBy: null });
    expect(s.get('b')?.state).toBe('interrupted');
    expect(s.reports('lead')).toMatchObject([
      { sessionId: 'a', wake: false, text: 'Before.' },
      { sessionId: 'a', wake: true, text: 'Cut off.' },
    ]);
  });

  it('ends a turn together with its report, or neither', () => {
    const { raw } = tempDb('tg-threads-');
    const s = new ThreadStore(raw);
    const running = row('a', { state: 'working', turnBy: 'coordinator' });
    s.add([running, row('b', { position: 1 })]);
    s.addReport('lead', { sessionId: 'a', wake: true, text: 'Asked.' });
    s.addReport('lead', { sessionId: 'a', wake: false, text: 'Old.' });
    s.addReport('lead', { sessionId: 'b', wake: false, text: 'Of another.' });
    raw.exec(
      "CREATE TRIGGER full BEFORE INSERT ON chat_thread_reports BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    const end = () => s.endTurn('a', { state: 'ready' }, { wake: false, text: 'New.' });
    expect(end).toThrow('full');
    raw.exec('DROP TRIGGER full');
    expect(s.get('a')).toEqual(running);
    expect(s.reports('lead').map((r) => r.text)).toEqual(['Asked.', 'Old.', 'Of another.']);
    end();
    expect(s.get('a')!.state).toBe('ready');
    // One that does not wake replaces only its like.
    expect(s.reports('lead').map((r) => r.text)).toEqual(['Asked.', 'Of another.', 'New.']);
  });

  it('holds a coordinator until the hold is lifted', () => {
    const s = store();
    expect(s.held('lead')).toBe(false);
    s.setHeld('lead', true);
    s.setHeld('lead', true);
    expect(s.held('lead')).toBe(true);
    expect(s.held('other')).toBe(false);
    s.setHeld('lead', false);
    expect(s.held('lead')).toBe(false);
  });

  it('takes only the named reports, also when asked twice', () => {
    const s = store();
    s.addReport('lead', { sessionId: 'a', wake: true, text: 'one' });
    s.addReport('lead', { sessionId: 'b', wake: false, text: 'two' });
    s.addReport('other', { sessionId: 'c', wake: true, text: 'three' });
    const [one, two] = s.reports('lead');
    expect(s.reports('lead')).toEqual([
      { id: expect.any(Number), sessionId: 'a', wake: true, text: 'one' },
      { id: expect.any(Number), sessionId: 'b', wake: false, text: 'two' },
    ]);
    s.takeReports([two!.id]);
    expect(s.reports('lead')).toEqual([one]);
    // A report stored since never gets the id of a taken one.
    s.takeReports([s.reports('other')[0]!.id]);
    const last = s.reports('lead')[0]!.id;
    s.takeReports([last]);
    s.addReport('lead', { sessionId: 'a', wake: true, text: 'four' });
    s.takeReports([two!.id, last]);
    s.takeReports([]);
    expect(s.reports('lead').map((r) => r.text)).toEqual(['four']);
  });

  it('keeps rows, holds and reports over a restart', () => {
    const file = join(tempDir('tg-threads-'), 'db');
    const before = openDb(file);
    const s = new ThreadStore(before.raw);
    s.add([row('a', changed)]);
    s.setHeld('lead', true);
    s.addReport('lead', { sessionId: 'a', wake: true, text: 'done' });
    const reports = s.reports('lead');
    before.close();

    const after = openDb(file);
    const again = new ThreadStore(after.raw);
    expect(again.of('lead')).toEqual([row('a', changed)]);
    expect(again.held('lead')).toBe(true);
    expect(again.reports('lead')).toEqual(reports);
    after.close();
  });

  it("removes a deleted coordinator's hold and reports, and leaves its threads", () => {
    const s = store();
    s.add([row('a'), row('c', { coordinatorId: 'other' })]);
    for (const lead of ['lead', 'other']) {
      s.setHeld(lead, true);
      s.addReport(lead, { sessionId: lead === 'lead' ? 'a' : 'c', wake: true, text: 'done' });
    }
    s.remove('lead');
    s.remove('lead');
    expect(s.held('lead')).toBe(false);
    expect(s.reports('lead')).toEqual([]);
    expect(s.get('a')).toEqual(row('a'));
    expect(s.held('other')).toBe(true);
    expect(s.reports('other')).toHaveLength(1);
  });

  it("removes a deleted thread's row and unsent reports", () => {
    const s = store();
    s.add([row('a'), row('b', { position: 1 })]);
    s.addReport('lead', { sessionId: 'a', wake: true, text: 'one' });
    s.addReport('lead', { sessionId: 'b', wake: true, text: 'two' });
    s.setHeld('lead', true);
    s.remove('a');
    s.remove('a');
    expect(s.of('lead')).toEqual([row('b', { position: 1 })]);
    expect(s.reports('lead').map((r) => r.text)).toEqual(['two']);
    expect(s.held('lead')).toBe(true);
  });

  it('upgrades a threads database without losing its rows', () => {
    const { raw } = tempDb('tg-threads-');
    const s = new ThreadStore(raw);
    s.add([row('a')]);
    raw.exec('ALTER TABLE chat_threads DROP COLUMN archive_branch');
    raw.exec('ALTER TABLE chat_threads DROP COLUMN effort');
    migrate(raw);
    expect(s.get('a')).toEqual(row('a'));
  });

  it('has its tables even when another build used its step number first', () => {
    const db = tempDb('tg-threads-');
    db.raw.exec(
      'DROP TABLE chat_threads; DROP TABLE chat_thread_holds; DROP TABLE chat_thread_reports',
    );
    migrate(db.raw);
    const s = new ThreadStore(db.raw);
    s.add([row('a')]);
    s.setHeld('lead', true);
    s.addReport('lead', { sessionId: 'a', wake: true, text: 'done' });
    expect(s.of('lead')).toEqual([row('a')]);
  });
});
