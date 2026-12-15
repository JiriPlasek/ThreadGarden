import { describe, expect, it } from 'vitest';
import {
  CHAT_READING_PX,
  SIDE_PANEL_MIN_PX,
  chatFloor,
  sidePanelOverlay,
  sidePanelDefault,
  sidePanelMax,
  sidePanelWidth,
} from '../../src/lib/side-panel';

describe('side panel width', () => {
  it('starts at 18rem of the interface size', () => {
    expect(sidePanelDefault(1)).toBe(306);
    expect(sidePanelDefault(1.5)).toBe(459);
  });

  it('goes from 240 px to half the window', () => {
    const at = { windowWidth: 2000, bodyWidth: 1600, chatMin: 280, overlay: false };
    expect(SIDE_PANEL_MIN_PX).toBe(240);
    expect(sidePanelMax(at)).toBe(1000);
    expect(sidePanelWidth(100, 1, at)).toBe(240);
    expect(sidePanelWidth(5000, 1, at)).toBe(1000);
    expect(sidePanelWidth(420, 1, at)).toBe(420);
    expect(sidePanelWidth(null, 1, at)).toBe(306);
  });

  it('beside the chat, leaves the chat (or its panes) their minimum width', () => {
    const at = { windowWidth: 2000, bodyWidth: 900, chatMin: 280, overlay: false };
    expect(sidePanelMax(at)).toBe(620);
    expect(sidePanelWidth(800, 1, at)).toBe(620);
    expect(sidePanelMax({ ...at, chatMin: 561 })).toBe(339);
    // Never narrower than its own minimum.
    expect(sidePanelMax({ ...at, chatMin: 800 })).toBe(240);
  });

  it('as a drawer over a narrow chat, covers at most 90 % of it', () => {
    const at = { windowWidth: 1200, bodyWidth: 500, chatMin: 280, overlay: true };
    expect(sidePanelMax(at)).toBe(450);
    expect(sidePanelWidth(600, 1, at)).toBe(450);
    expect(sidePanelWidth(null, 1, at)).toBe(306);
    // A very narrow chat: the drawer still fits in it.
    expect(sidePanelWidth(null, 1, { ...at, bodyWidth: 200 })).toBe(180);
  });

  it('before the chat is measured, only the window bounds it', () => {
    const at = { windowWidth: 1000, bodyWidth: 0, chatMin: 280, overlay: false };
    expect(sidePanelMax(at)).toBe(500);
    expect(sidePanelWidth(900, 1, at)).toBe(500);
  });
});

describe('docked or a drawer', () => {
  const docks = (bodyWidth: number, groupsMin = 280) =>
    !sidePanelOverlay({ phone: false, bodyWidth, floor: chatFloor(groupsMin) });

  it('the chat keeps 360 px to read, or its groups their minimum', () => {
    expect(CHAT_READING_PX).toBe(360);
    expect(chatFloor(280)).toBe(360);
    expect(chatFloor(560)).toBe(560);
    expect(chatFloor(280, 1.5)).toBe(540);
    expect(chatFloor(280, 0.8)).toBe(360);
  });

  it('docks where the chat keeps its floor beside the narrowest panel', () => {
    // One chat: from 600 px.
    expect(docks(600)).toBe(true);
    expect(docks(599)).toBe(false);
    // Two chats side by side in a 1920 px window: about 679 px each.
    expect(docks(679)).toBe(true);
    // A chat with its file tabs in two groups: from 800 px.
    expect(docks(800, 560)).toBe(true);
    expect(docks(799, 560)).toBe(false);
    // Not measured yet: docked; the phone: always the drawer.
    expect(docks(0)).toBe(true);
    expect(sidePanelOverlay({ phone: true, bodyWidth: 2000, floor: 360 })).toBe(true);
  });

  it('docked, the panel shrinks to leave the chat its floor', () => {
    const at = { windowWidth: 1920, bodyWidth: 679, chatMin: chatFloor(280), overlay: false };
    // 306 px fits beside 373 px of chat.
    expect(sidePanelWidth(null, 1, at)).toBe(306);
    expect(sidePanelWidth(500, 1, at)).toBe(319);
    expect(sidePanelWidth(null, 1, { ...at, bodyWidth: 620 })).toBe(260);
  });
});
