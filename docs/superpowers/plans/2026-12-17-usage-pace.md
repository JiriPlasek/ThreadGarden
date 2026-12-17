# Usage Pace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Usage dialog marks on every bar how much of the window has passed, and draws a small graph of the weekly limit's use with two predictions.

**Architecture:** The service's weekly window (`seven_day`) carries its own readings (`history`), kept in the existing `usage_limits` JSON row and sent in the existing usage state. The app merges an account's histories across machines, computes pace and predictions in a pure module, and the dialog draws a tick per bar and a hand-made SVG graph.

**Tech Stack:** TypeScript, zod (protocol), node:sqlite (service, unchanged schema), Svelte 5 + Tailwind (desktop), vitest + @testing-library/svelte.

**Spec:** `docs/superpowers/specs/2026-12-17-usage-pace-design.md`

## Global Constraints

- History only for the window key `seven_day` (Claude's and Codex's main weekly window). Whole-percent values (`Math.round`), appended only when the rounded value changes, at most 500 entries (keep the newest).
- Same window: reset times within `SAME_RESET_MS` (60 000 ms), or either unknown. Another reset time starts the history over.
- Week = `7 * 24 * 3_600_000` ms; "recent" = the last `3 * 3_600_000` ms.
- Copy, exactly: `Week pace: ends ≈ 48%`, `Week pace: limit Sat 14:00` (the time from `atTimeText`, so also `limit at 15:00`, `limit tomorrow 09:00`), the same with `Last 3 h:`, `… no use`, `… not enough data yet`. Percentages through `percentText`.
- Meter `aria-valuetext`: `23% used, 52% of the window passed`.
- No new dependency, table, migration, protocol method or `PROTOCOL_VERSION` bump. `history` is optional everywhere.
- Doc comments on every new export, in the repo's plain-prose style.

## Review Focus

1. **Fresh install, mid-week:** no history yet. Expect the graph from the window start to now drawn faint, `Week pace` predicting, `Last 3 h: not enough data yet`. (Task 2 test.)
2. **Minutes after a reset:** 1 % used in 2 minutes would extrapolate to "limit in 3 h". Expect `Week pace: not enough data yet` until 3 h of the window have passed. (Task 2 test.)
3. **Limit reached (status `rejected` or 100 %):** no predictions, the graph still drawn. (Task 2 test, Task 3 test.)
4. **Another machine's clock ahead or a sample from the old week:** samples after `now` or before the window start are not drawn and not used. (Task 2 test.)
5. **Same account on two machines, one still holding last week's window:** its history is not merged into this week's. (Task 2 test.)

---

### Task 1: The weekly window keeps its readings (protocol + service)

**Files:**
- Modify: `packages/protocol/src/usage.ts` (`UsageWindowSchema`)
- Modify: `packages/service/src/usage/usage.ts` (`mergeWindow`, near line 265)
- Test: `packages/protocol/test/usage.test.ts`, `packages/service/test/usage/usage.test.ts`

**Interfaces:**
- Produces: `UsageSampleSchema = z.object({ at: z.number(), utilization: z.number() })`, `type UsageSample`, and `UsageWindow.history?: UsageSample[]` (oldest first; `.optional().catch(undefined)` so a malformed list reads as absent). Exported from `@threadgarden/protocol` via the existing `export *`.
- Produces: `mergeWindow(prev, next)` keeps its signature; its result now carries `history` for `seven_day`.

- [ ] **Step 1: Failing protocol test** in the `v1.3 usage` describe: `it('a window may carry its readings; a malformed list reads as absent')` — parsing `{ key: 'seven_day', observedAt: 5, source: 'usage', history: [{ at: 1, utilization: 4 }] }` round-trips with `toEqual`; with `history: 'nope'` the parsed `history` is `undefined` and parsing succeeds.

