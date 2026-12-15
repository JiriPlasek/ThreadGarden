import {
  PROCESSES_CAPABILITY,
  PROCESS_SCROLLBACK_CHARS,
  type EntryRef,
  type ProcessList,
  type ProcessRun,
  type SavedCommand,
  type ScriptEntry,
  type ShellSize,
} from '@threadgarden/protocol';
import { RequestError } from '../service/client';
import { quietly, type Api } from './api';
import { ShellOutput } from './shell-output';

type Held = { count: number; output: ShellOutput; syncing: boolean };

/** Why Processes is off on an older machine (the header's button, the panel). */
export const processesUnsupportedText = (machineName: string): string =>
  `Update Threadgarden on ${machineName} for Processes.`;

/** What stopping This PC's service does to its running processes; empty when none run. */
export const processesStopText = (running: number): string =>
  running > 0 ? `${running} ${running === 1 ? 'process' : 'processes'} will stop.` : '';

/** A run that exited with a non-zero code: shown in red until dismissed or started again. */
export const runFailed = (r: ProcessRun): boolean =>
  r.state === 'ended' &&
  r.endReason === 'exit' &&
  r.exitCode !== undefined &&
  r.exitCode !== null &&
  r.exitCode !== 0;

/**
 * A machine's processes: every run it knows (kept by `process.run` events),
 * and the output of the runs a view holds (watched while held).
 */
export class ProcessesState {
  runs = $state.raw<ProcessRun[]>([]);
  running = $derived(this.runs.filter((r) => r.state !== 'ended'));
  failed = $derived(this.runs.filter(runFailed));
  /**
   * Bumped when saved commands change, a run comes or goes, changes state or
   * finds its port: panels list again (not for a resize).
   */
  listVersion = $state(0);

  private api: Api | null = null;
  private readonly held = new Map<string, Held>();
  private offs: (() => void)[] = [];

  init = (api: Api): void => {
    for (const off of this.offs) off();
    this.api = api;
    this.offs = [
      api.on('process.run', this.upsert),
      api.on('process.output', this.onOutput),
      api.on('processes.changed', () => {
        this.listVersion++;
        quietly(this.refresh());
      }),
      // Every successful hello, the first and each reconnect.
      api.onOpen(this.resync),
    ];
    if (api.status === 'open') quietly(this.refresh());
  };

  /** Reads every run again; a machine without processes has none. */
  refresh = async (): Promise<void> => {
    if (!this.api) return;
    if (!this.supported()) {
      this.runs = [];
      return;
    }
    try {
      this.runs = (await this.api.request('processes.all', {})).runs;
    } catch (err) {
      if (err instanceof RequestError && err.code === 'METHOD_NOT_FOUND') {
        this.runs = [];
        return;
      }
      throw err;
    }
  };

  list = (sessionId: string): Promise<ProcessList> =>
    this.req().request('processes.list', { sessionId });

  setAgentAccess = async (sessionId: string, enabled: boolean): Promise<void> => {
    await this.req().request('processes.setAgentAccess', { sessionId, enabled });
  };

  detect = async (sessionId: string, path: string): Promise<ScriptEntry[]> =>
    (await this.req().request('processes.detect', { sessionId, path })).entries;

  /** The output of a run, watched while held; `release` unwatches when the last holder lets go. */
  hold = (runId: string): ShellOutput => {
    const have = this.held.get(runId);
    if (have) {
      have.count++;
      return have.output;
    }
    const held: Held = {
      count: 1,
      output: new ShellOutput(PROCESS_SCROLLBACK_CHARS),
      syncing: false,
    };
    this.held.set(runId, held);
    quietly(this.sync(runId));
    return held.output;
  };

  release = (runId: string): void => {
    const held = this.held.get(runId);
    if (!held) return;
    if (--held.count > 0) return;
    this.held.delete(runId);
    // The service may have forgotten the run (dismissed): nothing to unwatch then.
    this.api?.request('processes.unwatch', { runId }).catch(() => {});
  };

