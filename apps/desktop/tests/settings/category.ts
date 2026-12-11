import { fireEvent, within } from '@testing-library/svelte';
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

/**
 * Selects a machine in Settings → Machines' list (`name`: its row's; on the
 * phone, opens its page) and returns its detail, the group named after it.
 */
export const selectMachine = async (container: HTMLElement, name: string): Promise<HTMLElement> => {
  const list = within(container).queryByRole('listbox', { name: 'Machines' });
  await fireEvent.click(
    list
      ? within(list).getByRole('option', { name })
      : within(within(container).getByRole('list', { name: 'Machines' })).getByRole('button', {
          name,
        }),
  );
  return within(container).getByRole('group', { name });
};

/** Shows one of a machine's tabs in its detail (`detail`: the group `selectMachine` returns). */
export const showTab = async (detail: HTMLElement, name: string): Promise<void> => {
  await fireEvent.click(within(detail).getByRole('tab', { name }));
};
