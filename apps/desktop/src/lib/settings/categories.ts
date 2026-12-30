import { sanitizeFontFamily, type Settings } from '@threadgarden/protocol';
import { IDLE_MINUTES_MAX } from '#lib/state/settings.svelte.js';

/**
 * Settings' categories: the list on the left (a list of pages on the phone),
 * which of them hold unsaved changes, and which holds a field that blocks
 * Save. One form and one Save serve them all.
 */
export type SettingsCategory =
  | 'general'
  | 'agents'
  | 'editor'
  | 'voice'
  | 'notifications'
  | 'appearance'
  | 'bottomBar'
  | 'machines'
  | 'updates'
  | 'about'
  | 'phone';

/** The settings being edited: the text fields as typed. */
export type Form = Omit<
  Settings,
  'claudePath' | 'codexPath' | 'codexHome' | 'idleReclaimMinutes' | 'codeFont'
> & {
  claudePath: string;
  codexPath: string;
  codexHome: string;
  idleReclaimMinutes: string;
  codeFont: string;
};

export const formFromSettings = (s: Settings): Form => ({
  ...s,
  claudePath: s.claudePath ?? '',
  codexPath: s.codexPath ?? '',
  codexHome: s.codexHome ?? '',
  idleReclaimMinutes: String(s.idleReclaimMinutes),
  codeFont: s.codeFont ?? '',
});

const DESKTOP: { id: SettingsCategory; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'agents', label: 'Agents' },
  { id: 'editor', label: 'Editor' },
  { id: 'voice', label: 'Voice' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'bottomBar', label: 'Bottom bar' },
  { id: 'machines', label: 'Machines' },
  { id: 'updates', label: 'Updates' },
  { id: 'about', label: 'About' },
];

const PHONE: { id: SettingsCategory; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'voice', label: 'Voice' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'machines', label: 'Machines' },
  { id: 'phone', label: 'This phone' },
];

/** The categories shown, in order: the phone has only those with something for it. */
export const categoriesFor = (phone: boolean): { id: SettingsCategory; label: string }[] =>
  phone ? PHONE : DESKTOP;

/** Where each saved setting is edited. Settings not listed have no field. */
const FIELD_CATEGORY: Partial<Record<keyof Form, SettingsCategory>> = {
  defaultPermissionMode: 'general',
  enterToSend: 'general',
  startOnLogin: 'general',
  idleReclaimMinutes: 'general',
  externalPolling: 'general',
  claudePath: 'agents',
  codexPath: 'agents',
  codexHome: 'agents',
  autoTitles: 'agents',
  promptSuggestions: 'agents',
  autoResume: 'agents',
  claudeTodoTools: 'agents',
  chatThreads: 'agents',
  chatThreadsAtOnce: 'agents',
  notifications: 'notifications',
  notifyOnFinish: 'notifications',
  nudgeIdleAgents: 'notifications',
  theme: 'appearance',
  accent: 'appearance',
  darkStyle: 'appearance',
  lightStyle: 'appearance',
  uiFont: 'appearance',
  codeFont: 'appearance',
};

/** A field's value as Save would send it, so text that saves the same is no change. */
const asSaved = (form: Form, key: keyof Form): unknown => {
  const value = form[key];
  if (key === 'idleReclaimMinutes') return parseIdleMinutes(form.idleReclaimMinutes) ?? value;
  if (key === 'codeFont') return sanitizeFontFamily(form.codeFont);
  if (key === 'claudePath' || key === 'codexPath' || key === 'codexHome')
    return (value as string).trim() || null;
  return value;
};

/**
 * The categories with unsaved changes. `extra` holds this device's own
 * settings (format on save, blame, copying as Markdown, whether dictation's
 * voice settings changed), which the form doesn't carry, and
 * whether an API key is typed but not stored (it has its own Save key). On
 * the phone, format on save sits in General.
 */
export const dirtyCategories = (
  form: Form,
  saved: Form,
  extra: {
    formatOnSave: boolean;
    blameInline: boolean;
    savedFormatOnSave: boolean;
    savedBlameInline: boolean;
    apiKeyTyped?: boolean;
    copyMarkdownChanged?: boolean;
    teamChanged?: boolean;
    voiceChanged?: boolean;
  },
  phone = false,
): Set<SettingsCategory> => {
  const dirty = new Set<SettingsCategory>();
  for (const [key, category] of Object.entries(FIELD_CATEGORY) as [
    keyof Form,
    SettingsCategory,
  ][]) {
    if (asSaved(form, key) !== asSaved(saved, key)) dirty.add(category);
  }
  if (extra.formatOnSave !== extra.savedFormatOnSave) dirty.add(phone ? 'general' : 'editor');
  if (extra.blameInline !== extra.savedBlameInline) dirty.add('editor');
  if (extra.copyMarkdownChanged) dirty.add('general');
  if (extra.teamChanged) dirty.add(phone ? 'phone' : 'agents');
  if (extra.apiKeyTyped) dirty.add('agents');
  if (extra.voiceChanged) dirty.add('voice');
  return dirty;
};

/** The idle minutes as a number, or null when they aren't a whole number in range. */
export const parseIdleMinutes = (text: string): number | null => {
  const trimmed = text.trim();
  const n = Number(trimmed);
  return /^\d+$/.test(trimmed) && n <= IDLE_MINUTES_MAX ? n : null;
};

/** The first field that blocks Save, and its category. */
export const invalidCategory = (
  form: Form,
): { category: SettingsCategory; fieldId: string } | null =>
  parseIdleMinutes(form.idleReclaimMinutes) === null
    ? { category: 'general', fieldId: 'settings-idle' }
    : null;
