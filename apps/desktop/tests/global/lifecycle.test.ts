import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { PROCESSES_CAPABILITY, type ProcessRun, type ScheduledSend } from '@threadgarden/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ServiceBanner from '../../src/lib/components/ServiceBanner.svelte';
import ServiceDialogs from '../../src/lib/components/ServiceDialogs.svelte';
import AppShell from '../../src/lib/components/layout/AppShell.svelte';
import { ServiceClient } from '../../src/lib/service/client';
import { AgentsState } from '../../src/lib/state/agents.svelte';
import { ConnectionState } from '../../src/lib/state/connection.svelte';
import { LifecycleState } from '../../src/lib/state/lifecycle.svelte';
import { advertise, setup, summary } from '../layout/harness';
import { FakeServer } from '../service/fake-ws';

const native = vi.hoisted(() => {
  const order: string[] = [];
  const tray = new Map<string, () => void>();
  /** The shell's answer: the service it found or started, on port 2. */
  const fresh = async () => {
    order.push('serviceConnection');
    return { port: 2, token: 'fresh', serviceVersion: '0.1.0', appVersion: '0.1.0' };
  };
  return {
    order,
    tray,
    fresh,
    quitApp: vi.fn(async () => void order.push('quitApp')),
    stopService: vi.fn(async () => void order.push('stopService')),
    serviceConnection: vi.fn(fresh),
    onTray: vi.fn(async (event: string, cb: () => void) => {
      tray.set(event, cb);
      return () => tray.delete(event);
    }),
  };
});
vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  quitApp: native.quitApp,
  stopService: native.stopService,
  serviceConnection: native.serviceConnection,
  onTray: native.onTray,
}));

type ListParams = { place: { kind: string } };

/** Two Threadgarden chats running and one terminal session. */
const withAgents = (server: FakeServer) => {
  server.handlers['sessions.list'] = (p) =>
    (p as ListParams).place.kind === 'running'
      ? {
          items: [
            summary('w1', { status: 'working', live: true, title: 'Fix the build' }),
            summary('w2', { status: 'idle', live: true, title: 'Write the docs' }),
            summary('x1', {
              status: 'working',
              title: 'Terminal session',
              external: { kind: 'interactive', pid: 1 } as never,
            }),
          ],
        }
      : { items: [] };
  server.handlers['service.shutdown'] = (p) => {
    native.order.push(`service.shutdown ${JSON.stringify(p)}`);
    return {};
  };
  server.handlers['work.stopAll'] = () => ({ stopped: 2 });
};

