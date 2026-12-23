# Bottom bar, part 1: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the running-agents strip with a bar the user arranges (each machine's RAM, CPU and disk at first), and have every machine record its last 24 hours.

**Architecture:** One keyed row of items in `BottomBar.svelte`, ordered by a stored arrangement (`BottomBarState`). The bar measures every item's full and short width in one go, and a pure function (`fitBar`) decides what gives way. Figures the app doesn't have yet come from small state classes (pings, spend, forecast). The service gets a second sampler that writes one row a minute into its own database.

**Tech Stack:** Svelte 5 runes, Tailwind, bits-ui, zod protocol, node:sqlite, Vitest with Testing Library, Playwright. Nothing new.

**Spec:** `docs/superpowers/specs/2026-12-22-bottom-bar-design.md` (part 1). Read it beside this plan: wording, thresholds and rules live there and aren't repeated.

## Global Constraints

- `PROTOCOL_VERSION` stays 17. The new method sits behind the capability `machine-history`.
- No new dependency. No change to the phone's screens.
- Tones come from `usageTone`: amber from 80 %, red from 90 %. Never colour alone.
- Figures changing every 5 seconds never move, fold or bring back anything, except one written out for being high.
- Pointer events for dragging, never the browser's drag and drop.
- Runes only, arrow functions, keyed `{#each}`, Prettier at 100 columns, comments that say why.
- Performance budgets and test timeouts are never raised.
- No personal paths, names, tokens or machine details in code, tests or docs. Made-up machine names only.
- Conventional commits without any AI attribution.
- App tests run from `apps/desktop` (`pnpm exec vitest run <file>`), service tests from `packages/service`, protocol tests from `packages/protocol`.

## Review Focus

1. **The window is minimised and restored** (the bar measures 0 px): it comes back as it was, not fully folded. Task 5.
2. **The pointer is let go during a drag and the page doesn't hear of it:** the item goes back to its place and the next click works. (Let go outside the window, the page hears of it: the item stays where it is shown.) Task 7.
3. **A machine goes off or is removed while its chip is folded or its card is open:** "+N" counts what is left and no card stays behind. Task 5.
4. **The PC sleeps with a ping under way, or runs past midnight:** no ping of hours is shown, and today's spend starts again at zero. Task 4.
5. **A 150 % interface size at 1000 px with every item on the bar:** nothing overlaps and Stop all work is whole. Task 9.

---

### Task 1: Each machine records its last 24 hours

**Files:**
- Create: `packages/protocol/src/machine-history.ts`, `packages/service/src/machine/history.ts`, `packages/service/src/server/handlers/machine-history.ts`
- Modify: `packages/protocol/src/index.ts`, `methods.ts` (after `machine.stats`), `version.ts` (note 17); `packages/service/src/history/migrations.ts` (`steps` and `ensured`), `packages/service/src/main.ts`; `apps/desktop/src-tauri/core/src/methods.rs`; `packages/protocol/test/fixtures/core-answers/methods.json`; `apps/desktop/src/lib/format/machine-usage.ts` (`memoryPercent` and `diskPercent` use `loadOf`)
- Test: `packages/protocol/test/machine-history.test.ts`, `packages/service/test/machine/history.test.ts`, and the lists in `packages/protocol/test/schemas.test.ts`, `packages/service/test/main.test.ts`, `packages/service/test/power/idle.test.ts`

**Interfaces — produces** (exported by `@threadgarden/protocol`):

