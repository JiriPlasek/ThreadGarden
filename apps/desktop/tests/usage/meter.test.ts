import type { ScheduledSend, UsageAccount, UsageState, UsageWindow } from '@threadgarden/protocol';
import { render, screen } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import UsageMeter from '../../src/lib/components/layout/UsageMeter.svelte';
import { clockTime } from '../../src/lib/format/usage';
import { APP_CONTEXT } from '../../src/lib/state/context';
import type { MachineScope } from '../../src/lib/state/scope';
import { UsageAccounts } from '../../src/lib/state/usage-accounts.svelte';
import { UsageStore } from '../../src/lib/state/usage.svelte';
import { groupUsage, type UsageMachine } from '../../src/lib/usage/accounts';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 2, 12, 0);

const win = (key: string, utilization: number, over: Partial<UsageWindow> = {}): UsageWindow => ({
  key,
  utilization,
  resetsAt: NOW + 2 * HOUR,
  observedAt: NOW - 60_000,
  source: 'usage',
  ...over,
});

const login = (email: string): UsageAccount => ({ email, kind: 'login' });

const machine = (
  machineId: string,
  account: UsageAccount | undefined,
  windows: UsageWindow[],
  connected = true,
): UsageMachine => ({
  machineId,
  name: machineId === 'pc' ? 'This PC' : machineId,
  state: { windows, refused: [], ...(account ? { account } : {}) },
  connected,
});

type StripAgent = { machineId: string; sessionId: string; status: 'working' | 'idle' };
type Waiting = { machineId: string; scheduled: { items: ScheduledSend[] } };

const renderMeter = (
  machines: UsageMachine[],
  several = false,
  nudge: { on: boolean; agents?: StripAgent[]; scopes?: Waiting[] } = { on: false },
) => {
  const open = vi.fn();
  const context = new Map<unknown, unknown>([
    [
      APP_CONTEXT,
      {
        usageAccounts: { entries: groupUsage(machines), open, now: NOW },
        machines: { several },
        settings: { value: { nudgeIdleAgents: nudge.on } },
        agents: { items: nudge.agents ?? [] },
        scopes: { all: () => nudge.scopes ?? [] },
      },
    ],
  ]);
  render(UsageMeter, { context });
  return { open };
};

const text = (el: HTMLElement): string => el.textContent?.replace(/\s+/g, ' ').trim() ?? '';
/** What is left of a chip in the bottom bar's short form. */
const inShort = (el: HTMLElement): string => {
  const short = el.cloneNode(true) as HTMLElement;
  for (const words of short.querySelectorAll('[data-words]')) words.remove();
  return text(short);
};

const mine = [
  win('five_hour', 42, { status: 'allowed' }),
  win('seven_day', 18),
  win('model:fable', 30, { label: 'Fable' }),
  win('seven_day_oauth_apps', 99),
];

