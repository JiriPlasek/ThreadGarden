import { within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';

/**
 * Shows one of Settings' categories: its tab on the desktop, its row in the
 * phone's list.
 */
export const showCategory = async (dialog: HTMLElement, name: string): Promise<void> => {
  const tab = within(dialog).queryByRole('tab', { name });
  await userEvent.click(
    tab ?? within(dialog).getByRole('button', { name: new RegExp(`^${name}( |$)`) }),
  );
};
