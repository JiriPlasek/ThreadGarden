# Settings in categories Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Settings dialog shows a category list with flat one-colour icons on the left and one category's settings at a time, with a list-then-page version on the phone.

**Architecture:** `SettingsDialog.svelte` keeps the form state, Save, Cancel and the open/close effect. Its body moves into one component per category under `lib/components/settings/`, each taking the shared `form` (bindable) and nothing else it doesn't need. A pure module, `lib/settings/categories.ts`, lists the categories and decides which are dirty or invalid, so the dot and the error mark are unit-tested without rendering.

**Tech Stack:** Svelte 5, TypeScript, Tailwind, `@lucide/svelte`, vitest + Testing Library, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-06-settings-categories-design.md`

## Global Constraints

- No protocol, service or Rust change. Settings' stored shape is unchanged.
- One Save and one Cancel for every category; Machines and the API key keep saving on their own.
- Icons from `@lucide/svelte`, one colour (`currentColor`): muted when idle, accent plus a light background when selected.
- Fixed dialog height, about `min(720px, 90vh)`; only the right column scrolls.
- Opens on General; `interaction.settingsSection = 'machines'` opens Machines and focuses `#settings-machines`.
- Copy: short plain sentences. Never run prettier on docs or README.

## Review Focus

1. An invalid field in a hidden category: Save switches there and focuses it, never a silent disabled Save.
2. Theme preview: trying a look in Appearance, then switching category and pressing Cancel, still restores the old look.
3. Phone Back: Android Back on a category page returns to the list; on the list it closes Settings.
4. A 600 px wide desktop window: the icon rail shows, every category is reachable, and nothing scrolls sideways.
5. Reopening Settings after Cancel: back on General, with no stale dots.

---

### Task 1: Categories on the desktop

**Files:**
- Create: `apps/desktop/src/lib/settings/categories.ts`, `apps/desktop/src/lib/components/settings/SettingsNav.svelte`, and one panel per category: `GeneralSettings.svelte`, `AgentsSettings.svelte`, `EditorSettings.svelte`, `NotificationSettings.svelte`, `AppearanceSettings.svelte`, `AboutSettings.svelte` (Machines and Updates reuse `MachinesSettings.svelte` and `UpdatesSettings.svelte`).
- Modify: `apps/desktop/src/lib/components/SettingsDialog.svelte`, and the tests and e2e specs that open Settings and look for a field (`tests/settings/*`, `e2e/appearance.spec.ts`, `machines.spec.ts`, `power.spec.ts`, `mcp.spec.ts`, `claude-login.spec.ts`, `screenshots.spec.ts` and the others `grep -l "Settings" e2e` finds).
- Test: `apps/desktop/tests/settings/categories.test.ts` (new), `apps/desktop/tests/settings/dialog.test.ts` (new).

**Interfaces:**
- Produces:
  - `type SettingsCategory = 'general' | 'agents' | 'editor' | 'notifications' | 'appearance' | 'machines' | 'updates' | 'about' | 'phone'`
  - `categoriesFor(phone: boolean): { id: SettingsCategory; label: string }[]`: desktop gives the first eight in the spec's order. The phone gives general, notifications, appearance, machines, phone ("This phone").
  - `dirtyCategories(form: Form, saved: Form, extra: { formatOnSave: boolean; blameInline: boolean; savedFormatOnSave: boolean; savedBlameInline: boolean }): Set<SettingsCategory>`
  - `invalidCategory(form: Form): { category: SettingsCategory; fieldId: string } | null` (today only the idle minutes field; return the first invalid).
  - The `Form` type moves out of `SettingsDialog.svelte` into `categories.ts` so both share it.

- [ ] **Step 1: Write `categories.test.ts`.** It covers:
  - `categoriesFor(false)` gives the eight ids in order; `categoriesFor(true)` gives the five phone ids.
  - Changing `enterToSend` makes only `general` dirty, and `codexPath` only `agents`. `formatOnSave` makes `editor` dirty, `notifyOnFinish` makes `notifications` dirty, and `theme` makes `appearance` dirty.
  - An unchanged form gives an empty set.
  - `idleReclaimMinutes: 'abc'` gives `{ category: 'general', fieldId: 'settings-idle' }`.
