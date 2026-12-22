# Bottom bar, part 2: the Machines window. Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A window with every machine's last hour and last day, opened from the bottom bar, in which the user also orders the machines.

**Architecture:** The order is a stored list of ids that `MachinesState.list` applies, so every place that shows the list follows. A state class joins each machine's own record (`machine.history`) with the readings the app sees, per minute; pure functions turn that into steps, lines, ticks and sentences; the window draws them as SVG, as `WeeklyGraph` does.

**Tech Stack:** Svelte 5 runes, Tailwind, bits-ui, zod protocol, Vitest with Testing Library, Playwright. Nothing new.

**Spec:** `docs/superpowers/specs/2026-12-22-bottom-bar-design.md`, "Part 2: the Machines window". Read it beside this plan: its wording, its table of notes and its rules aren't repeated. The branch stands on part 1 (`feat/bottom-bar`).

## Global Constraints

- `PROTOCOL_VERSION` stays 17. No service change but the mock's. No new dependency. Nothing changes on the phone.
- Tones come from `usageTone`: amber from 80 %, red from 90 %. Never colour alone. The graphs' line is `#2a78d6` (light) and `#3987e5` (dark).
- Pointer events for dragging (`ItemDrag`), never the browser's drag and drop.
- Runes only, arrow functions, keyed `{#each}`, Prettier at 100 columns, comments that say why.
- Performance budgets and test timeouts are never raised.
- No personal paths, names, tokens or machine details in code, tests, docs or pictures. Made-up machine names only.
- Conventional commits without any AI attribution.

## Review Focus

1. **A machine's clock is off**, by minutes or by about half a minute: the graph's times are this PC's, and it doesn't jump a minute back and forth with every reading. Task 2.
2. **The machine on show is removed, or the order changes under it:** the window goes on with another machine, or with the same one at its new place. Tasks 3 and 4.
3. **The PC slept with the window open:** the hours are a gap, and the times under the graph are right at once. Tasks 2 and 3.
4. **The clocks changed within the last 24 hours** (daylight saving): the ticks stand at full local hours, none twice. Task 2.
5. **A small window or a 150 % interface size:** everything can be reached, nothing overlaps. Tasks 3 and 5.

---

### Task 1: The machines in the user's order

**Files:**
- Create: `apps/desktop/src/lib/state/machine-order.svelte.ts`
- Modify: `state/machines.svelte.ts` (`list`, `newIcons`, comments), `state/app.ts` (restore; not on the phone), `components/layout/PlacesColumn.svelte` (`groups`), `components/MachinesSettings.svelte` (`listed[0]` → `machines.local`), `tests/layout/harness.ts`
- Test: `tests/state/machine-order.test.ts`, and one test each in `tests/layout/machines-layout.test.ts`, `machines-page.test.ts`, `machine-icons.test.ts`, `tests/bar/bottom-bar.test.ts`

**Interfaces — produces:**

```ts
export const ORDER_KEY = 'machines.order';
export class MachineOrder {
  constructor(usual: () => readonly string[]); // the ids as today: This PC, then the service's order
  init(api: Api): void;
  restore(): Promise<void>;                              // a failed read is made up for at the next connection
  sort<T extends { id: string }>(usual: T[]): T[];       // with the drag under way; the same array while nobody ordered
  place(id: string, before: string | null): void;       // null: last
  try(id: string, before: string | null): void;         // a drag: shown, not stored
  keep(): void;
  putBack(): void;
}
class MachinesState { readonly order: MachineOrder; readonly list: MachineEntry[] }
```

As `BottomBarState`: a change before the stored order was read is made again on top of it, and nothing is written before. Ids that aren't paired now stay in the stored order, at their place.

- [ ] **Step 1: Failing state tests**

```ts
it('is as today while nobody ordered them');                     // [local, m1, m2], and `sort` gives back the same array
it('puts the ordered ones first, the others after them as today'); // stored ['m2','local'] → m2, local, m1, m3
it('moves a machine and stores every id');                       // place('m2','local') → uiState.set ['m2','local','m1']
it('keeps the place of one that is away from the list');         // stored ['gone','m2'], place('m1','m2') → ['gone','m1','m2','local']
it('makes a change from before the read on top of what is stored');
it('writes nothing after a failed read, and reads again on the next connection');
it('shows a drag at once, stores it on keep and forgets it on putBack');
it('ignores a stored value that is no list of ids');
```

