import {
  SettingsPatchSchema,
  SettingsSchema,
  sanitizeFontFamily,
  type Settings,
  type SettingsPatch,
} from '@threadgarden/protocol';
import { setCodeStyles } from './code-style.svelte';
import { RequestError } from './service/client';

/**
 * The appearance settings (spec v1.3 §6) as attributes and one custom
 * property, next to `data-theme` (src/lib/theme.ts). The stylesheet
 * (src/routes/themes.css) keys the token overrides on them; the defaults
 * have no rules, so they look exactly as Threadgarden did before v1.3.
 */
export type Appearance = Pick<
  Settings,
  'theme' | 'accent' | 'darkStyle' | 'lightStyle' | 'uiFont' | 'codeFont'
>;
const KEYS = ['theme', 'accent', 'darkStyle', 'lightStyle', 'uiFont', 'codeFont'] as const;

type Style = Settings['darkStyle'] | Settings['lightStyle'];

/** The styles Threadgarden had first; the others are named themes (editor schemes and our own). */
const BUILT_IN_STYLES: ReadonlySet<Style> = new Set<Style>(['default', 'dim', 'midnight', 'warm']);

/** A named theme (Dracula, Synthwave, …) rather than a built-in style. */
export const isNamedStyle = (style: Style): boolean => !BUILT_IN_STYLES.has(style);

/** The galleries' names, in the protocol's order. */
export const DARK_STYLE_NAMES: Record<Settings['darkStyle'], string> = {
  default: 'Default',
  dim: 'Dim',
  midnight: 'Midnight',
  'github-dark': 'GitHub Dark',
  'one-dark': 'One Dark',
  dracula: 'Dracula',
  nord: 'Nord',
  'tokyo-night': 'Tokyo Night',
  'catppuccin-mocha': 'Catppuccin Mocha',
  'gruvbox-dark': 'Gruvbox Dark',
  synthwave: 'Synthwave',
  cyberpunk: 'Cyberpunk',
  'retro-terminal': 'Retro Terminal',
  forest: 'Forest',
  ocean: 'Ocean',
  autumn: 'Autumn',
};
export const LIGHT_STYLE_NAMES: Record<Settings['lightStyle'], string> = {
  default: 'Default',
  warm: 'Warm',
  'github-light': 'GitHub Light',
  'solarized-light': 'Solarized Light',
  'catppuccin-latte': 'Catppuccin Latte',
  desert: 'Desert',
  sakura: 'Sakura',
  matcha: 'Matcha',
  lavender: 'Lavender',
  peach: 'Peach',
};

/** What the built-in styles are, shown when hovering their cards. */
export const STYLE_HINTS: Partial<Record<Style, string>> = {
  dim: 'A softer grey, with less glare',
  midnight: 'True black, for OLED screens',
  warm: 'A paper tint instead of white',
};

/** Tailwind's default `--font-mono`, the fallback behind a custom code font. */
export const DEFAULT_MONO_STACK =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

/**
 * The `--font-mono` value for a custom code font: each sanitised name in
 * double quotes, then the default stack. Null for the default.
 */
export const codeFontStack = (codeFont: string | null): string | null => {
  const names = codeFont === null ? null : sanitizeFontFamily(codeFont);
  if (names === null) return null;
  return `${names
    .split(', ')
    .map((n) => `"${n}"`)
    .join(', ')}, ${DEFAULT_MONO_STACK}`;
};

/** The data attributes for these settings (`data-theme` aside, see theme.ts). */
export const appearanceAttributes = (
  a: Omit<Appearance, 'theme' | 'codeFont'>,
): Record<string, string> => ({
  'data-accent': a.accent,
  'data-dark-style': a.darkStyle,
  'data-light-style': a.lightStyle,
  'data-ui-font': a.uiFont,
});

/** Sets the attributes and the code font on `root` (live, no reload); code blocks follow the styles. */
export const applyAppearance = (
  a: Omit<Appearance, 'theme'>,
  root: HTMLElement = document.documentElement,
): void => {
  for (const [k, v] of Object.entries(appearanceAttributes(a))) root.setAttribute(k, v);
  setCodeStyles(a.lightStyle, a.darkStyle);
  const mono = codeFontStack(a.codeFont);
  if (mono === null) root.style.removeProperty('--font-mono');
  else root.style.setProperty('--font-mono', mono);
};

/**
 * Kept in `localStorage` too, so the next start paints with it before the
 * service answers: app.html applies it before the stylesheet's first paint
 * and SettingsState starts from it.
 */
export const APPEARANCE_CACHE_KEY = 'threadgarden.appearance';

const storage = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

/** The appearance this webview remembers; each field checked on its own, invalid ones dropped. */
export const readCachedAppearance = (): Partial<Appearance> => {
  let raw: unknown;
  try {
    raw = JSON.parse(storage()?.getItem(APPEARANCE_CACHE_KEY) ?? 'null');
  } catch {
    return {};
  }
  if (!raw || typeof raw !== 'object') return {};
  const out: Partial<Appearance> = {};
  for (const key of KEYS) {
    if (!(key in raw)) continue;
    const parsed = SettingsSchema.shape[key].safeParse((raw as Record<string, unknown>)[key]);
    if (parsed.success) Object.assign(out, { [key]: parsed.data });
  }
  return out;
};

/** Just the appearance fields of `s` (all the settings, say). */
export const appearanceOf = (s: Appearance): Appearance => ({
  theme: s.theme,
  accent: s.accent,
  darkStyle: s.darkStyle,
  lightStyle: s.lightStyle,
  uiFont: s.uiFont,
  codeFont: s.codeFont,
});

/** The settings an appearance value is one of a fixed list of (`codeFont` is free text). */
const CHOICE_KEYS = ['theme', 'accent', 'darkStyle', 'lightStyle', 'uiFont'] as const;

/**
 * Whether `err` is the local service refusing `patch` because it is older than
 * the app: it answers INVALID_PARAMS to a patch the app's own schema accepts and
 * that sets an appearance choice (a look added since, say). Its message is only
 * the schema's words, with no field name, so the patch says which field it is.
 */
export const isOlderServiceRefusal = (err: unknown, patch: SettingsPatch): boolean =>
  err instanceof RequestError &&
  err.code === 'INVALID_PARAMS' &&
  CHOICE_KEYS.some((k) => patch[k] !== undefined) &&
  SettingsPatchSchema.safeParse(patch).success;

export const cacheAppearance = (s: Appearance): void => {
  const value = appearanceOf(s);
  try {
    storage()?.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(value));
  } catch {
    // Not remembering it locally only costs the first paint in the default look.
  }
};
