/**
 * The service-wide owner of project processes (dev servers and the like): each
 * runs in its own PTY in a run folder, outlives the chats that started it, and
 * is one run per entry per run folder. Output goes only to the connections
 * watching a run; `process.run` and `processes.changed` go to every client.
 * Keystrokes (`input`) go to the PTY and nowhere else: never logged or stored.
 */
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  PROCESS_ERRORS,
  PROCESS_SCROLLBACK_CHARS,
  type EntryRef,
  type EventMsg,
  type ProcessList,
  type ProcessRun,
  type ProcessView,
  type SavedCommand,
  type ScriptEntry,
  type ShellSize,
} from '@threadgarden/protocol';
import type { Timers } from '../chat/live-session.js';
import { ServiceError } from '../errors.js';
import { killTreeEnv, terminateTree, type KillTreeEnv } from '../shell/kill-tree.js';
import { PtyCore } from '../shell/pty-core.js';
import type { PtyFactory } from '../shell/pty.js';
import type { ShellLine } from '../shell/shell-line.js';
import { AgentProcesses, type CheckCommand } from './agent.js';
import { detectFile, detectFolder, scriptBody } from './detect.js';
import { findAddress } from './ports.js';
import { folderKey, type ProcessStore } from './store.js';

/** Address scanning stops after this much output. */
export const PORT_SCAN_CHARS = 65_536;
/** The unfinished last line kept between chunks for the address scan. */
const SCAN_LINE_MAX = 4_096;

export type ProcessManagerDeps = {
  pty: PtyFactory;
  line: (c: string) => ShellLine;
  /** A process's environment; a function is read again at each start. */
  env: Record<string, string | undefined> | (() => Record<string, string | undefined>);
  store: ProcessStore;
  /** Awaited before anything starts in a folder; rejects when it can't be used. */
  folderReady?: (folder: string) => Promise<void>;
  platform: NodeJS.Platform;
  emit(e: EventMsg): void;
  now(): number;
  timers: Timers;
  killTree?: KillTreeEnv;
  newId?: () => string;
};

/** A connection watching a run's output. */
export type Watcher = { clientId: string; send(e: EventMsg): void; onClose(cb: () => void): void };

type Live = {
  run: ProcessRun;
  /** Absent for a run kept from before the service restarted. */
  core?: PtyCore;
  watchers: Map<string, Watcher>;
  scanned: number;
  /** The output since the last line break, not yet scanned. */
  carry: string;
  /** Called once the run ends. */
  waiters: (() => void)[];
  restarting?: Promise<ProcessRun>;
};

const invalid = (message: string): ServiceError => new ServiceError('INVALID_PARAMS', message);
const notFound = (): ServiceError =>
  new ServiceError(PROCESS_ERRORS.notFound, 'There is no such process.');
const notRunning = (): ServiceError =>
  new ServiceError(PROCESS_ERRORS.notRunning, 'The process has ended.');

/** `abs` is `base` or below it. */
const inside = (base: string, abs: string): boolean => {
  const rel = path.relative(base, abs);
  return !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
};

const copy = (run: ProcessRun): ProcessRun => ({ ...run, entry: { ...run.entry } });

export class ProcessManager {
  // Share one signal per enabled folder across chats. Turning access back
  // on creates a fresh signal so an older approval can never be reused.
  private readonly agentGrants = new Map<string, AbortController>();

  agentEnabled(cwd: string): boolean {
    return this.deps.store.agentEnabled(cwd);
  }

  setAgentAccess(cwd: string, enabled: boolean): void {
    this.deps.store.setAgentAccess(cwd, enabled);
    if (!enabled) {
      const key = folderKey(path.resolve(cwd), this.deps.platform);
      const grant = this.agentGrants.get(key);
      this.agentGrants.delete(key);
      grant?.abort();
    }
    this.deps.emit({ event: 'processes.changed', data: {} });
  }

  private readonly byKey = new Map<string, Live>();
  private readonly byId = new Map<string, Live>();
  private readonly starting = new Map<string, Promise<ProcessRun>>();
  /** Connections whose close is hooked (`Watcher.onClose`), by client id. */
  private readonly hooked = new Set<string>();
  private readonly killTree: KillTreeEnv;
  private closing = false;