- [ ] **Step 2: Run** `pnpm exec vitest run tests/state/machine-order.test.ts`. Expected: FAIL, no such module.
- [ ] **Step 3: Implement** `MachineOrder`, and `list` as a `$derived` over it. `newIcons` goes through the usual order.
- [ ] **Step 4: Failing tests where it shows:** the left column's groups and the bar's chips follow the order with This PC in the middle; Settings → Machines opens on This PC wherever it stands; new machines get the same icons as without an order. Expected: FAIL.
- [ ] **Step 5: Implement** (`groups` follows `machines.list`; This PC comes first only while the list doesn't have it yet), **run** these files and `tests/state/machines.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(app): keep the machines in the user's order`

### Task 2: The last 24 hours, put together

**Files:**
- Create: `apps/desktop/src/lib/machines/load-history.ts` (joining, pure), `apps/desktop/src/lib/machines/graph.ts` (what is drawn, pure), `apps/desktop/src/lib/state/machine-history.svelte.ts`
- Modify: `state/machine-stats.svelte.ts` (`onReading`), `state/app.ts`, `state/context.ts`, `tests/layout/harness.ts`
- Test: `tests/machines/load-history.test.ts`, `tests/machines/graph.test.ts`, `tests/state/machine-history.test.ts`

**Interfaces — produces:**

```ts
// machines/load-history.ts
/** 24 hours by this PC's clock, an entry a minute, the last one `minute`. */
export type Day = { minute: number; ram: (number | null)[]; cpu: (number | null)[] };
export class LoadHistory {
  add(s: MachineStats, now: number): void;        // a reading as it arrives
  take(record: MachineHistory): void;             // the machine's own
  day(now: number): Day;
  /** The first minute (ms) with a reading the app saw itself; null: none. */
  since(): number | null;
}
// state/machine-stats.svelte.ts
onReading(cb: (id: string, s: MachineStats) => void): () => void;
// state/machine-history.svelte.ts
export type RecordState = 'none' | 'asking' | 'here' | 'failed';
export class MachineHistoryState {
  range: 'hour' | 'day';                          // $state, 'day' at first, for as long as the app runs
  init(machines, machineStats): void; dispose(): void;
  show(id: string): () => void;                   // asks now and at each connection, until the returned function runs
  again(id: string): void;
  record(id: string): RecordState;
  day(id: string, now: number): Day;              // reactive: changes with each reading and answer
  since(id: string): number | null;
}
export const keepsRecord: (m: Pick<MachineEntry, 'info'>) => boolean; // `machine-history` in its last hello
// machines/graph.ts
export type Range = 'hour' | 'day';
/** Where a range lies: `count` steps of `step` minutes from minute `first`. */
export type Span = { first: number; step: number; count: number };
export const spanOf: (range: Range, minute: number) => Span;           // 60 × 1, 288 × 5 on full five minutes
export type Point = { step: number; value: number };
export const linesOf: (values: readonly (number | null)[], day: Day, span: Span, of: (minutes: number[]) => number) => Point[][];
export const valueAt: (lines: readonly Point[][], step: number) => number | null;
export const highest: (day: Day, span: Span) => { percent: number; minute: number } | null; // the first minute it was reached
export const average: (day: Day, span: Span) => number | null;
export const ticksOf: (span: Span, width: number) => { minute: number; label: string }[];
```

Rules the types don't say:

- A minute both have: the higher RAM; CPU from the record, but from the app for the minute the record was read in and later ones, which it had only in part.
- The machine's minutes become this PC's by adding `shift` whole minutes, taken from `now − reading.at` and changed only when that is more than 45 s away from it. A machine half a minute off would otherwise jump with every reading.
- Kept: 24 hours back from the newest reading, and nothing later than it (its clock was set back).
- A line breaks where more than two minutes in a row are missing; a point alone stays a line of one.
- Ticks: at full local hours or quarters, as many as fit with 48 px each, from 5, 10, 15 or 30 minutes for the hour and 2, 3, 6 or 12 hours for the day.

- [ ] **Step 1: Failing tests of the joining**

```ts
it('combines the readings of a minute as the service does');     // RAM 40, 92, 55 → 92; CPU 10, 31 → 21
it('puts the machine’s record under what the app saw');
it('takes the minute the record was read in from both');         // record RAM 70 CPU 10, seen RAM 60 CPU 50 → 70, 50
it('shows a machine whose clock is five minutes ahead by this PC’s');
it('doesn’t move by a minute when the clocks are half a minute apart'); // 29 s, 31 s, 30 s … → one shift
it('leaves the hours asleep empty');
it('forgets what is older than a day, and what lies ahead after the clock was set back');
```

- [ ] **Step 2: Failing tests of what is drawn**

```ts
it('draws a day in full five minutes, the highest RAM and the average CPU of each');
it('bridges two missing minutes and breaks at three');
it('keeps a lone point');
it('says when the highest RAM was first reached, and the average CPU');
it('puts ticks at full local hours, also over a night with a clock change'); // TZ=Europe/Prague, 2026-10-25 and 2027-03-28
it('puts fewer ticks into less room');
```

- [ ] **Step 3: Failing state tests**, with the fake server: asks on `show` and again when the machine connects; not without the capability, nor for a machine nobody looks at; a refused or malformed answer is `failed` and `again` asks once more; an answer overtaken by a newer one is dropped; a removed machine is forgotten; readings from before the window opened are there.
- [ ] **Step 4: Run** the three files. Expected: FAIL, no such modules.
- [ ] **Step 5: Implement, run** them with `tests/state/machine-stats.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(app): put each machine's last 24 hours together`

### Task 3: The window

**Files:**
- Create: `components/machines/MachinesWindow.svelte` (the dialog: range, list, the machine), `MachineRows.svelte` (the list), `MachineLoad.svelte` (the machine on show), `LoadGraph.svelte` (one graph)
- Modify: `state/interaction.svelte.ts`, `components/layout/AppShell.svelte`, `components/layout/MachineHeading.svelte`, `components/machines/MachineDetail.svelte`, `components/QuickSwitcher.svelte`, `format/machine-usage.ts`; the tests of part 1 that expect Settings after a click on the bar
- Test: `tests/machines/window.test.ts`, `tests/machines/load-graph.test.ts`

**Interfaces — produces:**

```ts
class InteractionState {
  machinesOpen: boolean;                 // the window
  machinesShown: string | null;          // the machine it is on; one that isn't listed: This PC
  openMachines(): void;                  // Ctrl/Cmd+K: on the machine it was last on
  openMachine(id: string): void;         // the window on `id`, in place of Settings
  openMachineSettings(id: string): void; // Settings → Machines on `id`, in place of the window
}
```

DOM: `[data-machine-row=id]` in a `role="listbox"` named "Machines"; graphs in one focusable `role="group"`, the crosshair's readout in `role="status"`.

- [ ] **Step 1: Failing tests**

```ts
it('opens from a machine’s chip, from "+N", from Connection and from Power, on that machine');
it('opens from Ctrl/Cmd+K and from History in Settings, which it takes the place of');
it('leads to the machine’s page in Settings, and so does "Open settings" in the left column');
it('lists every machine in the user’s order, one that isn’t on with its state');
it('moves the selection with the arrow keys, Home and End');
it('draws RAM and CPU, with the highest and the average in words');
it('shows both figures and the time under the pointer, and with the arrow keys');
it('keeps the range when it is opened again');
it('says what is missing')  // each row of the design’s table; This PC: "Restart the service …"
it('tells disk, ping and agents working; no ping for This PC, and none is measured once it is closed');
it('goes on with This PC when the machine on show is removed');
it('has no way in on the phone');
```

- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, reading the dataviz skill's `marks-and-anatomy.md` and `interaction.md` first. The window is as tall whatever it shows; below 640 px the list stands above the machine.
- [ ] **Step 4: Run** with `tests/bar tests/layout tests/settings tests/phone`. Expected: PASS. Look at it in Chromium: both themes, 1000 px, 600 px, 150 %, an hour and a day, a gap.
- [ ] **Step 5: Commit** `feat(app): a window with each machine's last day`

### Task 4: Ordering the machines in it

**Files:** Modify `MachineRows.svelte`; Test: `tests/machines/order.test.ts`

- [ ] **Step 1: Failing tests**

```ts
it('drags a machine to another place, which the bar shows at once'); // stored on release only
it('puts it back on Escape, and the window stays open');
it('moves the selected machine with Alt+↑ and Alt+↓, keeps the focus on it and says where it is');
it('moves a machine by its menu, whose way out is disabled at the ends');
it('selects nothing by a drag');
```

- [ ] **Step 2: Run** (FAIL), **implement** with `ItemDrag` and `machines.order`, **run** with `tests/bar tests/machines` (PASS). Try it with a real mouse and keyboard.
- [ ] **Step 3: Commit** `feat(app): order the machines by dragging them`

### Task 5: End to end, docs

**Files:** `packages/service/src/testing/mock-load.ts` and `mock-main.ts` (a made-up day, with a peak at night and a gap), `apps/desktop/e2e/machines-window.spec.ts`, `e2e/screenshots.spec.ts`, `docs/architecture.md`, `docs/release-checklist.md`, `docs/remote-machines.md`, `README.md`, `docs/images/machines.png`

- [ ] **Step 1:** The mock's record: failing test (`mock-load.test.ts`: 24 hours within the machine's figures, the peak, the gap), then the code.
- [ ] **Step 2:** End to end:

```ts
test('a click on a machine in the bottom bar shows its last day');      // the graphs, the peak in words
test('the machines keep the order they were dragged into, on the bar too, after a reload');
test('the window fits at 1000 × 700, at 700 × 560 and at 150 %');       // nothing overlaps, everything reached by scrolling
```

- [ ] **Step 3:** Docs; the README's machines line and one picture from the mock build, looked at.
- [ ] **Step 4:** `pnpm typecheck`, `pnpm lint`, all unit suites, the whole end-to-end suite on shifted ports. Expected: PASS.
- [ ] **Step 5: Commit** `docs: the Machines window`, and write the pull request's text with its `Website:` line.
