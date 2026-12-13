import { describe, expect, it } from 'vitest';
import { editDiffs, summarize } from '../../src/lib/components/chat/tools';
import { tool } from './fixtures';

const edit = () =>
  tool('e1', 'Edit', { file_path: '/a.ts', old_string: 'a\nb\n', new_string: 'a\nc\n' });

describe('edit diffs', () => {
  it('computes an edit diff once per item and content', () => {
    const first = editDiffs(edit())!;
    // A new object for the same item (e.g. its status changed) reuses the computation.
    expect(editDiffs({ ...edit(), status: 'error' })).toBe(first);
    expect(summarize(edit()).stats).toEqual({ added: 1, removed: 1 });
    // Changed content is diffed again.
    const changed = tool('e1', 'Edit', { file_path: '/a.ts', old_string: 'a', new_string: 'z' });
    expect(editDiffs(changed)).not.toBe(first);
  });

  it('summaries can skip diff stats (permission previews)', () => {
    expect(summarize(edit(), { stats: false })).toEqual({ verb: 'Edit', target: '/a.ts' });
  });
});

describe('Threadgarden tools that change something', () => {
  const tg = (name: string, input: Record<string, unknown>) =>
    summarize(tool('t1', `mcp__threadgarden_app__${name}`, input), { stats: false });

  it('reads plainly in the chat and on the permission card', () => {
    expect(tg('list_processes', {})).toEqual({
      verb: 'Processes',
      target: '',
      detail: 'what the Processes panel holds',
    });
    expect(tg('save_process', { name: 'dev', command: 'pnpm dev' })).toEqual({
      verb: 'Save process',
      target: 'dev: pnpm dev',
    });
    expect(tg('save_process', { name: 'dev', command: 'vite', replace: true })).toEqual({
      verb: 'Change process',
      target: 'dev: vite',
    });
    expect(tg('delete_process', { name: 'old' })).toEqual({
      verb: 'Delete process',
      target: 'old',
    });
    expect(tg('order_processes', { names: ['dev', 'test'] })).toEqual({
      verb: 'Order processes',
      target: 'dev, test',
    });
    expect(tg('schedule_followup', { message: 'Check the build.', minutes: 20 })).toEqual({
      verb: 'Schedule follow-up',
      target: 'Check the build.',
      detail: 'in 20 min',
    });
    expect(tg('schedule_followup', { message: 'Later', minutes: 125 }).detail).toBe('in 2 h 5 min');
  });
});
