// en-US on purpose, like `relativeTime`'s "4m" and "2h": the app's words are
// English, and a locale's compact form ("650 tis.", "65万") would mix languages
// beside the age in one row and need more room than the list gives it.
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** Compact counts: 950, 4.7K, 565K, 1.2M. */
export const compactNumber = (n: number): string => COMPACT.format(n);
