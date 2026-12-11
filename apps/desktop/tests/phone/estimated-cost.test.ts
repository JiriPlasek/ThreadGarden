import { screen } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import { openStateMenu, renderChat } from '../chat/mcp-harness';
import { summary } from '../layout/harness';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

it('the phone has the estimated cost in the header menu, explained in words', async () => {
  await renderChat({
    configure: (server) => {
      server.handlers['chat.open'] = () => ({
        summary: summary('s1', {
          status: 'idle',
          live: true,
          estimatedCost: { usd: 1.234, unpricedModels: ['mystery-1'] },
        }),
        header: {},
        items: [],
        hasMore: false,
        seq: 1,
      });
    },
  });
  expect(screen.queryByText('≈ $1.23')).toBeNull();
  await openStateMenu();
  expect(await screen.findByText('≈ $1.23')).toBeTruthy();
  const words = screen.getByText(/Estimated at API list prices, subagents included/);
  expect(words.textContent).toContain('Not priced: mystery-1');
});
