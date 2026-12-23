import type { AwayItem, ScheduledSend } from '@threadgarden/protocol';
import { expect, it } from 'vitest';
import { waitingMessages, type WaitingMessage } from '../../src/lib/bar/waiting';
import type { MachineScope } from '../../src/lib/state/scope';

/** Every message that will go out by itself (the bottom bar's Scheduled messages). */

const LOCAL = 'this-pc-id';
const UBUNTU = 'machine-1';
const STUDIO = 'machine-2';

/** A message a machine's service sends later. */
const send = (id: string, over: Partial<ScheduledSend> = {}): ScheduledSend => ({
  id,
  sessionId: `chat-${id}`,
  text: `message ${id}`,
  imageCount: 0,
  sendAt: 1_000,
  createdAt: 1,
  state: 'pending',
  afterLimitReset: false,
  rescheduled: false,
  ...over,
});

/** A message waiting on this device for the Studio. */
const kept = (id: string, over: Partial<AwayItem> = {}): AwayItem => ({
  id,
  machineId: STUDIO,
  sessionId: `chat-${id}`,
  kind: 'send',
  text: `message ${id}`,
  imageCount: 0,
  cwd: null,
  createdAt: 1,
  state: 'waiting',
  reason: null,
  error: null,
  ...over,
});

/** The list, with these schedules by machine and these messages waiting here; the Studio is off. */
const listed = (schedules: Record<string, ScheduledSend[]>, waiting: AwayItem[] = []) =>
  waitingMessages(
    {
      all: () =>
        Object.entries(schedules).map(
          ([machineId, items]) => ({ machineId, scheduled: { items } }) as unknown as MachineScope,
        ),
    },
    { all: () => waiting },
    (machineId) => machineId === STUDIO,
  );
const texts = (list: WaitingMessage[]) => list.map((m) => m.text);

it('lists messages with a time, waiting for a reset and waiting for a machine', () => {
  const list = listed(
    {
      [LOCAL]: [send('a', { sendAt: 3_000 }), send('b', { sendAt: 2_000, afterLimitReset: true })],
      // A chat the limit cut off continues by itself.
      [UBUNTU]: [send('c', { sendAt: 1_000, auto: true })],
    },
    [kept('d')],
  );
  const common = { error: null, failed: false };
  expect(list).toEqual([
    {
      ...common,
      machineId: UBUNTU,
      sessionId: 'chat-c',
      text: 'message c',
      at: 1_000,
      waitsFor: 'reset',
    },
    {
      ...common,
      machineId: LOCAL,
      sessionId: 'chat-b',
      text: 'message b',
      at: 2_000,
      waitsFor: 'reset',
    },
    {
      ...common,
      machineId: LOCAL,
      sessionId: 'chat-a',
      text: 'message a',
      at: 3_000,
      waitsFor: 'time',
    },
    {
      ...common,
      machineId: STUDIO,
      sessionId: 'chat-d',
      text: 'message d',
      at: null,
      waitsFor: 'machine',
    },
  ]);
  expect(listed({ [LOCAL]: [] })).toEqual([]);
});

it('puts a failed one first with its error', () => {
  const list = listed(
    {
      [LOCAL]: [
        send('soon'),
        send('stopped', { sendAt: 9_000, state: 'failed', error: 'The chat stopped.' }),
        send('unsaid', { state: 'failed' }),
      ],
    },
    [
      kept('next'),
      kept('refused', { state: 'failed', reason: 'refused', error: 'No such chat.' }),
      kept('start', { state: 'failed', reason: 'start' }),
    ],
  );
  expect(list.map((m) => [m.text, m.failed, m.at, m.error])).toEqual([
    ['message stopped', true, null, 'The chat stopped.'],
    ['message unsaid', true, null, null],
    ['message refused', true, null, 'No such chat.'],
    // Its service gives no words for this one.
    ['message start', true, null, "The machine didn't come up."],
    ['message soon', false, 1_000, null],
    ['message next', false, null, null],
  ]);
});

it("leaves out an away machine's own schedule", () => {
  // They can't go out while it is off, and one that failed there can't be sent again.
  const theirs = [send('theirs'), send('failed', { state: 'failed', error: 'Failed.' })];
  expect(texts(listed({ [LOCAL]: [send('mine')], [STUDIO]: theirs }, [kept('kept')]))).toEqual([
    'message mine',
    'message kept',
  ]);
});

it('leaves out one that is going out', () => {
  expect(
    listed({ [LOCAL]: [send('a', { state: 'sending' })] }, [kept('b', { state: 'sending' })]),
  ).toEqual([]);
});

it('knows no time for one held back while other chats continue', () => {
  const list = listed({
    [LOCAL]: [
      send('held', { sendAt: 500, auto: true, afterLimitReset: true, waiting: true }),
      send('later', { sendAt: 2_000 }),
      send('also later', { sendAt: 2_000 }),
    ],
  });
  expect(list.map((m) => [m.text, m.at, m.waitsFor])).toEqual([
    ['message later', 2_000, 'time'],
    ['message also later', 2_000, 'time'],
    ['message held', null, 'reset'],
  ]);
});
