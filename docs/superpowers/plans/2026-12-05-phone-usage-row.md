# Usage row on the phone Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The phone's left menu gets a Usage row below Running that shows each account's first usage figure and opens the Usage dialog.

**Architecture:** The bottom strip's chip rules (which accounts show, the figure text, the warning/refused tone, the accessible text) move out of `UsageMeter.svelte` into a pure module that both the meter and a new `PhoneUsageRow.svelte` use. `PlacesColumn` renders the row in the phone's Analytics slot. No service, protocol or Rust change.

**Tech Stack:** Svelte 5, TypeScript, vitest + Testing Library, Playwright (phone project).

**Spec:** `docs/superpowers/specs/2026-12-05-phone-usage-row-design.md`

## Global Constraints

- Phone only (`isPhone` from `#lib/native.js`); the desktop menu is unchanged.
- The row sits directly below Running, where the desktop's Analytics row is.
- Label "Usage"; figures as the narrow bar's chips: provider logo (`ProviderIcon`) plus the first figure ("5h 42%", "5h Limit reached", a reset window shows its label only, a plan without a 5-hour limit leads with Week).
- Tone exactly as the chips: refused `text-danger-700 dark:text-danger-400`, warning `text-needs-you-700 dark:text-needs-you-400`.
- No figure when no login account has one: the row reads just "Usage".
- Tap: `usageAccounts.open()` only; the phone stays on its menu (no `onSelect`), and closing the dialog or Back lands on the menu again.
- Accessible name starts "Usage" and names each provider and figure.
- The bottom strip's chips behave exactly as before.

## Review Focus

1. Three or more accounts on a 360 px phone: the label "Usage" stays whole; figures truncate or collapse to the first two plus "+N".
2. A machine that goes away: its account's figure leaves the row with the chips, no stale figure.
3. A window that resets while the menu is open: its percentage goes (the chips' `now` timer).
4. The Usage dialog on a 360 px screen: nothing cut off, it scrolls, it closes with Back.
5. Refused (red) state reads in both light and dark themes.

---

### Task 1: Share the chip rules

**Files:**
- Create: `apps/desktop/src/lib/usage/chips.ts`
- Modify: `apps/desktop/src/lib/components/layout/UsageMeter.svelte`
- Test: `apps/desktop/tests/usage/chips.test.ts` (new), `apps/desktop/tests/usage/meter.test.ts` (must stay green unchanged)

**Interfaces:**
- Produces:
  - `type UsageChip = { key: string; codex: boolean; windows: UsageWindow[]; asOf: string | undefined; title: string; label: string }`
  - `usageChips(entries: UsageAccountEntry[], now: number): UsageChip[]`: the logic of `UsageMeter`'s `chips` (login accounts with a chip window; `chipWindows`).
  - `chipFigure(w: UsageWindow, now: number): string` and `chipTone(w: UsageWindow, now: number): string`: today's `figure` and `tone`.

- [ ] **Step 1:** Write `chips.test.ts` first: an API-key account gives no chip; a login with five_hour 42% gives figure "5h 42%"; a refused five_hour gives "5h Limit reached" and the danger tone; a warning gives the needs-you tone; a window whose `resetsAt <= now` gives "5h" only; a Codex account has `codex: true`; `label` starts "Usage: Claude ·".
- [ ] **Step 2:** Run `corepack pnpm --filter desktop exec vitest run tests/usage/chips.test.ts`; expect failure (module missing).
- [ ] **Step 3:** Move the logic into `chips.ts`; `UsageMeter` calls it. No visible change.
- [ ] **Step 4:** Run `chips.test.ts` and `meter.test.ts`; both pass.
- [ ] **Step 5:** Commit `refactor(desktop): share the usage chip rules`.

### Task 2: The phone's Usage row

**Files:**
- Create: `apps/desktop/src/lib/components/phone/PhoneUsageRow.svelte`
- Modify: `apps/desktop/src/lib/components/layout/PlacesColumn.svelte` (the `{#if !isPhone}` Analytics block gets an `{:else}` with the row), `UsageDialog.svelte` only if it doesn't fit 360 px
- Test: `apps/desktop/tests/phone/places.test.ts`, `apps/desktop/e2e/phone.spec.ts`
- Docs: `docs/phone.md` (one line), `docs/architecture.md` (one line where the phone's menu is described). Never run prettier on docs.

**Interfaces:**
- Consumes: `usageChips`, `chipFigure`, `chipTone` (Task 1); `usageAccounts.open()`, `usageAccounts.entries`, `usageAccounts.now`.
- Produces: `PhoneUsageRow` (no `onSelect`: it never leaves the menu).

- [ ] **Step 1:** Tests in `places.test.ts` (phone): the row is the item right after Running; with a Claude login at 42% and a Codex login at 18% its accessible name is "Usage: Claude 5h 42%, Codex 5h 18%" and it shows both figures; with only an API key it reads "Usage" with no figure; tapping it opens the Usage dialog, does not call `onSelect`, and the menu stays; the desktop menu (not phone) has no Usage row and still has Analytics; a refused window renders the danger class.
- [ ] **Step 2:** Run them; expect failure.
- [ ] **Step 3:** Build `PhoneUsageRow` with the same `itemClass` look as the other rows (pass it in or reuse the class), a gauge icon from `@lucide/svelte`, figures right-aligned, `min-w-0` so the label never squeezes; more than two accounts collapse to the first two plus "+N".
- [ ] **Step 4:** Run the tests; pass. Run `tests/phone` and `tests/usage` whole.
- [ ] **Step 5:** e2e in `phone.spec.ts`: open the menu, the Usage row shows the mock's figure, tap opens the dialog, the dialog fits the phone viewport (its box inside the window), Back closes it. Screenshot dark and light and look at them.
- [ ] **Step 6:** Commit `feat(phone): usage row in the menu`; docs lines in the same commit.

### Done

Desktop `test`, `typecheck`, `lint`, the phone e2e project; PR to `main`; CI green.