  /** Runs kept as running or stopping were ended by the service's restart. */
  constructor(private readonly deps: ProcessManagerDeps) {
    this.killTree = deps.killTree ?? killTreeEnv();
    for (const stored of deps.store.runs()) {
      const live: Live = {
        run: stored,
        watchers: new Map(),
        scanned: PORT_SCAN_CHARS,
        carry: '',
        waiters: [],
      };
      if (stored.state !== 'ended') {
        stored.state = 'ended';
        stored.endedAt = deps.now();
        stored.exitCode = null;
        stored.endReason = 'restart';
        this.persist(stored);
      }
      this.byKey.set(stored.key, live);
      this.byId.set(stored.runId, live);
    }
  }

  /** A narrow view for the chat. The caller cannot supply a run id or a working folder. */
  agent(chatFolder: string): AgentProcesses {
    const base = path.resolve(chatFolder);
    const enabled = () => !this.closing && this.agentEnabled(base);
    return new AgentProcesses(base, enabled, {
      accessSignal: () => {
        if (!enabled()) return AbortSignal.abort();
        const key = folderKey(base, this.deps.platform);
        let grant = this.agentGrants.get(key);
        if (!grant) {
          grant = new AbortController();
          this.agentGrants.set(key, grant);
        }
        return grant.signal;
      },
      list: () => this.list(base),
      start: (entry, check) => this.begin(base, entry, { cols: 100, rows: 30 }, check),
      restart: (run, check) => this.restart(run.runId, { cols: run.cols, rows: run.rows }, check),
      stop: (id) => this.stop(id),
      view: (id) => this.view(id),
      body: (file, name) => scriptBody(base, file, name),
    });
  }

  /** What the chat's folder can run, its saved commands, and the runs at or below it. */
  async list(chatFolder: string): Promise<ProcessList> {
    const base = path.resolve(chatFolder);
    const detected = await detectFolder(base);
    const bk = folderKey(base, this.deps.platform);
    const prefix = bk.endsWith(path.sep) ? bk : bk + path.sep;
    const runs: ProcessList['runs'] = [];
    for (const { run } of this.byKey.values()) {
      const rk = folderKey(run.runFolder, this.deps.platform);
      if (rk !== bk && !rk.startsWith(prefix)) continue;
      const folder = path.relative(base, run.runFolder).split(path.sep).join('/');
      runs.push({ ...copy(run), folder });
    }
    return {
      entries: [...detected.entries, ...this.deps.store.commands(base)],
      notes: detected.notes,
      runs,
    };
  }

  /** The entries of one config file (`file` relative to the chat's folder), with lines. */
  async detect(chatFolder: string, file: string): Promise<ScriptEntry[]> {
    const base = path.resolve(chatFolder);
    const abs = path.resolve(base, file);
    if (!inside(base, abs)) throw invalid("The file must be inside the chat's folder.");
    return detectFile(path.dirname(abs), path.basename(abs));
  }

  all(): ProcessRun[] {
    return [...this.byKey.values()].map((l) => copy(l.run));
  }

  /** Starts an entry in `folder` (relative to the chat's); a running one is returned as it is. */
  async start(
    chatFolder: string,
    folder: string,
    entry: EntryRef,
    size: ShellSize,
  ): Promise<ProcessRun> {
    const base = path.resolve(chatFolder);
    const runFolder = path.resolve(base, folder);
    if (!inside(base, runFolder)) throw invalid("The folder must be inside the chat's folder.");
    if (entry.kind === 'saved' && folder !== '') {
      throw invalid("A saved command runs in the chat's folder.");
    }
    return this.begin(runFolder, entry, size);
  }

  input(runId: string, data: string): void {
    this.coreOf(this.get(runId)).write(data);
  }

  /**
   * Neither stored nor sent to every client: a window drag sends dozens a
   * second, and no client reads a run's size. The next change stores it.
   */
  resize(runId: string, size: ShellSize): void {
    const live = this.get(runId);
    this.coreOf(live).resize(size.cols, size.rows);
    live.run.cols = size.cols;
    live.run.rows = size.rows;
  }

  /** Ctrl+C, then the process tree after the grace (see `PtyCore.stop`). */
  stop(runId: string): void {
    this.coreOf(this.get(runId)).stop();
  }

  /** Stops the run, waits for it to end, then starts its entry again. */
  restart(runId: string, size: ShellSize, check?: CheckCommand): Promise<ProcessRun> {
    const live = this.byId.get(runId);
    if (!live) return Promise.reject(notFound());
    if (live.restarting) return live.restarting;
    const p = (async () => {
      if (live.core && live.run.state !== 'ended') {
        const ended = new Promise<void>((resolve) => live.waiters.push(resolve));
        live.core.stop();
        await ended;
      }
      return this.begin(live.run.runFolder, live.run.entry, size, check);
    })().finally(() => {
      live.restarting = undefined;
    });
    live.restarting = p;
    return p;
  }

