/**
 * What coordinator threads remember in `threadgarden.db`: each thread's row,
 * the coordinators no automatic message may go to, and the reports not sent
 * yet. The tables are made by a migration step (`THREAD_TABLES`).
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ChatPermissionMode, ChatThreadState, ThreadAgent } from '@threadgarden/protocol';

export type ThreadRow = {
  sessionId: string;
  coordinatorId: string;
  /** Its place in the plan. */
  position: number;
  title: string;
  task: string;
  agent: ThreadAgent;
  /** The approved starting effort, or the provider's default. */
  effort: string | null;
  permissionMode: ChatPermissionMode;
  state: ChatThreadState;
  branch: string;
  base: string;
  repo: string;
  dir: string;
  cwd: string;
  projectId: string;
  worktree: 'present' | 'removed';
  archiveBranch: 'kept' | 'removed' | null;
  messagesLeft: number;
  ownerStopped: boolean;
  error: string | null;
  /** A follow-up waiting for a free place. */
  nextMessage: string | null;
  /** Who started the turn now running. */
  turnBy: 'coordinator' | 'owner' | null;
};

export type PendingReport = { id: number; sessionId: string; wake: boolean; text: string };

/** Each field's column in `chat_threads`. */
const COLUMNS: Record<keyof ThreadRow, string> = {
  sessionId: 'session_id',
  coordinatorId: 'coordinator_id',
  position: 'position',
  title: 'title',
  task: 'task',
  agent: 'agent',
  effort: 'effort',
  permissionMode: 'permission_mode',
  state: 'state',
  branch: 'branch',
  base: 'base',
  repo: 'repo',
  dir: 'dir',
  cwd: 'cwd',
  projectId: 'project_id',
  worktree: 'worktree',
  archiveBranch: 'archive_branch',
  messagesLeft: 'messages_left',
  ownerStopped: 'owner_stopped',
  error: 'error',
  nextMessage: 'next_message',
  turnBy: 'turn_by',
};

const FIELDS = Object.keys(COLUMNS) as (keyof ThreadRow)[];

const SELECT = `SELECT ${FIELDS.map((f) => `${COLUMNS[f]} AS ${f}`).join(', ')} FROM chat_threads`;

/** SQLite has no booleans. */
const toSql = (v: ThreadRow[keyof ThreadRow]): SQLInputValue =>
  typeof v === 'boolean' ? Number(v) : v;

const toRow = (r: unknown): ThreadRow => {
  const row = r as Omit<ThreadRow, 'ownerStopped'> & { ownerStopped: number };
  return { ...row, ownerStopped: row.ownerStopped !== 0 };
};

export class ThreadStore {
  constructor(private readonly raw: DatabaseSync) {}

  /**
   * A plan's threads, all of them or none. An older row with the same path
   * must lose its folder so archiving it can't remove the new one's folder.
   */
  add(rows: ThreadRow[]): void {
    const insert = this.raw.prepare(
      `INSERT INTO chat_threads (${FIELDS.map((f) => COLUMNS[f]).join(', ')})
       VALUES (${FIELDS.map(() => '?').join(', ')})`,
    );
    const lost = this.raw.prepare(
      "UPDATE chat_threads SET worktree = 'removed' WHERE dir = ? AND dir <> ''",
    );
    this.transaction(() => {
      for (const row of rows) {
        lost.run(row.dir);
        insert.run(...FIELDS.map((f) => toSql(row[f])));
      }
    });
  }

  get(sessionId: string): ThreadRow | undefined {
    const r = this.raw.prepare(`${SELECT} WHERE session_id = ?`).get(sessionId);
    return r && toRow(r);
  }

  /** A coordinator's threads in plan order. */
  of(coordinatorId: string): ThreadRow[] {
    return this.raw
      .prepare(`${SELECT} WHERE coordinator_id = ? ORDER BY position`)
      .all(coordinatorId)
      .map(toRow);
  }

  /** Read the whole plan's archive markers at once, independently of folder removal. */
  archivedOf(coordinatorId: string): Set<string> {
    const rows = this.raw
      .prepare(
        `SELECT t.session_id FROM chat_threads t JOIN chat_buckets b ON b.session_id = t.session_id
         WHERE t.coordinator_id = ? AND b.bucket = 'archived'`,
      )
      .all(coordinatorId);
    return new Set(rows.map((row) => row.session_id as string));
  }

  /** Whether there is any thread at all. */
  any(): boolean {
    return !!this.raw.prepare('SELECT 1 FROM chat_threads LIMIT 1').get();
  }

  /** The threads among `ids`, and those of the coordinators among them, in plan order. */
  about(ids: readonly string[]): ThreadRow[] {
    const json = JSON.stringify(ids);
    return this.raw
      .prepare(
        `${SELECT} WHERE session_id IN (SELECT value FROM json_each(?))
           OR coordinator_id IN (SELECT value FROM json_each(?))
         ORDER BY coordinator_id, position`,
      )
      .all(json, json)
      .map(toRow);
  }