  start = async (
    sessionId: string,
    folder: string,
    entry: EntryRef,
    size: ShellSize,
  ): Promise<ProcessRun> => {
    const run = await this.req().request('processes.start', { sessionId, folder, entry, ...size });
    this.upsert(run);
    return run;
  };

  stop = async (runId: string): Promise<void> => {
    await this.req().request('processes.stop', { runId });
  };

  restart = async (runId: string, size: ShellSize): Promise<ProcessRun> => {
    const run = await this.req().request('processes.restart', { runId, ...size });
    this.upsert(run);
    return run;
  };

  dismiss = async (runId: string): Promise<void> => {
    await this.req().request('processes.dismiss', { runId });
  };

  /** Keystrokes for the process (a password too: it goes nowhere else). */
  input = async (runId: string, data: string): Promise<void> => {
    await this.req().request('processes.input', { runId, data });
  };

  resize = async (runId: string, size: ShellSize): Promise<void> => {
    await this.req().request('processes.resize', { runId, ...size });
  };

  saveCommand = (
    sessionId: string,
    c: { id?: string; name: string; command: string },
  ): Promise<SavedCommand> => this.req().request('processes.saveCommand', { sessionId, ...c });

  deleteCommand = async (sessionId: string, id: string): Promise<void> => {
    await this.req().request('processes.deleteCommand', { sessionId, id });
  };

  /** The newest run of a key. */
  latest = (key: string): ProcessRun | undefined => {
    let best: ProcessRun | undefined;
    for (const r of this.runs)
      if (r.key === key && (!best || r.startedAt >= best.startedAt)) best = r;
    return best;
  };

  /**
   * The machine's hello lists processes (spec: only those are asked; never
   * the phone's own core). Unknown without a hello: asked, and an older
   * service's METHOD_NOT_FOUND still means none.
   */
  private supported = (): boolean => {
    const hello = this.api?.hello;
    return !hello || !!hello.machine?.capabilities.includes(PROCESSES_CAPABILITY);
  };

  private req = (): Api => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    return this.api;
  };

  /**
   * Keeps `run`, one per key as the service does: a new run of a key replaces
   * the older one (started again, restarted), whose output is let go. Bumps
   * `listVersion` when the run is new, changed state or found its port.
   */
  private upsert = (run: ProcessRun): void => {
    const i = this.runs.findIndex((r) => r.runId === run.runId);
    if (i >= 0) {
      const was = this.runs[i]!;
      // A late reply must not bring an ended run back to life.
      if (was.state === 'ended' && run.state !== 'ended') return;
      this.runs = this.runs.map((r, j) => (j === i ? run : r));
      if (was.state !== run.state || (was.port === undefined && run.port !== undefined)) {
        this.listVersion++;
      }
      return;
    }
    const same = this.runs.filter((r) => r.key === run.key);
    // An older run's late news: the service has already replaced it.
    if (same.some((r) => r.startedAt > run.startedAt)) return;
    this.runs = [...this.runs.filter((r) => r.key !== run.key), run];
    // The service forgot those runs with their watches: nothing to unwatch.
    for (const r of same) this.held.delete(r.runId);
    this.listVersion++;
  };

  private onOutput = (e: { runId: string; offset: number; data: string }): void => {
    const held = this.held.get(e.runId);
    if (held && held.output.push(e.offset, e.data) === 'gap') quietly(this.sync(e.runId));
  };

  /** Reads a held run and its scrollback (this also watches it on this connection); one read at a time. */
  private sync = async (runId: string): Promise<void> => {
    const held = this.held.get(runId);
    if (!this.api || !held || held.syncing) return;
    held.syncing = true;
    try {
      const view = await this.api.request('processes.get', { runId });
      if (this.held.get(runId) === held) {
        held.output.reset(view.output, view.offset);
        this.upsert(view.run);
      }
    } catch {
      // The next gap or reconnect reads it again.
    } finally {
      held.syncing = false;
    }
  };

  /** Watches are per connection: read everything again after a reconnect. */
  private resync = (): void => {
    quietly(this.refresh());
    for (const runId of this.held.keys()) quietly(this.sync(runId));
  };
}

export const processes = new ProcessesState();