describe('tray actions', () => {
  afterEach(() => {
    native.order.length = 0;
    native.tray.clear();
    vi.clearAllMocks();
  });

  it('quit completely confirms then shuts service down then quits', async () => {
    const { app, context } = await setup(withAgents);
    await app.agents.refresh();
    render(ServiceDialogs, { context });
    await waitFor(() => expect(native.tray.has('quit-all')).toBe(true));

    native.tray.get('quit-all')!();
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/quit Threadgarden completely/i)).toBeTruthy();
    expect(dialog.textContent).toContain('running in Threadgarden, with its /loop, then');
    // The confirmation lists the running Threadgarden agents (not terminal sessions).
    const list = within(dialog).getByRole('list', { name: /agents to stop/i });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent?.trim()),
    ).toEqual(['Fix the build', 'Write the docs']);
    expect(native.order).toEqual([]);

    await userEvent.click(within(dialog).getByRole('button', { name: /quit completely/i }));
    await waitFor(() =>
      expect(native.order).toEqual(['service.shutdown {"stopAll":true,"quit":true}', 'quitApp']),
    );
  });

  it("stopping This PC's service for an update waits until the process has exited", async () => {
    const { app } = await setup((s) => {
      s.handlers['service.shutdown'] = () => {
        native.order.push('shutdown');
        return {};
      };
    });
    native.order.length = 0;
    await app.lifecycle.stopLocalService();
    // The installer replaces the service's runtime: asking is not enough, the shell waits for the pid.
    expect(native.order).toEqual(['shutdown', 'stopService']);
  });

  it("after a failed update, finds This PC's service again and reconnects", async () => {
    const { app } = await setup();
    native.order.length = 0;
    await app.lifecycle.startLocalService();
    expect(native.order).toEqual(['serviceConnection']);
  });

  it('quit completely and restart name the processes that stop', async () => {
    let runs = [
      { runId: 'a', state: 'running' },
      { runId: 'b', state: 'running' },
      { runId: 'c', state: 'ended' },
    ] as ProcessRun[];
    const { app, context } = await setup((s) => {
      withAgents(s);
      advertise(s, PROCESSES_CAPABILITY);
      s.handlers['processes.all'] = () => ({ runs });
    });
    const local = app.scopes.local().processes;
    await waitFor(() => expect(local.runs).toHaveLength(3));
    render(ServiceDialogs, { context });
    await waitFor(() => expect(native.tray.has('quit-all')).toBe(true));
    native.tray.get('quit-all')!();
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('2 processes will stop.');
    runs = [runs[0]!];
    await local.refresh();
    await waitFor(() => expect(dialog.textContent).toContain('1 process will stop.'));
    app.lifecycle.dialog = 'restart';
    const restart = await screen.findByRole('alertdialog', { name: /restart the threadgarden/i });
    expect(restart.textContent).toContain('1 process will stop.');
  });

  it('quitting and Stop all work say that chats a usage limit holds will not continue', async () => {
    const auto = (sessionId: string): ScheduledSend => ({
      id: `auto-${sessionId}`,
      sessionId,
      text: 'Continue from where you left off.',
      imageCount: 0,
      sendAt: Date.now() + 3_600_000,
      createdAt: Date.now(),
      state: 'pending',
      afterLimitReset: true,
      rescheduled: false,
      auto: true,
    });
    const { app, server, context } = await setup((s) => {
      withAgents(s);
      s.handlers['scheduled.list'] = () => ({ items: [auto('a'), auto('b')] });
    });
    await waitFor(() => expect(app.scopes.local().scheduled.items).toHaveLength(2));
    render(ServiceDialogs, { context });
    app.lifecycle.dialog = 'quitAll';
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain(
      "2 chats waiting for their usage limit won't continue by themselves.",
    );
    server.push('scheduled.changed', { items: [auto('a')] });
    app.lifecycle.dialog = 'stopAll';
    const stop = await screen.findByRole('alertdialog', { name: /stop all work/i });
    await waitFor(() =>
      expect(stop.textContent).toContain(
        "1 chat waiting for its usage limit won't continue by itself.",
      ),
    );
    // A restart comes back for them.
    app.lifecycle.dialog = 'restart';
    const restart = await screen.findByRole('alertdialog', { name: /restart the threadgarden/i });
    expect(restart.textContent).not.toContain('usage limit');
  });

  it('names no processes when none run', async () => {
    const { context } = await setup(withAgents);
    render(ServiceDialogs, { context });
    await waitFor(() => expect(native.tray.has('quit-all')).toBe(true));
    native.tray.get('quit-all')!();
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).not.toMatch(/process(es)? will stop/);
  });

  it('cancelling quit completely does nothing', async () => {
    const { app, context } = await setup(withAgents);
    await app.agents.refresh();
    render(ServiceDialogs, { context });
    await waitFor(() => expect(native.tray.has('quit-all')).toBe(true));
    native.tray.get('quit-all')!();
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(native.order).toEqual([]);
    expect(native.quitApp).not.toHaveBeenCalled();
  });

  it('tray stop all work lists the agents, then stops them', async () => {
    const { app, server, context } = await setup(withAgents);
    await app.agents.refresh();
    render(ServiceDialogs, { context });
    await waitFor(() => expect(native.tray.has('stop-all')).toBe(true));
    native.tray.get('stop-all')!();
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Fix the build')).toBeTruthy();
    // Closing a chat also ends its loop, background agents and processes: the dialog says so.
    expect(dialog.textContent).toContain('with its /loop, background agents and processes');
    await userEvent.click(within(dialog).getByRole('button', { name: /stop all work/i }));
    await waitFor(() => expect(server.calls('work.stopAll')).toHaveLength(1));
    expect(native.quitApp).not.toHaveBeenCalled();
  });
});

