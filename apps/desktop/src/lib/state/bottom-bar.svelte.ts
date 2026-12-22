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
import { quietly, type Api } from './api';

export const BOTTOM_BAR_KEY = 'bottomBar';

type Change = (setup: BarSetup) => BarSetup;

/**
 * The bottom bar's arrangement (bottom bar design), stored on the local
 * service as the tabs are. Until the stored one has been read nothing is
 * written, so a failed read never costs the user theirs: it is read again on
 * the next connection, or before the next change is saved.
 */
export class BottomBarState {
  /** What is stored; as at first until that is known. */
  setup = $state.raw<BarSetup>(BAR_AT_FIRST);
  /**
   * The stored arrangement was read, or couldn't be: the bar may draw. Before,
   * it would show one arrangement and then another.
   */
  ready = $state(false);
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

  private api: Api | null = null;
  private loaded = false;
  private loading: Promise<void> | null = null;
  /** Changes made before the stored arrangement was read: made again on top of it. */
  private early: Change[] = [];

  init = (api: Api): void => {
    this.api = api;
    api.onOpen(() => {
      // The first read failed: what is stored shows as soon as it can be had.
      if (this.ready && !this.loaded) quietly(this.load());
    });
  };

  restore = async (): Promise<void> => {
    await this.load().catch(() => {});
    this.ready = true;
  };

  place = (item: BarItemId, list: BarList, before: BarItemId | null): void =>
    this.change((s) => place(s, item, list, before));
  hide = (item: BarItemId): void => this.place(item, 'hidden', null);
  show = (item: BarItemId): void => this.change((s) => show(s, item));
  setLook = (look: BarLook): void => this.change((s) => (s.look === look ? s : { ...s, look }));
  setFigure = (figure: LoadFigure, on: boolean): void =>
    this.change((s) => withFigure(s, figure, on));
  reset = (): void => this.change((s) => (isAtFirst(s) ? s : BAR_AT_FIRST));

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

  private change = (c: Change): void => {
    const next = c(this.setup);
    if (this.loaded && next === this.setup) return;
    this.setup = next;
    if (!this.loaded) this.early.push(c);
    quietly(this.save());
  };

  private save = async (): Promise<void> => {
    if (!this.api) return;
    if (!this.loaded) await this.load();
    await this.api.request('uiState.set', { key: BOTTOM_BAR_KEY, value: this.setup });
  };

  private load = (): Promise<void> =>
    (this.loading ??= this.read().finally(() => (this.loading = null)));

  private read = async (): Promise<void> => {
    if (!this.api) return;
    const { value } = await this.api.request('uiState.get', { key: BOTTOM_BAR_KEY });
    this.setup = this.early.reduce((s, c) => c(s), parseSetup(value));
    this.early = [];
    this.loaded = true;
  };
}

export const bottomBar = new BottomBarState();
