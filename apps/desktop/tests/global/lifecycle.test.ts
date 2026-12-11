import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { PROCESSES_CAPABILITY, type ProcessRun, type ScheduledSend } from '@threadgarden/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ServiceBanner from '../../src/lib/components/ServiceBanner.svelte';
import ServiceDialogs from '../../src/lib/components/ServiceDialogs.svelte';
import { ServiceClient } from '../../src/lib/service/client';
import { advertise, setup, summary } from '../layout/harness';
import { FakeServer } from '../service/fake-ws';

const native = vi.hoisted(() => {
  const order: string[] = [];
  const tray = new Map<string, () => void>();
  return {
    order,
    tray,
    quitApp: vi.fn(async () => void order.push('quitApp')),
    stopService: vi.fn(async () => void order.push('stopService')),
    serviceConnection: vi.fn(async () => {
      order.push('serviceConnection');
      return { port: 2, token: 'fresh', serviceVersion: '0.1.0', appVersion: '0.1.0' };
    }),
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
