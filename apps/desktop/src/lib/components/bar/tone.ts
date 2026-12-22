import { toneText, type UsageTone } from '#lib/format/machine-usage.js';
import { cn } from '#lib/utils.js';

/**
 * How a figure on the bottom bar or in the Machines window stands out: amber or
 * red, and bold. Spread it on its element.
 */
export const toned = (tone: UsageTone, className = ''): Record<string, string | undefined> => ({
  class: cn(className, tone !== 'neutral' && 'font-semibold', toneText(tone)),
  'data-tone': tone === 'neutral' ? undefined : tone,
});
