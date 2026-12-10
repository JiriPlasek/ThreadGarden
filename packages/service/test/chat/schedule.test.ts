import { describe, expect, it } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  CRON_MAX_MS,
  ScheduleTracker,
  WAKE_GRACE_MS,
  type ScheduleChange,
} from '../../src/chat/schedule.js';

const MIN = 60_000;

const toolUse = (id: string, name: string, input: unknown): SDKMessage =>
  ({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    parent_tool_use_id: null,
  }) as never;

const toolResult = (id: string, out: unknown, isError = false): SDKMessage =>
  ({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: isError }],
    },
    parent_tool_use_id: null,
    tool_use_result: out,
  }) as never;

const setup = () => {
  let now = 1_000_000;
  const t = new ScheduleTracker(() => now);
  return { t, advance: (ms: number) => (now += ms), now: () => now };
};

describe('ScheduleTracker', () => {
  it('a wake-up is pending until its time plus the grace', () => {
    const { t, advance, now } = setup();
    expect(t.pending).toBe(false);
    t.apply(toolUse('w1', 'ScheduleWakeup', { delaySeconds: 1200, prompt: '/loop x' }));
    expect(t.pending).toBe(true);
    t.apply(toolResult('w1', { scheduledFor: now() + 20 * MIN, clampedDelaySeconds: 1200 }));
    advance(20 * MIN + WAKE_GRACE_MS - 1);
    expect(t.pending).toBe(true);
    advance(1);
    expect(t.pending).toBe(false);
  });

  it('the call alone counts, with the delay clamped to an hour', () => {
    const { t, advance } = setup();
    t.apply(toolUse('w1', 'ScheduleWakeup', { delaySeconds: 99_999 }));
    advance(60 * MIN + WAKE_GRACE_MS - 1);
    expect(t.pending).toBe(true);
    advance(1);
    expect(t.pending).toBe(false);
  });

  it('stop ends a wake-up', () => {
    const { t } = setup();
    t.apply(toolUse('w1', 'ScheduleWakeup', { delaySeconds: 600 }));
    t.apply(toolUse('w2', 'ScheduleWakeup', { stop: true }));
    t.apply(toolResult('w2', { stopped: true, cancelledWakeups: 1 }));
    expect(t.pending).toBe(false);
  });

  it('a failed wake-up call keeps nothing new from its answer', () => {
    const { t, now } = setup();
    t.apply(toolUse('w1', 'ScheduleWakeup', { stop: true }));
    t.apply(toolResult('w1', { scheduledFor: now() + 10 * MIN }, true));
    expect(t.pending).toBe(false);
  });

  it('a recurring job holds until deleted', () => {
    const { t, advance } = setup();
    t.apply(toolUse('c1', 'CronCreate', { cron: '*/15 * * * *', prompt: 'check' }));
    expect(t.pending).toBe(false);
    t.apply(toolResult('c1', { id: 'job-1', humanSchedule: 'every 15 min', recurring: true }));
    advance(3 * 24 * 60 * MIN);
    expect(t.pending).toBe(true);
    t.apply(toolUse('d1', 'CronDelete', { id: 'job-1' }));
    t.apply(toolResult('d1', { id: 'job-1' }));
    expect(t.pending).toBe(false);
  });

  it('a recurring job ends after 7 days', () => {
    const { t, advance } = setup();
    t.apply(toolUse('c1', 'CronCreate', { cron: '0 * * * *', prompt: 'p' }));
    t.apply(toolResult('c1', { id: 'job-1', humanSchedule: 'hourly', recurring: true }));
    advance(CRON_MAX_MS - 1);
    expect(t.pending).toBe(true);
    advance(1);
    expect(t.pending).toBe(false);
  });

  it('a one-shot job ends after it fires', () => {
    const { t, advance, now } = setup();
    t.apply(toolUse('c1', 'CronCreate', { cron: '30 14 * * *', prompt: 'p', recurring: false }));
    t.apply(
      toolResult('c1', {
        id: 'job-1',
        humanSchedule: 'at 14:30',
        recurring: false,
        nextFireAt: now() + 30 * MIN,
      }),
    );
    advance(30 * MIN + WAKE_GRACE_MS - 1);
    expect(t.pending).toBe(true);
    advance(1);
    expect(t.pending).toBe(false);
  });

  it('other tools and clear', () => {
    const { t } = setup();
    t.apply(toolUse('x1', 'Bash', { command: 'ls' }));
    t.apply(toolResult('x1', { id: 'job-x', recurring: true }));
    expect(t.pending).toBe(false);
    t.apply(toolUse('w1', 'ScheduleWakeup', { delaySeconds: 600 }));
    t.clear();
    expect(t.pending).toBe(false);
  });
});

