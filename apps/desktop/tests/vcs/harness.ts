import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { expect, vi } from 'vitest';
import GitPanel from '../../src/lib/components/vcs/GitPanel.svelte';
import WorkspaceAsk from '../../src/lib/components/files/WorkspaceAsk.svelte';
import type { GitDiffTarget } from '../../src/lib/components/vcs/changes';
import { GitStatuses } from '../../src/lib/git/git-status.svelte';
import { setup } from '../layout/harness';
import { GitStub, everyState } from '../git/stub';

/**
 * The Git panel alone, on the in-memory repository of `../git/stub` (the
 * service isn't needed): its own status stores, the app's context for the
 * settings and the confirms (answered in the real dialog).
 */

export const KEY = 'wobble-id/s1';

export type PanelOptions = {
  stub?: GitStub;
  /** The phone's sheet. */
  phone?: boolean;
  /** The chat's agent is mid-turn. */
  working?: boolean;
  /** The machine has no bin (`git.discard`'s `trashed`). */
  noBin?: boolean;
};

export const renderPanel = async (o: PanelOptions = {}) => {
  const stub = o.stub ?? everyState({ merging: false });
  if (o.noBin) stub.hasBin = false;
  const env = await setup();
  const statuses = new GitStatuses();
  statuses.init({ apiFor: () => stub.api, supports: () => true, machineName: () => 'wobble' });
  const opened: GitDiffTarget[] = [];
  const onClose = vi.fn();
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const view = render(GitPanel, {
    props: {
      chatKey: KEY,
      api: stub.api,
      statuses,
      machineName: 'wobble',
      working: o.working ?? false,
      sheet: o.phone ?? false,
      onOpenDiff: (d: GitDiffTarget) => opened.push(d),
      onClose,
    },
    context: env.context,
  });
  render(WorkspaceAsk, { context: env.context });
  const store = statuses.of(KEY);
  await waitFor(() => expect(store.status).not.toBeNull());
  return { stub, env, statuses, store, opened, onClose, user, view };
};

export const panel = () => screen.getByRole('region', { name: 'Git' });
/** A list of the Changes (`Unstaged`, `Staged`, `Elsewhere in the repository`). */
export const list = (name: string) => within(panel()).getByRole('list', { name });
export const queryList = (name: string) => within(panel()).queryByRole('list', { name });
/** The rows of a list: each row's shown path, with its letter (`M modified.ts`). */
export const rows = (name: string) =>
  within(list(name))
    .queryAllByRole('listitem')
    .map((li) => {
      const letter = li.querySelector('[data-letter]')?.textContent?.trim() ?? '';
      const path = li.querySelector('[data-path]')?.getAttribute('data-path') ?? '';
      return `${letter} ${path}`;
    });
/** The button that opens a row's diff (the row's focus stop). */
export const rowButton = (name: string, path: string) =>
  within(list(name)).getByRole('button', { name: new RegExp(`^${escape(path)},`) });

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Opens a dropdown menu from its trigger (jsdom lays nothing out). */
export const openMenu = async (
  user: ReturnType<typeof userEvent.setup>,
  trigger: HTMLElement,
): Promise<void> => {
  trigger.getClientRects = () => [new DOMRect(0, 0, 24, 24)] as unknown as DOMRectList;
  await user.click(trigger);
};

/** The confirm dialog showing now. */
export const dialog = () => screen.findByRole('alertdialog');
