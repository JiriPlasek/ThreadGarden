import { MACHINE_STATS_CAPABILITY, type MachineStats } from '@threadgarden/protocol';
import { screen, within } from '@testing-library/svelte';
import { vi } from 'vitest';
import { advertise, M1, setupTwoMachines } from '../layout/harness';
import type { FakeServer } from '../service/fake-ws';

const GB = 1024 ** 3;

/** A reading in percent, of 32 GB of memory, 16 cores and a disk of 1000 GB. */
export const load = (ram: number, cpu: number | null, disk: number | null): MachineStats => ({
  at: 1,
  memory: { total: 32 * GB, used: (32 * GB * ram) / 100 },
  cpu: { percent: cpu, cores: 16 },
  disk: disk === null ? null : { total: 1000 * GB, free: (1000 * GB * (100 - disk)) / 100 },
  uptime: 6 * 86_400,
});

/** A fake service that reports this load (for the harness's `configure`). */
export const reports =
  (s: MachineStats) =>
  (server: FakeServer): void => {
    advertise(server, MACHINE_STATS_CAPABILITY);
    server.handlers['machine.stats'] = () => s;
  };

/**
 * This PC, Ubuntu PC (`M1`), Studio, Rocket and Laptop (`m2` to `m4`), each on
 * and with its load; `loads` in that order.
 */
export const fiveMachines = async (loads: MachineStats[]) => {
  const more = [
    { id: 'm2', name: 'Studio' },
    { id: 'm3', name: 'Rocket' },
    { id: 'm4', name: 'Laptop' },
  ].map((m) => ({ ...m, capabilities: ['remote', MACHINE_STATS_CAPABILITY] }));
  const env = await setupTwoMachines({
    configure: reports(loads[0]!),
    configureRemote: reports(loads[1]!),
    more,
  });
  await vi.waitFor(() => {
    if (env.app.machines.list.some((m) => m.status !== 'on')) throw new Error('not all on yet');
  });
  more.forEach((m, i) => env.others[m.id]!.push('machine.stats', loads[i + 2]!));
  await vi.waitFor(() => {
    if (env.app.machines.list.some((m) => !env.app.machineStats.reading(m.id)))
      throw new Error('not all read yet');
  });
  return env;
};
export { M1 };

/** What an element is as wide as in `fakeLayout`, in px. */
export const PX = {
  item: 100,
  short: 40,
  machine: 50,
  high: 30,
  plus: 20,
  plusHigh: 40,
  more: 24,
} as const;

/**
 * jsdom lays nothing out. Here the bar is `room` px wide, without paddings or
 * gaps, what is on it as wide as `PX` says, and its items stand in a row from 0
 * with the free space between the sides. `resize` gives it another room and
 * tells the bar, as a browser would.
 */
export const fakeLayout = (room: number): { resize: (px: number) => void } => {
  const real = HTMLElement.prototype.getBoundingClientRect;
  let width = room;
  const widthOf = (el: HTMLElement): number | null => {
    if (el.tagName === 'FOOTER') return width;
    if (el.dataset.probe) return PX[el.dataset.probe as keyof typeof PX];
    if (el.dataset.high !== undefined) return PX.high;
    if (el.dataset.barMachine)
      return PX.machine + PX.high * el.querySelectorAll('[data-high]').length;
    if (el.dataset.barItem) {
      if (el.childElementCount === 0) return 0;
      return el.closest('footer')?.hasAttribute('data-short') ? PX.short : PX.item;
    }
    if (el.dataset.barSpace !== undefined)
      return Math.max(0, width - standing(el).reduce((sum, x) => sum + (widthOf(x) ?? 0), 0));
    return null;
  };
  /** The items that stand on the bar beside `el`. */
  const standing = (el: HTMLElement): HTMLElement[] => [
    ...el.parentElement!.querySelectorAll<HTMLElement>(
      ':scope > [data-bar-item]:not([data-folded])',
    ),
  ];
  const leftOf = (el: HTMLElement): number => {
    if (el.dataset.folded !== undefined) return 0;
    if (!el.dataset.barItem && el.dataset.barSpace === undefined) return 0;
    let left = 0;
    for (let x = el.previousElementSibling; x; x = x.previousElementSibling)
      if (x instanceof HTMLElement && x.dataset.folded === undefined) left += widthOf(x) ?? 0;
    return left;
  };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const w = widthOf(this);
    return w === null ? real.call(this) : new DOMRect(leftOf(this), 0, w, 24);
  });
  const callbacks = new Set<() => void>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly run: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.run = () => cb([], this as unknown as ResizeObserver);
      }
      observe(): void {
        callbacks.add(this.run);
      }
      unobserve(): void {}
      disconnect(): void {
        callbacks.delete(this.run);
      }
    },
  );
  return {
    resize: (px) => {
      width = px;
      for (const run of [...callbacks]) run();
    },
  };
};

/** The bar. */
export const bar = (): HTMLElement => screen.getByRole('contentinfo');
/** What is on the bar now, in order: the items with something to show that didn't give way. */
export const onBar = (): string[] =>
  [...bar().querySelectorAll<HTMLElement>(':scope > [data-bar-item]:not([data-folded])')]
    .filter((el) => el.childElementCount > 0)
    .map((el) => el.dataset.barItem!);
/** The same by side: `['machines', '|', 'stopAll']`, with the free space as "|". */
export const sides = (): string[] =>
  [...bar().children]
    .filter((el): el is HTMLElement => el instanceof HTMLElement)
    .filter((el) => el.dataset.folded === undefined)
    .flatMap((el) =>
      el.dataset.barSpace !== undefined
        ? '|'
        : el.dataset.barItem && el.childElementCount > 0
          ? el.dataset.barItem
          : [],
    );
/** The machines' chips, in order; those folded into "+N" only with `folded`. */
export const chips = (folded = false): HTMLElement[] =>
  within(bar())
    .getAllByRole('button')
    .filter((b) => b.dataset.barMachine && (folded || b.dataset.folded === undefined));
/** A table's rows as text, its cells apart. */
export const rows = (el: HTMLElement): string[] =>
  within(el)
    .getAllByRole('row')
    .map((r) => [...r.children].map((c) => c.textContent!.replace(/\s+/g, ' ').trim()))
    .map((cells) => cells.filter(Boolean).join(' '));
/** Their accessible names. */
export const chipNames = (): string[] => chips().map((c) => c.getAttribute('aria-label') ?? '');