```ts
export const MACHINE_HISTORY_CAPABILITY = 'machine-history';
export const MACHINE_HISTORY_MINUTES = 1440;
/** `from`: when the first entry's minute began (ms). Always 1440 entries, the last one the current minute. */
export type MachineHistory = { from: number; ram: (number | null)[]; cpu: (number | null)[]; disk: (number | null)[] };
/** A reading in whole percent. */
export const loadOf: (s: MachineStats) => { ram: number; cpu: number | null; disk: number | null };
export type MinuteLoad = { minute: number; ram: number; cpu: number | null; disk: number | null };
export type MinuteSums; // opaque to callers but for `minute`
export const minuteOf: (at: number) => number; // minutes since the epoch
export const addReading: (sums: MinuteSums | null, s: MachineStats) => MinuteSums; // starts over in another minute
export const minuteLoad: (sums: MinuteSums) => MinuteLoad;
```

In the service:

```ts
export const HISTORY_INTERVAL_MS = 10_000;
export class MachineHistoryRecorder {
  constructor(db: DatabaseSync, opts?: { now?: () => number; onError?: (e: unknown) => void });
  add(s: MachineStats): void;   // the sampler's `emit`
  flush(): void;                // writes the running minute (on stop)
  read(): MachineHistory;
}
```

A second `MachineStatsSampler` (`intervalMs: HISTORY_INTERVAL_MS`, `now: clock`, `emit: recorder.add`) feeds it from the moment the database is open. The table is the spec's. A failing write is logged once until one works again.

- [ ] **Step 1: Failing protocol tests**

```ts
it('takes the highest RAM, the average CPU and the last disk of a minute', () => {
  // three readings in minute 100: RAM 40, 92, 55; CPU null, 10, 31; disk 60, null, 61
  expect(minuteLoad(sums)).toEqual({ minute: 100, ram: 92, cpu: 21, disk: 61 });
});
it('keeps an earlier disk when the last reading has none');            // disk 60, then null → 60
it('starts over in another minute, also an earlier one');              // clock set back
it('reads a machine without memory figures as 0 %, not NaN');          // total: 0
it('parses an answer with nulls, refuses one with a figure over 100'); // MachineHistorySchema
```

- [ ] **Step 2:** Run them. Expected: FAIL, the module is missing.
- [ ] **Step 3:** Implement `machine-history.ts`, register `'machine.history': def(empty, MachineHistorySchema)`, add both names to the two lists of the phone's core and to version note 17. Run: PASS.
- [ ] **Step 4: Failing service tests** (fake clock, in-memory database through `migrate`)

```ts
it('writes a minute once it has ended');                               // no row before the next minute's first reading
it('writes after every reading while RAM is at 90 % or more');         // row for the running minute at once, updated by the next
it('deletes rows older than 24 hours and rows from the future');       // future: clock set back one hour, then a write
it('answers 1440 minutes, null where nothing was recorded');           // read().ram.length, positions of two written rows
it('writes the running minute on flush');
it('survives a write that fails and logs it once');                    // db closed: add() twice, onError once
it('has its table also when another branch took its migration number'); // user_version already at the end
```

- [ ] **Step 5:** Run. Expected: FAIL. Implement the recorder, the migration step and `ensured` entry, the handler, and the wiring in `main.ts`: capability (only with a database) in the headless and the desktop list, a stop step `machine history` (sampler stop, then flush) before `database` in both shutdown paths.
- [ ] **Step 6:** Extend the capability lists in both test files, and add to `main.test.ts`: `machine.history` answers 1440 entries to a paired device (`origin: 'remote'`, `deviceId`), and a service without a database doesn't advertise `machine-history`. Add to `idle.test.ts`: with the recorder running, an idle machine still reaches idle shutdown.
- [ ] **Step 7:** Run the protocol package, `test/machine`, `test/main.test.ts`, `test/power`, typecheck and lint of both packages, and `cargo test` in `apps/desktop/src-tauri/core`. Expected: PASS.
- [ ] **Step 8:** Commit `feat(service): each machine records its load for 24 hours`.

---

### Task 2: The arrangement and where it is kept

