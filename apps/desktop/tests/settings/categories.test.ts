import { settingsDefaults } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import {
  categoriesFor,
  dirtyCategories,
  formFromSettings,
  invalidCategory,
  type Form,
} from '../../src/lib/settings/categories';

const saved: Form = formFromSettings(settingsDefaults);
const local = {
  formatOnSave: false,
  blameInline: true,
  savedFormatOnSave: false,
  savedBlameInline: true,
};

describe('settings categories', () => {
  it('lists ten categories on the desktop and six on the phone, in order', () => {
    expect(categoriesFor(false).map((c) => c.id)).toEqual([
      'general',
      'agents',
      'editor',
      'voice',
      'notifications',
      'appearance',
      'bottomBar',
      'machines',
      'updates',
      'about',
    ]);
    expect(categoriesFor(true).map((c) => c.id)).toEqual([
      'general',
      'voice',
      'notifications',
      'appearance',
      'machines',
      'phone',
    ]);
    expect(categoriesFor(true).at(-1)?.label).toBe('This phone');
  });

  it('an unchanged form has no unsaved changes', () => {
    expect(dirtyCategories({ ...saved }, saved, local).size).toBe(0);
  });

  it('a change marks only its own category', () => {
    const dirty = (patch: Partial<Form>, extra: Parameters<typeof dirtyCategories>[2] = local) => [
      ...dirtyCategories({ ...saved, ...patch }, saved, extra),
    ];
    expect(dirty({ enterToSend: !saved.enterToSend })).toEqual(['general']);
    expect(dirty({ idleReclaimMinutes: '30' })).toEqual(['general']);
    expect(dirty({ codexPath: '/opt/codex' })).toEqual(['agents']);
    expect(dirty({}, { ...local, formatOnSave: true })).toEqual(['editor']);
    expect(dirty({}, { ...local, blameInline: false })).toEqual(['editor']);
    expect(dirty({}, { ...local, copyMarkdownChanged: true })).toEqual(['general']);
    expect(dirty({}, { ...local, voiceChanged: true })).toEqual(['voice']);
    expect(dirty({ notifyOnFinish: !saved.notifyOnFinish })).toEqual(['notifications']);
    expect(dirty({ theme: 'dark' })).toEqual(['appearance']);
    expect(dirty({ theme: 'dark', codexHome: '/x' }).sort()).toEqual(['agents', 'appearance']);
  });

  it('text that saves the same shows no change', () => {
    const same = (patch: Partial<Form>) => dirtyCategories({ ...saved, ...patch }, saved, local);
    expect(same({ idleReclaimMinutes: `0${saved.idleReclaimMinutes}` }).size).toBe(0);
    expect(same({ idleReclaimMinutes: ` ${saved.idleReclaimMinutes} ` }).size).toBe(0);
    expect(same({ claudePath: '  ', codexPath: ' ', codexHome: '\t' }).size).toBe(0);
    expect(same({ codeFont: '   ' }).size).toBe(0);
    const withFont = formFromSettings({ ...settingsDefaults, codeFont: 'Fira Code' });
    expect(dirtyCategories({ ...withFont, codeFont: 'Fira Code ' }, withFont, local).size).toBe(0);
    expect([...dirtyCategories({ ...saved, idleReclaimMinutes: 'abc' }, saved, local)]).toEqual([
      'general',
    ]);
  });

  it('a typed API key not yet stored marks Agents', () => {
    expect([...dirtyCategories(saved, saved, { ...local, apiKeyTyped: true })]).toEqual(['agents']);
  });

  it('on the phone, format on save belongs to General (the phone has no Editor)', () => {
    const dirty = dirtyCategories(saved, saved, { ...local, formatOnSave: true }, true);
    expect([...dirty]).toEqual(['general']);
  });

  it('finds the first field that blocks Save', () => {
    expect(invalidCategory(saved)).toBeNull();
    expect(invalidCategory({ ...saved, idleReclaimMinutes: 'abc' })).toEqual({
      category: 'general',
      fieldId: 'settings-idle',
    });
    expect(invalidCategory({ ...saved, idleReclaimMinutes: '2000' })?.category).toBe('general');
    expect(invalidCategory({ ...saved, idleReclaimMinutes: ' 1440 ' })).toBeNull();
  });
});