- [ ] **Step 2: Failing service tests** in a new `describe('mergeWindow history')` (import `mergeWindow`, `SAME_RESET_MS`):
  - first `seven_day` observation `{ utilization: 19.4, observedAt: T0, resetsAt: R }` → `history` equals `[{ at: T0, utilization: 19 }]`;
  - then `19.2` at `T0 + 60_000` → history unchanged (one entry, `at: T0`);
  - then `20.6` at `T0 + 3_600_000` → appends `{ at: T0 + 3_600_000, utilization: 21 }`;
  - then `2` with `resetsAt: R + 7 * 24 * 3_600_000` → `[{ at, utilization: 2 }]` only;
  - `resetsAt: R + SAME_RESET_MS - 1` counts as the same window (appends, doesn't restart);
  - an observation without `utilization` (status-only event) keeps the previous history as it is;
  - `five_hour` never gets `history`;
  - 600 alternating values 19/20 → `history.length === 500`, last entry is the newest.
  And in `describe('UsageTracker')`: `it('the weekly window keeps its readings across restarts')` — two `seven_day` events (`utilization: 0.1` then `0.2`, same `resetsAt`, `now` moved on), then a new tracker on the same `db.raw`: its `state()` weekly window has `history` `[{ at: T0, utilization: 10 }, { at: T0 + 1000, utilization: 20 }]`, and the last emitted state carries the same.

- [ ] **Step 3: Run, expect FAIL**
  Run: `pnpm --filter @threadgarden/protocol test -- usage` and `pnpm --filter @threadgarden/service test -- test/usage/usage.test.ts`
  Expected: the new tests fail (`history` undefined).

- [ ] **Step 4: Implement.** Protocol: add the schema and field with a doc comment (the window's use during this window, recorded by the service for the weekly graph). Service: extract the existing same-window check in `mergeWindow` into `const sameWindow = (prev, next): boolean`, then after merging apply the history rule (constants `HISTORY_KEYS = new Set(['seven_day'])`, `HISTORY_MAX = 500`) as Global Constraints state. `put`/`store`/`load` need no change: the history rides in the window's JSON. Fix any existing test that compares a whole `seven_day` window with `toEqual`.

- [ ] **Step 5: Run, expect PASS**
  Run: `pnpm --filter @threadgarden/protocol test` and `pnpm --filter @threadgarden/service test -- test/usage`
  Expected: all pass.

- [ ] **Step 6: Commit**
  ```bash
  git add packages/protocol packages/service
  git commit -m "feat(service): the weekly usage window keeps its readings"
  ```

### Task 2: Pace math and merged history (app, pure)

**Files:**
- Create: `apps/desktop/src/lib/usage/pace.ts`
- Modify: `apps/desktop/src/lib/usage/accounts.ts` (`newestWindows`)
- Test: create `apps/desktop/tests/usage/pace.test.ts`; modify `apps/desktop/tests/usage/accounts.test.ts`

**Interfaces:**
- Consumes: `UsageSample`, `UsageWindow.history` (Task 1); `windowSpan`, `hasReset`, `windowStatus` from `#lib/state/usage.svelte.js`; `atTimeText`, `percentText` from `#lib/format/usage.js`.
- Produces (all in `pace.ts`):
  - `WEEK_MS`, `RECENT_MS` constants.
  - `elapsedShare(w: UsageWindow, now: number): number | undefined`: `1 − (resetsAt − now) / windowSpan(w.key)` clamped to 0..1; undefined when the span or reset is unknown or the reset has passed.
  - `useAt(history: readonly UsageSample[], start: number, t: number): number | undefined`: 0 when `t <= start`; else the last sample at or before `t` (samples before `start` ignored); undefined when none.
  - `weekSeries(w: UsageWindow, now: number): UsageSample[]`: history samples with `start <= at <= now`, then `{ at: now, utilization: w.utilization }`.
  - `type Projection = { kind: 'ends'; utilization: number } | { kind: 'limit'; at: number } | { kind: 'idle' } | { kind: 'unknown' }`.
  - `weeklyForecast(w: UsageWindow, now: number): { week: Projection; recent: Projection } | undefined`: undefined unless `windowSpan(w.key) === WEEK_MS`, reset known and ahead, utilization known, status not `rejected` and utilization < 100. Week rate `used / (now − start)`, `unknown` while `now − start < RECENT_MS`. Recent rate `(used − useAt(history, start, now − RECENT_MS)) / RECENT_MS`, `unknown` when `useAt` is undefined. Either: rate ≤ 0 → `idle`; end `used + rate × (resetsAt − now)` ≥ 100 → `limit` at `now + (100 − used) / rate`; else `ends` with the end value.
  - `projectionText(label: string, p: Projection, now: number): string`: the copy in Global Constraints (`label` is `Week pace` or `Last 3 h`).
- Produces (`accounts.ts`): the entry's window per key carries the union of the machines' `history` for that key whose reset time is the same window (within 60 000 ms, or either unknown), sorted by `at`, exact duplicates dropped; `history` absent when no machine has one.

- [ ] **Step 1: Failing tests** in `pace.test.ts` (`now` fixed, `H = 3_600_000`, weekly window `resetsAt = now + 80 * H`, so `start = now − 88 * H`):
  - `elapsedShare`: `five_hour` resetting in 2 h → `0.6`; `seven_day` in 80 h → `88 / 168`; `codex:x:primary` → undefined; no `resetsAt` → undefined; reset passed → undefined.
  - `useAt`: before the first sample → undefined; at or after `start` with samples → the last at or before; `t <= start` → 0; a sample before `start` is ignored.
  - `weekSeries` drops a sample at `start − 1` and one at `now + 1`, and ends with `{ at: now, utilization: 23 }`.
  - `weeklyForecast` with history `[{ at: now − 60 * H, utilization: 5 }, { at: now − 10 * H, utilization: 17 }, { at: now − H, utilization: 23 }]`, used 23: `week` is `ends` ≈ `23 + 23 / 88 * 80` (`toBeCloseTo`), `recent` is `limit` at `now + 38.5 * H`.
  - no history → `recent` `unknown`, `week` still `ends` (Review Focus 1).
  - `resetsAt = now + WEEK_MS − 2 * 60_000`, used 1 → `week` `unknown` (Review Focus 2).
  - status `rejected`, or utilization 100 → undefined (Review Focus 3); `five_hour` → undefined; reset passed → undefined.
  - no change over the last 3 h → `recent` `idle`.
  - `projectionText`: `('Week pace', { kind: 'ends', utilization: 47.6 })` → `Week pace: ends ≈ 48%`; `limit` → `` `Last 3 h: limit ${atTimeText(at, now)}` ``; `idle` → `Last 3 h: no use`; `unknown` → `Week pace: not enough data yet`.
  In `accounts.test.ts`: `it('an account on two machines gets both machines\' weekly readings')` — same login on `pc` and `laptop`, `seven_day` with the same `resetsAt` and histories `[{at:1,utilization:5},{at:5,utilization:9}]` and `[{at:3,utilization:7},{at:5,utilization:9}]` → the entry's weekly `history` is at 1, 3, 5 (three entries). A third machine on the same login whose `seven_day.resetsAt` is a week earlier adds nothing (Review Focus 5).

- [ ] **Step 2: Run, expect FAIL**
  Run: `pnpm --filter desktop test -- tests/usage/pace.test.ts tests/usage/accounts.test.ts`
  Expected: pace tests fail (module missing), the new accounts test fails.

- [ ] **Step 3: Implement** `pace.ts` with the signatures above, and the merge in `newestWindows`.

- [ ] **Step 4: Run, expect PASS** — same command, all pass.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/desktop/src/lib/usage apps/desktop/tests/usage
  git commit -m "feat(desktop): pace and predictions of the weekly usage"
  ```

### Task 3: Time ticks and the weekly graph in the Usage dialog

**Files:**
- Create: `apps/desktop/src/lib/components/WeeklyGraph.svelte`
- Modify: `apps/desktop/src/lib/components/UsageDialog.svelte` (the bar inside `{#each section.windows as w}`)
- Test: `apps/desktop/tests/usage/usage.test.ts`

**Interfaces:**
- Consumes: `elapsedShare`, `weekSeries`, `weeklyForecast`, `projectionText`, `WEEK_MS` (Task 2).
- Produces: `WeeklyGraph` with props `{ window: UsageWindow; now: number }`, root element marked `data-weekly-graph`; tick elements marked `data-time-tick`.

- [ ] **Step 1: Failing tests** in `describe('usage meter and dialog')`, using the file's `usageState()` (five_hour 42 % resetting in 2 h, seven_day 23 % in 80 h):
  - `it('each bar marks how much of its window has passed')`: the two meters' `aria-valuetext` are `42% used, 60% of the window passed` and `23% used, 52% of the window passed`; `dialog.querySelectorAll('[data-time-tick]').length === 2`.
  - `it('the weekly limit has a graph with its predictions')`: seven_day given Task 2's history (`now`-relative); exactly one `[data-weekly-graph]`; the dialog text contains `Week pace: ends ≈ 44%` and `` `Last 3 h: limit ${atTimeText(Date.now() + 38.5 * HOUR, Date.now())}` `` (compute the expected time from the same fixture time, allowing a minute of drift if needed).
  - `it('a weekly limit already reached has its graph but no predictions')`: seven_day `status: 'rejected'`, utilization 100 → one `[data-weekly-graph]`, no `Week pace` text.

- [ ] **Step 2: Run, expect FAIL**
  Run: `pnpm --filter desktop test -- tests/usage/usage.test.ts`

- [ ] **Step 3: Implement the tick.** Wrap the bar in a `relative` element. When `elapsedShare(w, now)` is defined, add an `aria-hidden` absolutely positioned tick (about 2 px wide, a little taller than the 6 px bar so it shows above the fill, `bg-foreground/70`), at `left: share%`, outside the bar's `overflow-hidden` so it isn't clipped; and set the meter's `aria-valuetext` (Global Constraints copy, `Math.round` both numbers). No tick, and no `aria-valuetext`, otherwise.

- [ ] **Step 4: Implement `WeeklyGraph.svelte`** and render it under the bar's reset line when `w.key === 'seven_day'`, `w.resetsAt !== undefined` and `!hasReset(w, now)`. Look:
  - Width from `bind:clientWidth`, about 56 px of plot. x: `start = resetsAt − WEEK_MS` to `resetsAt`; y: 0–100 %.
  - Faint 1 px line at 100 % (the limit), the axis at 0 (`var(--viz-axis)`, `var(--viz-grid)`).
  - Even pace: dotted diagonal from (start, 0) to (reset, 100).
  - Use: a stepped line (horizontal, then vertical) through `weekSeries`, with a 10 % opacity fill under it, in the bar's color. The stretch from (start, 0) to the first sample is drawn faint and dashed (not known).
  - A thin vertical line at now.
  - Predictions from `weeklyForecast`: dashed straight lines from (now, used) towards the reset, clipped at 100 %, each its own `var(--viz-s*)` color. None for `idle` or `unknown`.
  - Below: start and reset times (`formatHoldUntil` style, as the reset line already writes them) at the two ends, then one line per prediction via `projectionText`, each with a small swatch of its line's color. The SVG is `aria-hidden`; the text lines carry the meaning.

- [ ] **Step 5: Run, expect PASS** — same command; then `pnpm --filter desktop test -- tests/usage` all pass.

- [ ] **Step 6: Look at it.** Run the app's e2e screenshot or dev build with a mocked usage state (the `run` skill's patterns) and check: the tick reads at a glance, the graph is compact in a 448 px dialog, both light and dark themes.

- [ ] **Step 7: Full checks**
  Run: `pnpm --filter @threadgarden/protocol typecheck`, `pnpm --filter @threadgarden/service typecheck`, `pnpm --filter desktop typecheck`, `pnpm lint`, `pnpm exec prettier --check` on the changed files.
  Expected: clean.

- [ ] **Step 8: Commit**
  ```bash
  git add apps/desktop
  git commit -m "feat(desktop): usage bars show how much of the window has passed; weekly graph with predictions"
  ```
