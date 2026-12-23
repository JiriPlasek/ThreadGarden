import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { PROCESSES_CAPABILITY, type ProcessRun, type ScheduledSend } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import BottomBar from '../../src/lib/components/bar/BottomBar.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import * as native from '../../src/lib/native';
import type { MachineChat } from '../../src/lib/state/merged-list.svelte';
import { showCategory } from '../settings/category';
import { advertise, LOCAL, setup, summary } from './harness';

const chat = (sessionId: string, title: string, machineId = LOCAL): MachineChat =>
  ({ ...summary(sessionId, { title, live: true, status: 'working' }), machineId }) as MachineChat;

/** An app whose updater has found `version` (This PC runs processes). */
const withUpdate = async (version = '0.3.1', kind: native.InstallKind = 'windows') => {
  const env = await setup((s) => advertise(s, PROCESSES_CAPABILITY));
  env.app.updates.kind = kind;
  env.app.updates.current = '0.3.0';
  env.app.updates.available = { version, notes: null };
  env.app.updates.phase = 'available';
  return env;
};

describe('update notice', () => {
  it('shows the new version and hides after dismissing', async () => {
    const env = await withUpdate();
    const dismiss = vi.spyOn(env.app.updates, 'dismiss');
    render(BottomBar, { context: env.context });
    expect(screen.getByTitle('Threadgarden 0.3.1 is available.').textContent).toBe(
      'Threadgarden 0.3.1 is available.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss update notice' }));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('asks first, naming the chats an update would stop on This PC', async () => {
    const env = await withUpdate();
    vi.spyOn(env.app.lifecycle, 'running', 'get').mockReturnValue([chat('s1', 'Fix tabs')]);
    const install = vi.spyOn(env.app.updates, 'install').mockResolvedValue();
    render(BottomBar, { context: env.context });
    await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Update and restart?' });
    expect(dialog.textContent).toContain(
      "Updating restarts Threadgarden's service on This PC, which stops: Fix tabs. You can resume them afterwards. Chats on other machines keep running.",
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(install).not.toHaveBeenCalled();
    // The closing dialog blocks pointer events on the page until it is gone.
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'));
    await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Update and restart',
      }),
    );
    expect(install).toHaveBeenCalledOnce();
  });

  it('leaves out a chat that only waits for its loop: that one comes back by itself', async () => {
    const env = await withUpdate();
    const waits = { ...chat('s2', 'Watch CI'), status: 'idle' as const, loop: true };
    const running = vi
      .spyOn(env.app.lifecycle, 'running', 'get')
      .mockReturnValue([
        chat('s1', 'Fix tabs'),
        waits,
        { ...chat('s3', 'In a run'), loop: true },
        { ...waits, sessionId: 's4', title: 'Dev server', runningTasks: 1 },
      ]);
    const install = vi.spyOn(env.app.updates, 'install').mockResolvedValue();
    render(BottomBar, { context: env.context });
    await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('which stops: Fix tabs, In a run, Dev server.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'));

    running.mockReturnValue([waits]);
    await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    expect(install).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('names scheduled messages too, and cuts a long list', async () => {
    const env = await withUpdate();
    vi.spyOn(env.app.lifecycle, 'running', 'get').mockReturnValue(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((t) => chat(t, `Chat ${t}`)),
    );
    env.app.scheduled.items = [
      { id: 'x', sessionId: 's9', state: 'pending' } as ScheduledSend,
      { id: 'y', sessionId: 's9', state: 'pending' } as ScheduledSend,
    ];
    render(BottomBar, { context: env.context });
    await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(
      'which stops: Chat a, Chat b, Chat c, Chat d, Chat e and 2 more, and 2 scheduled messages.',
    );
  });

  it('names the running processes too, and asks even with no chats', async () => {
    const env = await withUpdate();
    vi.spyOn(env.app.lifecycle, 'running', 'get').mockReturnValue([]);
    env.server.handlers['processes.all'] = () => ({
      runs: [{ runId: 'r', state: 'running' } as ProcessRun],
    });
    await env.app.scopes.local().processes.refresh();
    const install = vi.spyOn(env.app.updates, 'install').mockResolvedValue();
    render(BottomBar, { context: env.context });
    await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Update and restart?' });
    expect(dialog.textContent).toContain(
      "Updating restarts Threadgarden's service on This PC. 1 process will stop. Chats on other machines keep running.",
    );
    expect(install).not.toHaveBeenCalled();
  });

  it('installs straight away when only other machines are working', async () => {
    const env = await withUpdate();
    vi.spyOn(env.app.lifecycle, 'running', 'get').mockReturnValue([]);
    const install = vi.spyOn(env.app.updates, 'install').mockResolvedValue();
    render(BottomBar, { context: env.context });
    await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    expect(install).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('offers a download for deb and rpm installs', async () => {
    const env = await withUpdate('0.3.1', 'linux-package');
    const open = vi.spyOn(native, 'openExternal').mockResolvedValue(true);
    render(BottomBar, { context: env.context });
    expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(open).toHaveBeenCalledWith(
      'https://github.com/JiriPlasek/ThreadGarden/releases/tag/v0.3.1',
    );
  });

  it('shows what went wrong right in the notice', async () => {
    const env = await withUpdate();
    env.app.updates.lastError =
      "The update couldn't be downloaded or verified. Nothing was changed.";
    render(BottomBar, { context: env.context });
    const alert = screen.getByRole('alert');
    expect(alert.querySelector('[data-words]')?.textContent).toBe(
      "The update couldn't be downloaded or verified. Nothing was changed.",
    );
    // In short it says that much, with the whole of it on hover.
    expect(alert.querySelector('[data-brief]')?.textContent).toBe('Update failed');
    expect(alert.title).toContain('Nothing was changed.');
  });

  it('closes the confirmation at once, so the strip shows the download', async () => {
    const env = await withUpdate();
    vi.spyOn(env.app.lifecycle, 'running', 'get').mockReturnValue([chat('s1', 'Fix tabs')]);
    let finish = () => {};
    const install = vi
      .spyOn(env.app.updates, 'install')
      .mockImplementation(() => new Promise<void>((r) => (finish = r)));
    render(BottomBar, { context: env.context });
    await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Update and restart',
      }),
    );
    expect(install).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    finish();
  });

  it('shows download progress', async () => {
    const env = await withUpdate();
    env.app.updates.phase = 'downloading';
    env.app.updates.progress = 42;
    render(BottomBar, { context: env.context });
    expect(screen.getByRole('status').textContent?.trim()).toBe('Downloading update… 42%');
  });
});

