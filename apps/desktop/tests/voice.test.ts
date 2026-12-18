import { describe, expect, it } from 'vitest';
import { loadVoice, saveVoice, voice, VOICE_KEY, voiceLanguages } from '../src/lib/voice.svelte';

const memory = (value?: string): Storage => {
  const items = new Map<string, string>(value === undefined ? [] : [[VOICE_KEY, value]]);
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
  } as unknown as Storage;
};

describe('voice settings', () => {
  it('start at the system default microphone, detecting the language', () => {
    expect(loadVoice(memory())).toEqual({ microphone: null, language: 'auto' });
    expect(loadVoice(null)).toEqual({ microphone: null, language: 'auto' });
  });

  it('fall back to the defaults for anything unreadable', () => {
    expect(loadVoice(memory('{oops'))).toEqual({ microphone: null, language: 'auto' });
    expect(loadVoice(memory('{"microphone":7,"language":"-h"}'))).toEqual({
      microphone: null,
      language: 'auto',
    });
  });

  it('are used at once and remembered', () => {
    const store = memory();
    saveVoice({ microphone: 'usb-mic', language: 'cs' }, store);
    expect({ ...voice }).toEqual({ microphone: 'usb-mic', language: 'cs' });
    expect(loadVoice(store)).toEqual({ microphone: 'usb-mic', language: 'cs' });
    saveVoice({ microphone: null, language: 'auto' }, store);
  });

  it("list whisper.cpp's languages by name", () => {
    const list = voiceLanguages();
    expect(list.find((l) => l.code === 'cs')?.name).toBe('Czech');
    expect(list.find((l) => l.code === 'jw')?.name).toBe('Javanese');
    // whisper.cpp 1.9's table: 99 languages and Cantonese.
    expect(list.find((l) => l.code === 'yue')?.name).toBe('Cantonese');
    const names = list.map((l) => l.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(list).toHaveLength(100);
  });
});
