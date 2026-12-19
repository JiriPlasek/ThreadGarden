import { render, screen, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import type { Checklist } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import TasksPanel from '../../src/lib/components/chat/TasksPanel.svelte';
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

const panel = (props: Partial<Parameters<typeof render<typeof TasksPanel>>[1] & object> = {}) =>
  render(TasksPanel, { checklist: plan, agentName: 'Claude', onClose: () => {}, ...props });

describe('the Tasks panel', () => {
  it('lists the tasks with progress, what is in progress, and what each waits on', () => {
    panel();
    const region = screen.getByRole('region', { name: 'Tasks' });
    expect(within(region).getByText('1/3 done')).toBeTruthy();
    expect(region.querySelector('[data-tasks-current]')?.textContent).toContain(
      'Building the fold',
    );
    const items = within(region).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-status'))).toEqual([
      'completed',
      'in_progress',
      'pending',
    ]);
    expect(items[1]!.textContent).toContain('Fold TaskCreate and TaskUpdate');
    // #2 is done before #3 can start; #1 being done doesn't hold #2 back.
    expect(within(items[2]!).getByLabelText('Blocked')).toBeTruthy();
    expect(items[2]!.textContent).toContain('after #2');
    expect(items[1]!.textContent).not.toContain('after');
    expect(items[2]!.textContent).toContain('ui');
  });

  it('says when everything is done', () => {
    panel({
      checklist: { ...plan, tasks: plan.tasks.map((t) => ({ ...t, status: 'completed' })) },
    });
    expect(screen.getByText('All 3 done')).toBeTruthy();
  });

  it('shows a TodoWrite list without task numbers', () => {
    panel({
      checklist: {
        showing: 'todos',
        tasks: [],
        todos: [{ id: '1', subject: 'x', status: 'pending', blockedBy: [] }],
      },
    });
    expect(screen.getByRole('list', { name: 'Todo list' }).textContent).not.toContain('#1');
  });

  it('closes on Escape as a drawer, and from its button', async () => {
    const onClose = vi.fn();
    panel({ overlay: true, onClose });
    await userEvent.click(screen.getByRole('button', { name: 'Hide tasks' }));
    screen.getByRole('button', { name: 'Hide tasks' }).focus();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('is a dialog on the phone', () => {
    panel({ sheet: true });
    expect(screen.getByRole('dialog', { name: 'Tasks' })).toBeTruthy();
  });

  it('without a list, says what will show, and offers to turn the to-do tool on', async () => {
    const turnOn = vi.fn(async () => {});
    panel({
      checklist: null,
      offer: { text: "Claude Code's to-do tools are off on This PC.", turnOn },
    });
    expect(screen.getByText('No tasks yet.')).toBeTruthy();
    expect(screen.getByText(/to-do tools are off on This PC/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(turnOn).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();
    expect(screen.getByText(/Turned on/)).toBeTruthy();
  });

  it('says why turning it on failed, and keeps the button', async () => {
    panel({
      checklist: null,
      offer: {
        text: 'Off.',
        turnOn: async () => {
          throw new Error('Update This PC to turn it on from here.');
        },
      },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(screen.getByRole('alert').textContent).toBe('Update This PC to turn it on from here.');
    expect(screen.getByRole('button', { name: 'Turn on' })).toBeTruthy();
  });

  it('offers nothing without an offer', () => {
    panel({ checklist: null });
    expect(screen.queryByRole('button', { name: 'Turn on' })).toBeNull();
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
