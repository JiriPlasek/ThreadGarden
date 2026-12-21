import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { POWER_CAPABILITY, type UsageState } from '@threadgarden/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routeFileDrop } from '../../src/lib/components/composer/drop';
import ChatPane from '../../src/lib/components/layout/ChatPane.svelte';
import TabsBar from '../../src/lib/components/layout/TabsBar.svelte';
import NewChatDialog from '../../src/lib/components/NewChatDialog.svelte';
import { atTimeText, clockTime } from '../../src/lib/format/usage';
import {
  LOCAL,
  M1,
  machineInfo,
  project,
  setup,
  setupTwoMachines,
  summary,
} from '../layout/harness';
import type { FakeServer } from '../service/fake-ws';

// The desktop app reads dropped images through a Rust command; here a stand-in answers.
vi.mock('../../src/lib/native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/native')>();
  return {
    ...actual,
    readDroppedImage: vi.fn(async () => ({ mediaType: 'image/png', data: 'iVBORw==' })),
  };
});

const pointAt = (el: Element): void => {
  Object.assign(document, { elementFromPoint: () => el });
};

afterEach(() => {
  Reflect.deleteProperty(document, 'elementFromPoint');
});

/** What a fake service answers for an open, live chat and the composer around it. */
const chatHandlers = (server: FakeServer, o: { cwd: string; title: string }): void => {
  Object.assign(server.handlers, {
    'chat.open': (p: unknown) => ({
      summary: summary((p as { sessionId: string }).sessionId, {
        status: 'idle',
        live: true,
        cwd: o.cwd,
        title: o.title,
      }),
      header: {},
      items: [],
      hasMore: false,
      seq: 1,
    }),
    'chat.send': () => ({ queued: false }),
    'chat.resumeCheck': () => ({ status: 'ok', reason: '', recentlyModified: false }),
    'chat.commands': () => [],
    'chat.models': () => [],
    'files.suggest': () => [],
  });
};

/** Two machines, each with a chat `s1` (the same id), and the chat pane on `machineId/s1`. */
const renderChat = async (
  machineId: string,
  extra: { local?: (s: FakeServer) => void; remote?: (s: FakeServer) => void } = {},
) => {
  const env = await setupTwoMachines({
    configure: (s) => {
      chatHandlers(s, { cwd: 'C:\\work\\alpha', title: 'Local chat' });
      extra.local?.(s);
    },
    configureRemote: (s) => {
      chatHandlers(s, { cwd: '/home/jiri/tg-cli', title: 'Scaffold' });
      s.handlers['projects.list'] = () => [project('p1', 'tg-cli')];
      extra.remote?.(s);
    },
  });
  env.app.tabs.openTab({ machineId, sessionId: 's1' });
  render(ChatPane, { context: env.context });
  const scope = env.app.scopes.get(machineId)!;
  await waitFor(() => expect(scope.chats.get('s1')?.loaded).toBe(true));
  const composer = (): HTMLDivElement =>
    screen.getByRole('textbox', { name: /message/i }) as HTMLDivElement;
  return { ...env, composer };
};