describe('usage chips', () => {
  it('one account: one chip, its provider logo, then the figures', () => {
    renderMeter([machine('pc', login('me@x.cz'), mine)]);
    const chips = screen.getAllByRole('button', { name: /^usage/i });
    expect(chips).toHaveLength(1);
    expect(chips[0]!.querySelector('[data-provider="claude"]')).not.toBeNull();
    expect(text(chips[0]!)).toBe('5h 42% · Week 18% · Fable 30%');
  });

  it('two accounts: two chips, logos and figures only; either opens the dialog', async () => {
    const { open } = renderMeter(
      [
        machine('pc', login('me@x.cz'), mine),
        machine('m1', login('me@x.cz'), mine),
        machine('m2', login('work@y.cz'), [win('five_hour', 7)]),
      ],
      true,
    );
    const chips = screen.getAllByRole('button', { name: /^usage/i });
    expect(chips.map(text)).toEqual(['5h 42% · Week 18% · Fable 30%', '5h 7%']);
    for (const chip of chips) {
      expect(text(chip)).not.toMatch(/This PC|m1|m2|@/);
      expect(chip.querySelector('[data-provider="claude"]')).not.toBeNull();
    }
    // The full names are in each chip's accessible name and its hover.
    expect(chips[0]!.getAttribute('aria-label')).toMatch(
      /^Usage: Claude · me@x\.cz; Machines: This PC, m1; /,
    );
    expect(chips[1]!.getAttribute('aria-label')).toMatch(
      /^Usage: Claude · work@y\.cz; Machines: m2; /,
    );
    expect(chips[1]!.title.split('\n').slice(0, 2)).toEqual(['Claude · work@y.cz', 'Machines: m2']);
    await userEvent.click(chips[1]!);
    await userEvent.click(chips[0]!);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('the hover lists the email, then one line per window with its reset', () => {
    renderMeter([machine('pc', login('me@x.cz'), mine)]);
    const lines = screen.getByRole('button', { name: /^usage/i }).title.split('\n');
    expect(lines[0]).toBe('Claude · me@x.cz');
    expect(lines[1]).toBe('Machines: This PC');
    expect(lines[2]).toBe('5-hour limit: 42%, resets in 2 h, at ' + clockTime(NOW + 2 * HOUR));
    expect(lines).toHaveLength(2 + mine.length);
    expect(lines[4]).toMatch(/^Weekly limit · Fable: 30%, resets /);
  });

  it('says when the account is not known yet', () => {
    renderMeter([machine('pc', undefined, mine)]);
    expect(screen.getByRole('button', { name: /^usage/i }).title.split('\n')[0]).toBe(
      'Claude · Account not known yet',
    );
  });

  it("an off machine's chip says as of HH:MM", () => {
    renderMeter([machine('m1', login('me@x.cz'), mine, false)], true);
    const chip = screen.getByRole('button', { name: /^usage/i });
    expect(text(chip)).toContain('as of ' + clockTime(NOW - 60_000));
  });

  it('a stale rejected window past its reset is not red', () => {
    renderMeter([
      machine('pc', login('me@x.cz'), [
        win('five_hour', 100, { status: 'rejected', resetsAt: NOW - 1000 }),
      ]),
    ]);
    const chip = screen.getByRole('button', { name: /^usage/i });
    expect(chip.querySelector('.text-danger-700')).toBeNull();
    expect(text(chip)).not.toContain('Limit reached');
    expect(text(chip)).not.toContain('100%');
  });

  it("a remote machine's limit stops being red at its reset, by its own store's clock", async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      vi.setSystemTime(NOW);
      const kept: UsageState = {
        windows: [win('five_hour', 100, { status: 'rejected', resetsAt: NOW + 60_000 })],
        refused: [],
        account: login('me@x.cz'),
      };
      localStorage.setItem('threadgarden.usage.m1', JSON.stringify(kept));
      const here = new UsageStore();
      const there = new UsageStore({ remember: 'm1' });
      const accounts = new UsageAccounts(
        {
          all: () =>
            [
              { machineId: 'pc', usage: here },
              { machineId: 'm1', usage: there },
            ] as MachineScope[],
        },
        (id) => id,
      );
      const context = new Map<unknown, unknown>([
        [
          APP_CONTEXT,
          {
            usageAccounts: accounts,
            machines: { several: true },
            settings: { value: { nudgeIdleAgents: false } },
            agents: { items: [] },
          },
        ],
      ]);
      render(UsageMeter, { context });
      const chip = screen.getByRole('button', { name: /^usage/i });
      expect(text(chip)).toContain('Limit reached');

      // Only the remote store's timer fires; This PC's store has nothing ahead.
      await vi.advanceTimersByTimeAsync(62_000);
      expect(here.now).toBe(NOW);
      expect(chip.querySelector('.text-danger-700')).toBeNull();
      expect(text(chip)).not.toContain('Limit reached');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a rejected window is red', () => {
    renderMeter([machine('pc', login('me@x.cz'), [win('five_hour', 100, { status: 'rejected' })])]);
    const chip = screen.getByRole('button', { name: /^usage/i });
    expect(chip.querySelector('.text-danger-700')).not.toBeNull();
    expect(text(chip)).toContain('Limit reached');
  });

  it('in short keeps the logo and as-of, dropping only the breakdown', () => {
    renderMeter(
      [
        machine('pc', login('me@x.cz'), mine),
        machine('m2', login('work@y.cz'), [win('five_hour', 7)], false),
      ],
      true,
    );
    const chips = screen.getAllByRole('button', { name: /^usage/i });
    expect(inShort(chips[0]!)).toBe('5h 42%');
    expect(inShort(chips[1]!)).toBe('5h 7% · as of ' + clockTime(NOW - 60_000));
    expect(chips[1]!.querySelector('[data-provider="claude"]')).not.toBeNull();
  });

  it('unknown-account chips from different machines are told apart', () => {
    renderMeter([machine('m1', undefined, mine), machine('m2', undefined, mine)], true);
    const chips = screen.getAllByRole('button', { name: /^usage/i });
    expect(chips).toHaveLength(2);
    expect(chips[0]!.title).not.toBe(chips[1]!.title);
    expect(chips[0]!.title.split('\n').slice(0, 2)).toEqual([
      'Claude · Account not known yet',
      'Machines: m1',
    ]);
    expect(chips[0]!.getAttribute('aria-label')).toContain('m1');
    expect(chips[1]!.getAttribute('aria-label')).toContain('m2');
  });

  it('the accessible name carries the as-of marker', () => {
    renderMeter([machine('m1', login('me@x.cz'), mine, false)], true);
    const label = screen.getByRole('button', { name: /^usage/i }).getAttribute('aria-label');
    expect(label).toContain('As of ' + clockTime(NOW - 60_000));
  });

  it('shows no chip without entries', () => {
    renderMeter([]);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByLabelText(/^usage/i)).toBeNull();
  });

  it('no chip for an API-key entry', () => {
    renderMeter([machine('pc', { kind: 'apiKey' }, [win('five_hour', 5)])]);
    expect(screen.queryAllByRole('button', { name: /^usage/i })).toHaveLength(0);
  });

  it('no chip for an entry with nothing a chip shows (only overage)', () => {
    renderMeter([machine('m1', login('a@x.cz'), [win('overage', 0, { status: 'rejected' })])]);
    expect(screen.queryAllByRole('button', { name: /^usage/i })).toHaveLength(0);
  });

  it('a plan without a 5-hour limit still gets a chip, led by its weekly figure', () => {
    const ultra = [win('seven_day', 40), win('model:fable', 0, { label: 'Fable' })];
    renderMeter(
      [machine('pc', login('me@x.cz'), mine), machine('m1', login('ultra@x.cz'), ultra)],
      true,
    );
    const chips = screen.getAllByRole('button', { name: /^usage/i });
    expect(chips.map(text)).toEqual(['5h 42% · Week 18% · Fable 30%', 'Week 40% · Fable 0%']);
  });

  it('in short shows the weekly figure when the plan has no 5-hour limit', () => {
    renderMeter(
      [machine('m1', login('ultra@x.cz'), [win('seven_day', 40), win('model:fable', 0)])],
      true,
    );
    expect(inShort(screen.getByRole('button', { name: /^usage/i }))).toBe('Week 40%');
  });

  it('a Codex account shows the Codex logo, and says Codex in its label', () => {
    renderMeter(
      [
        machine('pc', login('me@x.cz'), mine),
        machine('m1', { ...login('me@x.cz'), runtime: 'codex' }, [win('five_hour', 12)]),
      ],
      true,
    );
    const [claude, codex] = screen.getAllByRole('button', { name: /^usage/i });
    expect(claude!.querySelector('[data-provider="claude"]')).not.toBeNull();
    expect(codex!.querySelector('[data-provider="codex"]')).not.toBeNull();
    expect(text(codex!)).toBe('5h 12%');
    expect(codex!.getAttribute('aria-label')).toMatch(/^Usage: Codex · me@x\.cz; Machines: m1; /);
  });
});

