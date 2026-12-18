import { render, screen, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import type { Checklist } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import TaskChecklist from '../../src/lib/components/chat/TaskChecklist.svelte';
import { summarize } from '../../src/lib/components/chat/tools';
import { tool } from './fixtures';

const plan: Checklist = {
  showing: 'tasks',
  todos: [],
  tasks: [
    { id: '1', subject: 'SM1 Write the spec', status: 'completed', blockedBy: [] },
    {
      id: '2',
      subject: 'SM2 Build the fold',
      activeForm: 'Building the fold',
      description: 'Fold TaskCreate and TaskUpdate',
      status: 'in_progress',
      blockedBy: ['1'],
    },
    { id: '3', subject: 'SM3 Render it', status: 'pending', blockedBy: ['2'], owner: 'ui' },
  ],
};

describe('the task checklist above the composer', () => {
  it('lists the tasks with their progress while work remains', () => {
    render(TaskChecklist, { sessionId: 'open-plan', checklist: plan });
    const region = screen.getByRole('region', { name: 'Tasks' });
    expect(within(region).getByText('1/3 done')).toBeTruthy();
    const items = within(region).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-status'))).toEqual([
      'completed',
      'in_progress',
      'pending',
    ]);
    expect(items[1]!.textContent).toContain('Building the fold');
    expect(items[1]!.getAttribute('title')).toBe('Fold TaskCreate and TaskUpdate');
    // #2 is done before #3 can start; #1 being done doesn't hold #2 back.
    expect(within(items[2]!).getByLabelText('Blocked')).toBeTruthy();
    expect(items[2]!.textContent).toContain('after #2');
    expect(items[1]!.textContent).not.toContain('after');
    expect(items[2]!.textContent).toContain('ui');
  });

  it('closes to one line with the current task, and stays as chosen for the chat', async () => {
    const first = render(TaskChecklist, { sessionId: 'closing', checklist: plan });
    await userEvent.click(screen.getByRole('button', { expanded: true }));
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.getByText('Building the fold')).toBeTruthy();
    first.unmount();
    render(TaskChecklist, { sessionId: 'closing', checklist: plan });
    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false');
  });

  it('starts closed once every task is done', () => {
    const finished: Checklist = {
      ...plan,
      tasks: plan.tasks.map((t) => ({ ...t, status: 'completed' })),
    };
    render(TaskChecklist, { sessionId: 'finished', checklist: finished });
    expect(screen.getByText('All 3 done')).toBeTruthy();
    expect(screen.getByRole('button').getAttribute('aria-expanded')).toBe('false');
  });

  it('shows a TodoWrite list without task numbers', () => {
    render(TaskChecklist, {
      sessionId: 'todos',
      checklist: {
        showing: 'todos',
        tasks: [],
        todos: [{ id: '1', subject: 'x', status: 'pending', blockedBy: [] }],
      },
    });
    const region = screen.getByRole('region', { name: 'Todos' });
    expect(region.textContent).not.toContain('#1');
  });
});

describe('task tool calls in the chat', () => {
  it('name the task from the list when the call gives only its id', () => {
    const taskSubject = (id: string) => (id === '2' ? 'SM2 Build the fold' : undefined);
    expect(
      summarize(tool('s', 'TaskUpdate', { taskId: '2', status: 'completed' }), { taskSubject })
        .target,
    ).toBe('#2 SM2 Build the fold');
    expect(summarize(tool('g', 'TaskGet', { taskId: '2' }), { taskSubject }).target).toBe(
      '#2 SM2 Build the fold',
    );
    // A task the list no longer holds (deleted) keeps its number.
    expect(
      summarize(tool('x', 'TaskUpdate', { taskId: '9', status: 'deleted' }), { taskSubject }),
    ).toMatchObject({ verb: 'Delete task', target: '#9' });
  });

  it('read as what they did to which task', () => {
    expect(
      summarize(
        tool(
          'a',
          'TaskCreate',
          { subject: 'SM1', description: 'd' },
          {
            resultText: 'Task #4 created successfully: SM1',
          },
        ),
      ),
    ).toEqual({ verb: 'Add task', target: 'SM1', detail: '#4' });
    expect(summarize(tool('b', 'TaskUpdate', { taskId: '4', status: 'in_progress' }))).toEqual({
      verb: 'Start task',
      target: '#4',
      detail: undefined,
    });
    expect(
      summarize(tool('c', 'TaskUpdate', { taskId: 5, subject: 'Renamed', addBlockedBy: ['4'] })),
    ).toEqual({ verb: 'Change task', target: '#5 Renamed', detail: 'after #4' });
    expect(summarize(tool('d', 'TaskUpdate', { taskId: '4', status: 'completed' })).verb).toBe(
      'Finish task',
    );
    expect(
      summarize(tool('e', 'TaskList', {}, { resultText: '#1 [pending] A\n#2 [pending] B' })),
    ).toEqual({ verb: 'Read tasks', target: '', detail: '2 tasks' });
    expect(summarize(tool('f', 'TaskGet', { taskId: '2' }))).toEqual({
      verb: 'Read task',
      target: '#2',
    });
  });
});