describe('chats on another machine', () => {
  it('sends a message in a chat on Ubuntu PC through that machine', async () => {
    const { server, remote, composer } = await renderChat(M1);
    expect(await screen.findByRole('heading', { name: 'Scaffold' })).toBeTruthy();
    await userEvent.type(composer(), 'hi{Enter}');
    await waitFor(() => expect(remote.calls('chat.send')).toHaveLength(1));
    expect(remote.calls('chat.send')[0]!.params).toMatchObject({ sessionId: 's1', text: 'hi' });
    expect(server.calls('chat.send')).toHaveLength(0);
  });

  it('opens This PC’s chat of the same id on This PC', async () => {
    const { server, remote, composer } = await renderChat(LOCAL);
    expect(await screen.findByRole('heading', { name: 'Local chat' })).toBeTruthy();
    await userEvent.type(composer(), 'hi{Enter}');
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    expect(remote.calls('chat.send')).toHaveLength(0);
  });

  it('shows the chosen machine icon in the header and restores the name when disabled', async () => {
    const { app } = await renderChat(M1);
    const header = await screen.findByRole('banner');
    app.machines.setIcon(M1, 'rocket');
    const badge = () => within(header).getByTitle('Runs on Ubuntu PC');
    await waitFor(() => expect(badge().dataset.machineIcon).toBe('rocket'));
    expect(within(header).getByText('Ubuntu PC').classList.contains('sr-only')).toBe(true);
    app.machines.setIconsDisabled(true);
    await waitFor(() => expect(badge().dataset.machineIcon).toBeUndefined());
    expect(badge().textContent).toBe('Ubuntu PC');
    expect(within(header).getByText('tg-cli')).toBeTruthy();
  });

  it('with This PC alone, the chat header names no machine', async () => {
    const env = await setup((s) => chatHandlers(s, { cwd: '/work/alpha', title: 'Alone' }));
    env.app.tabs.openTab('s1');
    render(ChatPane, { context: env.context });
    const header = await screen.findByRole('banner');
    await within(header).findByRole('heading', { name: 'Alone' });
    expect(within(header).queryByText('This PC')).toBeNull();
  });

  it('refuses non-image drops into a remote chat; images still attach', async () => {
    const { composer } = await renderChat(M1);
    await waitFor(() => expect(composer()).toBeTruthy());
    pointAt(composer());
    await routeFileDrop(['C:\\a.txt', 'C:\\shot.png'], { x: 1, y: 1 });
    await waitFor(() =>
      expect(screen.getByRole('status', { name: /notice/i }).textContent?.trim()).toBe(
        "Files from This PC can't be attached to chats on Ubuntu PC.",
      ),
    );
    await waitFor(() => expect(composer().textContent).toBe('[Image #1]'));
    const thumbs = await screen.findByRole('list', { name: /attached images/i });
    expect(within(thumbs).getAllByRole('listitem')).toHaveLength(1);
  });

  it('a pasted file path is not mentioned in a remote chat', async () => {
    const { composer } = await renderChat(M1);
    await waitFor(() => expect(composer()).toBeTruthy());
    const paste = (text: string) =>
      fireEvent.paste(composer(), {
        clipboardData: { files: [], items: [], getData: () => text },
      });
    await paste('/home/jiri/tg-cli/src/a.ts');
    await waitFor(() =>
      expect(screen.getByRole('status', { name: /notice/i }).textContent?.trim()).toBe(
        "Files from This PC can't be attached to chats on Ubuntu PC.",
      ),
    );
    expect(composer().textContent).toBe('/home/jiri/tg-cli/src/a.ts');
  });

  it('a pasted file path is still mentioned in This PC’s chat', async () => {
    const { composer } = await renderChat(LOCAL);
    await waitFor(() => expect(composer()).toBeTruthy());
    await fireEvent.paste(composer(), {
      clipboardData: { files: [], items: [], getData: () => 'C:\\work\\alpha\\a.ts' },
    });
    await waitFor(() => expect(composer().textContent).toBe('@a.ts '));
    expect(screen.queryByRole('status', { name: /notice/i })).toBeNull();
  });

  it('dropping a file into This PC’s chat still mentions it', async () => {
    const { composer } = await renderChat(LOCAL);
    await waitFor(() => expect(composer()).toBeTruthy());
    pointAt(composer());
    await routeFileDrop(['C:\\work\\alpha\\a.txt'], { x: 1, y: 1 });
    await waitFor(() => expect(composer().textContent).toBe('@a.txt '));
    expect(screen.queryByRole('status', { name: /notice/i })).toBeNull();
  });
});

