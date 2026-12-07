# Settings in categories

Short design, approved by the owner on 2026-12-06 ("yes"). Ships in 0.15.1, released right after.

## Intent

Settings has grown into one long scroll ("I get a headache when opening it"). The owner wants categories on the left with flat one-colour icons. Clicking one shows only its settings. They left the split to us.

## Decided

- **Same dialog, fixed size.** `SettingsDialog.svelte` keeps its header, footer and the single Save and Cancel. The body becomes two columns: a category list on the left and one category's settings on the right. The dialog's height is fixed (about `min(720px, 90vh)`), so switching categories never makes it jump. Only the right column scrolls.
- **Categories and what each holds** (this is our call; the owner approved it):
  - **General:** default permission mode, Enter sends, Start on login, idle chats, sessions running outside Threadgarden.
  - **Agents:** Claude Code executable, Codex executable, Codex home, automatic chat names, prompt suggestions, the Anthropic API key.
  - **Editor:** format on save, blame on the current line, a "Keyboard shortcuts…" link.
  - **Notifications:** notifications when a chat needs you, notify when a chat finishes.
  - **Appearance:** everything there today (theme gallery, interface size, fonts, accent).
  - **Machines:** `MachinesSettings`, as today.
  - **Updates:** `UpdatesSettings`, as today.
  - **About:** the System facts (Claude Code, Codex, indexing).
- **Icons:** lucide (already in the app). Each is a single colour, `currentColor`: muted when idle, the accent colour plus a light background when selected. Suggested set: SlidersHorizontal, Bot, SquareCode, Bell, Palette, Server, RefreshCw, Info.
- **Save stays global:** one Save writes every category's changes. A small dot beside a category marks unsaved changes in it. Machines and the API key keep saving on their own, as today, so they never show the dot.
- **Errors:** a field that blocks Save (an invalid idle time, say) marks its category in the danger colour. Pressing Save then switches to that category and focuses the field.
- **Where it opens:** General every time. `interaction.settingsSection = 'machines'` opens Machines and focuses its heading, replacing today's scroll.
- **Keyboard:** the list is a vertical tab list (`role="tablist"`, ↑/↓ moves and selects, Home/End). Each panel is a `tabpanel` labelled by its tab. Tab moves from the list into the panel.
- **Phone:** the categories are a full-width list. Tapping one opens it with a Back arrow and its name in the header. Back (the arrow or Android's Back) returns to the list first and closes Settings only from the list. Only categories with phone content show: General (the permission mode and format on save; Enter sends stays desktop-only), Notifications, Appearance, Machines, and "This phone" (`PhoneSettings`) as its own category.
- **Narrow desktop window** (under about 640 px): the list collapses to an icon rail, with the names as tooltips and accessible names.

## Approaches

1. **Categories on the left inside the dialog (chosen).**
2. Tabs across the top: eight names won't fit.
3. A full-page Settings tab: heavier than asked.

## Left to the builder

- Splitting `SettingsDialog.svelte` (728 lines) into one small component per category, sharing the form state.
- Updating the unit and e2e tests that open Settings and look for a field: they now pick the category first.
- Screenshots in dark and light, desktop and phone, checked by eye.