**Files:**
- Create: `apps/desktop/src/lib/bar/items.ts`, `apps/desktop/src/lib/state/bottom-bar.svelte.ts`
- Modify: `apps/desktop/src/lib/state/context.ts`, `state/app.ts` (`init` in `wire`, `restore` in `connectTo`), `apps/desktop/tests/layout/harness.ts` (wired and restored in `setup` and `setupTwoMachines`), `format/machine-usage.ts` (`LOAD_FIGURES`, `figurePercent`)
- Test: `apps/desktop/tests/bar/items.test.ts`, `apps/desktop/tests/bar/bottom-bar-state.test.ts`

**Interfaces — produces:**

```ts
// format/machine-usage.ts
export const LOAD_FIGURES = ['ram', 'cpu', 'disk'] as const;
export type LoadFigure = (typeof LOAD_FIGURES)[number];
export const FIGURE_LABELS: Record<LoadFigure, string>; // RAM, CPU, Disk
export const figurePercent: (s: MachineStats, f: LoadFigure) => number | null;

// bar/items.ts
export const BAR_ITEMS = ['machines', 'agentCounts', 'agents', 'connection', 'power', 'git', 'scheduled',
  'spend', 'forecast', 'updates', 'processes', 'limits', 'stopAll'] as const; // the spec's order
export type BarItemId = (typeof BAR_ITEMS)[number];
export type BarSide = 'left' | 'right';
export type BarList = BarSide | 'hidden';
export type BarLook = 'figures' | 'bars';
export type BarSetup = { left: readonly BarItemId[]; right: readonly BarItemId[]; hidden: readonly BarItemId[];
  look: BarLook; figures: readonly LoadFigure[] };
export const BAR_LABELS: Record<BarItemId, string>;           // the names in the spec's table
export const LIST_LABELS: Record<BarList, string>;            // Left side, Right side, Hidden
export const BAR_AT_FIRST: BarSetup;
export const parseSetup: (stored: unknown) => BarSetup;
export const listOf: (s: BarSetup, item: BarItemId) => BarList;
export const place: (s: BarSetup, item: BarItemId, list: BarList, before: BarItemId | null) => BarSetup;
export const show: (s: BarSetup, item: BarItemId) => BarSetup;       // to the end of its side "at first"
export const withFigure: (s: BarSetup, f: LoadFigure, on: boolean) => BarSetup; // never the last one off

// state/bottom-bar.svelte.ts, `app.bottomBar`
export class BottomBarState {
  setup: BarSetup;           // what is stored (or at first)
  shown: BarSetup;           // with the drag under way
  ready: boolean;            // read, or the read failed: the bar may draw
  readonly showsRam: boolean; // Machines on the bar with its RAM figure; not on the phone
  init(api: Api): void; restore(): Promise<void>;
  place(item: BarItemId, list: BarList, before: BarItemId | null): void;
  hide(item: BarItemId): void; show(item: BarItemId): void;
  setLook(look: BarLook): void; setFigure(f: LoadFigure, on: boolean): void; reset(): void;
  try(item: BarItemId, list: BarList, before: BarItemId | null): void; // a drag goes on
  keep(): void; putBack(): void;                                       // let go, or called off
}
```

Decisions: loading, early changes and saving follow `TabColors`. After a failed read the next open connection reads again. An item in no list goes before the first item of its "at first" list that follows it in `BAR_AT_FIRST`, else to that list's end.

- [ ] **Step 1: Failing tests**

```ts
// items.test.ts
it('falls back to the arrangement at first for anything that is not one'); // null, 5, [], {left: 'x'}
it('checks each part on its own');            // look: 'pie' → figures; left kept as stored
it('ignores unknown items and an item named twice'); // the first mention counts, across lists too
it('puts an item it was never told about where it is at first'); // stored without 'processes' → before 'limits'
it('keeps at least one figure');              // figures: [] → all three; withFigure on the last one → unchanged
it('places before, at the end, across lists, and leaves the rest in order');
it('shows a hidden item at the end of its side'); // connection → left, git → right

// bottom-bar-state.test.ts
it('is not ready until the stored value was read');
it('is ready with the arrangement at first when the read fails, and reads again on the next connection');
it('makes a change from before the read on top of what is stored'); // hide('limits') early; stored had git on the left
it('never writes before it has read');        // failed read, then hide(): a read comes first, then one write
it('a drag shows at once and is stored once, when let go');
it('a drag called off leaves everything as it was, unsaved');
it('says whether the bar shows RAM');         // hidden machines → false; figures without ram → false
```

