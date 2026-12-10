/**
 * Saved workflow runs, for the Timeline of a chat whose Claude process is gone.
 *
 * A workflow's agents have no task frames and no calls in the chat's
 * transcript: while the chat runs here, the task tracker learns them from the
 * workflow's own frames (`TaskTracker`), and that list ends with the process.
 * When a workflow ends, Claude Code saves its run as
 * `<projects>/<project folder>/<session id>/workflows/<run id>.json`, with the
 * same agent list (`workflowProgress`) the frames carried. That file is not
 * part of the SDK; its shape was read from Claude Code 2.1.341. A file of
 * another shape makes no tasks, so the Timeline then shows the workflow's
 * call without its agents, as before.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatItem, ChatTask, ChatTaskStatus } from '@threadgarden/protocol';
import { WORKFLOW, taskEnded, workflowAgentEnd, workflowAgentTask } from './tasks.js';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v : undefined;

const RUN_STATUS: Readonly<Record<string, ChatTaskStatus>> = {
  completed: 'completed',
  failed: 'failed',
  killed: 'stopped',
};

/**
 * A saved run as tasks: the workflow, then its agents under it, as the live
 * tracker makes them. An agent still at work when the run was saved ended with
 * the workflow (`workflowAgentEnd`). Anything that is not a run makes none.
 */
export const workflowRunTasks = (run: unknown): ChatTask[] => {
  if (!isRec(run)) return [];
  const taskId = nonEmpty(run.taskId);
  const startedAt = num(run.startTime);
  if (taskId === undefined || startedAt === undefined) return [];
  const durationMs = num(run.durationMs);
  const savedAt = typeof run.timestamp === 'string' ? Date.parse(run.timestamp) : NaN;
  const endedAt =
    durationMs !== undefined
      ? startedAt + durationMs
      : Number.isFinite(savedAt)
        ? savedAt
        : startedAt;
  const raw = run.status;
  const status =
    typeof raw === 'string' && Object.hasOwn(RUN_STATUS, raw) ? RUN_STATUS[raw]! : 'unknown';
  const workflowName = nonEmpty(run.workflowName);
  const tokens = num(run.totalTokens);
  const toolUses = num(run.totalToolCalls);
  const workflow: ChatTask = {
    taskId,
    kind: 'agent',
    taskType: WORKFLOW,
    ...(workflowName === undefined ? {} : { workflowName }),
    description: nonEmpty(run.summary) ?? workflowName ?? 'Workflow',
    status,
    ...(status === 'unknown' ? { rawStatus: String(raw) } : {}),
    backgrounded: true,
    startedAt,
    endedAt,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(tokens === undefined ? {} : { tokens }),
    ...(toolUses === undefined ? {} : { toolUses }),
  };
  const agents: ChatTask[] = [];
  for (const entry of Array.isArray(run.workflowProgress) ? run.workflowProgress : []) {
    const agent = workflowAgentTask(taskId, entry, undefined, endedAt);
    if (!agent) continue;
    if (!taskEnded(agent)) {
      agent.status = workflowAgentEnd(workflow);
      agent.endedAt = endedAt;
      delete agent.rawStatus;
    }
    agents.push(agent);
  }
  return [workflow, ...agents];
};

/** Only a session id names a folder here (it comes from a request). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A saved run bigger than this is not read (the largest seen was 0.3 MB). */
const MAX_RUN_BYTES = 16 * 1024 * 1024;
/** Bounds of the caches below. */
const MAX_FOLDERS = 100;
const MAX_FILES = 200;

/** Each chat's `workflows` folder once found, so the projects folder is scanned once per chat. */
const folders = new Map<string, string>();
/** Each saved run's tasks, while its file keeps its size and time (a run is saved once, at its end). */
const files = new Map<string, { stamp: string; tasks: ChatTask[] }>();

const remember = <V>(map: Map<string, V>, key: string, value: V, max: number): void => {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
};

const missing = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** The chat's `workflows` folder in whichever project folder Claude Code keeps it. */
const runsFolder = async (projectsDir: string, sessionId: string): Promise<string | undefined> => {
  const key = `${projectsDir}\n${sessionId}`;
  const known = folders.get(key);
  if (known !== undefined) return known;
  let projects: string[];
  try {
    projects = await readdir(projectsDir);
  } catch (err) {
    if (missing(err)) return undefined;
    throw err;
  }
  const hits = await Promise.all(
    projects.map(async (p) => {
      const dir = join(projectsDir, p, sessionId, 'workflows');
      try {
        return (await stat(dir)).isDirectory() ? dir : undefined;
      } catch (err) {
        if (missing(err)) return undefined;
        throw err;
      }
    }),
  );
  const dir = hits.find((d) => d !== undefined);
  if (dir !== undefined) remember(folders, key, dir, MAX_FOLDERS);
  return dir;
};

const readRun = async (file: string): Promise<ChatTask[]> => {
  let stamp: string;
  try {
    const s = await stat(file);
    if (!s.isFile() || s.size > MAX_RUN_BYTES) return [];
    stamp = `${s.size}:${s.mtimeMs}`;
  } catch (err) {
    if (missing(err)) return [];
    throw err;
  }
  const cached = files.get(file);
  if (cached?.stamp === stamp) return cached.tasks;
  let tasks: ChatTask[];
  try {
    tasks = workflowRunTasks(JSON.parse(await readFile(file, 'utf8')));
  } catch (err) {
    if (!missing(err) && !(err instanceof SyntaxError)) throw err;
    // Gone meanwhile, or still being written: nothing for now, read again when it changes.
    tasks = [];
  }
  remember(files, file, { stamp, tasks }, MAX_FILES);
  return tasks;
};

/**
 * The tasks of the chat's saved workflow runs (`workflowRunTasks`), runs in
 * the order they started. Empty when it has none, or `sessionId` is not a
 * session id.
 */
export const readWorkflowRuns = async (
  projectsDir: string,
  sessionId: string,
): Promise<ChatTask[]> => {
  if (!SESSION_ID.test(sessionId)) return [];
  const dir = await runsFolder(projectsDir, sessionId);
  if (dir === undefined) return [];
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (!missing(err)) throw err;
    folders.delete(`${projectsDir}\n${sessionId}`);
    return [];
  }
  const runs = await Promise.all(
    names.filter((n) => n.endsWith('.json')).map((n) => readRun(join(dir, n))),
  );
  return runs
    .filter((r) => r.length > 0)
    .sort((a, b) => a[0]!.startedAt - b[0]!.startedAt)
    .flat();
};

/** The live tasks plus the saved runs' tasks of every workflow the live list does not have. */
export const withWorkflowRuns = (
  live: readonly ChatTask[],
  runs: readonly ChatTask[],
): readonly ChatTask[] => {
  if (runs.length === 0) return live;
  const known = new Set(live.filter((t) => t.taskType === WORKFLOW).map((t) => t.taskId));
  const workflowOf = (t: ChatTask): string =>
    t.taskType === WORKFLOW ? t.taskId : (t.parentTaskId ?? '');
  return [...live, ...runs.filter((t) => !known.has(workflowOf(t)))];
};

/** The chat ran a workflow (only then can it have saved runs). */
export const callsWorkflow = (items: readonly ChatItem[]): boolean =>
  items.some((i) => i.kind === 'toolCall' && i.name === 'Workflow');
