import { quietly, type Api } from './api';

type Change<T> = (value: T) => T;

/**
 * Something the user arranged, kept on the local service (`uiState`) as the
 * tabs are. Until the stored value has been read nothing is written, so a
 * failed read never costs the user theirs: it is read again on the next
 * connection, or before the next change is saved, and what was changed
 * meanwhile is changed on top of it.
 */
export class Kept<T> {
  /** What is stored; as at first until that is known. */
  value: T;
  /** The stored value was read, or couldn't be: from now on `value` can be shown. */
  settled = $state(false);

  private api: Api | null = null;
  private loaded = false;
  private loading: Promise<void> | null = null;
  /** Changes made before the stored value was read: made again on top of it. */
  private early: Change<T>[] = [];

  /** `parse` makes a value of whatever is stored (null: nothing yet). */
  constructor(
    private readonly key: string,
    atFirst: T,
    private readonly parse: (stored: unknown) => T,
  ) {
    this.value = $state.raw(atFirst);
  }

  init = (api: Api): void => {
    this.api = api;
    api.onOpen(() => {
      // The first read failed: what is stored shows as soon as it can be had.
      if (!this.settled || this.loaded) return;
      quietly(this.early.length > 0 ? this.save() : this.load());
    });
  };

  restore = async (): Promise<void> => {
    await this.load().catch(() => {});
    this.settled = true;
  };

  /** Makes a change and stores it; one that gives back the same value changes nothing. */
  change = (c: Change<T>): void => {
    const next = c(this.value);
    if (this.loaded && next === this.value) return;
    this.value = next;
    if (!this.loaded) this.early.push(c);
    quietly(this.save());
  };

  private save = async (): Promise<void> => {
    if (!this.api) return;
    if (!this.loaded) await this.load();
    await this.api.request('uiState.set', { key: this.key, value: this.value });
  };

  private load = (): Promise<void> =>
    (this.loading ??= this.read().finally(() => (this.loading = null)));

  private read = async (): Promise<void> => {
    if (!this.api) return;
    const { value } = await this.api.request('uiState.get', { key: this.key });
    this.value = this.early.reduce((v, c) => c(v), this.parse(value));
    this.early = [];
    this.loaded = true;
  };
}
