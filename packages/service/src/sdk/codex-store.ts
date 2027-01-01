/** Threadgarden owns the display journal; Codex owns the resumable model context. */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { replaceFileSync } from '../replace-file.js';
import path from 'node:path';
import type { HistoryRevision, SDKMessage, SDKSessionInfo, SessionMessage } from './adapter.js';
import { isCodexSession } from './providers.js';

export type CodexRecord = {
  id: string;
  cwd: string;
  threadId?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  firstPrompt?: string;
  title?: string;
  native?: boolean;
  createdHere?: boolean;
  nativePath?: string;
  historyMode?: string;
  modelProvider?: string;
  home?: string;
  preservePermissions?: boolean;
  /** Started with the thread tools, which Codex then keeps. Absent in older records. */
  threadTools?: boolean;
  /** First version has no marker. Codex stores the tool schema when a chat starts. */
  threadToolsVersion?: 2;
  runtimeVersion?: string;
  contextUsage?: { used: number; max: number };
  createdAt: number;
  updatedAt: number;
};

export class CodexStore {
  private byThread?: Map<string, CodexRecord>;
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private file(id: string, ext: string): string {
    if (!isCodexSession(id)) throw new Error('Invalid Codex session id');
    return path.join(this.dir, `${id}.${ext}`);
  }

  read(id: string): CodexRecord | undefined {
    try {
      return JSON.parse(readFileSync(this.file(id, 'json'), 'utf8')) as CodexRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  save(record: CodexRecord): void {
    const target = this.file(record.id, 'json');
    writeFileSync(`${target}.tmp`, JSON.stringify(record));
    replaceFileSync(`${target}.tmp`, target);
    if (record.threadId) this.byThread?.set(record.threadId, record);
  }

  records(): CodexRecord[] {
    return readdirSync(this.dir)
      .filter((name) => /^codex-[0-9a-f-]{36}\.json$/.test(name))
      .map((name) => this.read(name.slice(0, -5)))
      .filter((record): record is CodexRecord => !!record);
  }

  recordForThread(threadId: string): CodexRecord | undefined {
    this.byThread ??= new Map(
      this.records()
        .filter((record) => record.threadId)
        .map((record) => [record.threadId!, record]),
    );
    return this.byThread.get(threadId);
  }

  append(record: CodexRecord, message: SDKMessage): void {
    appendFileSync(this.file(record.id, 'jsonl'), `${JSON.stringify(message)}\n`);
    record.updatedAt = Date.now();
    this.save(record);
  }

  messages(id: string): SessionMessage[] {
    let text: string;
    try {
      text = readFileSync(this.file(id, 'jsonl'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    // A process killed during append can leave a partial last line.
    return text
      .split('\n')
      .slice(0, -1)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SessionMessage);
  }

  /** Size and modification time of Threadgarden's journal plus Codex's rollout file, if readable. */
  private stats(
    id: string,
  ): { record: CodexRecord; lastModified: number; fileSize: number } | undefined {
    const record = this.read(id);
    if (!record) return undefined;
    let fileSize = 0;
    try {
      fileSize = statSync(this.file(id, 'jsonl')).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    let lastModified = record.updatedAt;
    if (record.nativePath) {
      try {
        const stat = statSync(record.nativePath);
        fileSize += stat.size;
        lastModified = Math.max(lastModified, stat.mtimeMs);
      } catch {
        // Paginated history can exist only in Codex's database; the native listing is authoritative.
      }
    }
    return { record, lastModified, fileSize };
  }

  /**
   * The idle-resume fingerprint (`HistoryRevision`): size and modification time,
   * plus `newestTurn`, the newest turn of the thread (the chat's own runtime's
   * last turn for the checkpoint, Codex's newest listed turn for a fresh read).
   * The turn id is what catches a turn made elsewhere before the reclaim, when
   * the checkpoint's size already includes it, and one a clock step back hides
   * from `updatedAt` in history kept only in Codex's database. Not known: no
   * fingerprint, so the normal handoff check asks.
   */
  revision(id: string, newestTurn: string | undefined): HistoryRevision | undefined {
    if (!newestTurn) return undefined;
    const stats = this.stats(id);
    if (!stats) return undefined;
    return { lastModified: stats.lastModified, fileSize: stats.fileSize, lastTurnId: newestTurn };
  }

  info(id: string): SDKSessionInfo | undefined {
    const stats = this.stats(id);
    if (!stats) return undefined;
    const { record, lastModified, fileSize } = stats;
    return {
      sessionId: id,
      cwd: record.cwd,
      summary: record.firstPrompt?.slice(0, 120) ?? 'Codex chat',
      ...(record.title ? { customTitle: record.title } : {}),
      firstPrompt: record.firstPrompt,
      createdAt: record.createdAt,
      lastModified,
      fileSize,
    };
  }

  list(): SDKSessionInfo[] {
    return this.records()
      .map((record) => this.info(record.id))
      .filter((info): info is SDKSessionInfo => !!info);
  }
}
