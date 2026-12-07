import { FILES_CAPABILITY, GIT_CAPABILITY } from '@threadgarden/protocol';
import { screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderChat } from '../files/chat-harness';
import { resetFakes } from '../files/fake-editor';
import { GitStub } from '../git/stub';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));
vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

vi.setConfig({ testTimeout: 15_000 });

beforeEach(() => resetFakes());

/** On the phone, Git is in the chat's menu and opens as a sheet over the chat. */
const start = async () => {
  const stub = new GitStub({ files: { 'a.ts': 'a\n' }, origin: true });
  stub.write('a.ts', 'a\nb\n');
  stub.stageText('b.ts', 'b\n');
  const env = await renderChat({ capabilities: ['remote', FILES_CAPABILITY, GIT_CAPABILITY] });
  stub.serve(env.server);
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const sheet = await openGit(user);
  return { stub, sheet, user, ...env };
};

/** Opens the sheet from the chat's menu. */
const openGit = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
  const trigger = screen.getByRole('button', { name: 'Chat state' });
  trigger.getClientRects = () => [new DOMRect(0, 0, 24, 24)] as unknown as DOMRectList;
  await user.click(trigger);
  await user.click(await screen.findByRole('menuitem', { name: 'Show Git' }));
  const sheet = await screen.findByRole('dialog', { name: 'Git' });
  await waitFor(() => expect(within(sheet).getByRole('list', { name: 'Staged' })).toBeTruthy());
  return sheet;
};

/** What Android's Back does (PhoneShell): Escape to the top open dialog. */
const back = (): void => {
  const OPEN = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';
  const top = [...document.querySelectorAll<HTMLElement>(OPEN)].at(-1);
  expect(top?.getAttribute('aria-label')).toBe('Git');
  top!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
};

describe('Git on the phone', () => {
  it('the sheet shows Changes, Commit, Pull and Push, and nothing else', async () => {
    const { sheet } = await start();
    expect(within(sheet).getByRole('list', { name: 'Staged' })).toBeTruthy();
    expect(within(sheet).getByRole('textbox', { name: 'Commit summary' })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Commit' })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Pull' })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Push' })).toBeTruthy();
    // History, Stash, the branch menu, Fetch and hunk staging stay on the desktop.
    expect(within(sheet).queryByRole('button', { name: 'History' })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: /^Stashes/ })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: 'Fetch' })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: /^Branch / })).toBeNull();
    expect(within(sheet).getByText('main')).toBeTruthy();
  });

  it('stages, commits and pushes', async () => {
    const { sheet, user, stub } = await start();
    await user.click(within(sheet).getByRole('button', { name: 'Stage a.ts' }));
    await waitFor(() => expect(within(sheet).queryByRole('list', { name: 'Unstaged' })).toBeNull());
    await user.type(
      within(sheet).getByRole('textbox', { name: 'Commit summary' }),
      'From the phone',
    );
    await user.click(within(sheet).getByRole('button', { name: 'Commit' }));
    await waitFor(() => expect(stub.calls('git.commit')).toHaveLength(1));
    await user.click(within(sheet).getByRole('button', { name: 'Push' }));
    await waitFor(() => expect(stub.remote.get('origin/main')).toBe(stub.head));
  });

  it('Escape and Android Back close the sheet', async () => {
    const { user } = await start();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Git' })).toBeNull());
    await openGit(user);
    back();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Git' })).toBeNull());
  });

  it('keeps the commit draft across a diff opened over the sheet', async () => {
    const { sheet, user } = await start();
    await user.type(within(sheet).getByRole('textbox', { name: 'Commit summary' }), 'Half written');
    await user.click(within(sheet).getByRole('button', { name: /^a\.ts,/ }));
    // The diff takes the screen: the sheet goes.
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Git' })).toBeNull());
    const again = await openGit(user);
    expect(
      (within(again).getByRole('textbox', { name: 'Commit summary' }) as HTMLInputElement).value,
    ).toBe('Half written');
  });

  it('Hide Git closes the sheet', async () => {
    const { sheet, user } = await start();
    await user.click(within(sheet).getByRole('button', { name: 'Hide Git' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Git' })).toBeNull());
  });
});
