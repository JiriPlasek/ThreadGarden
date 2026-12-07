import { settingsDefaults, type Settings, type SettingsPatch } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import {
  APPEARANCE_CACHE_KEY,
  DEFAULT_MONO_STACK,
  applyAppearance,
  cacheAppearance,
  codeFontStack,
  isNamedStyle,
  isOlderServiceRefusal,
  readCachedAppearance,
} from '../../src/lib/appearance';
import { RequestError } from '../../src/lib/service/client';
import { codeStyles } from '../../src/lib/code-style.svelte';
import { SettingsState } from '../../src/lib/state/settings.svelte';
import { setup } from '../layout/harness';
import { showCategory } from '../settings/category';
import { RpcFail } from '../service/fake-ws';

const root = document.documentElement;
const ATTRS = ['data-accent', 'data-dark-style', 'data-light-style', 'data-ui-font'];

const reset = (): void => {
  for (const a of ATTRS) root.removeAttribute(a);
  root.style.removeProperty('--font-mono');
  localStorage.clear();
};

describe('appearance', () => {
  afterEach(reset);

  it('applies the settings as attributes next to data-theme, and the code font as --font-mono', () => {
    applyAppearance({ ...settingsDefaults, accent: 'teal', darkStyle: 'midnight' });
    expect(root.getAttribute('data-accent')).toBe('teal');
    expect(root.getAttribute('data-dark-style')).toBe('midnight');
    expect(root.getAttribute('data-light-style')).toBe('default');
    expect(root.getAttribute('data-ui-font')).toBe('inter');
    expect(root.style.getPropertyValue('--font-mono')).toBe('');

    applyAppearance({ ...settingsDefaults, codeFont: 'Fira Code, Consolas' });
    expect(root.getAttribute('data-accent')).toBe('graphite');
    expect(root.style.getPropertyValue('--font-mono')).toBe(
      `"Fira Code", "Consolas", ${DEFAULT_MONO_STACK}`,
    );
    // Back to the default: the stylesheet's own --font-mono applies again.
    applyAppearance(settingsDefaults);
    expect(root.style.getPropertyValue('--font-mono')).toBe('');
  });

  it('code blocks follow the applied styles', () => {
    applyAppearance({ ...settingsDefaults, lightStyle: 'matcha', darkStyle: 'ocean' });
    expect(codeStyles).toEqual({ light: 'matcha', dark: 'ocean' });
    applyAppearance(settingsDefaults);
    expect(codeStyles).toEqual({ light: 'default', dark: 'default' });
  });

  it('defaults set no override: the default look is the stylesheet as it was', () => {
    applyAppearance(settingsDefaults);
    expect(root.getAttribute('style') ?? '').not.toContain('--font');
  });

  it('a custom code font cannot leave its quoted name', () => {
    expect(codeFontStack('x"; } body { color: red')).toBe(
      `"x body color red", ${DEFAULT_MONO_STACK}`,
    );
    expect(codeFontStack("a'),url(x)")).toBe(`"a", "url x", ${DEFAULT_MONO_STACK}`);
    expect(codeFontStack(' ; ')).toBeNull();
    expect(codeFontStack(null)).toBeNull();
    applyAppearance({ ...settingsDefaults, codeFont: 'Mono"; color: red' });
    expect(root.style.getPropertyValue('color')).toBe('');
  });

  it('remembers the appearance locally, reading each field on its own', () => {
    expect(readCachedAppearance()).toEqual({});
    cacheAppearance({ ...settingsDefaults, theme: 'dark', accent: 'rose', codeFont: 'Iosevka' });
    expect(readCachedAppearance()).toEqual({
      theme: 'dark',
      accent: 'rose',
      darkStyle: 'default',
      lightStyle: 'default',
      uiFont: 'inter',
      codeFont: 'Iosevka',
    });
    localStorage.setItem(
      APPEARANCE_CACHE_KEY,
      JSON.stringify({ theme: 'sepia', accent: 'violet', codeFont: 'a;b', idle: 1 }),
    );
    expect(readCachedAppearance()).toEqual({ accent: 'violet', codeFont: 'a b' });
    localStorage.setItem(APPEARANCE_CACHE_KEY, '{not json');
    expect(readCachedAppearance()).toEqual({});
  });

  it('remembers a named theme, and reads one this build does not know as the default style', () => {
    cacheAppearance({
      ...settingsDefaults,
      darkStyle: 'catppuccin-mocha',
      lightStyle: 'solarized-light',
    });
    expect(readCachedAppearance()).toMatchObject({
      darkStyle: 'catppuccin-mocha',
      lightStyle: 'solarized-light',
    });
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify({ darkStyle: 'vaporwave' }));
    expect(readCachedAppearance()).toEqual({ darkStyle: 'default' });
  });

  it('tells an older service refusing a look from other refusals', () => {
    const refused = new RequestError('INVALID_PARAMS', 'Invalid option: expected one of "default"');
    expect(isOlderServiceRefusal(refused, { darkStyle: 'dracula' })).toBe(true);
    expect(isOlderServiceRefusal(refused, { lightStyle: 'sakura', notifications: true })).toBe(
      true,
    );
    // Nothing about the look in the patch, or a value the app itself doesn't know.
    expect(isOlderServiceRefusal(refused, { notifications: true })).toBe(false);
    expect(isOlderServiceRefusal(refused, { codeFont: 'Iosevka' })).toBe(false);
    expect(
      isOlderServiceRefusal(refused, { darkStyle: 'vaporwave' } as unknown as SettingsPatch),
    ).toBe(false);
    // Another kind of failure.
    expect(
      isOlderServiceRefusal(new RequestError('DISCONNECTED', 'gone'), { darkStyle: 'dracula' }),
    ).toBe(false);
    expect(isOlderServiceRefusal(new Error('INVALID_PARAMS'), { darkStyle: 'dracula' })).toBe(
      false,
    );
  });

  it('tells the named themes from the built-in styles', () => {
    expect(isNamedStyle('default')).toBe(false);
    expect(isNamedStyle('midnight')).toBe(false);
    expect(isNamedStyle('warm')).toBe(false);
    expect(isNamedStyle('nord')).toBe(true);
    expect(isNamedStyle('github-light')).toBe(true);
  });

  it('settings start from the remembered appearance and refresh it from the service', async () => {
    cacheAppearance({ ...settingsDefaults, theme: 'dark', accent: 'amber' });
    const state = new SettingsState();
    expect(state.value).toMatchObject({ theme: 'dark', accent: 'amber', notifications: true });

    const env = await setup((server) => {
      server.handlers['settings.get'] = () => ({ ...settingsDefaults, accent: 'green' });
    });
    await env.app.settings.load();
    expect(readCachedAppearance()).toMatchObject({ theme: 'system', accent: 'green' });
  });

  it('fills in defaults when a service sends no appearance fields', async () => {
    const env = await setup((server) => {
      server.handlers['settings.get'] = () => ({ theme: 'light' });
    });
    await env.app.settings.load();
    expect(env.app.settings.value).toMatchObject({ theme: 'light', accent: 'graphite' });
  });
});