describe('"Nudge me to use unused agents"', () => {
  const nudged = () => document.querySelectorAll('[data-nudge]');

  it('off (the default): no chip calls for attention', () => {
    renderMeter([machine('pc', login('me@x.cz'), mine)]);
    expect(nudged()).toHaveLength(0);
  });

  it('on: the chip of an account with usage left and nothing working is nudged, and says why', () => {
    renderMeter([machine('pc', login('me@x.cz'), mine)], false, { on: true });
    const [chip] = screen.getAllByRole('button', { name: /^usage/i });
    expect(chip!.hasAttribute('data-nudge')).toBe(true);
    expect(chip!.getAttribute('aria-label')).toMatch(/ready for work/i);
    expect(chip!.title).toMatch(/Ready for work: nothing running on this account$/);
  });

  it('on: a working chat of the account keeps its chip still', () => {
    renderMeter([machine('pc', login('me@x.cz'), mine)], false, {
      on: true,
      agents: [{ machineId: 'pc', sessionId: 's1', status: 'working' }],
    });
    expect(nudged()).toHaveLength(0);
  });

  it('on: a refused account is not nudged', () => {
    renderMeter(
      [machine('pc', login('me@x.cz'), [win('five_hour', 100, { status: 'rejected' })])],
      false,
      { on: true },
    );
    expect(nudged()).toHaveLength(0);
  });

  it('on: a chat that continues after the limit resets keeps its chip still', () => {
    const send = (over: Partial<ScheduledSend>): ScheduledSend => ({
      id: 'x1',
      sessionId: 's1',
      text: 'Continue from where you left off.',
      imageCount: 0,
      sendAt: NOW + 30_000,
      createdAt: NOW - HOUR,
      state: 'pending',
      afterLimitReset: true,
      rescheduled: false,
      auto: true,
      ...over,
    });
    renderMeter([machine('pc', login('me@x.cz'), mine)], false, {
      on: true,
      scopes: [{ machineId: 'pc', scheduled: { items: [send({})] } }],
    });
    expect(nudged()).toHaveLength(0);
  });

  it('on: a message for a set time, or a failed one, does not', () => {
    renderMeter([machine('pc', login('me@x.cz'), mine)], false, {
      on: true,
      scopes: [
        {
          machineId: 'pc',
          scheduled: {
            items: [
              {
                id: 'x1',
                sessionId: 's1',
                text: 'Later',
                imageCount: 0,
                sendAt: NOW + HOUR,
                createdAt: NOW - HOUR,
                state: 'pending',
                afterLimitReset: false,
                rescheduled: false,
              },
              {
                id: 'x2',
                sessionId: 's1',
                text: 'Continue from where you left off.',
                imageCount: 0,
                sendAt: NOW - HOUR,
                createdAt: NOW - 2 * HOUR,
                state: 'failed',
                afterLimitReset: true,
                rescheduled: false,
                auto: true,
              },
            ],
          },
        },
      ],
    });
    expect(nudged()).toHaveLength(1);
  });
});