describe('Settings → Updates', () => {
  const openSettings = async (env: Awaited<ReturnType<typeof setup>>) => {
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
    await showCategory(dialog, 'Updates');
    return within(dialog).getByRole('region', { name: 'Updates' });
  };

  it('shows the version and checks on request, with its error', async () => {
    const env = await setup();
    env.app.updates.kind = 'windows';
    env.app.updates.current = '0.3.0';
    const check = vi.spyOn(env.app.updates, 'check').mockImplementation(async () => {
      env.app.updates.lastError = "Couldn't reach GitHub. Try again later.";
    });
    const section = await openSettings(env);
    expect(within(section).getByText('Version 0.3.0')).toBeTruthy();
    expect(within(section).getByText('Not checked yet')).toBeTruthy();
    await userEvent.click(within(section).getByRole('button', { name: 'Check for updates' }));
    expect(check).toHaveBeenCalledWith({ manual: true });
    expect(
      await within(section).findByText("Couldn't reach GitHub. Try again later."),
    ).toBeTruthy();
  });

  it("says when you're up to date", async () => {
    const env = await setup();
    env.app.updates.kind = 'windows';
    env.app.updates.current = '0.3.0';
    env.app.updates.lastCheck = Date.now();
    const section = await openSettings(env);
    expect(within(section).getByText("You're up to date.")).toBeTruthy();
  });

  it('has no updater outside the desktop app', async () => {
    const env = await setup();
    env.app.updates.phase = 'unsupported';
    const section = await openSettings(env);
    expect(
      within(section).getByText('Updates are installed by the app build you run.'),
    ).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Check for updates' })).toBeNull();
  });
});
