/**
 * Dictation's own settings on this device: the microphone and the spoken
 * language. Kept in the webview's `localStorage`, not the service: a
 * microphone's id means something only to the webview that listed it.
 */
export type VoiceSettings = {
  /** A `MediaDeviceInfo.deviceId`; null: the system's default microphone. */
  microphone: string | null;
  /** A whisper.cpp language code, or `auto` to detect the language. */
  language: string;
};

export const VOICE_KEY = 'threadgarden.voice';
export const voiceDefaults: VoiceSettings = { microphone: null, language: 'auto' };

/**
 * The languages whisper.cpp knows, by its own codes (its `g_lang` table).
 * The names come from the webview's `Intl.DisplayNames`.
 */
const WHISPER_LANGUAGES = [
  'af', 'am', 'ar', 'as', 'az', 'ba', 'be', 'bg', 'bn', 'bo', 'br', 'bs', 'ca', 'cs', 'cy', 'da',
  'de', 'el', 'en', 'es', 'et', 'eu', 'fa', 'fi', 'fo', 'fr', 'gl', 'gu', 'ha', 'haw', 'he', 'hi',
  'hr', 'ht', 'hu', 'hy', 'id', 'is', 'it', 'ja', 'jw', 'ka', 'kk', 'km', 'kn', 'ko', 'la', 'lb',
  'ln', 'lo', 'lt', 'lv', 'mg', 'mi', 'mk', 'ml', 'mn', 'mr', 'ms', 'mt', 'my', 'ne', 'nl', 'nn',
  'no', 'oc', 'pa', 'pl', 'ps', 'pt', 'ro', 'ru', 'sa', 'sd', 'si', 'sk', 'sl', 'sn', 'so', 'sq',
  'sr', 'su', 'sv', 'sw', 'ta', 'te', 'tg', 'th', 'tk', 'tl', 'tr', 'tt', 'uk', 'ur', 'uz', 'vi',
  'yi', 'yo', 'yue', 'zh',
]; // prettier-ignore

/** Whisper's `jw` is the old code; the display names know Javanese as `jv`. */
const DISPLAY_CODE: Record<string, string> = { jw: 'jv' };

/** Every language with its name, sorted by name. */
export const voiceLanguages = (): { code: string; name: string }[] => {
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    // No display names: the codes stand in.
  }
  return WHISPER_LANGUAGES.map((code) => ({
    code,
    name: names?.of(DISPLAY_CODE[code] ?? code) ?? code,
  })).sort((a, b) => a.name.localeCompare(b.name));
};

const storage = (): Storage | null => (typeof localStorage === 'undefined' ? null : localStorage);

/** The saved settings; anything unreadable falls back to the defaults. */
export const loadVoice = (store: Storage | null = storage()): VoiceSettings => {
  try {
    const saved = JSON.parse(store?.getItem(VOICE_KEY) ?? 'null') as Partial<VoiceSettings> | null;
    return {
      microphone:
        typeof saved?.microphone === 'string' && saved.microphone ? saved.microphone : null,
      language:
        typeof saved?.language === 'string' && WHISPER_LANGUAGES.includes(saved.language)
          ? saved.language
          : 'auto',
    };
  } catch {
    return { ...voiceDefaults };
  }
};

/** The settings dictation uses now. */
export const voice = $state<VoiceSettings>(loadVoice());

/** Uses and remembers new settings. */
export const saveVoice = (next: VoiceSettings, store: Storage | null = storage()): void => {
  voice.microphone = next.microphone;
  voice.language = next.language;
  try {
    store?.setItem(VOICE_KEY, JSON.stringify(next));
  } catch {
    // Storage full or blocked: used for this run only.
  }
};