  /** Forgets an ended run and its output. */
  dismiss(runId: string): void {
    const live = this.get(runId);
    if (live.run.state !== 'ended') {
      throw new ServiceError(PROCESS_ERRORS.notRunning, 'The process is still running.');
    }
    this.byKey.delete(live.run.key);
    this.byId.delete(runId);
    this.deps.store.dropRun(live.run.key);
    this.deps.emit({ event: 'processes.changed', data: {} });
  }

  /** The run and its scrollback; with a watcher, it gets the output from here on. */
  view(runId: string, watcher?: Watcher): ProcessView {
    const live = this.get(runId);
    if (watcher) {
      const { clientId } = watcher;
      live.watchers.set(clientId, watcher);
      // Once per connection, holding only its id: a fresh Watcher per call never adds listeners.
      if (!this.hooked.has(clientId)) {
        this.hooked.add(clientId);
        watcher.onClose(() => {
          this.hooked.delete(clientId);
          for (const l of this.byKey.values()) l.watchers.delete(clientId);
        });
      }
    }
    const { output, offset } = live.core?.view() ?? { output: '', offset: 0 };
    return { run: copy(live.run), output, offset };
  }

  unwatch(runId: string, clientId: string): void {
    this.byId.get(runId)?.watchers.delete(clientId);
  }

  saveCommand(chatFolder: string, c: { id?: string; name: string; command: string }): SavedCommand {
    const saved = this.deps.store.saveCommand(path.resolve(chatFolder), c);
    this.deps.emit({ event: 'processes.changed', data: {} });
    return saved;
  }

  deleteCommand(chatFolder: string, id: string): void {
    const base = path.resolve(chatFolder);
    const live = this.byKey.get(this.keyOf(base, { kind: 'saved', id }));
    if (live && live.run.state !== 'ended') throw invalid(`Stop ${live.run.name} first.`);
    if (this.deps.store.deleteCommand(base, id)) {
      this.deps.emit({ event: 'processes.changed', data: {} });
    }
  }

  /** The saved commands in this order (the rest after them); see `ProcessStore.orderCommands`. */
  orderCommands(chatFolder: string, ids: string[]): void {
    this.deps.store.orderCommands(path.resolve(chatFolder), ids);
    this.deps.emit({ event: 'processes.changed', data: {} });
  }

  runningCount(): number {
    let n = 0;
    for (const { run } of this.byKey.values()) if (run.state !== 'ended') n++;
    return n;
  }

  /** Ends every process tree at once; they record "Stopped by restart". */
  close(): void {
    this.closing = true;
    for (const grant of this.agentGrants.values()) grant.abort();
    this.agentGrants.clear();
    for (const live of [...this.byKey.values()]) {
      if (!live.core || live.run.state === 'ended') continue;
      try {
        live.core.kill();
      } catch {
        // one run failing to end never keeps the others alive
      }
    }
  }

  private keyOf(runFolder: string, entry: EntryRef): string {
    const id = entry.kind === 'script' ? `script:${entry.file}:${entry.name}` : `saved:${entry.id}`;
    return `${folderKey(runFolder, this.deps.platform)}\0${id}`;
  }

  /** Serialised per key: an in-flight start or a live run is what a second start gets. */
  private begin(
    runFolder: string,
    entry: EntryRef,
    size: ShellSize,
    check?: CheckCommand,
  ): Promise<ProcessRun> {
    const key = this.keyOf(runFolder, entry);
    const inFlight = this.starting.get(key);
    if (inFlight) return inFlight;
    const live = this.byKey.get(key);
    if (live && live.run.state !== 'ended') return Promise.resolve(copy(live.run));
    const p = this.launch(key, runFolder, entry, size, check).finally(() =>
      this.starting.delete(key),
    );
    this.starting.set(key, p);
    return p;
  }

