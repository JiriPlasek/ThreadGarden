/**
 * What Processes remembers in `threadgarden.db`: the commands a folder saved
 * and the runs (live or ended) the Processes list shows again after a restart.
 * The tables are made by a migration step (`PROCESS_TABLES`).
 */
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

export class ProcessStore {
  constructor(
    private readonly raw: DatabaseSync,
    private readonly platform: NodeJS.Platform,
  ) {}

  commands(folder: string): SavedCommand[] {
    const rows = this.raw
      .prepare('SELECT id, name, command FROM process_commands WHERE folder_key = ? ORDER BY name')
      .all(folderKey(folder, this.platform)) as CommandRow[];
    return rows.map(toSaved);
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
    this.raw
      .prepare(
        'INSERT INTO process_commands (id, folder_key, folder, name, command, at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, key, folder, c.name, c.command, at);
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
    const rows = this.raw
      .prepare('SELECT run_json FROM process_runs ORDER BY at')
      .all() as { run_json: string }[];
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