- [ ] **Step 2: Run it** (`corepack pnpm --filter desktop exec vitest run tests/settings/categories.test.ts`); expect failure (module missing).
- [ ] **Step 3: Implement `categories.ts`.** Run the test; pass.
- [ ] **Step 4: Write `dialog.test.ts`.** It renders the dialog (desktop) and checks:
  - it opens on General, with the permission mode field visible and the theme gallery absent;
  - a tablist with eight tabs, General selected; ↓ selects Agents and shows the Claude Code executable field; End selects About;
  - changing Enter sends shows a dot on General (an element with accessible text "unsaved changes"); Cancel, then reopening, shows General with no dot;
  - with an invalid idle time on General, selecting Appearance and pressing Save switches back to General and focuses `#settings-idle`;
  - `settingsSection = 'machines'` opens on Machines, with `#settings-machines` focused;
  - Save from Appearance also saves a General change (both are in the saved patch);
  - the panel is a `tabpanel` labelled by its tab.
- [ ] **Step 5: Run it; expect failure.**
- [ ] **Step 6: Build it.**
  - `SettingsNav`: a vertical tablist with lucide icons (SlidersHorizontal, Bot, SquareCode, Bell, Palette, Server, RefreshCw, Info), ↑/↓/Home/End, the dot and the danger mark.
  - The panels: move the markup out of `SettingsDialog` unchanged in behaviour. Editor gets a "Keyboard shortcuts…" link that calls the dialog's existing `showShortcuts`. The footer button stays.
  - The dialog: fixed height, two columns, `selected` state reset to `general` on each open (or `machines` from `settingsSection`). Save runs `invalidCategory` first.
  - Under 640 px wide (`@container` or a media query), the nav shows icons only, with `title` and `aria-label`.
- [ ] **Step 7: Run `tests/settings`, then the whole desktop suite.** Fix every test that looked for a field in the old scroll by selecting its category first. Keep each test's intent; change no behaviour to fit a test.
- [ ] **Step 8: Update the e2e specs** that open Settings to click the category first. Add one case to `appearance.spec.ts` covering Review Focus 2: try a look, switch to General, Cancel, and the old look is back. Run the desktop e2e project.
- [ ] **Step 9: Screenshots**, dark and light, at 1280 and at 600 px wide. Look at them.
- [ ] **Step 10: Commit** `feat(desktop): settings in categories`.

### Task 2: The phone's list and page

**Files:**
- Modify: `apps/desktop/src/lib/components/SettingsDialog.svelte`, `apps/desktop/src/lib/components/settings/SettingsNav.svelte`
- Test: `apps/desktop/tests/phone/settings.test.ts` (new, or extend the phone settings test that exists), `apps/desktop/e2e/phone.spec.ts`
- Docs: one line in `docs/phone.md`.

**Interfaces:**
- Consumes: `categoriesFor(true)` and the panels from Task 1.

- [ ] **Step 1: Write the phone tests.** They check:
  - Settings opens on a list of five rows (General, Notifications, Appearance, Machines, This phone) and shows no panel;
  - tapping Appearance shows its page, with a Back button and the title "Appearance";
  - Back returns to the list, and Settings stays open;
  - the hardware Back the app already handles (find how other phone sheets do it, e.g. the files sheet) returns to the list from a page and closes Settings from the list;
  - Save on a page saves and closes, as today.
- [ ] **Step 2: Run them; expect failure.**
- [ ] **Step 3: Implement.** `isPhone` switches the dialog to list mode: `selected: SettingsCategory | null`, starting as `null`. Use the same row look as the phone menu's rows.
- [ ] **Step 4: Run the tests and `tests/phone` whole; pass.**
- [ ] **Step 5: e2e in `phone.spec.ts`:** open Settings, open Appearance, Back, close. Screenshot dark and light at 360 px and look at them.
- [ ] **Step 6: Commit** `feat(phone): settings as a list of pages`, with the `docs/phone.md` line.

### Done

Desktop `test`, `typecheck` and `lint`, the full e2e run, a PR to `main` and green CI.
