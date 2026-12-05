import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import TabsBar from '../../src/lib/components/layout/TabsBar.svelte';
import { setup } from '../layout/harness';

describe('tooltips', () => {
  // A tooltip sits in <body>, outside the app's clipped shell. Placed `absolute`, one whose
  // button is scrolled out of sight (focus coming back to it after Esc) lengthened the page:
  // a page scrollbar, and the whole interface scrolled up over empty space.
  it('are fixed to the window, so they never make the page scroll', async () => {
    const { context } = await setup();
    render(TabsBar, { context });
    await userEvent.hover(screen.getByRole('button', { name: 'New chat' }));
    await waitFor(
      () => {
        const wrapper = document.querySelector<HTMLElement>('[data-bits-floating-content-wrapper]');
        expect(wrapper?.style.position).toBe('fixed');
      },
      { timeout: 2000 },
    );
  });
});