describe('usage limits in a chat follow the chat’s machine', () => {
  const HOUR = 3_600_000;
  const state = (resetsAt: number | undefined, refusedSession?: string): UsageState => ({
    windows: [
      {
        key: 'five_hour',
        status: 'rejected',
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        observedAt: Date.now(),
        source: 'event',
      },
    ],
    refused: refusedSession
      ? [
          {
            sessionId: refusedSession,
            at: Date.now(),
            ...(resetsAt !== undefined ? { resetsAt } : {}),
          },
        ]
      : [],
  });
  const answering =
    (s: UsageState) =>
    (server: FakeServer): void => {
      server.handlers['usage.get'] = () => s;
      server.handlers['scheduled.list'] = () => ({ items: [] });
    };
  const sendWhenReset = () => screen.queryByRole('button', { name: /send when the limit resets/i });

  it('a chat on another machine shows "Usage limit reached" from that machine’s refusal', async () => {
    const reset = Date.now() + 2 * HOUR;
    // This PC has no refusal for s1: only Ubuntu PC's does.
    await renderChat(M1, {
      remote: answering(state(reset, 's1')),
      local: answering(state(undefined)),
    });
    expect(
      await screen.findByText(`Usage limit reached — resets ${atTimeText(reset, Date.now())}`),
    ).toBeTruthy();
  });

  it('Send when the limit resets in a remote chat uses that machine’s reset time, not This PC’s', async () => {
    const remoteReset = Date.now() + 2 * HOUR;
    const localReset = Date.now() + 5 * HOUR;
    const { remote, server, composer } = await renderChat(M1, {
      remote: (s) => {
        answering(state(remoteReset, 's1'))(s);
        s.handlers['scheduled.create'] = () => ({}) as never;
      },
      local: answering(state(localReset)),
    });
    await screen.findByText(`Usage limit reached — resets ${atTimeText(remoteReset, Date.now())}`);
    const button = await screen.findByRole('button', { name: /send when the limit resets/i });
    expect(button.getAttribute('title')).toContain(clockTime(remoteReset));
    expect(button.getAttribute('title')).not.toContain(clockTime(localReset));
    await userEvent.type(composer(), 'Carry on');
    await userEvent.click(button);
    await waitFor(() => expect(remote.calls('scheduled.create')).toHaveLength(1));
    expect(server.calls('scheduled.create')).toHaveLength(0);
  });

  it('a remote machine with no reset time hides the choice even when This PC has one', async () => {
    const { composer } = await renderChat(M1, {
      remote: answering(state(undefined, 's1')),
      local: answering(state(Date.now() + 5 * HOUR)),
    });
    await screen.findByText(/Usage limit reached/);
    await waitFor(() => expect(composer()).toBeTruthy());
    expect(sendWhenReset()).toBeNull();
  });

  it('This PC’s chat is unchanged', async () => {
    const reset = Date.now() + HOUR;
    await renderChat(LOCAL, {
      local: answering(state(reset, 's1')),
      remote: answering(state(Date.now() + 5 * HOUR)),
    });
    expect(
      await screen.findByText(`Usage limit reached — resets ${atTimeText(reset, Date.now())}`),
    ).toBeTruthy();
    const button = await screen.findByRole('button', { name: /send when the limit resets/i });
    expect(button.getAttribute('title')).toContain(clockTime(reset));
  });
});