- [ ] **Step 2:** Run: FAIL. **Step 3:** Implement. **Step 4:** Run: PASS, plus `pnpm typecheck` in `apps/desktop`.
- [ ] **Step 5:** Commit `feat(app): keep the bottom bar's arrangement`.

---

### Task 3: What gives way

**Files:**
- Create: `apps/desktop/src/lib/bar/fit.ts`
- Test: `apps/desktop/tests/bar/fit.test.ts`

**Interfaces — produces:**

```ts
export const COME_BACK_PX = 16;
export const MACHINES_KEPT = 3;
/** The order in which items leave for "⋯". */
export const LEAVING: readonly BarItemId[]; // the spec's "Items leave" order
export type BarWidths = {
  room: number; gap: number;                                  // inside the paddings; between neighbours
  items: readonly { id: BarItemId; full: number; short: number }[]; // on the bar now, Machines excepted
  machines: readonly { width: number; high: number; hot: boolean }[]; // chip without, and width of, its written-out figures
  machineGap: number;
  plus: number; plusHigh: number;                             // "+N", and its worst figure
  high: number;                                               // one written-out figure on a chip (0 in the figures look)
  more: number;                                               // "⋯"
};
export type BarFit = { short: boolean; machines: number; away: readonly BarItemId[] };
export const fitBar: (w: BarWidths, before: BarFit | null) => BarFit;
```

The levels are the spec's four steps in order. The first level that fits wins; a level that brings anything back compared with `before` needs `COME_BACK_PX` to spare. The room for one high figure is counted whether or not one is shown: `max(one, all shown)`. The free space is an element too, so there is one more gap than between the items.

- [ ] **Step 1: Failing tests**, with every item 100 px full and 40 px short, chips 50 px

```ts
it('shows everything in full when it fits');
it('takes every short form at once before folding a machine');
it('folds machines from the end down to three, then sends items away in order');
it('folds machines below three only once every item that can leave has left');
it('never sends Machines, Limits or Stop all work away, however narrow'); // room: 10
it('brings something back only with 16 px to spare');                     // room at the limit, +15, +16
it('one high figure folds nothing');                                      // exact fit, then one machine hot with its width
it('several high figures may');
it('keeps room for the worst figure on +N as soon as something is folded');
it('counts a machine that came on as new, not as coming back');           // fits exactly without 16 px to spare
```

- [ ] **Step 2:** Run: FAIL. **Step 3:** Implement. **Step 4:** Run: PASS. **Step 5:** Commit `feat(app): decide what gives way on the bottom bar`.

---

### Task 4: The figures the app doesn't have yet

**Files:**
- Create: `apps/desktop/src/lib/state/machine-pings.svelte.ts`, `state/spend.svelte.ts`, `lib/usage/limit-forecast.ts`, `lib/bar/waiting.ts`
- Modify: `state/machine-stats.svelte.ts` (`high`), `state/away.svelte.ts` (`all`), `usage/chips.ts` (export `shortLabel`), `state/context.ts`, `state/app.ts` (`if (!isPhone)`), `tests/layout/harness.ts`
- Test: `apps/desktop/tests/bar/pings.test.ts`, `spend.test.ts`, `limit-forecast.test.ts`, `waiting.test.ts`, and `tests/state/machine-stats.test.ts`

**Interfaces — produces:**

