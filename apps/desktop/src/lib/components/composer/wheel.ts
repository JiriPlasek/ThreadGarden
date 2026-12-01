/** Wheel events further apart than this start a new gesture. */
const GESTURE_GAP_MS = 250;
let gestureStart: EventTarget | null = null;
let lastWheel = -Infinity;
let tracking = false;

/**
 * Remembers where each wheel gesture began, so a badge the chat scrolls past
 * mid-gesture can let the chat keep scrolling instead of grabbing the wheel.
 */
export const trackWheelGestures = (): void => {
  if (tracking || typeof window === 'undefined') return;
  tracking = true;
  window.addEventListener(
    'wheel',
    (event) => {
      if (event.timeStamp - lastWheel > GESTURE_GAP_MS) gestureStart = event.target;
      lastWheel = event.timeStamp;
    },
    { capture: true, passive: true },
  );
};

/** The current wheel gesture began on `element` (or inside it). */
export const gestureStartedIn = (element: Element): boolean =>
  !tracking || (gestureStart instanceof Node && element.contains(gestureStart));

/** The wheel's vertical distance in pixels, whatever unit the device reports. */
export const wheelPixels = (event: WheelEvent, page: number): number =>
  event.deltaMode === WheelEvent.DOM_DELTA_LINE
    ? event.deltaY * 16
    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
      ? event.deltaY * page
      : event.deltaY;

/** `element` has room to scroll further in the wheel's direction. */
export const canScroll = (element: Element, deltaY: number): boolean =>
  deltaY < 0
    ? element.scrollTop > 0
    : deltaY > 0 && element.scrollTop + element.clientHeight < element.scrollHeight - 1;
