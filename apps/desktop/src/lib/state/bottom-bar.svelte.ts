import {
  BAR_AT_FIRST,
  isAtFirst,
  listOf,
  parseSetup,
  place,
  show,
  withFigure,
  type BarItemId,
  type BarList,
  type BarLook,
  type BarSetup,
} from '../bar/items';
import type { LoadFigure } from '../format/machine-usage';
import { isPhone } from '../native';
import type { Api } from './api';
import { Kept } from './kept.svelte';

export const BOTTOM_BAR_KEY = 'bottomBar';

/** The bottom bar's arrangement (bottom bar design), stored on the local service. */
export class BottomBarState {
  private kept = new Kept<BarSetup>(BOTTOM_BAR_KEY, BAR_AT_FIRST, parseSetup);
  /** Where the item being dragged is now; null: no drag. */
  private dragged = $state.raw<{
    item: BarItemId;
    list: BarList;
    before: BarItemId | null;
  } | null>(null);
  /** What the bar shows: the arrangement with the drag under way. */
  shown = $derived(
    this.dragged
      ? place(this.setup, this.dragged.item, this.dragged.list, this.dragged.before)
      : this.setup,
  );
  /** The bar shows the machines' RAM, so their headings in the left column needn't. */
  showsRam = $derived(
    !isPhone && listOf(this.setup, 'machines') !== 'hidden' && this.setup.figures.includes('ram'),
  );

  /** What is stored; as at first until that is known. */
  get setup(): BarSetup {
    return this.kept.value;
  }

  /**
   * The stored arrangement was read, or couldn't be: the bar may draw. Before,
   * it would show one arrangement and then another.
   */
  get ready(): boolean {
    return this.kept.settled;
  }

  init = (api: Api): void => this.kept.init(api);
  restore = (): Promise<void> => this.kept.restore();

  place = (item: BarItemId, list: BarList, before: BarItemId | null): void =>
    this.kept.change((s) => place(s, item, list, before));
  hide = (item: BarItemId): void => this.place(item, 'hidden', null);
  show = (item: BarItemId): void => this.kept.change((s) => show(s, item));
  setLook = (look: BarLook): void =>
    this.kept.change((s) => (s.look === look ? s : { ...s, look }));
  setFigure = (figure: LoadFigure, on: boolean): void =>
    this.kept.change((s) => withFigure(s, figure, on));
  reset = (): void => this.kept.change((s) => (isAtFirst(s) ? s : BAR_AT_FIRST));

  /** A drag goes on: the bar shows the item there, nothing is stored yet. */
  try = (item: BarItemId, list: BarList, before: BarItemId | null): void => {
    this.dragged = { item, list, before };
  };

  /** The drag was let go: the item stays where it is shown. */
  keep = (): void => {
    const d = this.dragged;
    this.dragged = null;
    if (d) this.place(d.item, d.list, d.before);
  };

  /** The drag was called off. */
  putBack = (): void => {
    this.dragged = null;
  };
}

export const bottomBar = new BottomBarState();
