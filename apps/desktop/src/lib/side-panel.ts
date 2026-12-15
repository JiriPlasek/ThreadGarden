/**
 * The width of a chat's side panel (Files or Activity; editor groups spec,
 * "Resizable panel"): its left edge drags from 240 px to half the window, and
 * the width is remembered (`settings.sidePanelWidth`, null: the default).
 * Beside the chat it never squeezes the chat (or its panes side by side)
 * below their minimum; as a drawer over a narrow chat it covers at most 90 %.
 */
import { rowPx } from './interface-scale';

export const SIDE_PANEL_MIN_PX = 240;
/** The default width in rem (at the interface size). */
const DEFAULT_REM = 18;
/** A drawer leaves this much of the chat beside it uncovered. */
const DRAWER_SHARE = 0.9;

export type SidePanelRoom = {
  windowWidth: number;
  /** The chat body's width (0 until measured). */
  bodyWidth: number;
  /** The width the chat (or its panes side by side) needs beside the docked panel. */
  chatMin: number;
  /** The panel is a drawer over the chat. */
  overlay: boolean;
};

/**
 * The chat keeps at least this much beside a docked panel, to read; its
 * groups' minimum (280 px each, for the composer) when that is more.
 */
export const CHAT_READING_PX = 360;

/** What the chat keeps beside a docked panel: its groups' minimum, never under the reading floor. */
export const chatFloor = (groupsMin: number, scale = 1): number =>
  Math.max(groupsMin, Math.round(CHAT_READING_PX * Math.max(1, scale)));

/**
 * The panel is a drawer over the chat: on the phone, and where even at its
 * narrowest it would leave the chat less than its floor. Each chat view
 * decides on its own, so only a crowded one gets the drawer.
 */
export const sidePanelOverlay = (o: {
  phone: boolean;
  bodyWidth: number;
  floor: number;
}): boolean => o.phone || (o.bodyWidth > 0 && o.bodyWidth - SIDE_PANEL_MIN_PX < o.floor);

/** The default width at an interface size. */
export const sidePanelDefault = (scale: number): number => rowPx(DEFAULT_REM, scale);

/** The widest the panel may be dragged. */
export const sidePanelMax = (r: SidePanelRoom): number => {
  let max = r.windowWidth / 2;
  if (r.bodyWidth > 0) {
    max = Math.min(max, r.overlay ? r.bodyWidth * DRAWER_SHARE : r.bodyWidth - r.chatMin);
  }
  return Math.max(SIDE_PANEL_MIN_PX, Math.floor(max));
};

/** The width the panel shows at: the remembered one (or the default) within its bounds. */
export const sidePanelWidth = (stored: number | null, scale: number, r: SidePanelRoom): number => {
  const w = Math.min(
    sidePanelMax(r),
    Math.max(SIDE_PANEL_MIN_PX, stored ?? sidePanelDefault(scale)),
  );
  // A drawer fits in the chat, however narrow.
  return r.overlay && r.bodyWidth > 0 ? Math.min(w, Math.floor(r.bodyWidth * DRAWER_SHARE)) : w;
};
