import type { UsageState, UsageWindow } from '@threadgarden/protocol';
import { render, screen, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PlacesColumn from '../../src/lib/components/layout/PlacesColumn.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import UsageDialog from '../../src/lib/components/UsageDialog.svelte';
import { clockTime } from '../../src/lib/format/usage';
import { M1, project, setup, setupTwoMachines } from '../layout/harness';

// A phone build: no local machine, so This PC is never shown (a test may switch to the desktop).
const build = vi.hoisted(() => ({ phone: true }));
vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  get isPhone() {
    return build.phone;
  },
}));

afterEach(() => {
  build.phone = true;
});

const win = (key: string, utilization: number, over: Partial<UsageWindow> = {}): UsageWindow => ({
  key,
  utilization,
  resetsAt: Date.now() + 2 * 3_600_000,
  observedAt: Date.now() - 60_000,
  source: 'usage',
  ...over,
});

/** M1 signed in to Claude at 42% and to Codex at 18%. */
const twoAccounts: UsageState = {
  windows: [win('five_hour', 42), win('seven_day', 10)],
  refused: [],
  account: { kind: 'login', email: 'me@wobble.test' },
  providers: {
    codex: {
      windows: [win('five_hour', 18)],
      refused: [],
      account: { kind: 'login', email: 'me@wobble.test' },
    },
  },
};

/** The phone's places with M1 answering `usage`. */
const withUsage = async (usage: UsageState, onSelect = vi.fn()) => {
  const env = await setupTwoMachines({
    configureRemote: (s) => (s.handlers['usage.get'] = () => usage),
  });
  render(PlacesColumn, { context: env.context, props: { onSelect } });
  await screen.findByRole('group', { name: 'Ubuntu PC' });
  return { env, onSelect };
};

