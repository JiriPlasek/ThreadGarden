/**
 * Code block colours per look. The built-in styles keep shiki's GitHub light
 * and dark; a theme after an editor scheme uses shiki's theme of the same
 * scheme; our own palettes (themes.css) get a theme made here from a few
 * syntax colours, each with AA contrast on that look's code blocks
 * (tests/global/theme-contrast.test.ts). markdown.ts loads only the themes
 * in use, on first use.
 */
import type { Settings } from '@threadgarden/protocol';
import type { ThemeRegistration } from 'shiki/core';

export type LightStyle = Settings['lightStyle'];
export type DarkStyle = Settings['darkStyle'];

/** The syntax colours of one of our palettes. */
export type CodePalette = {
  foreground: string;
  comment: string;
  keyword: string;
  string: string;
  number: string;
  function: string;
  type: string;
  property: string;
};

export const CODE_PALETTES = {
  synthwave: {
    foreground: '#f3e8ff',
    comment: '#a593cf',
    keyword: '#ff7ad0',
    string: '#ffd36e',
    number: '#ff9e64',
    function: '#36f9f6',
    type: '#c9a2ff',
    property: '#b7f0ff',
  },
  cyberpunk: {
    foreground: '#eafcff',
    comment: '#958fb0',
    keyword: '#ff3fa8',
    string: '#fcee0a',
    number: '#ff9e3d',
    function: '#00e5ff',
    type: '#b99aff',
    property: '#a5f3ff',
  },
  'retro-terminal': {
    foreground: '#8ff5a9',
    comment: '#56a86d',
    keyword: '#33ff66',
    string: '#d4ff6a',
    number: '#ffb000',
    function: '#7dffd4',
    type: '#5ee6a0',
    property: '#b8ffcc',
  },
  forest: {
    foreground: '#e2ecdc',
    comment: '#93ab92',
    keyword: '#e3ab52',
    string: '#a8d672',
    number: '#f0a37a',
    function: '#8fd4b7',
    type: '#d6c88a',
    property: '#cfe3bf',
  },
  ocean: {
    foreground: '#dbe8f6',
    comment: '#86a3c4',
    keyword: '#4fe0d0',
    string: '#ffcf8a',
    number: '#ff9e9e',
    function: '#7cc8ff',
    type: '#c3b1ff',
    property: '#a7f0e8',
  },
  autumn: {
    foreground: '#f3e3d3',
    comment: '#b0937f',
    keyword: '#ee8a52',
    string: '#d9b65c',
    number: '#f2a07b',
    function: '#f0c674',
    type: '#dba6c4',
    property: '#e6cfb4',
  },
  desert: {
    foreground: '#3b2a1d',
    comment: '#73593f',
    keyword: '#a3401a',
    string: '#566f1b',
    number: '#8f5300',
    function: '#24647d',
    type: '#74438f',
    property: '#633f20',
  },
  sakura: {
    foreground: '#3d1a28',
    comment: '#7f5464',
    keyword: '#a8215a',
    string: '#367343',
    number: '#984a0c',
    function: '#5244a8',
    type: '#81388f',
    property: '#6e2a3f',
  },
  matcha: {
    foreground: '#1f2e18',
    comment: '#566b49',
    keyword: '#2c6420',
    string: '#7f5310',
    number: '#963f1a',
    function: '#1c6169',
    type: '#634491',
    property: '#3f5a2c',
  },
  lavender: {
    foreground: '#2a2045',
    comment: '#665a88',
    keyword: '#6236b8',
    string: '#2b7050',
    number: '#984b18',
    function: '#2a5bab',
    type: '#943482',
    property: '#4a3672',
  },
  peach: {
    foreground: '#3f2218',
    comment: '#7d5848',
    keyword: '#ae3219',
    string: '#467226',
    number: '#8f5200',
    function: '#276381',
    type: '#813a80',
    property: '#713526',
  },
} as const satisfies Partial<Record<LightStyle | DarkStyle, CodePalette>>;

export type OwnStyle = keyof typeof CODE_PALETTES;

const isOwn = (style: string): style is OwnStyle => Object.hasOwn(CODE_PALETTES, style);

/** shiki's bundled theme for each theme after an editor scheme. */
const BUNDLED: Partial<Record<LightStyle | DarkStyle, string>> = {
  'github-light': 'github-light-default',
  'solarized-light': 'solarized-light',
  'catppuccin-latte': 'catppuccin-latte',
  'github-dark': 'github-dark-default',
  'one-dark': 'one-dark-pro',
  dracula: 'dracula',
  nord: 'nord',
  'tokyo-night': 'tokyo-night',
  'catppuccin-mocha': 'catppuccin-mocha',
  'gruvbox-dark': 'gruvbox-dark-medium',
};

/** The name of the shiki theme code blocks use in this look. */
export function codeThemeFor(theme: 'light', style: LightStyle): string;
export function codeThemeFor(theme: 'dark', style: DarkStyle): string;
export function codeThemeFor(theme: 'light' | 'dark', style: LightStyle | DarkStyle): string {
  if (isOwn(style)) return `threadgarden-${style}`;
  return BUNDLED[style] ?? (theme === 'light' ? 'github-light' : 'github-dark');
}

/** Our palette's theme, by the name `codeThemeFor` gives; null for any other name. */
export const ownCodeTheme = (name: string): ThemeRegistration | null => {
  const style = name.replace(/^threadgarden-/, '');
  if (name === style || !isOwn(style)) return null;
  const light = ['desert', 'sakura', 'matcha', 'lavender', 'peach'].includes(style);
  return paletteTheme(name, light ? 'light' : 'dark', CODE_PALETTES[style]);
};

/** A shiki (TextMate) theme from a palette: each scope group takes one of its colours. */
export const paletteTheme = (
  name: string,
  type: 'light' | 'dark',
  p: CodePalette,
): ThemeRegistration => ({
  name,
  type,
  colors: { 'editor.foreground': p.foreground },
  tokenColors: [
    { settings: { foreground: p.foreground } },
    {
      scope: ['comment', 'punctuation.definition.comment', 'string.comment'],
      settings: { foreground: p.comment, fontStyle: 'italic' },
    },
    {
      scope: [
        'keyword',
        'keyword.control',
        'keyword.operator.new',
        'keyword.operator.expression',
        'storage',
        'storage.type',
        'storage.modifier',
        'entity.name.tag',
        'markup.heading',
      ],
      settings: { foreground: p.keyword },
    },
    {
      scope: [
        'string',
        'string.template',
        'punctuation.definition.string',
        'string.regexp',
        'markup.inserted',
      ],
      settings: { foreground: p.string },
    },
    {
      scope: [
        'constant.numeric',
        'constant.language',
        'constant.character',
        'constant.other',
        'support.constant',
        'markup.deleted',
      ],
      settings: { foreground: p.number },
    },
    {
      scope: [
        'entity.name.function',
        'support.function',
        'meta.function-call',
        'variable.function',
        'entity.other.attribute-name',
      ],
      settings: { foreground: p.function },
    },
    {
      scope: [
        'entity.name.type',
        'entity.name.class',
        'entity.other.inherited-class',
        'support.type',
        'support.class',
        'storage.type.primitive',
      ],
      settings: { foreground: p.type },
    },
    {
      scope: [
        'variable.other.property',
        'variable.other.object.property',
        'meta.object-literal.key',
        'support.variable.property',
        'variable.parameter',
      ],
      settings: { foreground: p.property },
    },
    {
      scope: ['variable', 'punctuation', 'keyword.operator', 'meta.brace'],
      settings: { foreground: p.foreground },
    },
  ],
});
