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

describe('Threadgarden tools that change something: odd input', () => {
  const tg = (name: string, input: Record<string, unknown>) =>
    summarize(tool('t1', `mcp__threadgarden_app__${name}`, input), { stats: false });

  it('never throws on missing or mistyped fields', () => {
    expect(tg('save_process', {})).toEqual({ verb: 'Save process', target: ': ' });
    expect(tg('delete_process', { name: 7 })).toEqual({ verb: 'Delete process', target: '' });
    expect(tg('order_processes', { names: 'dev' })).toEqual({
      verb: 'Order processes',
      target: '',
    });
    expect(tg('order_processes', { names: ['dev', 3, null] }).target).toBe('dev, , ');
    expect(tg('schedule_followup', { message: 'x', minutes: '20' })).toEqual({
      verb: 'Schedule follow-up',
      target: 'x',
    });
    expect(tg('schedule_followup', {})).toEqual({ verb: 'Schedule follow-up', target: '' });
  });

  it('shows the first line of a long message, and the span at the edges', () => {
    expect(tg('schedule_followup', { message: 'Check\nthe build', minutes: 1 })).toEqual({
      verb: 'Schedule follow-up',
      target: 'Check …',
      detail: 'in 1 min',
    });
    expect(tg('schedule_followup', { message: 'x', minutes: 59 }).detail).toBe('in 59 min');
    expect(tg('schedule_followup', { message: 'x', minutes: 60 }).detail).toBe('in 1 h');
    expect(tg('schedule_followup', { message: 'x', minutes: 10080 }).detail).toBe('in 7 days');
  });

  it('a replace shows as a change only when replace is exactly true', () => {
    expect(tg('save_process', { name: 'a', command: 'b', replace: 'true' }).verb).toBe(
      'Save process',
    );
    expect(tg('save_process', { name: 'a', command: 'b', replace: false }).verb).toBe(
      'Save process',
    );
  });
});

describe('a follow-up in days', () => {
  it('says days, as the service does', () => {
    const at = (minutes: number) =>
      summarize(tool('t1', 'mcp__threadgarden_app__schedule_followup', { message: 'x', minutes }), {
        stats: false,
      }).detail;
    expect(at(10080)).toBe('in 7 days');
    expect(at(1440 + 180)).toBe('in 1 day 3 h');
    expect(at(45)).toBe('in 45 min');
  });
});
