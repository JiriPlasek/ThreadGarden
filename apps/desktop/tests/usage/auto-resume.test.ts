/** Continuing chats after a usage limit: the notice, its buttons, the badges and the setting. */
import {
  AUTO_RESUME_CAPABILITY,
  AUTO_RESUME_TEXT,
  PROTOCOL_VERSION,
  settingsDefaults,
  type RefusedChat,
  type ScheduledSend,
  type Settings,
} from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import ScheduledBadge from '../../src/lib/components/layout/ScheduledBadge.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { atTimeText } from '../../src/lib/format/usage';
import { limitNotice } from '../../src/lib/usage/limit-notice';
import { SID, renderChat } from '../interaction/helpers';
import { LOCAL, M1, machineInfo, setupTwoMachines } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';
import { selectMachine, showCategory, showTab } from '../settings/category';

const HOUR = 3_600_000;

const auto = (over: Partial<ScheduledSend> = {}): ScheduledSend => ({
  id: 'auto1',
  sessionId: SID,
  text: AUTO_RESUME_TEXT,
  imageCount: 0,
  sendAt: Date.now() + HOUR,
  createdAt: Date.now(),
  state: 'pending',
  afterLimitReset: true,
  rescheduled: false,
  auto: true,
  ...over,
});

describe('limitNotice', () => {
  // Local times: the notice shows the clock of whoever reads it.
  const now = new Date(2026, 11, 10, 12, 0).getTime();
  const at = (h: number, day = 10) => new Date(2026, 11, day, h, 0).getTime();
  const refused = (over: Partial<RefusedChat> = {}): RefusedChat => ({
    sessionId: SID,
    at: now,
    resetsAt: at(15),
    ...over,
  });

  it('says when the chat continues, with the day when that is not today', () => {
    const sendAt = at(15) + 30_000;
    expect(limitNotice(refused(), auto({ sendAt }), now)).toEqual({
      text: 'Usage limit reached — continues at 15:00',
      action: 'cancel',
    });
    expect(limitNotice(refused(), auto({ sendAt: at(9, 11) }), now)?.text).toBe(
      'Usage limit reached — continues tomorrow 09:00',
    );
    // Between the reset and the message (30 seconds) the refusal is over already.
    expect(limitNotice(undefined, auto({ sendAt }), at(15) + 1000)?.action).toBe('cancel');
  });

  it('says so when the chat waits its turn', () => {
    expect(limitNotice(undefined, auto({ sendAt: at(11), waiting: true }), now)).toEqual({
      text: 'Usage limit reset — continues when another chat is done',
      action: 'cancel',
    });
  });

  it('without one: the reset, and the offer where the service makes it', () => {
    expect(limitNotice(refused(), undefined, now)).toEqual({
      text: 'Usage limit reached — resets at 15:00',
      action: null,
    });
    expect(limitNotice(refused({ canResume: true }), undefined, now)?.action).toBe('resume');
    expect(limitNotice({ sessionId: SID, at: now }, undefined, now)?.text).toBe(
      'Usage limit reached',
    );
    expect(limitNotice(undefined, undefined, now)).toBeNull();
  });
});