describe('service restart', () => {
  afterEach(() => {
    native.order.length = 0;
    vi.clearAllMocks();
  });

  it('incompatible service shows restart banner', async () => {
    const { app, server, context } = await setup(withAgents);
    app.connection.markIncompatible();
    render(ServiceBanner, { context, props: { blocking: true } });
    render(ServiceDialogs, { context });

    const banner = screen.getByRole('alert');
    expect(within(banner).getByText('The Threadgarden service is an older version')).toBeTruthy();
    await userEvent.click(within(banner).getByRole('button', { name: /restart service/i }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/can't list/i)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: /restart service/i }));

    // No protocol in common: the shell stops the old service, then a fresh one is found.
    await waitFor(() => expect(native.order).toEqual(['stopService', 'serviceConnection']));
    await waitFor(() => expect(app.connection.status).toBe('open'));
    expect(server.calls('service.shutdown')).toHaveLength(0);
  });

  it('older service shows a non-blocking banner; restart shuts it down and reconnects', async () => {
    const { app, server, context } = await setup(withAgents);
    app.connection.setVersions({ serviceVersion: '0.0.9', appVersion: '0.1.0' });
    await app.agents.refresh();
    render(ServiceBanner, { context });
    render(ServiceDialogs, { context });

    const banner = screen.getByRole('status');
    expect(within(banner).getByText(/the Threadgarden service is an older version/i)).toBeTruthy();
    await userEvent.click(within(banner).getByRole('button', { name: /restart service/i }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Write the docs')).toBeTruthy();
    const sockets = server.sockets.length;
    await userEvent.click(within(dialog).getByRole('button', { name: /restart service/i }));

    await waitFor(() =>
      expect(native.order).toEqual([
        'service.shutdown {"stopAll":true}',
        'stopService',
        'serviceConnection',
      ]),
    );
    // The client moved to the fresh service (a new socket) and the banner is gone.
    await waitFor(() => expect(server.sockets.length).toBe(sockets + 1));
    expect(server.live?.url).toBe('ws://fake:2');
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(app.connection.restartNeeded).toBe(false);
  });
});

describe('a service that stops unasked', () => {
  afterEach(() => {
    native.order.length = 0;
    vi.clearAllMocks();
    native.serviceConnection.mockImplementation(native.fresh);
  });

  /** The shell starts a new service: the fake server takes connections again. */
  const startsAgain = (server: FakeServer) => async () => {
    server.refuse = false;
    return native.fresh();
  };

  /** Ends the service as a crash would: the socket drops and its port refuses. */
  const crash = (server: FakeServer): number => {
    server.refuse = true;
    server.drop();
    return server.sockets.length;
  };

  it('is started again and the client reconnects to it', async () => {
    const { app, server } = await setup();
    native.serviceConnection.mockImplementation(startsAgain(server));
    crash(server);
    await waitFor(() => expect(server.live?.url).toBe('ws://fake:2'));
    expect(app.connection.status).toBe('open');
    expect(native.order).toEqual(['serviceConnection']);
  });

  it('asks the shell once while a try is still running', async () => {
    const { app, server } = await setup();
    let answer!: () => void;
    native.serviceConnection.mockImplementation(
      () => new Promise((resolve) => (answer = () => void resolve(startsAgain(server)()))),
    );
    const sockets = crash(server);
    // The client keeps retrying the old port meanwhile.
    await waitFor(() => expect(server.sockets.length).toBeGreaterThanOrEqual(sockets + 2), {
      timeout: 3000,
    });
    expect(native.serviceConnection).toHaveBeenCalledTimes(1);
    expect(app.lifecycle.restarting).toBe(true);
    answer();
    await waitFor(() => expect(server.live?.url).toBe('ws://fake:2'));
    expect(app.lifecycle.restarting).toBe(false);
  });

  it('is left alone after an update stopped it', async () => {
    const { app, server } = await setup((s) => {
      s.handlers['service.shutdown'] = () => ({});
    });
    await app.lifecycle.stopLocalService();
    const sockets = crash(server);
    await waitFor(() => expect(server.sockets.length).toBeGreaterThanOrEqual(sockets + 2), {
      timeout: 3000,
    });
    expect(native.serviceConnection).not.toHaveBeenCalled();
    // A failed update starts it again itself; later drops are recovered again.
    native.serviceConnection.mockImplementation(startsAgain(server));
    await app.lifecycle.startLocalService();
    expect(server.live?.url).toBe('ws://fake:2');
    native.serviceConnection.mockImplementation(async () => {
      server.refuse = false;
      native.order.push('serviceConnection');
      return { port: 3, token: 'again', serviceVersion: '0.1.0', appVersion: '0.1.0' };
    });
    crash(server);
    await waitFor(() => expect(server.live?.url).toBe('ws://fake:3'));
    expect(native.serviceConnection).toHaveBeenCalledTimes(2);
  });

  it('Restart service does not race its own stop', async () => {
    const { app, server } = await setup((s) => {
      s.handlers['service.shutdown'] = () => {
        native.order.push('service.shutdown');
        queueMicrotask(() => crash(s));
        return {};
      };
    });
    native.serviceConnection.mockImplementation(startsAgain(server));
    await app.lifecycle.restartService();
    await waitFor(() => expect(server.live?.url).toBe('ws://fake:2'));
    expect(native.order).toEqual(['service.shutdown', 'stopService', 'serviceConnection']);
  });

  it('gives up after three tries in a row, and Retry tries again', async () => {
    const { app, server, context } = await setup();
    native.serviceConnection.mockRejectedValue(
      'service-start-timeout: no service answered within 15 s',
    );
    render(AppShell, { context });
    crash(server);
    await waitFor(() => expect(native.serviceConnection).toHaveBeenCalledTimes(3), {
      timeout: 3000,
    });
    const bar = await screen.findByText(/could not be started again/i);
    expect(bar.textContent).toContain('service-start-timeout');
    // The client's own retries go on, but ask the shell no more.
    const sockets = server.sockets.length;
    await waitFor(() => expect(server.sockets.length).toBeGreaterThan(sockets), {
      timeout: 3000,
    });
    expect(native.serviceConnection).toHaveBeenCalledTimes(3);

    native.serviceConnection.mockImplementation(startsAgain(server));
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(server.live?.url).toBe('ws://fake:2'));
    expect(app.lifecycle.restartFailure).toBeNull();
    expect(screen.queryByText(/could not be started again/i)).toBeNull();
  });

  it('a service that keeps dying right after it starts counts as a failed try', async () => {
    const { app, server } = await setup();
    // Found and answering, but gone before the client's socket opens.
    native.serviceConnection.mockImplementation(native.fresh);
    crash(server);
    await waitFor(() => expect(app.lifecycle.restartFailure).not.toBeNull(), { timeout: 5000 });
    expect(native.serviceConnection).toHaveBeenCalledTimes(3);
    expect(app.lifecycle.restartFailure).toMatch(/stopped again/i);
  });

  it('a service that dies soon after the client opens counts as a failed try', async () => {
    const { app, server, client } = await setup();
    native.serviceConnection.mockImplementation(startsAgain(server));
    // Up and answering, then gone (say, on a request the resync sends).
    client.onOpen(() => queueMicrotask(() => crash(server)));
    crash(server);
    await waitFor(() => expect(app.lifecycle.restartFailure).toMatch(/stopped again/i), {
      timeout: 5000,
    });
    expect(native.serviceConnection).toHaveBeenCalledTimes(3);
  });

  it('leaves a client that came back by itself alone', async () => {
    const { server } = await setup();
    let answer!: () => void;
    native.serviceConnection.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () =>
            resolve({ port: 1, token: 't', serviceVersion: '0.1.0', appVersion: '0.1.0' });
        }),
    );
    crash(server);
    // A busy service: the shell is still waiting for it when it answers the client again.
    server.refuse = false;
    await waitFor(() => expect(server.live).toBeDefined(), { timeout: 3000 });
    const sockets = server.sockets.length;
    answer();
    await new Promise((r) => setTimeout(r, 50));
    expect(server.sockets.length).toBe(sockets);
    expect(server.live).toBeDefined();
  });

  it('Restart service brings back a fresh service that dies before the socket opens', async () => {
    const { app, server } = await setup((s) => {
      s.handlers['service.shutdown'] = () => {
        queueMicrotask(() => crash(s));
        return {};
      };
    });
    native.serviceConnection
      .mockImplementationOnce(native.fresh)
      .mockImplementation(startsAgain(server));
    await app.lifecycle.restartService();
    expect(app.connection.status).toBe('open');
    expect(native.serviceConnection).toHaveBeenCalledTimes(2);
  });

  it('a failed Quit completely leaves the recovery on', async () => {
    const { app, server } = await setup((s) => {
      s.handlers['service.shutdown'] = () => ({});
    });
    native.quitApp.mockRejectedValueOnce(new Error('quit failed'));
    await expect(app.lifecycle.quitCompletely()).rejects.toThrow('quit failed');
    native.serviceConnection.mockImplementation(startsAgain(server));
    crash(server);
    await waitFor(() => expect(server.live?.url).toBe('ws://fake:2'));
  });

  it('leaves the first connect to its own error and Retry', async () => {
    const server = new FakeServer();
    server.refuse = true;
    const client = new ServiceClient({ WebSocketImpl: server.Impl });
    const connection = new ConnectionState();
    connection.init(client);
    new LifecycleState().init(client, new AgentsState(), connection, async () => {});
    void client.connect('ws://fake:1', 't').catch(() => {});
    await waitFor(() => expect(server.sockets.length).toBeGreaterThanOrEqual(2), {
      timeout: 3000,
    });
    expect(native.serviceConnection).not.toHaveBeenCalled();
    client.close();
  });

  it('shows that it is starting the service again', async () => {
    const { server, context } = await setup();
    native.serviceConnection.mockImplementation(() => new Promise(() => {}));
    render(AppShell, { context });
    crash(server);
    expect(
      await screen.findByText('The Threadgarden service stopped. Starting it again…'),
    ).toBeTruthy();
  });
});

describe('client', () => {
  it('connect switches an open client to another service and resyncs', async () => {
    const server = new FakeServer();
    const client = new ServiceClient({ WebSocketImpl: server.Impl });
    await client.connect('ws://old:1', 'a');
    const reconnected = vi.fn();
    client.onReconnect(reconnected);

    await client.connect('ws://new:2', 'b');
    expect(client.status).toBe('open');
    expect(server.live?.url).toBe('ws://new:2');
    expect(server.sockets.filter((s) => s.open)).toHaveLength(1);
    expect(reconnected).toHaveBeenCalledTimes(1);
    expect(server.protocols.at(-1)).toEqual(['threadgarden.b', 'pahub.b']);
  });
});
