import { expect, it } from 'vitest';
import { TurnEvents } from '../../src/coordinator/turn-events.js';
import { settle } from '../chat/live-helpers.js';

it('knows nothing of a deleted chat any more', async () => {
  const told: string[] = [];
  const events = new TurnEvents({
    statusChanged: (id, status) => void told.push(`${id} ${status}`),
    turnEnded: async (id, ok) => void told.push(`${id} ended ${ok}`),
    continues: () => false,
    onError: (e) => void told.push(String(e)),
  });
  events.statusChanged('a', 'working');
  events.statusChanged('b', 'working');
  await settle();
  told.length = 0;
  events.statusChanged('a', 'needsYou');
  events.forget('a');
  // No turn is open, and what a new chat with the id tells is news.
  events.statusChanged('a', 'needsYou');
  events.forget('a');
  events.statusChanged('a', 'failed');
  events.statusChanged('b', 'failed');
  await settle();
  expect(told).toEqual(['a failed', 'b failed', 'b ended false']);
});
