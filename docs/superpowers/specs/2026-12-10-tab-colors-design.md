# Tab colours

**Asked by the owner, 2026-12-10:** right-click a tab to give it a colour, so the tab is coloured and tabs can be organised that way. Approved the same day.

## What it does

- A chat tab's right-click menu (long press on a touch screen) starts with a row: no colour, then blue, teal, green, violet, rose, amber, cyan, slate (the project tiles' colours). A click sets it and closes the menu; the one in use is ringed.
- The whole tab gets a soft tint, stronger on the active tab, whose top line takes the colour. The title keeps a contrast of 4.5:1 in every look, light and dark.
- The colour belongs to the chat: it survives restarts, closing and reopening the tab, splitting, moving to another group, and Move to another machine.
- Kept on this device (`uiState`, key `tabs.colors`), for chats on any machine; the phone remembers its own. No protocol or service change.

## Not in it

File tabs inside a chat, the chat list, the Analytics tab, sorting or grouping by colour.

## Approaches

1. **A colour per chat, picked by hand (chosen).** Small, and the owner decides what a colour means.
2. Named groups that collapse, as in Chrome: a far bigger build beside the split groups there are.
3. A colour by project, automatic: no say in the colours, and the project tile shows that already.

## How (builder's calls)

- `state/tab-colors.svelte.ts`: `TAB_COLORS` (name to hex, from `TILE_COLORS`) and `TabColors` (`of`, `set`, `move`, `restore`), held by `TabsState` as `colors`. `TabsState.retarget` moves the colour, also of a chat whose tab is closed.
- Unknown names and broken entries are dropped when read. At most 500 chats are kept, the latest set ones. A failed read is tried again before anything is written, so one new colour never replaces the stored ones.
- The row is a radio group of menu items named "Blue" and so on, so the keyboard and a screen reader can use it.
- Tests: the state (keep, clear, move, cap, bad data, failed read), the menu and the tab, an e2e that colours a tab and reloads, and one that measures the contrast in every look.