describe('the places column on the phone', () => {
  it('the places column has no This PC group', async () => {
    const env = await setupTwoMachines({
      configureRemote: (s) => (s.handlers['projects.list'] = () => [project('p1', 'tg-cli')]),
    });
    render(PlacesColumn, { context: env.context });
    const group = await screen.findByRole('group', { name: 'Ubuntu PC' });
    expect(await within(group).findByRole('button', { name: /tg-cli/i })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'This PC' })).toBeNull();
    expect(screen.queryByRole('heading', { name: /this pc/i })).toBeNull();
    expect(screen.queryByText('No projects yet.')).toBeNull();
    // The places across machines are still there.
    expect(screen.getByRole('button', { name: /needs you/i })).toBeTruthy();
    expect(env.app.machines.get(M1)?.status).toBe('on');
  });

  it('with no machines, it offers Add machine and nothing else', async () => {
    const env = await setup();
    render(PlacesColumn, { context: env.context });
    const add = await screen.findByRole('button', { name: /add machine/i });
    const places = screen.getByRole('navigation', { name: 'Places' });
    // The header's Settings, and Add machine: no places, no This PC.
    const buttons = within(places)
      .getAllByRole('button')
      .map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim());
    expect(buttons).toEqual(['Settings', add.textContent?.trim()]);
    expect(screen.queryByRole('heading', { name: /this pc/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /needs you/i })).toBeNull();
  });

  it('Add machine asks for an address and a code', async () => {
    const env = await setup();
    render(PlacesColumn, { context: env.context, props: { onCollapse: () => {} } });
    render(SettingsDialog, { context: env.context });
    await userEvent.click(await screen.findByRole('button', { name: /add machine/i }));
    const dialog = await screen.findByRole('dialog', { name: /add machine/i });
    expect(within(dialog).getByLabelText('Address')).toBeTruthy();
    expect(within(dialog).getByLabelText('Pairing code')).toBeTruthy();
  });

  describe('the Usage row', () => {
    it('sits right after Running, naming each provider and figure', async () => {
      await withUsage(twoAccounts);
      const row = await screen.findByRole('button', {
        name: 'Usage: Claude 5-hour limit 42%, Codex 5-hour limit 18%',
      });
      const running = screen.getByRole('button', { name: /^running/i });
      expect(running.closest('li')!.nextElementSibling).toBe(row.closest('li'));
      expect(row.textContent).toContain('Usage');
      expect(row.textContent).toContain('5h 42%');
      expect(row.textContent).toContain('5h 18%');
      expect(row.querySelector('[data-provider="claude"]')).not.toBeNull();
      expect(row.querySelector('[data-provider="codex"]')).not.toBeNull();
    });

    it('with only an API key it reads just "Usage"', async () => {
      await withUsage({
        windows: [win('five_hour', 5)],
        refused: [],
        account: { kind: 'apiKey' },
      });
      const row = await screen.findByRole('button', { name: 'Usage' });
      expect(row.textContent?.trim()).toBe('Usage');
      expect(row.querySelector('[data-provider]')).toBeNull();
    });

    it('opens the Usage dialog and stays on the menu (a look, not a place)', async () => {
      const { env, onSelect } = await withUsage(twoAccounts);
      const before = env.app.places.selected;
      render(UsageDialog, { context: env.context });
      await userEvent.click(await screen.findByRole('button', { name: /^Usage: Claude/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Usage' });
      expect(env.app.usageAccounts.dialogOpen).toBe(true);
      // No hover on a phone, in any orientation: a long account heading wraps.
      const heading = within(dialog).getAllByRole('heading', { level: 3 })[0]!;
      expect(heading.classList).toContain('wrap-anywhere');
      expect(heading.classList).not.toContain('truncate');
      expect(onSelect).not.toHaveBeenCalled();
      expect(env.app.places.selected).toBe(before);
      expect(screen.getByRole('navigation', { name: 'Places', hidden: true })).toBeTruthy();
    });

    it('a refused window is red', async () => {
      await withUsage({
        windows: [win('five_hour', 100, { status: 'rejected' })],
        refused: [],
        account: { kind: 'login', email: 'me@wobble.test' },
      });
      const row = await screen.findByRole('button', {
        name: 'Usage: Claude 5-hour limit reached',
      });
      expect(row.querySelector('.text-danger-700')?.textContent).toBe('5h Limit reached');
    });

    it('more than two accounts show the first two and "+N"', async () => {
      const env = await setupTwoMachines({
        more: [
          { id: 'm2', name: 'Wobble' },
          { id: 'm3', name: 'Wobbletron' },
        ],
        configureRemote: (s) => (s.handlers['usage.get'] = () => twoAccounts),
      });
      const other = (email: string, pct: number): UsageState => ({
        windows: [win('five_hour', pct)],
        refused: [],
        account: { kind: 'login', email },
      });
      env.others['m2']!.handlers['usage.get'] = () => other('two@wobble.test', 7);
      env.others['m3']!.handlers['usage.get'] = () => other('three@wobble.test', 64);
      // They answered before their handlers were set: ask again.
      await env.app.usageAccounts.refresh();
      render(PlacesColumn, { context: env.context });
      const row = await screen.findByRole('button', {
        name: 'Usage: Claude 5-hour limit 42%, Codex 5-hour limit 18%, Claude 5-hour limit 7%, Claude 5-hour limit 64%',
      });
      expect(row.querySelectorAll('[data-provider]')).toHaveLength(2);
      expect(row.textContent).toContain('+2');
      expect(row.textContent).not.toContain('7%');
    });

    it('an account whose machines are all off shows its last figure dimmed, as of when', async () => {
      const { env } = await withUsage({
        windows: [win('five_hour', 42)],
        refused: [],
        account: { kind: 'login', email: 'me@wobble.test' },
      });
      await screen.findByRole('button', { name: 'Usage: Claude 5-hour limit 42%' });
      // Ubuntu goes away and can't come back.
      env.remote.refuse = true;
      env.remote.drop();
      const at = clockTime(env.app.usageAccounts.entries[0]!.windows[0]!.observedAt);
      const row = await screen.findByRole('button', {
        name: `Usage: Claude 5-hour limit 42% as of ${at}`,
      });
      expect(row.querySelector('[data-usage-status]')!.classList).toContain('opacity-70');
    });

    it('a figure goes at its reset while the menu is shown', async () => {
      const resetsAt = Date.now() + 3_600_000;
      const { env } = await withUsage({
        windows: [win('five_hour', 100, { status: 'rejected', resetsAt })],
        refused: [],
        account: { kind: 'login', email: 'me@wobble.test' },
      });
      const row = await screen.findByRole('button', {
        name: 'Usage: Claude 5-hour limit reached',
      });
      // The store's clock reaches the reset (its own timer would move it there).
      env.app.scopes.get(M1)!.usage.now = resetsAt + 1_000;
      await vi.waitFor(() =>
        expect(row.getAttribute('aria-label')).toBe('Usage: Claude 5-hour limit has reset'),
      );
      expect(row.textContent).not.toContain('Limit reached');
      expect(row.querySelector('.text-danger-700')).toBeNull();
    });

    it('the desktop has no Usage row, and still has Analytics', async () => {
      build.phone = false;
      const env = await setupTwoMachines({
        configure: (s) => (s.handlers['usage.get'] = () => twoAccounts),
        configureRemote: (s) => (s.handlers['usage.get'] = () => twoAccounts),
      });
      render(PlacesColumn, { context: env.context });
      expect(await screen.findByRole('button', { name: /analytics/i })).toBeTruthy();
      await vi.waitFor(() => expect(env.app.usageAccounts.entries.length).toBeGreaterThan(0));
      expect(screen.queryByRole('button', { name: /^usage/i })).toBeNull();
    });
  });
});
