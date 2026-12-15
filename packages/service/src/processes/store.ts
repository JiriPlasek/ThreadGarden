/**
 * What Processes remembers in `threadgarden.db`: the commands a folder saved
 * and the runs (live or ended) the Processes list shows again after a restart.
 * The tables are made by a migration step (`PROCESS_TABLES`).
 */
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  PROCESS_ERRORS,
  ProcessRunSchema,
  type ProcessRun,
  type SavedCommand,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';

/**
 * `process_commands`: a folder's saved commands, by the folder's key (`folder`
 * keeps the path as given). A name is unique in a folder.
 * `process_runs`: one run per entry per run folder (`key`), as JSON.
 */
export const PROCESS_TABLES = `
  CREATE TABLE IF NOT EXISTS process_commands (
    id TEXT PRIMARY KEY,
    folder_key TEXT NOT NULL,
    folder TEXT NOT NULL,
    name TEXT NOT NULL,
    command TEXT NOT NULL,
    at INTEGER NOT NULL,
    UNIQUE (folder_key, name)
  );
  CREATE TABLE IF NOT EXISTS process_agent_access (
    folder_key TEXT PRIMARY KEY
  );
  CREATE TABLE IF NOT EXISTS process_runs (
    key TEXT PRIMARY KEY,
    run_json TEXT NOT NULL,
    at INTEGER NOT NULL
  );
`;

