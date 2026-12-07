/**
 * What files in a chat remembers in `threadgarden.db`: the commit each chat
 * started from (for "Changed since this chat started") and the content of a
 * file before the chat's first edit to it (a diff's baseline), both kept
 * across restarts. The tables are made by a migration step (`FILE_TABLES`).
 */
import type { DatabaseSync } from 'node:sqlite';

/**
 * `file_starts`: the commit checked out when the service first saw the chat
 * (null: the folder was not a git repo then), and when.
 * `file_baselines`: a file before the chat's first edit to it, by the chat and
 * the file's project path (`path_key`: lower-cased where the OS ignores
 * case). `kind` is `text` or `binary` (bytes in `content`) or `absent` (the
 * file didn't exist). `source`: `record` (what the agent reported as the
 * original), `snapshot` (read by the service when it saw the edit start).
 */
export const FILE_TABLES = `
  CREATE TABLE IF NOT EXISTS file_starts (
    session_id TEXT PRIMARY KEY,
    commit_id TEXT,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS file_baselines (
    session_id TEXT NOT NULL,
    path_key TEXT NOT NULL,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    content BLOB,
    source TEXT NOT NULL,
    tool_use_id TEXT,
    at INTEGER NOT NULL,
    PRIMARY KEY (session_id, path_key)
  );
`;

export type StartRow = { commit: string | null; at: number };
export type BaselineKind = 'text' | 'binary' | 'absent';
export type BaselineRow = {
  path: string;
  kind: BaselineKind;
  content: Buffer | null;
  source: 'record' | 'snapshot';
  toolUseId: string | null;
  at: number;
};

export type BaselineInfo = Omit<BaselineRow, 'path' | 'content'> & { size: number | null };

type RawBaseline = {
  path: string;
  kind: string;
  content: Uint8Array | null;
  source: string;
  tool_use_id: string | null;
  at: number;
};

export class FilesStore {
  constructor(private readonly raw: DatabaseSync) {}

  start(sessionId: string): StartRow | undefined {
    const r = this.raw
      .prepare('SELECT commit_id, at FROM file_starts WHERE session_id = ?')
      .get(sessionId) as { commit_id: string | null; at: number } | undefined;
    return r && { commit: r.commit_id, at: r.at };
  }

  setStart(sessionId: string, commit: string | null, at: number): void {
    this.raw
      .prepare(
        `INSERT INTO file_starts (session_id, commit_id, at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET commit_id = excluded.commit_id, at = excluded.at`,
      )
      .run(sessionId, commit, at);
  }

  baseline(sessionId: string, pathKey: string): BaselineRow | undefined {
    const r = this.raw
      .prepare(
        `SELECT path, kind, content, source, tool_use_id, at FROM file_baselines
         WHERE session_id = ? AND path_key = ?`,
      )
      .get(sessionId, pathKey) as RawBaseline | undefined;
    if (!r) return undefined;
    return {
      path: r.path,
      kind: r.kind as BaselineKind,
      content: r.content === null ? null : Buffer.from(r.content),
      source: r.source === 'record' ? 'record' : 'snapshot',
      toolUseId: r.tool_use_id,
      at: r.at,
    };
  }

  /** A baseline without its content: `size` is the content's length (null: none). */
  baselineInfo(sessionId: string, pathKey: string): BaselineInfo | undefined {
    const r = this.raw
      .prepare(
        `SELECT kind, LENGTH(content) AS size, source, tool_use_id, at FROM file_baselines
         WHERE session_id = ? AND path_key = ?`,
      )
      .get(sessionId, pathKey) as
      | {
          kind: string;
          size: number | null;
          source: string;
          tool_use_id: string | null;
          at: number;
        }
      | undefined;
    if (!r) return undefined;
    return {
      kind: r.kind as BaselineKind,
      size: r.size,
      source: r.source === 'record' ? 'record' : 'snapshot',
      toolUseId: r.tool_use_id,
      at: r.at,
    };
  }

  /** How many baselines the chat has (a cap keeps one chat from filling the database). */
  count(sessionId: string): number {
    const r = this.raw
      .prepare('SELECT COUNT(*) AS n FROM file_baselines WHERE session_id = ?')
      .get(sessionId) as { n: number };
    return r.n;
  }

  /** The bytes the chat's baselines hold (a cap keeps one chat from filling the database). */
  bytes(sessionId: string): number {
    const r = this.raw
      .prepare(
        'SELECT COALESCE(SUM(LENGTH(content)), 0) AS n FROM file_baselines WHERE session_id = ?',
      )
      .get(sessionId) as { n: number };
    return r.n;
  }

  /** Keeps the first baseline of a file; a later one is ignored. */
  addFirst(
    sessionId: string,
    pathKey: string,
    row: Omit<BaselineRow, 'at'> & { at: number },
  ): void {
    this.raw
      .prepare(
        `INSERT OR IGNORE INTO file_baselines
           (session_id, path_key, path, kind, content, source, tool_use_id, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, pathKey, row.path, row.kind, row.content, row.source, row.toolUseId, row.at);
  }

  /** Replaces the baseline taken for the same tool call (a record beats a snapshot). */
  replaceFor(
    sessionId: string,
    pathKey: string,
    row: Omit<BaselineRow, 'at'> & { at: number },
  ): void {
    this.raw
      .prepare(
        `INSERT INTO file_baselines
           (session_id, path_key, path, kind, content, source, tool_use_id, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, path_key) DO UPDATE SET
           kind = excluded.kind, content = excluded.content, source = excluded.source,
           at = excluded.at
         WHERE file_baselines.tool_use_id IS excluded.tool_use_id`,
      )
      .run(sessionId, pathKey, row.path, row.kind, row.content, row.source, row.toolUseId, row.at);
  }

  /** The chat is gone from here: its start and baselines go too. */
  forget(sessionId: string): void {
    this.raw.prepare('DELETE FROM file_starts WHERE session_id = ?').run(sessionId);
    this.raw.prepare('DELETE FROM file_baselines WHERE session_id = ?').run(sessionId);
  }
}
