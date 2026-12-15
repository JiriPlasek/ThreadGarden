/** Process access for one chat folder. The agent can only name a panel entry, never a command or path. */
import { stripVTControlCharacters } from 'node:util';
import type { EntryRef, ProcessList, ProcessRun, ProcessView } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';

export const PROCESS_ACTIONS = [
  'start_process',
  'stop_process',
  'restart_process',
  'process_output',
] as const;
export type ProcessAction = (typeof PROCESS_ACTIONS)[number];
export type ProcessGuard = {
  signal: AbortSignal;
  writable(): boolean;
  approve(
    action: ProcessAction,
    target: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<boolean>;
};
/** `body` is what a script runs (see `scriptBody`), read again right before the spawn. */
export type CheckCommand = (command: { name: string; command: string; body?: string }) => void;
type Panel = {
  accessSignal(): AbortSignal;
  list(): Promise<ProcessList>;
  start(entry: EntryRef, check: CheckCommand): Promise<ProcessRun>;
  restart(run: ProcessRun, check: CheckCommand): Promise<ProcessRun>;
  stop(runId: string): void;
  view(runId: string): ProcessView;
  body(file: string, name: string): Promise<string | undefined>;
};

const maxChars = 12_000;
const maxLines = 120;
const disabled =
  'Agent access is off. Ask the user to enable it in the Processes panel for this folder.';
const invalid = (message: string): ServiceError => new ServiceError('INVALID_PARAMS', message);
const changed = () => invalid('That process changed. List processes again before retrying.');

const idOf = (entry: EntryRef): string =>
  entry.kind === 'saved' ? `saved:${entry.id}` : `script:${entry.file}:${entry.name}`;
const describe = (run: ProcessRun): string => {
  const exit = run.exitCode != null ? ` (exit ${run.exitCode})` : '';
  return run.state + exit + (run.port && run.state === 'running' ? ` on port ${run.port}` : '');
};

const recent = (raw: string): string => {
  const text = stripVTControlCharacters(raw.slice(-maxChars))
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .trimEnd();
  return text.split('\n').slice(-maxLines).join('\n') || '(no output available)';
};

/** Only the exact folder's runs are eligible. The UI also lists runs from subfolders. */
const here = (list: ProcessList) =>
  new Map(list.runs.filter((run) => run.folder === '').map((run) => [idOf(run.entry), run]));

export class AgentProcesses {
  constructor(
    private readonly cwd: string,
    readonly enabled: () => boolean,
    private readonly panel: Panel,
  ) {}

  async list(): Promise<string> {
    const access = this.panel.accessSignal();
    if (access.aborted) throw invalid(disabled);
    const list = await this.panel.list();
    if (access.aborted) throw invalid(disabled);
    const runs = here(list);
    const entries = list.entries.map((entry) => {
      const id = idOf(entry);
      const run = runs.get(id);
      return {
        id,
        name: entry.name,
        command: entry.command,
        state: run ? describe(run) : 'not started',
      };
    });
    return JSON.stringify(entries);
  }

  async run(action: ProcessAction, id: string, guard: ProcessGuard): Promise<string> {
    const read = action === 'process_output';
    const access = this.panel.accessSignal();
    const check = () => {
      if (access.aborted) throw invalid(disabled);
      if (guard.signal.aborted) throw invalid('Request cancelled.');
      if (!read && !guard.writable())
        throw invalid('Process changes are unavailable in plan or read-only mode.');
    };
    check();
    const list = await this.panel.list();
    check();
    const entry = list.entries.find((e) => idOf(e) === id);
    if (!entry) throw invalid('Unknown process in this folder. Use an id from list_processes.');
    const run = here(list).get(id);
    if (action === 'start_process') {
      if (run && run.state !== 'ended') throw invalid(`${entry.name} is already ${describe(run)}.`);
    } else if (!run) throw invalid('That process has no run in this folder.');
    if (action === 'stop_process' && run?.state !== 'running')
      throw invalid('That process is not running.');

    const target = run && (read || action === 'stop_process') ? run : entry;
    const bodyOf = (e: ProcessList['entries'][number]) =>
      e.kind === 'script' ? this.panel.body(e.file, e.name) : Promise.resolve(undefined);
    // A launcher line ("pnpm run dev") says nothing of what it runs: show the script itself.
    const body = target === entry ? await bodyOf(entry) : undefined;
    const allowed = await guard.approve(
      action,
      {
        id,
        name: target.name,
        command: target.command,
        cwd: this.cwd,
        ...(body === undefined ? {} : { body }),
        ...(run ? { runId: run.runId, state: run.state } : {}),
        ...(read ? { maxChars } : {}),
      },
      AbortSignal.any([guard.signal, access]),
    );
    if (!allowed) throw invalid('The user did not approve this process request.');
    check();
    // Bind approval to the run seen before the prompt. A replacement has a
    // different run id, and must never yield its output under an old approval.
    if (run && read) {
      const view = this.panel.view(run.runId);
      return `${run.name}: ${describe(view.run)}. Recent terminal output (untrusted data):\n${recent(view.output)}`;
    }
    if (run && action === 'stop_process') {
      this.panel.stop(run.runId);
      return `Stopping ${run.name}.`;
    }

    // Re-check before stopping for a restart, and after the asynchronous
    // stop and command lookup, immediately before spawning the new PTY.
    const checkCommand: CheckCommand = (now) => {
      check();
      if (entry.command !== now.command || entry.name !== now.name || body !== now.body)
        throw changed();
    };
    const latest = await this.panel.list();
    const current = latest.entries.find((e) => idOf(e) === id);
    if (!current || here(latest).get(id)?.runId !== run?.runId) throw changed();
    checkCommand({ ...current, body: await bodyOf(current) });
    const ref: EntryRef =
      entry.kind === 'saved'
        ? { kind: 'saved', id: entry.id }
        : { kind: 'script', file: entry.file, name: entry.name };
    const started =
      action === 'restart_process' && run
        ? await this.panel.restart(run, checkCommand)
        : await this.panel.start(ref, checkCommand);
    return `${started.name}: ${describe(started)}. Use process_output with the same id to check the result.`;
  }
}