describe('what a tracker tells', () => {
  const told = () => {
    const changes: ScheduleChange[] = [];
    const t = new ScheduleTracker(
      () => 1_000_000,
      (c) => changes.push(c),
    );
    return { t, changes };
  };

  it('a wake-up with its prompt and time, once it is answered, and its stop', () => {
    const { t, changes } = told();
    t.apply(toolUse('w1', 'ScheduleWakeup', { delaySeconds: 600, prompt: '/loop check CI' }));
    expect(changes).toEqual([]);
    t.apply(toolResult('w1', { scheduledFor: 1_620_000 }));
    expect(changes).toEqual([{ kind: 'wake', prompt: '/loop check CI', at: 1_620_000 }]);
    t.apply(toolUse('w2', 'ScheduleWakeup', { stop: true }));
    t.apply(toolResult('w2', { stopped: true }));
    expect(changes.slice(1)).toEqual([{ kind: 'wakeStopped' }]);
  });

  it('a refused wake-up is none', () => {
    const { t, changes } = told();
    t.apply(toolUse('w1', 'ScheduleWakeup', { delaySeconds: 600, prompt: '/loop x' }));
    t.apply(toolResult('w1', 'denied', true));
    expect(changes).toEqual([]);
  });

  it('a job with its schedule, prompt and limits, and its end', () => {
    const { t, changes } = told();
    t.apply(toolUse('c1', 'CronCreate', { cron: '*/10 * * * *', prompt: 'check' }));
    t.apply(
      toolResult('c1', {
        id: 'j1',
        recurring: true,
        durable: false,
        nextFireAt: 1_200_000,
        maxAgeMs: 2_592_000_000,
      }),
    );
    t.apply(toolUse('c2', 'CronCreate', { cron: '30 14 * * *', prompt: 'once', recurring: false }));
    t.apply(toolResult('c2', { id: 'j2', recurring: false, durable: true, nextFireAt: 1_300_000 }));
    t.apply(toolUse('d1', 'CronDelete', { id: 'j1' }));
    t.apply(toolResult('d1', { id: 'j1' }));
    expect(changes).toEqual([
      {
        kind: 'job',
        id: 'j1',
        cron: '*/10 * * * *',
        prompt: 'check',
        recurring: true,
        durable: false,
        nextAt: 1_200_000,
        maxAgeMs: 2_592_000_000,
      },
      {
        kind: 'job',
        id: 'j2',
        cron: '30 14 * * *',
        prompt: 'once',
        recurring: false,
        durable: true,
        nextAt: 1_300_000,
      },
      { kind: 'jobGone', id: 'j1' },
    ]);
  });

  it('a job lives as long as Claude Code says', () => {
    let now = 1_000_000;
    const t = new ScheduleTracker(() => now);
    t.apply(toolUse('c1', 'CronCreate', { cron: '0 * * * *', prompt: 'p' }));
    t.apply(toolResult('c1', { id: 'j1', recurring: true, maxAgeMs: 30 * 24 * 60 * MIN }));
    now += CRON_MAX_MS;
    expect(t.pending).toBe(true);
    now += 23 * 24 * 60 * MIN;
    expect(t.pending).toBe(false);
  });
});
