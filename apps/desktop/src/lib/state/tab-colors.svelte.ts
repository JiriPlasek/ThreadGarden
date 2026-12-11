import { quietly, type Api } from './api';

export const TAB_COLORS_KEY = 'tabs.colors';
/** How many chats' colours are kept: the ones coloured last (chats come and go for good). */
export const TAB_COLORS_MAX = 500;

/** The colours a chat's tab can have: the project tiles' (`TILE_COLORS`), by name. */
export const TAB_COLORS = {
  blue: '#2563eb',
  teal: '#0f766e',
  green: '#15803d',
  violet: '#7c3aed',
  rose: '#e11d48',
  amber: '#b45309',
  cyan: '#0e7490',
  slate: '#475569',
} as const;

export type TabColor = keyof typeof TAB_COLORS;

type Colors = Readonly<Record<string, TabColor>>;
type Change = (colors: Colors) => Colors;

const isTabColor = (v: unknown): v is TabColor =>
  typeof v === 'string' && Object.hasOwn(TAB_COLORS, v);

/** `key` with `color`, as the newest; without one, gone. */
const withColor =
  (key: string, color: TabColor | null): Change =>
  (colors) => {
    const kept = Object.entries(colors).filter(([k]) => k !== key);
    if (color !== null) kept.push([key, color]);
    return Object.fromEntries(kept.slice(-TAB_COLORS_MAX));
  };

/**
 * The colours given to chat tabs (tab colours spec), by chat key. A colour is
 * the chat's: it stays when the tab closes. Stored on the local service, as
 * the tabs are. Until the stored ones have been read nothing is written, so a
 * failed read never costs them: the next change reads them again first.
 */
export class TabColors {
  private colors = $state.raw<Colors>({});
  private api: Api | null = null;
  private keyOf: (stored: string) => string = (key) => key;
  private loaded = false;
  private loading: Promise<void> | null = null;
  /** Changes made before the stored colours were read: made again on top of them. */
  private early: Change[] = [];

  /** `keyOf`: a stored chat key as it is now (This PC's id is learnt late). */
  init = (api: Api, keyOf: (stored: string) => string): void => {
    this.api = api;
    this.keyOf = keyOf;
  };

  /** Loads the stored colours; without them every tab is plain until the next change. */
  restore = (): Promise<void> => this.load().catch(() => {});

  of = (key: string): TabColor | null => this.colors[key] ?? null;

  set = (key: string, color: TabColor | null): void => {
    if (this.of(key) === color && this.loaded) return;
    this.change(withColor(key, color));
  };

  /** The chat `from` is now `to` (it moved to another machine): its colour goes along. */
  move = (from: string, to: string): void => {
    if (this.loaded && !this.of(from)) return;
    this.change((colors) => {
      const color = colors[from];
      return color ? withColor(to, color)(withColor(from, null)(colors)) : colors;
    });
  };

  private change = (c: Change): void => {
    this.colors = c(this.colors);
    if (!this.loaded) this.early.push(c);
    quietly(this.save());
  };

  private save = async (): Promise<void> => {
    if (!this.api) return;
    if (!this.loaded) await this.load();
    await this.api.request('uiState.set', { key: TAB_COLORS_KEY, value: this.colors });
  };

  private load = (): Promise<void> =>
    (this.loading ??= this.read().finally(() => (this.loading = null)));

  private read = async (): Promise<void> => {
    if (!this.api) return;
    const { value } = await this.api.request('uiState.get', { key: TAB_COLORS_KEY });
    const stored: Colors =
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value)
              .filter((e): e is [string, TabColor] => isTabColor(e[1]))
              .map(([key, color]) => [this.keyOf(key), color]),
          )
        : {};
    this.colors = this.early.reduce((colors, c) => c(colors), stored);
    this.early = [];
    this.loaded = true;
  };
}