describe('the notice in a chat', () => {
  const reset = Date.now() + HOUR;
  const usage = (over: Partial<RefusedChat> = {}) => ({
    windows: [],
    refused: [{ sessionId: SID, at: Date.now(), resetsAt: reset, ...over }],
  });

  it('Cancel, then Continue at reset', async () => {
    const created: unknown[] = [];
    const { server } = await renderChat({
      configure: (s) => {
        s.handlers['usage.get'] = () => usage();
        s.handlers['scheduled.list'] = () => ({ items: [auto({ sendAt: reset })] });
        s.handlers['scheduled.cancel'] = () => ({});
        s.handlers['scheduled.create'] = (p) => {
          created.push(p);
          return auto();
        };
      },
    });
    await screen.findByText(/^Usage limit reached — continues /);
    // The notice is all there is to it: it isn't listed as a scheduled message too.
    expect(screen.queryByRole('region', { name: 'Scheduled messages' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel continuing' }));
    expect(server.calls('scheduled.cancel')[0]!.params).toEqual({ id: 'auto1' });

    server.push('scheduled.changed', { items: [] });
    server.push('usage.changed', usage({ canResume: true }));
    await screen.findByText(`Usage limit reached — resets ${atTimeText(reset, Date.now())}`);
    await userEvent.click(screen.getByRole('button', { name: 'Continue at reset' }));
    expect(created).toEqual([
      { sessionId: SID, text: AUTO_RESUME_TEXT, whenLimitResets: true, auto: true },
    ]);
  });

  it('one that could not go out is listed with the reason', async () => {
    await renderChat({
      configure: (s) => {
        s.handlers['usage.get'] = () => ({ windows: [], refused: [] });
        s.handlers['scheduled.list'] = () => ({
          items: [auto({ state: 'failed', error: 'The folder is gone' })],
        });
      },
    });
    const list = await screen.findByRole('region', { name: 'Scheduled messages' });
    expect(list.textContent).toContain(AUTO_RESUME_TEXT);
    expect(within(list).getByRole('alert').textContent).toBe('The folder is gone');
    expect(screen.queryByText(/usage limit/i)).toBeNull();
  });

  it('a failed Cancel says why', async () => {
    await renderChat({
      configure: (s) => {
        s.handlers['usage.get'] = () => usage();
        s.handlers['scheduled.list'] = () => ({ items: [auto()] });
        s.handlers['scheduled.cancel'] = () => {
          throw new RpcFail('ALREADY_SENT', 'This message has already gone out');
        };
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel continuing' }));
    expect((await screen.findByRole('alert')).textContent).toContain('already gone out');
  });
});

describe('the clock badge', () => {
  const now = Date.now();
  const label = (sends: ScheduledSend[]): string | null => {
    const { unmount } = render(ScheduledBadge, { sends, now });
    const text = screen.getByRole('img').getAttribute('aria-label');
    unmount();
    return text;
  };

  it('tells a chat that continues by itself from scheduled messages', () => {
    expect(label([auto()])).toMatch(/^Continues after the usage limit, (today|tomorrow) /);
    expect(label([auto({ waiting: true, sendAt: now - 1 })])).toBe(
      'Continues when another chat is done',
    );
    const own = auto({ id: 'own', sendAt: now + 2 * HOUR });
    delete own.auto;
    expect(label([auto(), own])).toMatch(/^1 scheduled message, next /);
    expect(label([auto({ state: 'failed' })])).toMatch(/one could not be sent/);
  });
});

describe('the setting', () => {
  const start = async (o: { local?: string[]; remote?: string[] } = {}) => {
    const hello = (id: string, name: string, capabilities: string[]) => () => ({
      serviceVersion: '0.16.0',
      protocolVersion: PROTOCOL_VERSION,
      machine: machineInfo(id, name, capabilities),
    });
    let there: Settings = { ...settingsDefaults };
    const env = await setupTwoMachines({
      configure: (s) => {
        s.handlers['hello'] = hello(LOCAL, 'my-host', o.local ?? [AUTO_RESUME_CAPABILITY]);
        s.handlers['settings.get'] = () => settingsDefaults;
        s.handlers['settings.set'] = (p) => ({ ...settingsDefaults, ...(p as Partial<Settings>) });
      },
      configureRemote: (s) => {
        s.handlers['hello'] = hello(
          M1,
          'ubuntu-pc',
          o.remote ?? ['remote', AUTO_RESUME_CAPABILITY],
        );
        s.handlers['settings.get'] = () => there;
        s.handlers['settings.set'] = (p) => (there = { ...there, ...(p as Partial<Settings>) });
      },
    });
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    return { ...env, dialog: await screen.findByRole('dialog', { name: /^settings$/i }) };
  };
  const NAME = /^continue chats after a usage limit$/i;

  it('is in Agents for This PC, on by default, and saved with the rest', async () => {
    const env = await start();
    await showCategory(env.dialog, 'Agents');
    const agents = within(env.dialog).getByRole('tabpanel', { name: 'Agents' });
    const toggle = within(agents).getByLabelText(NAME) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await userEvent.click(toggle);
    await userEvent.click(within(env.dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(env.server.calls('settings.set')).toHaveLength(1));
    expect(env.server.calls('settings.set')[0]!.params).toEqual({ autoResume: false });
  });

  it("is on a paired machine's card, kept on that machine", async () => {
    const env = await start();
    await showCategory(env.dialog, 'Machines');
    const card = await selectMachine(env.dialog, 'Ubuntu PC');
    await showTab(card, 'Chats');
    const toggle = (await within(card).findByLabelText(NAME)) as HTMLInputElement;
    await waitFor(() => expect(toggle.checked).toBe(true));
    await userEvent.click(toggle);
    await waitFor(() =>
      expect(env.remote.calls('settings.set').map((c) => c.params)).toEqual([
        { autoResume: false },
      ]),
    );
    expect(toggle.checked).toBe(false);
    expect(env.server.calls('settings.set')).toHaveLength(0);
  });

  it('is hidden for a service that does not have it', async () => {
    const env = await start({ local: [], remote: ['remote'] });
    await showCategory(env.dialog, 'Agents');
    await within(env.dialog).findByLabelText(/^name chats automatically$/i);
    expect(within(env.dialog).queryByLabelText(NAME)).toBeNull();
    await showCategory(env.dialog, 'Machines');
    expect(within(env.dialog).queryByLabelText(NAME)).toBeNull();
  });
});
