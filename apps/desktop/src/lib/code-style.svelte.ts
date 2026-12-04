import type { DarkStyle, LightStyle } from './code-themes';

/**
 * The light and dark styles code blocks are highlighted for: the look in use
 * (`applyAppearance` sets it). Reactive, so highlighted messages follow a
 * change of look.
 */
export const codeStyles: { light: LightStyle; dark: DarkStyle } = $state({
  light: 'default',
  dark: 'default',
});

export const setCodeStyles = (light: LightStyle, dark: DarkStyle): void => {
  if (codeStyles.light !== light) codeStyles.light = light;
  if (codeStyles.dark !== dark) codeStyles.dark = dark;
};
