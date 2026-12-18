# Usage pace: time ticks and a weekly graph

Small change. Approved in chat on 2026-12-17.

## Why

The Usage dialog shows how much of each limit is used, but not whether that is
a lot for how far into the window we are. The owner wants to see at a glance
whether they are ahead of or behind an even pace, and for the weekly limit,
where the week is heading: what it ends at, or when it hits the limit.

## Goals

1. **Time tick on each bar.** A thin vertical line on the bar at the share of
   the window that has passed (`1 − (resetsAt − now) / span`). Fill short of
   the tick: under pace. Fill past it: over. On every window whose length is
   known (`windowSpan`: 5-hour, weekly, weekly per model) and whose reset time
   is known and still ahead. Codex's own odd windows, extra usage and overage
   get none. It doesn't need to move while the dialog is open beyond the
   dialog's existing 30 s clock.
2. **Weekly graph.** Under the main weekly bar (`seven_day`) only, about 60 px
   tall: use from the window's start (reset − 7 days) until now, then
   prediction lines out to the reset. Below it, one short line per prediction:
   where it ends, or when it reaches 100 %.
   - *Week pace*: the whole window's average rate (`used / elapsed`).
   - *Last 3 h*: the rate over the last 3 hours, from the recorded readings.
   - *Even pace*: a dotted diagonal from 0 % at the start to 100 % at the
     reset, the graph's version of the tick.

## Non-goals

- No graph for the 5-hour window or per-model weekly windows.
- No history before this ships: the graph fills in from then on.
- No graph in the bottom strip chips or the phone's Usage row (the phone opens
  the same dialog, so it gets both).
- No settings.

## Approaches

1. **History rides on the window (chosen, my call).** The service already
   keeps the latest weekly window as one JSON row (`usage_limits`). The window
   gains an optional `history` list of `{ at, utilization }`, appended when the
   whole-percent use changes, restarted when the window resets, capped at 500.
   No migration, no new request, no phone core change; `usage.changed` and the
   app's per-machine `localStorage` copy carry it, so a machine that is off
   still shows its graph. Costs a few KB per event at most.
2. **New table and a `usage.history` request** (what the chat sketch said).
   Cleaner separation, fetched only when the dialog opens, but needs a
   migration, a protocol method, a capability, the phone core's method list and
   its fixtures, and fetch/refresh logic per machine in the app. More code for
   the same picture.
3. **Record in the app.** Only sees readings while the app runs; the service
   reads while chats run with the app closed. Rejected.

## Design

- **Protocol** (`packages/protocol/src/usage.ts`): `UsageWindow.history?:
  { at: number; utilization: number }[]`, oldest first. Optional, so older apps
  and services ignore it.
- **Service** (`packages/service/src/usage/usage.ts`, `mergeWindow`): for
  `seven_day` with a utilization, keep the previous history while it is the
  same window (reset within `SAME_RESET_MS`), else start over; append
  `{ at: observedAt, utilization: round(u) }` when the rounded value differs
  from the last entry; keep the last 500. Account switches already drop the
  windows, history included.
- **App grouping** (`apps/desktop/src/lib/usage/accounts.ts`): when an account
  is on several machines, the entry's weekly window gets the union of their
  histories for the same window, sorted by time.
- **Pace math** (new `apps/desktop/src/lib/usage/pace.ts`, pure, tested):
  elapsed share for the tick; the graph's points; use at a past time (last
  entry at or before it, 0 at the window start, unknown before the first
  entry); each prediction's end value or the time it reaches 100 %.
- **Dialog** (`UsageDialog.svelte`): the tick on each bar, described in the
  meter's `aria-valuetext` ("19 % used, 39 % of the window passed"); the graph
  (new `WeeklyGraph.svelte`, hand-drawn SVG like the Analytics charts) under
  the weekly bar while the window hasn't reset.
- **Graph look**: use as a stepped line with a faint fill; the stretch before
  the first recorded reading drawn faint (not known); predictions dashed from
  now to the reset; a thin vertical line at now; time labels at the start and
  the reset only (a "now" label would collide with them near either end;
  my call); y 0–100 %.
- **Text**: "Week pace: ends ≈ 48%" or "Week pace: limit Sat 14:00";
  "Last 3 h: ends ≈ 75%", "Last 3 h: limit at 15:00", "Last 3 h: no use", or
  "Last 3 h: not enough data yet". Week pace also says "not enough data yet"
  for the window's first 3 hours, when 1 % in 2 minutes would extrapolate to
  an alarm (my call). Hidden when the limit is already reached.

## Left to the builder

Colors (from the theme tokens the dialog already uses), exact sizes, and
label placement, kept compact.
