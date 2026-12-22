import { FILES_CAPABILITY, GIT_CAPABILITY } from '@threadgarden/protocol';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { tick } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GIT_KEY } from '../../src/lib/state/settings.svelte';
import { renderChat } from '../files/chat-harness';
import { diffs, resetFakes } from '../files/fake-editor';
import { GitStub } from '../git/stub';
import { list } from './harness';

vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

beforeEach(() => resetFakes());

const gitPanel = () => screen.queryByRole('region', { name: 'Git' });
const ctrlShiftG = () =>
  fireEvent.keyDown(window, { key: 'G', code: 'KeyG', ctrlKey: true, shiftKey: true });

/** A chat whose machine serves `git.*` from the stub (a change to `a.ts` unstaged). */
const start = async (capabilities = ['remote', FILES_CAPABILITY, GIT_CAPABILITY]) => {
  const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
  stub.write('a.ts', 'a\nb\n');
  const env = await renderChat({ capabilities });
  stub.serve(env.server);
  return { stub, ...env, user: userEvent.setup({ pointerEventsCheck: 0 }) };
};

describe('the Git panel in a chat', () => {
  it('opens and closes with its header icon, in the side panel place', async () => {
    const { user, app, workspace } = await start();
    const icon = screen.getByRole('button', { name: 'Git panel' });
    expect(icon.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+G');
    await user.click(icon);
    await waitFor(() => expect(gitPanel()).toBeTruthy());
    expect(screen.queryByRole('region', { name: 'Activity' })).toBeNull();
    await waitFor(() =>
      expect(within(gitPanel()!).getByRole('list', { name: 'Unstaged' })).toBeTruthy(),
    );
    expect(icon.getAttribute('aria-pressed')).toBe('true');
    expect(workspace.panel).toBe('git');
    expect(app.settings.lastPanel).toBe('git');

    await user.click(within(gitPanel()!).getByRole('button', { name: 'Hide Git' }));
    await waitFor(() => expect(gitPanel()).toBeNull());
    expect(workspace.panel).toBeNull();
  });

  it("the bottom bar's Git opens it in the chat it is of, and never closes it", async () => {
    const { app, workspace } = await start();
    const key = app.tabs.active!;
    app.interaction.gitPanelFor = `${key}-another`;
    await tick();
    expect(gitPanel()).toBeNull();
    app.interaction.gitPanelFor = key;
    await waitFor(() => expect(gitPanel()).toBeTruthy());
    expect(workspace.panel).toBe('git');
    expect(app.interaction.gitPanelFor).toBeNull();
    app.interaction.gitPanelFor = key;
    await waitFor(() => expect(app.interaction.gitPanelFor).toBeNull());
    expect(gitPanel()).toBeTruthy();
  });

  it('Ctrl+Shift+G toggles it for the chat, and remembers it', async () => {
    const { app, server, workspace } = await start();
    await ctrlShiftG();
    await waitFor(() => expect(gitPanel()).toBeTruthy());
    expect(workspace.panel).toBe('git');
    const saved = server
      .calls('uiState.set')
      .filter((c) => (c.params as { key: string }).key === GIT_KEY);
    expect(saved.at(-1)!.params).toEqual({ key: GIT_KEY, value: true });
    // Files replaces it, and Git comes back in Files' place.
    await fireEvent.keyDown(window, { key: 'E', code: 'KeyE', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Files' })).toBeTruthy());
    expect(gitPanel()).toBeNull();
    expect(app.settings.gitOpen).toBe(false);
    await ctrlShiftG();
    await waitFor(() => expect(gitPanel()).toBeTruthy());
    await ctrlShiftG();
    await waitFor(() => expect(gitPanel()).toBeNull());
  });

  it("its status is the chat's, shared through the store by chat key", async () => {
    const { user, stub } = await start();
    await user.click(screen.getByRole('button', { name: 'Git panel' }));
    await waitFor(() => expect(stub.calls('git.status').length).toBeGreaterThan(0));
    expect(stub.calls('git.status')[0]).toEqual({ sessionId: 's1' });
  });

  it('on an old machine the icon is disabled with the update line, and the key does nothing', async () => {
    const { user } = await start(['remote', FILES_CAPABILITY]);
    const icon = screen.getByRole('button', { name: /^Git panel/ });
    expect(icon.getAttribute('aria-label')).toMatch(
      /^Git panel\. Update Threadgarden on .+ for Git\.$/,
    );
    expect(icon.getAttribute('aria-disabled')).toBe('true');
    await user.click(icon);
    await ctrlShiftG();
    await new Promise((r) => setTimeout(r, 20));
    expect(gitPanel()).toBeNull();
  });

  it("a change, a conflict or a history file opens its git diff tab, by the repository's path, in a subfolder chat", async () => {
    // The chat's folder is `app` in its repository.
    const stub = new GitStub({
      chatPrefix: 'app',
      files: { 'app/a.ts': 'a\n', 'app/c.ts': 'c\n', 'app/h.ts': 'h\n' },
    });
    const sha = stub.commitFiles({ 'app/h.ts': 'h\nmore\n' }, 'Grow h');
    stub.write('app/a.ts', 'a\nb\n');
    stub.startMerge({ ref: 'feature', conflicts: ['app/c.ts'] });
    const env = await renderChat({ capabilities: ['remote', FILES_CAPABILITY, GIT_CAPABILITY] });
    stub.serve(env.server);
    const { workspace } = env;
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const drawn = () => diffs.filter((d) => !d.destroyed).at(-1)?.options;
    await user.click(screen.getByRole('button', { name: 'Git panel' }));

    // A change: the unstaged diff, shown by its path in the chat's folder.
    const unstaged = await waitFor(() =>
      within(list('Unstaged')).getByRole('button', { name: /^a\.ts,/ }),
    );
    await user.click(unstaged);
    await waitFor(() => expect(workspace.active).toBe('diff:git:unstaged:app/a.ts'));
    expect(screen.getByRole('tab', { name: 'Changes to a.ts, unstaged' })).toBeTruthy();
    await waitFor(() => expect(drawn()?.after).toBe('a\nb\n'));
    expect(drawn()?.before).toBe('a\n');
    expect(stub.calls('git.diff').at(-1)).toEqual({ sessionId: 's1', path: 'app/a.ts' });

    // A conflict, from the bar of the merge in progress.
    await user.click(within(gitPanel()!).getByRole('button', { name: 'c.ts' }));
    await waitFor(() => expect(workspace.active).toBe('diff:git:unstaged:app/c.ts'));
    expect(screen.getByRole('tab', { name: 'Changes to c.ts, unstaged' })).toBeTruthy();

    // A file of a commit in History.
    await user.click(within(gitPanel()!).getByRole('button', { name: /^History/ }));
    await user.click(await within(gitPanel()!).findByRole('button', { name: /^Commit .*Grow h/ }));
    const files = await within(gitPanel()!).findByRole('list', {
      name: `Files in ${sha.slice(0, 7)}`,
    });
    await user.click(within(files).getByRole('button', { name: /^h\.ts,/ }));
    await waitFor(() => expect(workspace.active).toBe(`diff:git:commit:${sha}:app/h.ts`));
    expect(
      screen.getByRole('tab', { name: `Changes to h.ts, commit ${sha.slice(0, 7)}` }),
    ).toBeTruthy();
    await waitFor(() => expect(drawn()?.after).toBe('h\nmore\n'));
    expect(stub.calls('git.diff').at(-1)).toMatchObject({ path: 'app/h.ts', commit: sha });
  });

  it('the keyboard help lists the panel key and Ctrl+Enter to commit', async () => {
    const { SHORTCUTS, formatShortcut } = await import('../../src/lib/shortcuts');
    const keys = (id: string) =>
      SHORTCUTS.find((s) => s.id === id)?.combos.map((c) => formatShortcut(c, 'other'));
    expect(keys('git-toggle')).toEqual(['Ctrl+Shift+G']);
    expect(
      SHORTCUTS.find((s) => s.id === 'git-toggle')?.combos.map((c) => formatShortcut(c, 'mac')),
    ).toEqual(['⇧⌘G']);
    expect(keys('git-commit')).toEqual(['Ctrl+Enter']);
  });
});
