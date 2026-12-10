import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatItem, ChatTask } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  callsWorkflow,
  readWorkflowRuns,
  withWorkflowRuns,
  workflowRunTasks,
} from '../../src/chat/workflow-runs.js';

const SID = '0c4f3e2a-1b2c-4d5e-8f90-a1b2c3d4e5f6';

/** A saved run as Claude Code 2.1.341 writes it (`<chat>/workflows/<run id>.json`), trimmed. */
const run = (over: Record<string, unknown> = {}) => ({
  runId: 'wf_8913feff-757',
  timestamp: '2026-12-10T10:33:16.794Z',
  taskId: 'wfj8c2nmd',
  script: "export const meta = { name: 'probe' }",
  result: 'done',
  agentCount: 2,
  durationMs: 4_000,
  summary: 'Probe: 2 parallel agents',
  workflowName: 'probe',
  status: 'completed',
  startTime: 10_000,
  phases: [{ title: 'Probe' }],
  totalTokens: 39_294,
  totalToolCalls: 4,
  workflowProgress: [
    { type: 'workflow_phase', index: 1, title: 'Probe' },
    {
      type: 'workflow_agent',
      index: 1,
      label: 'a1',
      phaseTitle: 'Probe',
      agentId: 'a57e737f29263df5b',
      model: 'claude-haiku-5-5',
      state: 'done',
      startedAt: 10_100,
      queuedAt: 10_050,
      tokens: 19_664,
      toolCalls: 2,
      durationMs: 3_000,
      lastToolName: 'Bash',
      resultPreview: 'ok',
      promptPreview: 'Run sleep, then echo.',
    },
    {
      type: 'workflow_agent',
      index: 2,
      label: 'a2',
      phaseTitle: 'Probe',
      agentId: 'aaaf32006a82805f3',
      state: 'progress',
      startedAt: 10_200,
      queuedAt: 10_050,
    },
  ],
  ...over,
});

describe('workflowRunTasks', () => {
  it('makes the workflow and its agents, as the live list does', () => {
    const tasks = workflowRunTasks(run());
    expect(tasks.map((t) => t.taskId)).toEqual(['wfj8c2nmd', 'wfj8c2nmd-1', 'wfj8c2nmd-2']);
    expect(tasks[0]).toEqual({
      taskId: 'wfj8c2nmd',
      kind: 'agent',
      taskType: 'local_workflow',
      workflowName: 'probe',
      description: 'Probe: 2 parallel agents',
      status: 'completed',
      backgrounded: true,
      startedAt: 10_000,
      endedAt: 14_000,
      durationMs: 4_000,
      tokens: 39_294,
      toolUses: 4,
    });
    expect(tasks[1]).toMatchObject({
      parentTaskId: 'wfj8c2nmd',
      agentId: 'a57e737f29263df5b',
      description: 'Probe: a1',
      status: 'completed',
      startedAt: 10_100,
      endedAt: 13_100,
      summary: 'ok',
    });
    // Saved while still at work: it ended when the workflow did.
    expect(tasks[2]).toMatchObject({ status: 'unknown', endedAt: 14_000 });
  });

  it('a killed run is stopped, and so are its agents still at work', () => {
    const tasks = workflowRunTasks(run({ status: 'killed' }));
    expect(tasks.map((t) => t.status)).toEqual(['stopped', 'completed', 'stopped']);
  });

  it('dates the end from the save time when the run has no duration', () => {
    const [w] = workflowRunTasks(run({ durationMs: undefined }));
    expect(w?.endedAt).toBe(Date.parse('2026-12-10T10:33:16.794Z'));
  });

  it('makes nothing of a file that is not a run', () => {
    for (const bad of [null, 'text', [], {}, run({ taskId: 42 }), run({ startTime: 'soon' })]) {
      expect(workflowRunTasks(bad)).toEqual([]);
    }
  });
});

describe('readWorkflowRuns', () => {
  let projects: string;
  beforeEach(async () => {
    projects = await mkdtemp(join(tmpdir(), 'threadgarden-runs-'));
  });
  afterEach(async () => {
    await rm(projects, { recursive: true, force: true });
  });

  const save = async (folder: string, name: string, body: string) => {
    const dir = join(projects, folder, SID, 'workflows');
    await mkdir(join(dir, 'scripts'), { recursive: true });
    await writeFile(join(dir, name), body);
  };

  it("finds the chat's saved runs in whichever project folder holds it", async () => {
    await mkdir(join(projects, 'C--other-project'), { recursive: true });
    await save(
      'C--Projects-Horizon',
      'wf_b.json',
      JSON.stringify(run({ taskId: 'w2', startTime: 20_000 })),
    );
    await save('C--Projects-Horizon', 'wf_a.json', JSON.stringify(run()));
    await save('C--Projects-Horizon', 'wf_broken.json', '{"runId": ');
    await save('C--Projects-Horizon', 'notes.txt', 'not a run');
    const tasks = await readWorkflowRuns(projects, SID);
    // In the order the runs started.
    expect(tasks.filter((t) => t.taskType === 'local_workflow').map((t) => t.taskId)).toEqual([
      'wfj8c2nmd',
      'w2',
    ]);
    expect(tasks).toHaveLength(6);
  });

  it('reads a run again once its file changed', async () => {
    await save('p', 'wf_a.json', JSON.stringify(run()));
    expect((await readWorkflowRuns(projects, SID))[0]?.status).toBe('completed');
    await save('p', 'wf_a.json', JSON.stringify(run({ status: 'killed', summary: 'Stopped run' })));
    expect((await readWorkflowRuns(projects, SID))[0]).toMatchObject({
      status: 'stopped',
      description: 'Stopped run',
    });
  });

  it('is empty without runs, without a projects folder, and for an id that is not a session id', async () => {
    expect(await readWorkflowRuns(projects, SID)).toEqual([]);
    expect(await readWorkflowRuns(join(projects, 'missing'), SID)).toEqual([]);
    await save('p', 'wf_a.json', JSON.stringify(run()));
    expect(await readWorkflowRuns(projects, '../p')).toEqual([]);
  });
});

describe('withWorkflowRuns', () => {
  it('adds saved runs, except one the live task list already has', () => {
    const live: ChatTask = {
      taskId: 'wfj8c2nmd',
      kind: 'agent',
      taskType: 'local_workflow',
      description: 'Live',
      status: 'running',
      startedAt: 1,
    };
    const saved = [...workflowRunTasks(run()), ...workflowRunTasks(run({ taskId: 'w2' }))];
    const merged = withWorkflowRuns([live], saved);
    expect(merged[0]).toBe(live);
    expect(merged.map((t) => t.taskId)).toEqual(['wfj8c2nmd', 'w2', 'w2-1', 'w2-2']);
    expect(withWorkflowRuns([live], [])).toEqual([live]);
  });
});

describe('callsWorkflow', () => {
  const call = (name: string): ChatItem => ({
    kind: 'toolCall',
    id: name,
    toolUseId: name,
    name,
    parentToolUseId: null,
    input: {},
    status: 'ok',
  });
  it('is true only for a chat that ran a workflow', () => {
    expect(callsWorkflow([call('Bash'), call('Agent')])).toBe(false);
    expect(callsWorkflow([call('Bash'), call('Workflow')])).toBe(true);
  });
});