describe('a new chat on another machine', () => {
  const twoMachines = () =>
    setupTwoMachines({
      configure: (s) => {
        chatHandlers(s, { cwd: '/work/alpha', title: 'Local' });
        s.handlers['projects.list'] = () => [project('p1', 'alpha')];
        s.handlers['chat.create'] = () => ({ sessionId: 'local-id' });
        // This PC offers a model Ubuntu PC does not.
        s.handlers['chat.models'] = () => [{ value: 'opus', displayName: 'Opus', description: '' }];
      },
      configureRemote: (s) => {
        chatHandlers(s, { cwd: '/home/jiri', title: 'New' });
        s.handlers['projects.list'] = () => [project('p9', 'tg-cli')];
        s.handlers['chat.create'] = () => ({ sessionId: 'new-id' });
        const info = { ...machineInfo(M1, 'ubuntu-pc'), home: '/home/jiri' };
        const hello = s.handlers['hello']!;
        s.handlers['hello'] = (p) => ({ ...(hello(p) as object), machine: info });
      },
    });

  it('starts a new chat on the chosen machine in its home folder', async () => {
    const { app, context, server, remote } = await twoMachines();
    await app.places.refresh();
    app.interaction.openNewChat();
    render(NewChatDialog, { context });
    const dialog = await screen.findByRole('dialog', { name: /new chat/i });
    const machine = within(dialog).getByRole('combobox', { name: /machine/i }) as HTMLSelectElement;
    expect(machine.id).toBe('new-chat-machine');
    // This PC by default.
    expect(machine.selectedOptions[0]!.textContent).toBe('This PC');
    await userEvent.selectOptions(machine, M1);
    const folder = within(dialog).getByRole('combobox', { name: /folder/i }) as HTMLSelectElement;
    await waitFor(() =>
      expect(within(folder).getByRole('option', { name: 'Home folder' })).toBeTruthy(),
    );
    expect(within(folder).getByRole('option', { name: 'tg-cli' })).toBeTruthy();
    expect(within(folder).queryByRole('option', { name: 'alpha' })).toBeNull();
    await userEvent.selectOptions(folder, '/home/jiri');
    // Ubuntu PC's service predates projects: no folder browser there yet.
    const browse = within(dialog).getByRole('button', { name: 'Browse…' });
    expect((browse as HTMLButtonElement).disabled).toBe(true);
    expect(browse.getAttribute('title')).toBe('Update Ubuntu PC to use this');

    await userEvent.type(within(dialog).getByRole('textbox', { name: /message/i }), 'hi{Enter}');
    await waitFor(() => expect(remote.calls('chat.create')).toHaveLength(1));
    expect(remote.calls('chat.create')[0]!.params).toMatchObject({ cwd: '/home/jiri' });
    // A connected machine names the chat itself, as it always did.
    expect(remote.calls('chat.create')[0]!.params).not.toHaveProperty('sessionId');
    expect(server.calls('chat.create')).toHaveLength(0);
    await waitFor(() => expect(app.tabs.active).toBe(`${M1}/new-id`));
  });

  it('defaults to the machine of the selected project (Ctrl+N)', async () => {
    const { app, context } = await twoMachines();
    const ubuntu = app.scopes.get(M1)!;
    await waitFor(() => expect(ubuntu.places.projects).toHaveLength(1));
    app.places.select({ kind: 'project', projectId: 'p9', machineId: M1 });
    render(TabsBar, { context });
    render(NewChatDialog, { context });
    await userEvent.keyboard('{Control>}n{/Control}');
    const dialog = await screen.findByRole('dialog', { name: /new chat/i });
    const machine = within(dialog).getByRole('combobox', { name: /machine/i }) as HTMLSelectElement;
    expect(machine.value).toBe(M1);
    const folder = within(dialog).getByRole('combobox', { name: /folder/i }) as HTMLSelectElement;
    expect(folder.value).toBe('/work/tg-cli');
  });

  it.each(['checking', 'shuttingDown'] as const)(
    'a machine whose power phase is %s is not offered for a new chat',
    async (phase) => {
      const { app, context } = await setupTwoMachines({
        m1Capabilities: ['remote', POWER_CAPABILITY],
        configure: (s) => {
          chatHandlers(s, { cwd: '/work/alpha', title: 'Local' });
          s.handlers['projects.list'] = () => [project('p1', 'alpha')];
        },
        configureRemote: (s) => {
          chatHandlers(s, { cwd: '/home/jiri', title: 'New' });
          s.handlers['projects.list'] = () => [project('p9', 'tg-cli')];
          s.handlers['power.status'] = () => ({
            configured: true,
            busy: false,
            idleSince: null,
            shutsDownAt: null,
            keepAwake: { mode: 'off', until: null },
            phase,
            unpushed: [],
            problem: null,
          });
        },
      });
      try {
        const ubuntu = app.scopes.get(M1)!;
        await waitFor(() => expect(ubuntu.places.projects).toHaveLength(1));
        await waitFor(() => expect(app.power.machine(M1)?.phase).toBe(phase));
        // Even with its project selected, the dialog opens on This PC and offers only it.
        app.places.select({ kind: 'project', projectId: 'p9', machineId: M1 });
        app.interaction.openNewChat();
        render(NewChatDialog, { context });
        const dialog = await screen.findByRole('dialog', { name: /new chat/i });
        const folder = within(dialog).getByRole('combobox', {
          name: /folder/i,
        }) as HTMLSelectElement;
        expect(folder.value).toBe('/work/alpha');
        const machine = within(dialog).getByRole('combobox', {
          name: /machine/i,
        }) as HTMLSelectElement;
        expect(machine.value).toBe(LOCAL);
        expect(machine.querySelector(`option[value="${M1}"]`)).toBeNull();
      } finally {
        app.power.stop();
      }
    },
  );

  it('Ctrl+N with an unreachable machine’s project selected opens on This PC', async () => {
    const { app, context, remote } = await twoMachines();
    await app.places.refresh();
    const ubuntu = app.scopes.get(M1)!;
    await waitFor(() => expect(ubuntu.places.projects).toHaveLength(1));
    app.places.select({ kind: 'project', projectId: 'p9', machineId: M1 });
    remote.refuse = true;
    remote.drop();
    await waitFor(() => expect(app.machines.get(M1)?.status).toBe('unreachable'));
    render(TabsBar, { context });
    render(NewChatDialog, { context });
    await userEvent.keyboard('{Control>}n{/Control}');
    const dialog = await screen.findByRole('dialog', { name: /new chat/i });
    const machine = within(dialog).getByRole('combobox', { name: /machine/i }) as HTMLSelectElement;
    expect(machine.value).toBe(LOCAL);
    const folder = within(dialog).getByRole('combobox', { name: /folder/i }) as HTMLSelectElement;
    expect(folder.value).toBe('/work/alpha');
  });

  it('a machine removed while chosen: the dialog goes back to This PC and its folder', async () => {
    const { app, context } = await twoMachines();
    await app.places.refresh();
    app.interaction.openNewChat();
    render(NewChatDialog, { context });
    const dialog = await screen.findByRole('dialog', { name: /new chat/i });
    const machine = within(dialog).getByRole('combobox', { name: /machine/i }) as HTMLSelectElement;
    await userEvent.selectOptions(machine, M1);
    const folder = within(dialog).getByRole('combobox', { name: /folder/i }) as HTMLSelectElement;
    await waitFor(() => expect(folder.value).toBe('/work/tg-cli'));
    await app.machines.remove(M1);
    await waitFor(() => expect(folder.value).toBe('/work/alpha'));
    expect(within(folder).queryByRole('option', { name: 'Home folder' })).toBeNull();
    expect(within(folder).queryByRole('option', { name: '/work/tg-cli' })).toBeNull();
  });

  it('choosing another machine forgets the model chosen on This PC', async () => {
    const { app, context, remote } = await twoMachines();
    await app.places.refresh();
    app.interaction.openNewChat();
    render(NewChatDialog, { context });
    const dialog = await screen.findByRole('dialog', { name: /new chat/i });
    const model = within(dialog).getByRole('combobox', { name: /^model/i }) as HTMLSelectElement;
    await waitFor(() => expect(within(model).getByRole('option', { name: 'Opus' })).toBeTruthy());
    await userEvent.selectOptions(model, 'opus');
    await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: /machine/i }), M1);
    await userEvent.type(within(dialog).getByRole('textbox', { name: /message/i }), 'hi{Enter}');
    await waitFor(() => expect(remote.calls('chat.create')).toHaveLength(1));
    expect(remote.calls('chat.create')[0]!.params).not.toHaveProperty('model');
  });

  it('with This PC alone, no machine is asked for', async () => {
    const { app, context } = await setup((s) => {
      s.handlers['projects.list'] = () => [project('p1', 'alpha')];
      s.handlers['chat.models'] = () => [];
    });
    await app.places.refresh();
    app.interaction.openNewChat();
    render(NewChatDialog, { context });
    const dialog = await screen.findByRole('dialog', { name: /new chat/i });
    expect(within(dialog).queryByRole('combobox', { name: /machine/i })).toBeNull();
    expect(within(dialog).queryByRole('option', { name: 'Home folder' })).toBeNull();
  });
});