```ts
// MachineStatsState: figures at 80 % or more, each kept until it was below 75 % for a minute
high(id: string): readonly LoadFigure[];

// machine-pings.svelte.ts, `app.pings`
export type Ping = number | 'none';                 // ms, or no answer for 5 s
export class MachinePings {
  init(machines: Pick<MachinesState, 'list' | 'onAdded' | 'onRemoved'>, o?: { doc?: Document | null; clock?: () => number }): void;
  watch(): () => void;                              // measured only while watched and the document is visible
  of(id: string): Ping | null;                      // null: not known yet
}
export const pingTone: (p: Ping) => UsageTone;      // 150, 500, 'none'
export const pingText: (p: Ping) => string;         // "42 ms", "no answer"

// spend.svelte.ts, `app.spend`
export class SpendState {
  init(machines: Pick<MachinesState, 'list' | 'onAdded' | 'onRemoved' | 'local'>, local: ServiceClient): void;
  watch(): () => void;
  readonly days: readonly { day: string; cost: number }[] | null; // the last seven local days, oldest first
  readonly missing: readonly string[];              // machine ids that aren't counted
}
export const spendText: (n: number) => string;      // "≈ $14.20", "≈ $0", "< $0.01", from $100 as Analytics' `usd`

// limit-forecast.ts
export type LimitForecast = { key: string; codex: boolean; window: UsageWindow;
  says: { kind: 'resets' | 'runsOut'; at: number } | { kind: 'ends'; utilization: number } };
export const sessionPace: (w: UsageWindow, now: number) => Projection | undefined; // unknown for 30 min
export const limitForecast: (entries: readonly UsageEntry[], now: number) => LimitForecast | null;
export const forecastWords: (f: LimitForecast) => { words: string; figure: string; tone: UsageTone };
export const forecastLines: (entries: readonly UsageEntry[], now: number) => string[]; // one per limit

// waiting.ts
export type WaitingMessage = { machineId: string; sessionId: string; text: string; error: string | null;
  at: number | null; failed: boolean; waitsFor: 'time' | 'reset' | 'machine' };
export const waitingMessages: (scopes: Pick<Scopes, 'all'>, away: Pick<AwayState, 'all'>,
  isAway: (machineId: string) => boolean) => WaitingMessage[]; // failed first, then by time, then the rest
```

