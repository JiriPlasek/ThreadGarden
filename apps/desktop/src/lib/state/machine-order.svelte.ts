import type { Api } from './api';
import { Kept } from './kept.svelte';

/** `uiState` key: the machines in the user's order (their ids). */
export const ORDER_KEY = 'machines.order';

type Ids = readonly string[];
type Drag = { id: string; before: string | null };

const NONE: Ids = [];

const parseIds = (stored: unknown): Ids =>
  Array.isArray(stored)
    ? [...new Set(stored.filter((id): id is string => typeof id === 'string'))]
    : NONE;

/** `ids` with `id` in front of `before`, or last; the same array when it is there already. */
const moved = (ids: Ids, { id, before }: Drag): Ids => {
  if (id === before) return ids;
  const next = ids.filter((x) => x !== id);
  const at = before === null ? -1 : next.indexOf(before);
  next.splice(at < 0 ? next.length : at, 0, id);
  return next.every((x, i) => x === ids[i]) ? ids : next;
};

/**
 * The order the user gave their machines (bottom bar design, "The machine
 * order"), this desktop's own as its tabs are. A machine that isn't in it, such
 * as one paired later, comes after the others, where it would stand without an
 * order. One that isn't listed now keeps its place.
 */
export class MachineOrder {
  private kept = new Kept<Ids>(ORDER_KEY, NONE, parseIds);
  /** Where the machine being dragged is now; null: no drag. */
  private dragged = $state.raw<Drag | null>(null);
  private shown = $derived.by(() =>
    this.dragged ? moved(this.all(this.kept.value), this.dragged) : this.kept.value,
  );

  /** `usual`: the ids as they stand without an order (This PC, then the service's). */
  constructor(private readonly usual: () => Ids) {}

  init = (api: Api): void => this.kept.init(api);
  restore = (): Promise<void> => this.kept.restore();

  /** `machines`, given as they stand without an order, in the user's; with the drag under way. */
  sort = <T extends { id: string }>(machines: T[]): T[] => {
    const ids = this.shown;
    if (ids.length === 0) return machines;
    const place = (m: T): number => {
      const at = ids.indexOf(m.id);
      return at < 0 ? ids.length : at;
    };
    return [...machines].sort((a, b) => place(a) - place(b));
  };

  /** Puts machine `id` in front of `before`, or last. */
  place = (id: string, before: string | null): void =>
    this.kept.change((ids) => {
      const all = this.all(ids);
      const next = moved(all, { id, before });
      return next === all ? ids : next;
    });

  /** A drag goes on: the machine shows there, nothing is stored yet. */
  try = (id: string, before: string | null): void => {
    this.dragged = { id, before };
  };

  /** The drag was let go: the machine stays where it is shown. */
  keep = (): void => {
    const d = this.dragged;
    this.dragged = null;
    if (d) this.place(d.id, d.before);
  };

  /** The drag was called off. */
  putBack = (): void => {
    this.dragged = null;
  };

  /** The order with every machine in it. */
  private all = (ids: Ids): Ids => [...ids, ...this.usual().filter((id) => !ids.includes(id))];
}
