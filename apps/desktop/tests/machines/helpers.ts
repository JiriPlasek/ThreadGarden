import {
  MACHINE_HISTORY_CAPABILITY,
  MACHINE_HISTORY_MINUTES,
  MACHINE_STATS_CAPABILITY,
  type MachineHistory,
  type MachineStats,
} from '@threadgarden/protocol';
import { screen, within } from '@testing-library/svelte';
import { vi } from 'vitest';
import { advertise } from '../layout/harness';
import type { FakeServer } from '../service/fake-ws';

export const MINUTE = 60_000;

/** A figure by how many minutes ago it was; null: none. */
export type Past = (ago: number) => number | null;

/** What a machine answers at `at`. */
export const recordOf = (at: number, ram: Past, cpu: Past = () => 22): MachineHistory => {
  const list = (of: Past): (number | null)[] =>
    Array.from({ length: MACHINE_HISTORY_MINUTES }, (_, i) => of(MACHINE_HISTORY_MINUTES - 1 - i));
  return {
    from: (Math.floor(at / MINUTE) - MACHINE_HISTORY_MINUTES + 1) * MINUTE,
    ram: list(ram),
    cpu: list(cpu),
    disk: list(() => 50),
  };
};

/** A fake service that says how loaded it is now, by the right time; with a `record`, also what it was. */
export const loaded =
  (stats: MachineStats, record?: () => MachineHistory) =>
  (s: FakeServer): void => {
    advertise(s, MACHINE_STATS_CAPABILITY, ...(record ? [MACHINE_HISTORY_CAPABILITY] : []));
    s.handlers['machine.stats'] = () => ({ ...stats, at: Date.now() });
    if (record) s.handlers['machine.history'] = record;
  };

/** jsdom lays nothing out: here each graph is `width` by 100 px, 40 px from the left. */
export const fakePlots = (width: number): void => {
  const real = HTMLElement.prototype.getBoundingClientRect;
  const isPlot = (el: HTMLElement): boolean => el.dataset.loadPlot !== undefined;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return isPlot(this) ? width : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return isPlot(this) ? 100 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return isPlot(this) ? new DOMRect(40, 0, width, 100) : real.call(this);
  });
};

/** An element's text as it reads, a space between what stands in elements of its own. */
export const textOf = (el: Element): string => {
  const parts: string[] = [];
  const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) parts.push(texts.currentNode.nodeValue!);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
};

/** The Machines window. */
export const win = (): HTMLElement => screen.getByRole('dialog', { name: 'Machines' });
/** Its list, as "name: what stands beside it", the one on show marked. */
export const rowsOf = (): string[] =>
  within(within(win()).getByRole('listbox', { name: 'Machines' }))
    .getAllByRole('option')
    .map(
      (o) =>
        `${o.getAttribute('aria-selected') === 'true' ? '> ' : ''}${o.getAttribute('aria-label')}`,
    );
/** The machine it shows. */
export const shownMachine = (name: string): HTMLElement =>
  within(win()).getByRole('region', { name });
/** One graph's lines, as their points. */
export const linesOn = (figure: 'ram' | 'cpu'): { x: number; y: number }[][] =>
  [...win().querySelectorAll(`[data-load-graph="${figure}"] path[data-line]`)].map((path) =>
    [...path.getAttribute('d')!.matchAll(/[ML]([\d.]+),([\d.]+)/g)].map(([, x, y]) => ({
      x: Number(x),
      y: Number(y),
    })),
  );