describe('settings dialog: appearance', () => {
  afterEach(reset);

  const withSettings = async (initial: Partial<Settings> = {}) => {
    let current: Settings = { ...settingsDefaults, ...initial };
    const env = await setup((server) => {
      server.handlers['settings.get'] = () => current;
      server.handlers['settings.set'] = (p) =>
        (current = { ...current, ...(p as Partial<Settings>) });
    });
    await env.app.settings.load();
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /settings/i });
    await showCategory(dialog, 'Appearance');
    return { ...env, dialog };
  };

  it('saves accent, styles and fonts, sanitising the code font', async () => {
    const { dialog, server, app } = await withSettings();
    const section = within(dialog).getByRole('region', { name: 'Appearance' });
    await userEvent.click(within(section).getByRole('radio', { name: 'Violet' }));
    await userEvent.click(within(section).getByRole('radio', { name: 'Dim' }));
    await userEvent.click(within(section).getByRole('radio', { name: 'Warm' }));
    await userEvent.selectOptions(within(section).getByLabelText('Interface font'), 'system');
    await userEvent.type(within(section).getByLabelText('Code font'), 'JetBrains Mono;');
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(server.calls('settings.set')).toHaveLength(1));
    expect(server.calls('settings.set')[0]!.params).toEqual({
      accent: 'violet',
      darkStyle: 'dim',
      lightStyle: 'warm',
      uiFont: 'system',
      codeFont: 'JetBrains Mono',
    });
    expect(app.settings.value).toMatchObject({ accent: 'violet', codeFont: 'JetBrains Mono' });
  });

  it('offers every look as a card in two galleries, previews and saves one', async () => {
    const { dialog, server, app } = await withSettings();
    const gallery = (name: string) => within(dialog).getByRole('radiogroup', { name });
    const names = (name: string) =>
      within(gallery(name))
        .getAllByRole('radio')
        .map((r) => r.getAttribute('aria-label') ?? (r.closest('label')?.textContent ?? '').trim());
    expect(names('Dark looks')).toEqual([
      'Default',
      'Dim',
      'Midnight',
      'GitHub Dark',
      'One Dark',
      'Dracula',
      'Nord',
      'Tokyo Night',
      'Catppuccin Mocha',
      'Gruvbox Dark',
      'Synthwave',
      'Cyberpunk',
      'Retro Terminal',
      'Forest',
      'Ocean',
      'Autumn',
    ]);
    expect(names('Light looks')).toEqual([
      'Default',
      'Warm',
      'GitHub Light',
      'Solarized Light',
      'Catppuccin Latte',
      'Desert',
      'Sakura',
      'Matcha',
      'Lavender',
      'Peach',
    ]);
    // The current looks are checked.
    expect(
      (within(gallery('Dark looks')).getByRole('radio', { name: 'Default' }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(
      (within(gallery('Light looks')).getByRole('radio', { name: 'Default' }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    // Each card is painted by the look itself: the stylesheet's tokens for its attributes.
    const card = within(gallery('Dark looks'))
      .getByRole('radio', { name: 'Synthwave' })
      .closest('label')!
      .querySelector('[data-theme]')!;
    expect(card.getAttribute('data-theme')).toBe('dark');
    expect(card.getAttribute('data-dark-style')).toBe('synthwave');
    expect(card.getAttribute('data-accent')).toBe('graphite');
    // How the accent combines with a theme is said only once a theme is picked.
    expect(within(dialog).queryByText(/own colour/)).toBeNull();

    await userEvent.click(within(gallery('Dark looks')).getByRole('radio', { name: 'Dracula' }));
    // Arrow keys move within a gallery, as in any group of radio buttons.
    await userEvent.click(within(gallery('Light looks')).getByRole('radio', { name: 'Desert' }));
    await userEvent.keyboard('{ArrowRight}');
    expect(
      (within(gallery('Light looks')).getByRole('radio', { name: 'Sakura' }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    // The whole app shows the choice at once.
    await waitFor(() => expect(app.settings.appearance.darkStyle).toBe('dracula'));
    expect(app.settings.appearance.lightStyle).toBe('sakura');
    expect(within(dialog).getByText(/Graphite keeps a theme's own colour/)).toBeTruthy();

    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(server.calls('settings.set')).toHaveLength(1));
    expect(server.calls('settings.set')[0]!.params).toEqual({
      darkStyle: 'dracula',
      lightStyle: 'sakura',
    });
  });

  it('clearing the code font goes back to the default', async () => {
    const { dialog, server } = await withSettings({ codeFont: 'Fira Code' });
    const input = within(dialog).getByLabelText('Code font') as HTMLInputElement;
    expect(input.value).toBe('Fira Code');
    await userEvent.clear(input);
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(server.calls('settings.set')).toHaveLength(1));
    expect(server.calls('settings.set')[0]!.params).toEqual({ codeFont: null });
  });

  it('previews the choice on the whole app, never caching or sending it before Save', async () => {
    const { dialog, server, app } = await withSettings({ theme: 'light' });
    const cached = localStorage.getItem(APPEARANCE_CACHE_KEY);
    // The separate preview box is gone: the app itself is the preview.
    expect(within(dialog).queryByTestId('appearance-preview-light')).toBeNull();
    expect(within(dialog).queryByRole('group', { name: 'Appearance preview' })).toBeNull();

    await userEvent.selectOptions(within(dialog).getByLabelText('Theme'), 'dark');
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Teal' }));
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Midnight' }));
    await userEvent.selectOptions(within(dialog).getByLabelText('Interface font'), 'system');
    await userEvent.type(within(dialog).getByLabelText('Code font'), 'Iosevka;');
    await waitFor(() =>
      expect(app.settings.appearance).toEqual({
        theme: 'dark',
        accent: 'teal',
        darkStyle: 'midnight',
        lightStyle: 'default',
        uiFont: 'system',
        codeFont: 'Iosevka',
      }),
    );
    // Code blocks follow the look being tried too.
    applyAppearance(app.settings.appearance);
    expect(codeStyles.dark).toBe('midnight');
    // Not saved: the settings, the service and the local copy keep the saved look.
    expect(app.settings.value).toMatchObject({ theme: 'light', accent: 'graphite' });
    expect(server.calls('settings.set')).toHaveLength(0);
    expect(localStorage.getItem(APPEARANCE_CACHE_KEY)).toBe(cached);
  });

  it('Cancel puts the saved look back', async () => {
    const { dialog, server, app } = await withSettings({ darkStyle: 'nord' });
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Dracula' }));
    await waitFor(() => expect(app.settings.appearance.darkStyle).toBe('dracula'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(app.interaction.settingsOpen).toBe(false));
    expect(app.settings.preview).toBeNull();
    expect(app.settings.appearance.darkStyle).toBe('nord');
    expect(server.calls('settings.set')).toHaveLength(0);
  });

  it('Cancel from another category still puts the saved look back', async () => {
    const { dialog, server, app } = await withSettings();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Dracula' }));
    await waitFor(() => expect(app.settings.appearance.darkStyle).toBe('dracula'));
    await showCategory(dialog, 'General');
    expect(app.settings.appearance.darkStyle).toBe('dracula');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(app.interaction.settingsOpen).toBe(false));
    expect(app.settings.preview).toBeNull();
    expect(app.settings.appearance.darkStyle).toBe('default');
    expect(server.calls('settings.set')).toHaveLength(0);
  });

  it('Escape and the close button put the saved look back', async () => {
    const { server, app } = await withSettings();
    const pick = async (name: string) => {
      app.interaction.settingsOpen = true;
      const dialog = await screen.findByRole('dialog', { name: /settings/i });
      await showCategory(dialog, 'Appearance');
      await userEvent.click(within(dialog).getByRole('radio', { name }));
      await waitFor(() => expect(app.settings.appearance.darkStyle).not.toBe('default'));
      return dialog;
    };
    await pick('Nord');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(app.interaction.settingsOpen).toBe(false));
    expect(app.settings.appearance.darkStyle).toBe('default');

    const dialog = await pick('Ocean');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(app.interaction.settingsOpen).toBe(false));
    expect(app.settings.appearance.darkStyle).toBe('default');
    expect(server.calls('settings.set')).toHaveLength(0);
  });

  it('Save keeps the previewed look and remembers it', async () => {
    const { dialog, server, app } = await withSettings();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Tokyo Night' }));
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(app.interaction.settingsOpen).toBe(false));
    expect(server.calls('settings.set')[0]!.params).toEqual({ darkStyle: 'tokyo-night' });
    expect(app.settings.preview).toBeNull();
    expect(app.settings.appearance.darkStyle).toBe('tokyo-night');
    expect(readCachedAppearance().darkStyle).toBe('tokyo-night');
  });
});

describe('settings: the appearance preview', () => {
  afterEach(reset);

  it('shows on top of the saved settings until cleared, and is never cached', () => {
    const state = new SettingsState();
    expect(state.preview).toBeNull();
    expect(state.appearance).toEqual(appearanceOf(state.value));
    state.preview = { ...state.appearance, darkStyle: 'dracula', accent: 'rose' };
    expect(state.appearance).toMatchObject({ darkStyle: 'dracula', accent: 'rose' });
    expect(state.value).toMatchObject({ darkStyle: 'default', accent: 'graphite' });
    expect(localStorage.getItem(APPEARANCE_CACHE_KEY)).toBeNull();
    state.preview = null;
    expect(state.appearance).toMatchObject({ darkStyle: 'default', accent: 'graphite' });
  });
});

/** The appearance fields of `s`. */
const appearanceOf = (s: Settings) => ({
  theme: s.theme,
  accent: s.accent,
  darkStyle: s.darkStyle,
  lightStyle: s.lightStyle,
  uiFont: s.uiFont,
  codeFont: s.codeFont,
});

describe('settings dialog: an older local service', () => {
  afterEach(reset);

  /** The dark styles a service from before the named looks knows. */
  const OLD_DARK_STYLES = ['default', 'dim', 'midnight'];

  /**
   * A local service from before the named looks: it refuses a patch with a dark style it
   * doesn't know as its router does (INVALID_PARAMS, in the schema's own words).
   */
  const withOldService = async () => {
    let current: Settings = { ...settingsDefaults };
    const env = await setup((server) => {
      server.handlers['settings.get'] = () => current;
      server.handlers['settings.set'] = (p) => {
        const patch = p as Partial<Settings>;
        if (patch.darkStyle !== undefined && !OLD_DARK_STYLES.includes(patch.darkStyle))
          throw new RpcFail(
            'INVALID_PARAMS',
            'Invalid option: expected one of "default"|"dim"|"midnight"',
          );
        return (current = { ...current, ...patch });
      };
    });
    await env.app.settings.load();
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /settings/i });
    await showCategory(dialog, 'Appearance');
    return { ...env, dialog };
  };

  it('says to restart the service when it refuses a look it does not know', async () => {
    const { dialog, app } = await withOldService();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Dracula' }));
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toMatch(
      /^The running service is older than the app and doesn't know this look yet\./,
    );
    expect(alert.textContent).toMatch(/save again\.$/);
    // The dialog stays, still previewing the look.
    expect(app.interaction.settingsOpen).toBe(true);
    expect(app.settings.appearance.darkStyle).toBe('dracula');
    expect(app.settings.value.darkStyle).toBe('default');
  });

  it('points at the "older version" bar while it shows, and says so up front', async () => {
    const { dialog, app } = await withOldService();
    expect(within(dialog).queryByText(/may not save the newest looks/)).toBeNull();
    app.connection.setVersions({ serviceVersion: '0.9.0', appVersion: '1.0.0' });
    expect(await within(dialog).findByText(/may not save the newest looks/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Nord' }));
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(
      /Restart service, in the bar at the top of the window/,
    );
  });

  it('saves the looks it knows, and shows its other refusals as they are', async () => {
    const { dialog, server, app } = await withOldService();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Midnight' }));
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(app.interaction.settingsOpen).toBe(false));
    expect(app.settings.value.darkStyle).toBe('midnight');

    // A refusal of something else keeps the service's own words.
    server.handlers['settings.set'] = () => {
      throw new RpcFail('INVALID_PARAMS', 'Too small: expected number to be >=0');
    };
    app.interaction.settingsOpen = true;
    const again = await screen.findByRole('dialog', { name: /settings/i });
    await showCategory(again, 'Notifications');
    await userEvent.click(within(again).getByLabelText(/notifications when/i));
    await userEvent.click(within(again).getByRole('button', { name: /^save$/i }));
    expect((await within(again).findByRole('alert')).textContent).toBe(
      'Too small: expected number to be >=0',
    );
  });
});