Decisions: a machine without `machine-stats` isn't pinged. A sample over 30 s (the PC slept) is dropped. Spend asks at most once a minute per machine, and a change within the minute is asked for at its end; it drops a machine's answer when the machine goes; the seven days move on at local midnight. An away machine's own scheduled messages aren't counted (they can't go out), what waits here for it is.

- [ ] **Step 1: Failing tests** (fake timers)

```ts
// machine-stats: high
it('is high from 80 % and stays until a minute below 75 %'); // 81 → 74 for 55 s: high; 60 s: not; 76 at 30 s starts the minute over
// pings
it('times a request every 15 s while watched, one at a time per machine');
it('keeps the middle one of the last three');                // 40, 900, 60 → 60
it('says no answer after 5 s, and the time once it answers');
it('asks nothing unwatched or while the window is hidden');
it('forgets a machine that went off');
it('drops a ping the PC slept through');                     // Review Focus 4
// spend
it('adds up the machines by day, today last');               // two machines, null values skipped
it('names machines that are off or too old');                // no costDays
it('asks again after sessions.changed, at most once a minute');
it('starts a new day at zero after midnight');               // Review Focus 4
// forecast
it('says the first thing to happen');                        // week used up for 3 days, 5h runs out in 40 min → runsOut, 5h
it('says when a used-up limit resets');                      // "5h resets 15:00", red
it('else says where the one heading highest ends');          // "Week ends ≈ 71%"
it('knows nothing of a 5-hour window in its first 30 minutes');
it('leaves out accounts whose machines are all off, and API keys');
it('names a day only when it is not today');                 // "15:00", "Sat 14:00"
// waiting
it('lists messages with a time, waiting for a reset and waiting for a machine');
it('puts a failed one first with its error');
it("leaves out an away machine's own schedule");
```

- [ ] **Step 2:** Run: FAIL. **Step 3:** Implement and wire `pings` and `spend` into `AppState`, the app and the harness. **Step 4:** Run: PASS, plus typecheck and the existing `tests/usage`, `tests/state/machine-stats.test.ts`.
- [ ] **Step 5:** Commit `feat(app): time machines, add up spend and forecast limits`.

---

### Task 5: The bar, with the machines and what the strip had

**Files:**
- Create in `apps/desktop/src/lib/components/bar/`: `BottomBar.svelte`, `BarMachines.svelte`, `MachineChip.svelte`, `BarAgents.svelte`, `BarStopAll.svelte`, `BarMore.svelte` ("⋯"), `BarTip.svelte` (hover card on `ui/tooltip`); `apps/desktop/src/lib/bar/measure.ts`; `apps/desktop/src/lib/components/processes/ProcessOutputDialog.svelte`
- Modify: `AppShell.svelte`, `UsageMeter.svelte` (its width rule goes), `UpdateNotice.svelte`, `processes/ProcessesIndicator.svelte`, `layout/MachineHeading.svelte` (RAM only when the bar doesn't show it), `state/interaction.svelte.ts` (`openMachine(id)`)
- Delete: `layout/AgentsStrip.svelte`
- Test: `apps/desktop/tests/bar/bottom-bar.test.ts`, `measure.test.ts`; the tests that render `AgentsStrip` move to `BottomBar` (`chat/activity`, `layout/layout`, `layout/machines-layout`, `layout/your-turn`, `processes/indicator`, `state/merged-list`, `usage/usage`), putting Running agents on the bar first where they read it; `layout/machine-usage-heading.test.ts`

**Interfaces:**
- Consumes: Tasks 2 to 4.
- Produces: the root of every item carries `data-bar-item={id}`, and exists only while the item has something to show, so the page tells what is present. In an item, `data-words` marks what the short form leaves out. `BottomBar` sets on its `footer`: `data-short`, and `data-folded` on items and chips that gave way. `measureBar(footer: HTMLElement): BarWidths | null` (null while it has no width). `interaction.openMachine(id: string)`: Settings → Machines on that machine (part 2 changes only this).

Decisions:
- One keyed `{#each}` over left items, the free space and right items, so an item moved across is moved, never made anew.
- Measuring toggles `data-measuring` and `data-short` on the `footer`, reads, and puts them back in the same task: nothing wrong is ever painted. It runs on the footer's size, on changed text or children (`MutationObserver`; figures with a fixed room, `data-fixed`, don't count) and on the size of a hidden text sample (fonts, interface size).
- Running agents counts as at most 150 px when measured, and gives way first on the page (`min-w-0`, a large shrink). Limits is the only other item that may shrink, and clips its chips; nothing else does.
- An item in "⋯" stays mounted on the bar, hidden, and is shown a second time in the panel. Dialogs that must outlive an item or the panel (a process's output, "Update and restart?") belong to the bar.
- Explicit accessible names, so the short form loses nothing.

- [ ] **Step 1: Failing tests**

```ts
it('shows each machine that is on with a reading, in order, with its figures');
//   button name: "Ubuntu PC: RAM 91%, CPU 37%, disk 52%"; an off machine has none
it('shows — for a CPU not read yet and leaves out a disk that cannot be read');
it('little bars write a high figure out');                 // look 'bars': only the RAM of 91 has text
it('shows the chosen figures only');
it("shows the machine's name where icons are disabled");
it('opens Settings on the machine');                       // settingsSection, settingsMachine, settingsOpen
it('+N names the folded machines, shows the worst and opens it'); // chip widths stubbed
it('counts what is left when a folded machine goes off');  // Review Focus 3, its card closes too
it('draws nothing until the arrangement was read');
it('keeps a bar with every item hidden');
it('keeps its fit while it has no width');                 // Review Focus 1
it('takes the short forms when it is narrow');             // measured widths stubbed: footer has data-short
it('counts Running agents as at most 150 px');             // measure.test.ts, a list of 600 px
it('⋯ holds what left, working');                          // click "▶ 2 processes" in the panel → its list
it("keeps a process's output open when the last process ends");
it('the heading shows RAM only while the bar does not');
```

- [ ] **Step 2:** Run: FAIL. **Step 3:** Implement; swap `AppShell`. **Step 4:** Move the old tests, run them and the new ones: PASS. Run typecheck and lint.
- [ ] **Step 5:** Look at it in the browser against the mock service: both looks, both themes, 1000 px and 1400 px.
- [ ] **Step 6:** Commit `feat(app): show each machine's load on a new bottom bar`.

---

### Task 6: The other items

**Files:**
- Create in `components/bar/`: `BarAgentCounts.svelte`, `BarConnection.svelte`, `BarPower.svelte`, `BarGit.svelte`, `BarScheduled.svelte`, `BarSpend.svelte`, `BarForecast.svelte`
- Test: `apps/desktop/tests/bar/bar-items.test.ts`

**Interfaces — consumes:** Task 4's states, `BarTip`, the `data-bar-item` / `data-words` marks. Clocks tick only while the item is shown.

- [ ] **Step 1: Failing tests**, one block per item: what it shows, when it is gone, what a click does

```ts
// counts: "3 working · 1 needs you", "No agents working"; a click selects Needs you, else Running; same numbers as the left column
// connection: the slowest machine's ping; "no answer" in red; gone with no paired machine on; watched only while on the bar
// power: "86 W · off in 12 min", the sum of two plugs, the soonest shutdown; gone without a reading
// git: "feat/login ±6"; a detached HEAD shows its short commit; gone without a repository; a click opens the Git panel
// scheduled: "2 scheduled · 14:00"; "1 not sent" in red first; only the number without a time; a click opens that chat
// spend: "≈ $14.20" and seven columns; the hover names machines not counted; a click opens Analytics
// forecast: "Week runs out Sat 14:00"; the provider's logo with several accounts; a click opens Usage
```

- [ ] **Step 2:** Run: FAIL. **Step 3:** Implement. **Step 4:** Run: PASS, typecheck, lint. **Step 5:** Commit `feat(app): more to put on the bottom bar`.

---

### Task 7: Arranging it on the bar

**Files:**
- Create: `apps/desktop/src/lib/bar/item-drag.svelte.ts`, `components/bar/BarMenu.svelte`
- Modify: `BottomBar.svelte`, `BarAgents.svelte` (its grip)
- Test: `apps/desktop/tests/bar/item-drag.test.ts`, `bar-menu.test.ts`

**Interfaces — produces** (Task 8 uses the drag too):

```ts
export type DragHandlers<T> = {
  /** Where the item would go for a pointer there; null: nowhere new. */
  at: (x: number, y: number, item: BarItemId) => T | null;
  move: (item: BarItemId, to: T) => void; // called while dragging, only for a new place
  drop: () => void; putBack: () => void;
};
export class ItemDrag<T> {
  readonly item: BarItemId | null;                 // the one being dragged
  constructor(h: DragHandlers<T>);
  press(e: PointerEvent, item: BarItemId, holder: HTMLElement): void; // `holder` captures the pointer: it never moves
  ghost(node: HTMLElement): { destroy(): void };   // an action
  cancel(): void;
}
/** On the bar: the side by the middle of the free space, the place by the others' middles. */
export const barPlaceAt: (footer: HTMLElement, x: number, item: BarItemId) => { list: BarSide; before: BarItemId | null };
```

Every way a drag ends follows `TabDrag` (Escape goes no further, blur, a lost capture, a press let go unseen), with a threshold of 5 px. ← and → on the grip of Running agents move it too.

- [ ] **Step 1: Failing tests**

```ts
it('moves an item past a neighbour once the pointer passes its middle');
it('crosses to the other side at the middle of the free space, and back');
it('without free space, crosses at the border');           // Running agents fills it
it('stores once, when let go');
it('Escape, a cancelled pointer and a lost focus put it back');
it('a press of 5 px or less is a click, a drag never clicks');
it('a release nobody heard puts it back, and the next click works'); // Review Focus 2: a move with buttons 0
it('a drag on an agent chip moves the chip, the grip moves the item');
it('takes all machines along from any chip');
// menu
it('offers Hide, the other side and every item with a tick');
it('on the free space leaves out the first two');
it('hides, moves and shows again at the end of its side');
it('opens for the item with the focus from the keyboard'); // contextmenu event on a chip
it('Customize the bar… opens its page in Settings');
```

- [ ] **Step 2:** Run: FAIL. **Step 3:** Implement. **Step 4:** Run: PASS, typecheck, lint. **Step 5:** Commit `feat(app): arrange the bottom bar by dragging and by its menu`.

---

### Task 8: Settings → Bottom bar

**Files:**
- Create: `apps/desktop/src/lib/components/settings/BottomBarSettings.svelte`
- Modify: `lib/settings/categories.ts` (`'bottomBar'` after `appearance`, desktop only), `settings/SettingsNav.svelte` (icon), `SettingsDialog.svelte`, `state/interaction.svelte.ts` (`settingsSection` gains `'bottomBar'`)
- Test: `apps/desktop/tests/settings/bottom-bar-settings.test.ts`, the category lists in `tests/settings`

- [ ] **Step 1: Failing tests**

```ts
it('lists every item under Left side, Right side or Hidden');
it('the eye hides an item and shows it again');
it('drags a row within a list and into another, at once');  // stored on release
it('moves with the arrow keys from the grip and says where it is'); // live region: "Machines: Right side, 1 of 5"
it('keeps the last figure ticked');                          // disabled checkbox
it('switches the look');
it('Reset brings back what was there at first');
it('has no unsaved mark, and Cancel undoes nothing');
it('is not on the phone');
```

- [ ] **Step 2:** Run: FAIL. **Step 3:** Implement. **Step 4:** Run: PASS, typecheck, lint, all of `tests/settings`. **Step 5:** Commit `feat(app): a Settings page for the bottom bar`.

---

### Task 9: End to end, docs

**Files:**
- Modify: `apps/desktop/e2e/bars.spec.ts`, `e2e/interface-size.spec.ts` (the strip's name), `docs/architecture.md`, `docs/release-checklist.md`, `docs/remote-machines.md`, `README.md`, `apps/desktop/README.md`, comments that still say "strip" where the bar is meant

- [ ] **Step 1:** In `bars.spec.ts`, put Running agents on the bar first where a test reads it (`serviceCall('uiState.set', { key: 'bottomBar', … })`, null again afterwards), and add:

```ts
test('the bottom bar stays tidy with everything on it at 1000 and 1400 px'); // untidy() → [], Stop all work in the window
test('the bottom bar stays tidy at 150 %');                                  // Review Focus 5
test('an item dragged to the other side is still there after a reload');
```

- [ ] **Step 2:** Run the two specs, then the whole suite on shifted ports. Expected: PASS.
- [ ] **Step 3:** Update the docs. README pictures only from the mock build, each one looked at.
- [ ] **Step 4:** `pnpm typecheck`, `pnpm lint`, all unit suites, `cargo test` of the phone's core. Expected: PASS (known on this PC: git tests of the service that time out at 5 s under load; run those alone).
- [ ] **Step 5:** Commit `docs: the bottom bar`, and write the pull request's text with its `Website:` line and how to bring the old list back.