  all(): ThreadRow[] {
    return this.raw.prepare(`${SELECT} ORDER BY coordinator_id, position`).all().map(toRow);
  }

  update(sessionId: string, patch: Partial<ThreadRow>): void {
    const fields = FIELDS.filter((f) => patch[f] !== undefined);
    if (fields.length === 0) return;
    this.raw
      .prepare(
        `UPDATE chat_threads SET ${fields.map((f) => `${COLUMNS[f]} = ?`).join(', ')}
         WHERE session_id = ?`,
      )
      .run(...fields.map((f) => toSql(patch[f]!)), sessionId);
  }

  /**
   * A thread's turn is over: what that changes and the report of it, both or
   * neither. A report that wakes nobody replaces the thread's last such one.
   */
  endTurn(
    sessionId: string,
    patch: Partial<ThreadRow>,
    report?: Pick<PendingReport, 'wake' | 'text'>,
  ): void {
    const row = this.get(sessionId);
    if (!row) return;
    this.transaction(() => {
      this.update(sessionId, patch);
      if (!report) return;
      if (!report.wake) {
        this.raw
          .prepare('DELETE FROM chat_thread_reports WHERE session_id = ? AND wake = 0')
          .run(sessionId);
      }
      this.addReport(row.coordinatorId, { sessionId, ...report });
    });
  }

  /** The thread's turn was cut off: its state and the report of it, both or neither. */
  interrupt(sessionId: string, report?: Pick<PendingReport, 'wake' | 'text'>): void {
    this.endTurn(sessionId, { state: 'interrupted', turnBy: null }, report);
  }

  /** No automatic message goes to a held coordinator until the owner writes to it. */
  held(coordinatorId: string): boolean {
    return !!this.raw
      .prepare('SELECT 1 FROM chat_thread_holds WHERE coordinator_id = ?')
      .get(coordinatorId);
  }

  setHeld(coordinatorId: string, held: boolean): void {
    this.raw
      .prepare(
        held
          ? 'INSERT OR IGNORE INTO chat_thread_holds (coordinator_id) VALUES (?)'
          : 'DELETE FROM chat_thread_holds WHERE coordinator_id = ?',
      )
      .run(coordinatorId);
  }

  addReport(coordinatorId: string, r: Omit<PendingReport, 'id'>): void {
    this.raw
      .prepare(
        'INSERT INTO chat_thread_reports (coordinator_id, session_id, wake, text) VALUES (?, ?, ?, ?)',
      )
      .run(coordinatorId, r.sessionId, Number(r.wake), r.text);
  }

  /**
   * Reports that were taken wait again, in their old places. Not one the thread
   * has a newer such report for (see `endTurn`), nor one of a deleted thread.
   */
  returnReports(coordinatorId: string, reports: readonly PendingReport[]): void {
    const add = this.raw.prepare(
      `INSERT OR IGNORE INTO chat_thread_reports (id, coordinator_id, session_id, wake, text)
       SELECT @id, @coordinator, @thread, @wake, @text
       WHERE EXISTS (SELECT 1 FROM chat_threads WHERE session_id = @thread)
         AND (@wake = 1 OR NOT EXISTS (SELECT 1 FROM chat_thread_reports
              WHERE session_id = @thread AND wake = 0 AND id > @id))`,
    );
    this.transaction(() => {
      for (const r of reports) {
        add.run({
          '@id': r.id,
          '@coordinator': coordinatorId,
          '@thread': r.sessionId,
          '@wake': Number(r.wake),
          '@text': r.text,
        });
      }
    });
  }

  /** The reports waiting for a coordinator, oldest first. */
  reports(coordinatorId: string): PendingReport[] {
    const rows = this.raw
      .prepare(
        `SELECT id, session_id AS sessionId, wake, text FROM chat_thread_reports
         WHERE coordinator_id = ? ORDER BY id`,
      )
      .all(coordinatorId) as { id: number; sessionId: string; wake: number; text: string }[];
    return rows.map((r) => ({ ...r, wake: r.wake !== 0 }));
  }

  /** Forgets reports that were sent, or replaced. */
  takeReports(ids: number[]): void {
    const take = this.raw.prepare('DELETE FROM chat_thread_reports WHERE id = ?');
    this.transaction(() => {
      for (const id of ids) take.run(id);
    });
  }

  /**
   * The chat was deleted: a thread's row and unsent reports go, as do a
   * coordinator's hold and the reports waiting for it. A deleted coordinator's
   * threads keep their rows, which know their folders and branches.
   */
  remove(sessionId: string): void {
    this.transaction(() => {
      this.raw.prepare('DELETE FROM chat_threads WHERE session_id = ?').run(sessionId);
      this.raw
        .prepare('DELETE FROM chat_thread_reports WHERE session_id = ? OR coordinator_id = ?')
        .run(sessionId, sessionId);
      this.setHeld(sessionId, false);
    });
  }

  private transaction(run: () => void): void {
    this.raw.exec('BEGIN');
    try {
      run();
      this.raw.exec('COMMIT');
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
  }
}
