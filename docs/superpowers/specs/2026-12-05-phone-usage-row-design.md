# Usage on the phone: a row in the left menu

Short design, approved by the owner on 2026-12-05.

## Intent

The phone app shows no plan usage at all. The desktop has the usage chips in
its bottom strip, but the phone has no bottom strip. The owner wants to see
usage on the phone; they chose the place: a **Usage** row in the left menu,
where Analytics sits on the desktop.

## Decided

- **Phone only** (`isPhone`). The desktop keeps its bottom-strip chips; a
  second copy in its menu would only crowd it.
- **Where:** in `PlacesColumn`, right below Running, in the slot the desktop's
  Analytics row takes (the phone has no Analytics: it's This PC's history).
  Shown whenever the menu shows Needs you and Running (a machine is paired).
- **What the row shows:** an icon, the label "Usage", and on the right, for each
  account that has figures, its provider logo (`ProviderIcon`) with its first
  figure, the compact form the bottom strip's chips take on a narrow bar
  (`UsageMeter`'s `compact`). The same rules as the chips: amber at a warning,
  red while the limit refuses, a reset window shows no stale percentage, a
  plan without a 5-hour limit leads with its weekly figure. No figure when no
  account has any (API key only, nothing known yet): just "Usage".
- **Tap:** opens the existing Usage dialog (`usageAccounts.open()`), which is
  already mounted on the phone. The phone stays on its menu: Usage is a look,
  not a place, so closing the dialog (or Back) lands on the menu again.
- **Accessible name:** like the chips, it names each provider and figure
  ("Usage: Claude 5-hour 42%, Codex 5-hour 18%").
- No service, protocol or Rust core change: each paired machine already sends
  its usage (`usage.get` / `usage.changed`) to the phone.

## Approaches

1. **A menu row (chosen by the owner):** always one tap away, no crowding.
2. A chip in the phone's top bar: too crowded on a phone.
3. A dedicated usage screen: too much for a few percentages; the dialog
   already has the details.

## Left to the builder

- Reuse the chip logic instead of copying it: factor the figure and colour
  rules out of `UsageMeter.svelte` if needed so the row and the chips share
  them.
- The Usage dialog must fit a phone (360 px wide): check it and fix what
  doesn't fit.
- Many accounts: the figures must not push the label out; truncate or show
  the first two plus "+N".