/** A folder's key: its path, lower-cased where the OS ignores case. */
export const folderKey = (abs: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? abs.toLowerCase() : abs;

type CommandRow = { id: string; name: string; command: string };

const toSaved = (r: CommandRow): SavedCommand => ({
  kind: 'saved',
  id: r.id,
  name: r.name,
  command: r.command,
});

/**
 * The saved commands' order (`position`, Claude's `order_processes`): null
 * until an order is set, and those sort by name after the ordered ones.
 * Added here at every open rather than by a counted migration step, so a
 * database of any build since gets it.
 */
const ORDER_COLUMN = 'position';
const ORDERED = `ORDER BY ${ORDER_COLUMN} IS NULL, ${ORDER_COLUMN}, name`;

export class ProcessStore {
  constructor(
    private readonly raw: DatabaseSync,
    private readonly platform: NodeJS.Platform,
  ) {
    const columns = raw.prepare('PRAGMA table_info(process_commands)').all() as { name: string }[];
    if (!columns.some((c) => c.name === ORDER_COLUMN)) {
      raw.exec(`ALTER TABLE process_commands ADD COLUMN ${ORDER_COLUMN} INTEGER`);
    }
  }

  /** Explicit grants only. A parent folder's setting never propagates to child chats. */
  agentEnabled(cwd: string): boolean {
    return !!this.raw
      .prepare('SELECT 1 FROM process_agent_access WHERE folder_key = ?')
      .get(folderKey(resolve(cwd), this.platform));
  }

  setAgentAccess(cwd: string, enabled: boolean): void {
    this.raw
      .prepare(
        enabled
          ? 'INSERT OR IGNORE INTO process_agent_access(folder_key) VALUES (?)'
          : 'DELETE FROM process_agent_access WHERE folder_key = ?',
      )
      .run(folderKey(resolve(cwd), this.platform));
  }

  /** The folder's saved commands in the panel's order. */
  commands(folder: string): SavedCommand[] {
    const rows = this.raw
      .prepare(`SELECT id, name, command FROM process_commands WHERE folder_key = ? ${ORDERED}`)
      .all(folderKey(folder, this.platform)) as CommandRow[];
    return rows.map(toSaved);
  }

  /**
   * Sets the order: `ids` first, as given, then the folder's other commands in
   * their order. An id that isn't this folder's, or one given twice, is refused
   * and nothing changes.
   */
  orderCommands(folder: string, ids: string[]): void {
    const current = this.commands(folder).map((c) => c.id);
    const known = new Set(current);
    if (new Set(ids).size !== ids.length) {
      throw new ServiceError('INVALID_PARAMS', 'A command is named twice.');
    }
    if (ids.some((id) => !known.has(id))) {
      throw new ServiceError('NOT_FOUND', "That command isn't saved here.");
    }
    const first = new Set(ids);
    const order = [...ids, ...current.filter((id) => !first.has(id))];
    const set = this.raw.prepare(`UPDATE process_commands SET ${ORDER_COLUMN} = ? WHERE id = ?`);
    this.raw.exec('BEGIN');
    try {
      order.forEach((id, i) => set.run(i, id));
      this.raw.exec('COMMIT');
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
  }

  command(folder: string, id: string): SavedCommand | undefined {
    const r = this.raw
      .prepare('SELECT id, name, command FROM process_commands WHERE folder_key = ? AND id = ?')
      .get(folderKey(folder, this.platform), id) as CommandRow | undefined;
    return r && toSaved(r);
  }

  /** With an `id` of this folder's, edits that command; otherwise adds one. */
  saveCommand(folder: string, c: { id?: string; name: string; command: string }): SavedCommand {
    const key = folderKey(folder, this.platform);
    const taken = (): ServiceError =>
      new ServiceError(PROCESS_ERRORS.nameTaken, `${c.name} is already a command here.`);
    const clash = this.raw
      .prepare('SELECT id FROM process_commands WHERE folder_key = ? AND name = ?')
      .get(key, c.name) as { id: string } | undefined;
    const editing = c.id !== undefined && this.command(folder, c.id) !== undefined;
    if (clash && !(editing && clash.id === c.id)) throw taken();
    const at = Date.now();
    if (editing) {
      this.raw
        .prepare('UPDATE process_commands SET name = ?, command = ?, at = ? WHERE id = ?')
        .run(c.name, c.command, at, c.id!);
      return { kind: 'saved', id: c.id!, name: c.name, command: c.command };
    }
    const id = randomUUID();
    // Last, once an order is set; else among the others by name. Commands an
    // older build added since (no position) take theirs first, in list order,
    // so the new one really is last.
    let last = this.raw
      .prepare(`SELECT MAX(${ORDER_COLUMN}) AS p FROM process_commands WHERE folder_key = ?`)
      .get(key) as { p: number | null };
    if (last.p !== null) {
      const loose = this.raw
        .prepare(
          `SELECT id FROM process_commands WHERE folder_key = ? AND ${ORDER_COLUMN} IS NULL ORDER BY name`,
        )
        .all(key) as { id: string }[];
      const set = this.raw.prepare(`UPDATE process_commands SET ${ORDER_COLUMN} = ? WHERE id = ?`);
      let p = last.p;
      for (const r of loose) set.run(++p, r.id);
      last = { p };
    }
    this.raw
      .prepare(
        `INSERT INTO process_commands (id, folder_key, folder, name, command, at, ${ORDER_COLUMN}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, key, folder, c.name, c.command, at, last.p === null ? null : last.p + 1);
    return { kind: 'saved', id, name: c.name, command: c.command };
  }

  deleteCommand(folder: string, id: string): boolean {
    const r = this.raw
      .prepare('DELETE FROM process_commands WHERE folder_key = ? AND id = ?')
      .run(folderKey(folder, this.platform), id);
    return Number(r.changes) > 0;
  }

  putRun(run: ProcessRun): void {
    this.raw
      .prepare(
        `INSERT INTO process_runs (key, run_json, at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET run_json = excluded.run_json, at = excluded.at`,
      )
      .run(run.key, JSON.stringify(run), Date.now());
  }

  dropRun(key: string): void {
    this.raw.prepare('DELETE FROM process_runs WHERE key = ?').run(key);
  }

  /** Every kept run; a damaged row is skipped. */
  runs(): ProcessRun[] {
    const rows = this.raw.prepare('SELECT run_json FROM process_runs ORDER BY at').all() as {
      run_json: string;
    }[];
    const out: ProcessRun[] = [];
    for (const r of rows) {
      let json: unknown;
      try {
        json = JSON.parse(r.run_json);
      } catch {
        continue;
      }
      const p = ProcessRunSchema.safeParse(json);
      if (p.success) out.push(p.data);
    }
    return out;
  }
}
