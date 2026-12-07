import { isPhone } from '#lib/native.js';

/** The look Settings' fields share, in every category. */
export const fieldClass = 'bg-background h-8 w-full min-w-0 rounded-md border px-2 text-sm';
export const checkClass = 'flex items-center gap-2 text-sm';
/** A category's own heading; on the phone the page's header shows the name instead. */
export const panelHeadingClass = isPhone ? 'sr-only' : 'text-sm font-medium outline-none';
