/**
 * The file editor's syntax colours per look: our own palettes are the code
 * blocks' (code-themes.ts); the built-in styles and the editor schemes get
 * their scheme's colours, darkened or lightened where needed so each keeps
 * WCAG AA on the look's background (tests/global/theme-contrast.test.ts).
 * No CodeMirror here: the chat view reads it without loading the editor.
 */
import { CODE_PALETTES, type CodePalette, type DarkStyle, type LightStyle } from '../code-themes';

export type { CodePalette };

/** GitHub's light scheme: the built-in light styles and GitHub Light. */
const GITHUB_LIGHT: CodePalette = {
  foreground: '#1f2328',
  comment: '#59636e',
  keyword: '#cf222e',
  string: '#0a3069',
  number: '#0550ae',
  function: '#8250df',
  type: '#953800',
  property: '#116329',
};

/** GitHub's dark scheme: the built-in dark styles and GitHub Dark. */
const GITHUB_DARK: CodePalette = {
  foreground: '#e6edf3',
  comment: '#8b949e',
  keyword: '#ff7b72',
  string: '#a5d6ff',
  number: '#79c0ff',
  function: '#d2a8ff',
  type: '#ffa657',
  property: '#7ee787',
};

export const EDITOR_LIGHT: Record<LightStyle, CodePalette> = {
  default: GITHUB_LIGHT,
  warm: GITHUB_LIGHT,
  'github-light': GITHUB_LIGHT,
  'solarized-light': {
    foreground: '#3d535a',
    comment: '#5f7275',
    keyword: '#5a6b00',
    string: '#1a6e67',
    number: '#a33a12',
    function: '#1c64a0',
    type: '#7d5d00',
    property: '#5a5ea8',
  },
  'catppuccin-latte': {
    foreground: '#4c4f69',
    comment: '#62657a',
    keyword: '#7a2fd8',
    string: '#2d7520',
    number: '#a84405',
    function: '#1a5bd6',
    type: '#865208',
    property: '#4654c4',
  },
  desert: CODE_PALETTES.desert,
  sakura: CODE_PALETTES.sakura,
  matcha: CODE_PALETTES.matcha,
  lavender: CODE_PALETTES.lavender,
  peach: CODE_PALETTES.peach,
};

export const EDITOR_DARK: Record<DarkStyle, CodePalette> = {
  default: GITHUB_DARK,
  dim: GITHUB_DARK,
  midnight: GITHUB_DARK,
  'github-dark': GITHUB_DARK,
  'one-dark': {
    foreground: '#abb2bf',
    comment: '#959aa4',
    keyword: '#c678dd',
    string: '#98c379',
    number: '#d19a66',
    function: '#61afef',
    type: '#e5c07b',
    property: '#e8838b',
  },
  dracula: {
    foreground: '#f8f8f2',
    comment: '#8c97c4',
    keyword: '#ff79c6',
    string: '#f1fa8c',
    number: '#bd93f9',
    function: '#50fa7b',
    type: '#8be9fd',
    property: '#ffb86c',
  },
  nord: {
    foreground: '#d8dee9',
    comment: '#97a2b8',
    keyword: '#81a1c1',
    string: '#a3be8c',
    number: '#bf9bba',
    function: '#88c0d0',
    type: '#8fbcbb',
    property: '#ebcb8b',
  },
  'tokyo-night': {
    foreground: '#a9b1d6',
    comment: '#7d86b0',
    keyword: '#bb9af7',
    string: '#9ece6a',
    number: '#ff9e64',
    function: '#7aa2f7',
    type: '#2ac3de',
    property: '#73daca',
  },
  'catppuccin-mocha': {
    foreground: '#cdd6f4',
    comment: '#9399b2',
    keyword: '#cba6f7',
    string: '#a6e3a1',
    number: '#fab387',
    function: '#89b4fa',
    type: '#f9e2af',
    property: '#94e2d5',
  },
  'gruvbox-dark': {
    foreground: '#ebdbb2',
    comment: '#a89984',
    keyword: '#fd6350',
    string: '#b8bb26',
    number: '#d3869b',
    function: '#8ec07c',
    type: '#fabd2f',
    property: '#83a598',
  },
  synthwave: CODE_PALETTES.synthwave,
  cyberpunk: CODE_PALETTES.cyberpunk,
  'retro-terminal': CODE_PALETTES['retro-terminal'],
  forest: CODE_PALETTES.forest,
  ocean: CODE_PALETTES.ocean,
  autumn: CODE_PALETTES.autumn,
};

export const CODE_TOKENS = [
  'foreground',
  'comment',
  'keyword',
  'string',
  'number',
  'function',
  'type',
  'property',
] as const satisfies readonly (keyof CodePalette)[];

/**
 * The custom properties the editor's colours read: both themes' palettes
 * (`--code-light-keyword`, `--code-dark-keyword`, …); layout.css picks the
 * one of the theme shown, so a change of look or theme carries through live.
 */
export const editorColorVars = (light: LightStyle, dark: DarkStyle): Record<string, string> => {
  const vars: Record<string, string> = {};
  const l = EDITOR_LIGHT[light] ?? GITHUB_LIGHT;
  const d = EDITOR_DARK[dark] ?? GITHUB_DARK;
  for (const t of CODE_TOKENS) {
    vars[`--code-light-${t}`] = l[t];
    vars[`--code-dark-${t}`] = d[t];
  }
  return vars;
};

/** `editorColorVars` as a `style` attribute. */
export const editorColorStyle = (light: LightStyle, dark: DarkStyle): string =>
  Object.entries(editorColorVars(light, dark))
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ');