  private async launch(
    key: string,
    runFolder: string,
    entry: EntryRef,
    size: ShellSize,
    check?: CheckCommand,
  ): Promise<ProcessRun> {
    this.assertOpen();
    await this.deps.folderReady?.(runFolder);
    const info = await stat(runFolder).catch(() => undefined);
    if (!info?.isDirectory()) throw invalid("That folder doesn't exist.");
    const { name, command } = await this.commandOf(runFolder, entry);
    // An agent's approval covers the script it was shown, so read it again here.
    const body =
      check && entry.kind === 'script'
        ? await scriptBody(runFolder, entry.file, entry.name)
        : undefined;
    // Again, as those reads took a while: nothing awaits between here and the start.
    await this.deps.folderReady?.(runFolder);
    this.assertOpen();
    check?.({ name, command, body });
    const run: ProcessRun = {
      runId: this.deps.newId?.() ?? randomUUID(),
      key,
      name,
      command,
      runFolder,
      entry,
      cols: size.cols,
      rows: size.rows,
      startedAt: this.deps.now(),
      state: 'running',
    };
    const live: Live = { run, watchers: new Map(), scanned: 0, carry: '', waiters: [] };
    try {
      live.core = new PtyCore(
        {
          command,
          cwd: runFolder,
          cols: size.cols,
          rows: size.rows,
          env: typeof this.deps.env === 'function' ? this.deps.env() : this.deps.env,
          scrollbackChars: PROCESS_SCROLLBACK_CHARS,
        },
        {
          pty: this.deps.pty,
          line: this.deps.line,
          now: this.deps.now,
          timers: this.deps.timers,
          onChunk: (offset, data) => this.broadcast(live, offset, data),
          onRaw: (data) => this.scan(live, data),
          onState: () => {
            live.run.state = 'stopping';
            this.changed(live);
          },
          onExit: (exitCode, reason) => this.ended(live, exitCode, reason),
          terminate: (pty, final) => terminateTree(pty.pid, final, this.killTree),
        },
      );
    } catch (err) {
      throw new ServiceError(
        PROCESS_ERRORS.failed,
        err instanceof Error ? err.message : String(err),
      );
    }
    // Over an ended run: that run and its output are gone.
    const old = this.byKey.get(key);
    if (old) this.byId.delete(old.run.runId);
    this.byKey.set(key, live);
    this.byId.set(run.runId, live);
    this.changed(live);
    return copy(run);
  }

  /** The command, rebuilt by the service: a script from its file, a saved one from the store. */
  private async commandOf(
    runFolder: string,
    entry: EntryRef,
  ): Promise<{ name: string; command: string }> {
    if (entry.kind === 'script') {
      const found = (await detectFile(runFolder, entry.file)).find((e) => e.name === entry.name);
      if (!found) {
        throw new ServiceError(
          PROCESS_ERRORS.entryGone,
          `${entry.name} is no longer in ${entry.file}.`,
        );
      }
      return { name: found.name, command: found.command };
    }
    const saved = this.deps.store.command(runFolder, entry.id);
    if (!saved) throw new ServiceError(PROCESS_ERRORS.entryGone, 'That command was deleted.');
    return { name: saved.name, command: saved.command };
  }

  private assertOpen(): void {
    if (this.closing) throw new ServiceError(PROCESS_ERRORS.failed, 'The service is stopping.');
  }

  private get(runId: string): Live {
    const live = this.byId.get(runId);
    if (!live) throw notFound();
    return live;
  }

  private coreOf(live: Live): PtyCore {
    if (!live.core || live.run.state === 'ended') throw notRunning();
    return live.core;
  }

  private broadcast(live: Live, offset: number, data: string): void {
    const e: EventMsg = { event: 'process.output', data: { runId: live.run.runId, offset, data } };
    for (const w of [...live.watchers.values()]) {
      try {
        w.send(e);
      } catch {
        // a closing connection; its onClose drops it
      }
    }
  }

  /** Looks for the first address in whole lines of the first PORT_SCAN_CHARS of output. */
  private scan(live: Live, data: string): void {
    if (live.run.port !== undefined || live.scanned >= PORT_SCAN_CHARS) return;
    const take = data.slice(0, PORT_SCAN_CHARS - live.scanned);
    live.scanned += take.length;
    const text = live.carry + take;
    const cut = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1;
    live.carry = text.slice(cut).slice(-SCAN_LINE_MAX);
    const hit = findAddress(text.slice(0, cut));
    if (!hit) return;
    live.carry = '';
    live.run.port = hit.port;
    live.run.url = hit.url;
    this.changed(live);
  }

  private ended(live: Live, exitCode: number | null, reason: 'exit' | 'stopped' | 'killed'): void {
    live.run.state = 'ended';
    live.run.endedAt = this.deps.now();
    live.run.exitCode = exitCode;
    live.run.endReason = this.closing || reason === 'killed' ? 'restart' : reason;
    this.changed(live);
    for (const w of live.waiters.splice(0)) w();
  }

  private changed(live: Live): void {
    this.persist(live.run);
    this.deps.emit({ event: 'process.run', data: copy(live.run) });
  }

  private persist(run: ProcessRun): void {
    try {
      this.deps.store.putRun(run);
    } catch {
      // a closed database never holds up a run's state
    }
  }
}
