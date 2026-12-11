# Machine usage and the Machines page: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every machine reports its memory, CPU, disk and uptime. The places
column shows each machine's RAM, and Settings → Machines becomes a
list-and-detail page with the figures built in. Ships as 0.17.1.

**Architecture:** Each service samples itself with Node's `os`/`fs` every 5 s
while a client is connected, and broadcasts a `machine.stats` event. A
`machine.stats` method returns the latest reading, and both sit behind the
`machine-stats` capability, so there is no protocol bump. The desktop keeps the
latest reading per machine in a new UI state module. `MachineHeading` and the
reworked `MachinesSettings` read from it.

**Tech Stack:** TypeScript, Node 22 (`node:os`, `node:fs/promises`
`statfs`), zod, Svelte 5 (runes), Vitest with Testing Library, the Rust phone
core's method table.

**Spec:** `docs/superpowers/specs/2026-12-11-machine-usage-design.md`

## Global Constraints

- `PROTOCOL_VERSION` stays **17**. The new method, event and capability are
  appended to the 17 line in `packages/protocol/src/version.ts`.
- Capability string: `'machine-stats'`. Method and event name: `'machine.stats'`.
- Sampling every **5 s** (`STATS_INTERVAL_MS = 5_000`), only while at least
  one client is connected. No child processes, no new dependencies.
- Tones: **amber at ≥ 80 %, red at ≥ 90 %**, otherwise neutral, the same for
  RAM, CPU and disk. Colours as in `UsageDialog.svelte`: bars `bg-primary` /
  `bg-needs-you-500` / `bg-danger-500`; text `text-needs-you-700
  dark:text-needs-you-400` / `text-danger-700 dark:text-danger-400`. The figure
  is always written out.
- Meters are `role="meter"` with `aria-valuemin=0`, `aria-valuemax=100`,
  `aria-valuenow`, and an `aria-label` like `"Ubuntu PC memory used"`.
- It **never limits anything**: no warnings or disabled actions anywhere
  because a machine is busy.
- A WSL worker's memory is labelled "WSL's share". The OS label is "Windows",
  "macOS", "WSL", or the Linux `distro` (fallback "Linux").
- Everything the current Machines page does keeps working (spec, "Keep").
- Byte figures use GB = 1024³. One decimal below 100 GB ("14.6 GB"), whole
  numbers from 100 GB ("120 GB"), TB with one decimal from 1024 GB
  ("1.8 TB"). A trailing ".0" is dropped ("16 GB").

## Review Focus

1. **A machine goes off or unreachable while shown.** Its meters disappear at
   once, with no stale figures. The reading is cleared when the machine's
   link stops being open. (Task 4 test.)
2. **A 0.17.0 machine without the capability.** No `machine.stats` request is
   ever sent to it, and no meters or errors are shown. (Task 4 test.)
3. **`statfs` fails** (a missing or odd home directory). The reading still
   goes out with `disk: null`, and the UI shows no disk meter. (Tasks 2
   and 6 tests.)
4. **The selected machine is removed.** The selection falls back to This PC,
   and on the phone to the list. (Task 6 and 8 tests.)
5. **Open settings for a machine id that's no longer paired.** The page opens
   on This PC without an error. (Task 7 test.)

---

### Task 1: Protocol: the reading, the method, the event, the capability, `distro`

**Files:**
- Create: `packages/protocol/src/machine-stats.ts`
- Modify: `packages/protocol/src/index.ts` (export it), `packages/protocol/src/methods.ts` (method), `packages/protocol/src/events.ts` (event), `packages/protocol/src/machines.ts` (`distro` on `MachineInfoSchema`), `packages/protocol/src/version.ts` (the 17 line)
- Modify: `apps/desktop/src-tauri/core/src/methods.rs` (`"machine.stats"` in `REFUSED`, under a comment: "machine usage: the phone asks each machine"), then regenerate `packages/protocol/test/fixtures/core-answers/methods.json`
- Test: `packages/protocol/test/machine-stats.test.ts`

**Interfaces:**
- Produces:
  - `MACHINE_STATS_CAPABILITY = 'machine-stats'`
  - `MachineStatsSchema`, `type MachineStats = { at: number; memory: { total: number; used: number }; cpu: { percent: number | null; cores: number }; disk: { total: number; free: number } | null; uptime: number }`
  - method `'machine.stats': def(empty, MachineStatsSchema)`
  - event `'machine.stats': MachineStatsSchema`
  - `MachineInfo.distro?: string`

- [ ] **Step 1: Write the failing tests** in `machine-stats.test.ts`:
  - `accepts a full reading`: parse `{ at: 1, memory: { total: 16e9, used: 14e9 }, cpu: { percent: 37, cores: 8 }, disk: { total: 250e9, free: 120e9 }, uptime: 3600 }` and get it back as is.
  - `reads a malformed cpu percent, disk or uptime as absent`: `cpu.percent: 'x'` → `null`, `disk: 'x'` → `null`, `uptime: -1` → `0`.
  - `has the method, the event and the capability`: `methods['machine.stats']` and `events['machine.stats']` exist, and `MACHINE_STATS_CAPABILITY === 'machine-stats'`.
  - `MachineInfo carries an optional distro`: `MachineInfoSchema.parse({...base, distro: 'Ubuntu'}).distro === 'Ubuntu'`, absent → `undefined`, and a non-string → `undefined`.
- [ ] **Step 2: Run it.** `pnpm --filter @threadgarden/protocol exec vitest run test/machine-stats.test.ts` should FAIL (the module is missing).
- [ ] **Step 3: Implement it.** Use `.catch(...)` for `cpu.percent` (→ `null`), `disk` (→ `null`) and `uptime` (`z.number().nonnegative().catch(0)`). Use `distro: z.string().max(64).optional().catch(undefined)`. Find the events map's export name in `events.ts` and use it.
- [ ] **Step 4: Update the phone core.** Add `"machine.stats"` to `REFUSED`. Then in `apps/desktop/src-tauri/core` run `THREADGARDEN_WRITE_FIXTURES=1 cargo test --test contract`, which rewrites `methods.json`.
- [ ] **Step 5: Run the protocol tests.** `pnpm --filter @threadgarden/protocol test` should PASS, `core-contract.test.ts` included.
- [ ] **Step 6: Commit.** `feat(protocol): machine usage readings behind the machine-stats capability`

### Task 2: Service: the sampler

**Files:**
- Create: `packages/service/src/machine/stats.ts`
- Test: `packages/service/test/machine/stats.test.ts`

**Interfaces:**
- Consumes: `MachineStats` (Task 1).
- Produces:
  ```ts
  export const STATS_INTERVAL_MS = 5_000;
  export type StatsSources = {
    totalmem(): number; freemem(): number; cpus(): os.CpuInfo[]; uptime(): number;
    statfs(path: string): Promise<{ bsize: number; blocks: number; bavail: number }>;
    home: string;
  };
  export class MachineStatsSampler {
    constructor(opts: { emit(s: MachineStats): void; active(): boolean;
      sources?: Partial<StatsSources>; now?: () => number; intervalMs?: number });
    start(): void;            // setInterval(tick, intervalMs), unref'd
    stop(): void;
    tick(): Promise<void>;    // inactive: refresh the CPU baseline only; active: sample() and emit
    sample(): Promise<MachineStats>;
    latest(): Promise<MachineStats>; // the last sample if younger than intervalMs, else sample()
  }
  ```

- [ ] **Step 1: Write the failing tests** (fake sources, `vi.useFakeTimers()`):
  - `reads memory as total minus free`: `totalmem 16, freemem 4` → `memory { total: 16, used: 12 }`.
  - `has no CPU figure until it has two samples`: the first `sample()` → `cpu.percent === null`, `cores === cpus().length`.
  - `computes CPU from the change in times`: two `cpus()` readings with an idle delta of 600 and a total delta of 1000 → `percent === 40`. Round to an integer.
  - `reads the disk of the home directory`: `statfs('/home/u')` called with `sources.home`, and `bsize 4096, blocks 1000, bavail 250` → `disk { total: 4096000, free: 1024000 }`.
  - `sends disk: null when statfs fails`: a rejecting `statfs` → `disk === null`, and the sample still resolves.
  - `emits every interval only while active`: `active` false for two ticks, then true. Advancing 15 s calls `emit` once. While inactive, `cpus()` is still read (the baseline), so the first active sample has a CPU figure.
  - `latest() reuses a fresh sample and takes one when none is fresh`.
  - `stop() ends the ticks`.
- [ ] **Step 2: Run it.** `pnpm --filter @threadgarden/service exec vitest run test/machine/stats.test.ts` should FAIL.
- [ ] **Step 3: Implement `MachineStatsSampler`.** Default sources are `node:os` and `node:fs/promises` `statfs`, with `home = os.homedir()`. CPU percent is `100 × (1 − Σidle Δ / Σ(user+nice+sys+idle+irq) Δ)`, clamped to 0–100, and `null` when the total delta is 0.
- [ ] **Step 4: Run it.** The same command should PASS.
- [ ] **Step 5: Commit.** `feat(service): sample the machine's memory, CPU, disk and uptime`

### Task 3: Service: wire it up (hello, method, event, distro)

**Files:**
- Create: `packages/service/src/server/handlers/machine-stats.ts`, `packages/service/src/machine/distro.ts`
- Modify: `packages/service/src/main.ts` (the capability arrays near line 504, `machineOf` near line 493, the sampler beside `broadcastRef`, starting after `broadcastRef.fn` is set near line 1957, and `stop()` in shutdown and in the failed-start cleanup)
- Test: `packages/service/test/main.test.ts` (extend), `packages/service/test/machine/distro.test.ts`

**Interfaces:**
- Consumes: `MachineStatsSampler`, `STATS_INTERVAL_MS` (Task 2), and `MACHINE_STATS_CAPABILITY` and the method and event (Task 1).
- Produces: `registerMachineStatsHandlers(router: Router, deps: { sampler: Pick<MachineStatsSampler, 'latest'> }): void` and `readDistro(read?: (path: string) => Promise<string>): Promise<string | undefined>`.

- [ ] **Step 1: Write the failing tests.**
  - `main.test.ts`: in `carries the machine in hello…`, the expected `capabilities` gain `'machine-stats'` (both desktop and headless arrays get it, so add it wherever the existing headless test lists capabilities too). Add `answers machine.stats with a reading`: `rpc(..., 'machine.stats', {})` gives a result that parses with `MachineStatsSchema`, with `memory.total > 0`.
  - `distro.test.ts`: `NAME="Ubuntu"` (with other lines around it) → `'Ubuntu'`. Unquoted `NAME=Fedora Linux` → `'Fedora Linux'`. A rejecting read → `undefined`. No `NAME` line → `undefined`.
- [ ] **Step 2: Run them.** `pnpm --filter @threadgarden/service exec vitest run test/main.test.ts test/machine/distro.test.ts` should FAIL.
- [ ] **Step 3: Implement it.**
  - `readDistro` reads `/etc/os-release`.
  - `main.ts` awaits it once at start, only when `platform === 'linux'`, and adds `...(distro ? { distro } : {})` to `machineOf`'s result.
  - The sampler gets `active: () => localClients + remoteClients > 0` and `emit: (s) => broadcastRef.fn({ event: 'machine.stats', data: s })`.
  - Register the handler with the other machine handlers.
- [ ] **Step 4: Run them.** The same command should PASS. Then `pnpm --filter @threadgarden/service test` should PASS, since other tests may list capabilities.
- [ ] **Step 5: Commit.** `feat(service): machine.stats in hello, as a method and as an event`

### Task 4: Desktop: the readings and their wording

**Files:**
- Create: `apps/desktop/src/lib/state/machine-stats.svelte.ts`, `apps/desktop/src/lib/format/machine-usage.ts`
- Modify: `apps/desktop/src/lib/state/app.ts` (call `machineStats.init(machines)` before `machines.init`, beside `power.init`), `apps/desktop/src/lib/state/context.ts` (add `machineStats: MachineStatsState`)
- Test: `apps/desktop/tests/state/machine-stats.test.ts`, `apps/desktop/tests/format/machine-usage.test.ts`

**Interfaces:**
- Consumes: `MachineStats`, `MACHINE_STATS_CAPABILITY`, `MachineInfo.distro` (Task 1), and `MachinesState`/`MachineEntry` (existing: `list`, `onAdded`, `onRemoved`, `get`, `m.client.on/onOpen/onStatus`, `m.info.capabilities`).
- Produces:
  ```ts
  // state/machine-stats.svelte.ts
  export class MachineStatsState {
    reading(id: string): MachineStats | null;
    init(machines: MachinesState): void;
    dispose(): void;
  }
  export const machineStats: MachineStatsState;
  // format/machine-usage.ts
  export type UsageTone = 'neutral' | 'amber' | 'red';
  export const USAGE_AMBER = 80, USAGE_RED = 90;
  export const usageTone: (percent: number) => UsageTone;
  export const toneText: (t: UsageTone) => string;   // the text classes from Global Constraints, '' for neutral
  export const toneBar: (t: UsageTone) => string;    // 'bg-primary' | 'bg-needs-you-500' | 'bg-danger-500'
  export const memoryPercent: (s: MachineStats) => number;     // rounded
  export const diskPercent: (s: MachineStats) => number | null; // used share, rounded
  export const bytesText: (n: number) => string;               // rules in Global Constraints
  export const uptimeText: (seconds: number) => string;        // 'up 12 min' | 'up 3 h' | 'up 6 days' ('up 1 day')
  export const usageTitle: (s: MachineStats, wsl: boolean) => string;
  //   'RAM 14.6 / 16 GB · CPU 37% · Disk 120 GB free'; CPU null → 'CPU —'; no disk part when null;
  //   wsl → 'RAM 6.6 / 8 GB (WSL's share) · …'
  export const usageDetail: (s: MachineStats, wsl: boolean) => string;
  //   'RAM 14.6 / 16 GB · CPU 37% of 8 cores · Disk 120 GB free · up 6 days' (same null and WSL rules)
  export const osLabel: (info: MachineInfo | null) => string; // 'Windows' | 'macOS' | 'WSL' | distro ?? 'Linux'
  ```

- [ ] **Step 1: Write the failing tests.**
  - `machine-usage.test.ts`:
    - `usageTone(79) === 'neutral'`, `usageTone(80) === 'amber'`, `usageTone(89) === 'amber'`, `usageTone(90) === 'red'`.
    - `bytesText(16 * 1024 ** 3) === '16 GB'`, `bytesText(14.6 * 1024 ** 3) === '14.6 GB'`, `bytesText(120 * 1024 ** 3) === '120 GB'`, `bytesText(1.8 * 1024 ** 4) === '1.8 TB'`.
    - `uptimeText(720) === 'up 12 min'`, `uptimeText(3 * 3600) === 'up 3 h'`, `uptimeText(86400) === 'up 1 day'`, `uptimeText(6 * 86400) === 'up 6 days'`.
    - `usageTitle` gives the exact example strings above, including with CPU null, disk null and WSL.
    - `osLabel` covers win32 → 'Windows', darwin → 'macOS', host wsl → 'WSL', linux with distro 'Ubuntu' → 'Ubuntu', linux without one → 'Linux', null → 'Linux'.
  - `machine-stats.test.ts`, with the `layout/harness.ts` setup and `advertise(server, 'machine-stats')`:
    - `asks a capable machine on open and keeps its reading`: `machine.stats` was requested, and `reading(M1)` equals the answer.
    - `follows the machine.stats event`.
    - `reads This PC too` (the local client advertises it).
    - **Review Focus 1** `drops a machine's reading when its link closes`: close the machine's socket, and `reading(M1)` becomes `null`.
    - **Review Focus 2** `never asks a machine without the capability`: no `machine.stats` among `server.sent`, and `reading(M1) === null`.
    - `forgets a removed machine`.
- [ ] **Step 2: Run them.** `pnpm --filter desktop exec vitest run tests/format/machine-usage.test.ts tests/state/machine-stats.test.ts` should FAIL.
- [ ] **Step 3: Implement it.** Model `MachineStatsState` on `MachineUpdatesState.follow`/`forget` (`state/machine-updates.svelte.ts`), but follow the local entry too, keyed by `machines.local?.id` when the reading arrives, since the local id changes from `LOCAL_FALLBACK_ID` after hello. Keep readings in a `$state` record. A request that fails is ignored quietly (`quietly` in `state/api.ts`).
- [ ] **Step 4: Run them.** The same command should PASS.
- [ ] **Step 5: Commit.** `feat(desktop): keep each machine's usage reading`

### Task 5: Places column: RAM in the machine heading

**Files:**
- Modify: `apps/desktop/src/lib/components/layout/MachineHeading.svelte`
- Test: `apps/desktop/tests/layout/machine-usage-heading.test.ts`

**Interfaces:**
- Consumes: `machineStats.reading`, `memoryPercent`, `usageTone`, `toneText`, `usageTitle` (Task 4), and `useApp().machineStats`.

- [ ] **Step 1: Write the failing tests.**
  - `shows RAM after On`: a reading with 91 % memory → the heading's text contains `On · RAM 91%`, the RAM text has the red text class, and its `title` is the `usageTitle` string.
  - `amber at 80`.
  - `shows nothing extra without a reading, or while the machine isn't On`.
- [ ] **Step 2: Run it.** `pnpm --filter desktop exec vitest run tests/layout/machine-usage-heading.test.ts` should FAIL.
- [ ] **Step 3: Implement it.** Add a `<span>` after the state label, rendered only when `status === 'on'` and a reading exists.
- [ ] **Step 4: Run it, and also `tests/layout/machines-layout.test.ts`.** Both should PASS.
- [ ] **Step 5: Commit.** `feat(desktop): each machine's RAM beside its state in the places column`

### Task 6: Settings → Machines: list and detail (desktop)

**Files:**
- Create in `apps/desktop/src/lib/components/machines/`:
  - `MachineList.svelte`: the rows
  - `UsageMeters.svelte`: the three mini meters, also used by the phone's rows
  - `MachineDetail.svelte`: the header line, the tabs or the stacked sections
  - `MachineConnection.svelte`: today's name, address, port and extra-address fields, drafts, validation, Save and Remove, moved from `MachinesSettings.svelte` without changing behaviour
  - `tabs.ts`
- Modify: `apps/desktop/src/lib/components/MachinesSettings.svelte` (it becomes the shell: heading, Add machine, list, detail, the unconfirmed note, `AddMachineDialog`, the Remove `ConfirmDialog`, and the selection)
- Modify to keep them passing: `apps/desktop/tests/layout/machines-settings.test.ts`, `power-settings.test.ts`, `updates-ui.test.ts`, `wsl-machine.test.ts`, and any other test that reaches a machine's card (`grep -rln "role('group'\|'group', { name" apps/desktop/tests`)
- Test: `apps/desktop/tests/layout/machines-page.test.ts`, `apps/desktop/tests/layout/machine-tabs.test.ts`

**Interfaces:**
- Consumes: Task 4's state and format helpers; `machineState` (`MachineHeading.svelte`); `PowerSettings`, `MachineUpdate`, `AutoResumeSetting`, `PhoneAccess`, `PlugCard`; `supportsAutoResume` (`lib/projects.ts`); `power.config`, `power.pendingRemoval`.
- Produces:
  ```ts
  // components/machines/tabs.ts
  export type MachineTab = 'connection' | 'power' | 'updates' | 'chats' | 'phone';
  export const tabsFor: (m: MachineEntry, o: { phone: boolean; hasPower: boolean }) => MachineTab[];
  //   local (desktop): ['phone']
  //   paired: ['connection', ...(phone || hasPower ? ['power'] : []), 'updates', ...(supportsAutoResume(m) ? ['chats'] : [])]
  export const TAB_LABELS: Record<MachineTab, string>; // Connection, Power, Updates, Chats, Phone
  export const hasPowerControl: (m: MachineEntry, power: Pick<PowerState, 'config' | 'pendingRemoval'>) => boolean;
  //   the rule PowerSettings uses as `capable`; PowerSettings switches to it too
  ```
  `MachinesSettings` keeps its props (`onStartAtSignIn`, `startOnLogin`) and the `#settings-machines` heading id.

- [ ] **Step 1: Write the failing tests.**
  - `machine-tabs.test.ts`:
    - This PC → `['phone']`.
    - A Linux machine with power → all four.
    - A Windows machine without power → `['connection', 'updates', 'chats']`.
    - No auto-resume → no `'chats'`.
    - On the phone, power always.
  - `machines-page.test.ts` (`setupTwoMachines`, `advertise(..., 'machine-stats')`, a pushed reading):
    - `lists This PC first and selects it`: the list is a `listbox` named "Machines", This PC's option has `aria-selected="true"`, and the detail shows the Phone tab.
    - `a row shows state, OS, version and three meters`: Ubuntu PC's option contains `Ubuntu`, `0.17.1`, and meters labelled `Ubuntu PC memory used` (use the harness machine's name), CPU and disk, with `aria-valuenow` from the reading.
    - `the selected machine's detail has its exact figures`: the `usageDetail` string.
    - `an off machine says so instead of meters`: `No readings while it's off`.
    - `no disk meter when disk is null` (Review Focus 3).
    - `arrow keys move the selection`.
    - `selecting a paired machine shows Connection, and the tabs switch`. The tablist follows the ARIA tabs pattern: the selected tab has `aria-selected`, and the panel is labelled by it.
    - **Review Focus 4** `removing the selected machine selects This PC`.
  - Existing tests: add a `selectMachine(section, name)` helper (click the option) and, where needed, `showTab(name)`. They must pass with only those navigation changes. Their assertions on behaviour stay as they are, so the detail panel keeps `role="group" aria-label={m.name}`.
- [ ] **Step 2: Run them.** `pnpm --filter desktop exec vitest run tests/layout/machines-page.test.ts tests/layout/machine-tabs.test.ts` should FAIL.
- [ ] **Step 3: Implement it.**
  - Lay it out as in the spec's sketch and mockup A: `rounded-md border` list, rows `divide-y`, the selected row `bg-muted`, `min-w-0 truncate` on names.
  - The detail is a `rounded-md border p-3` box: name and figures on top, a tab strip with an underline on the selected tab, then the panel.
  - The ARIA listbox and tabs are built by hand, since there are no new UI dependencies.
  - Drafts and errors live in `MachineConnection`, keyed by machine id as today, so switching machines keeps what was typed.
- [ ] **Step 4: Run the new tests and the whole desktop suite.** `pnpm --filter desktop test` should PASS.
- [ ] **Step 5: Commit.** `feat(desktop): Settings → Machines as a list with a tabbed detail and usage meters`

### Task 7: Open settings on the machine that needs attention

**Files:**
- Modify: `apps/desktop/src/lib/state/interaction.svelte.ts` (`settingsMachine = $state<string | null>(null)`), `apps/desktop/src/lib/components/layout/MachineHeading.svelte` (set it beside `settingsSection`), `apps/desktop/src/lib/components/MachinesSettings.svelte` (consume and clear it when the dialog opens)
- Test: `apps/desktop/tests/layout/machines-page.test.ts` (extend)

- [ ] **Step 1: Write the failing tests.**
  - `Open settings on a machine that needs attention selects it on Connection`: render `MachineHeading` for a machine with status `mismatch` and `SettingsDialog`, click "Open settings", and that machine's option is selected and the Connection tab is shown.
  - **Review Focus 5** `an unknown machine id opens on This PC`: set `interaction.settingsMachine = 'gone'`, open Settings, This PC is selected and no error is shown.
- [ ] **Step 2: Run them.** Expect FAIL.
- [ ] **Step 3: Implement it.** The `#settings-machines` focus in `SettingsDialog.showSection` stays.
- [ ] **Step 4: Run them.** Expect PASS.
- [ ] **Step 5: Commit.** `feat(desktop): Open settings goes to the machine that needs attention`

### Task 8: The phone: list page and machine page

**Files:**
- Modify: `apps/desktop/src/lib/components/MachinesSettings.svelte`, `apps/desktop/src/lib/components/machines/MachineDetail.svelte`
- Modify to keep them passing: `apps/desktop/tests/phone/machines.test.ts`, `settings.test.ts`, `plug.test.ts`, `update-and-settings.test.ts` (same navigation-only rule as Task 6)
- Test: `apps/desktop/tests/phone/machines-page.test.ts`

- [ ] **Step 1: Write the failing tests** (in the phone setup the existing phone tests use):
  - `the list is the page`: no machine is selected and no detail is shown, and rows show their meters wrapped under the name.
  - `tapping a machine opens its page with sections stacked`: headings Connection, Power, Updates (and Chats when supported), no `tablist`, `PlugCard` under Power, and a "Machines" back button that returns to the list.
  - `Open settings for a machine goes straight to its page` (Task 7's id).
  - **Review Focus 4** `removing the open machine returns to the list`.
- [ ] **Step 2: Run them.** `pnpm --filter desktop exec vitest run tests/phone/machines-page.test.ts` should FAIL.
- [ ] **Step 3: Implement it.** `selected: string | null` starts `null` on the phone. `MachineDetail` takes a `stacked` prop.
- [ ] **Step 4: Run the whole desktop suite.** `pnpm --filter desktop test` should PASS.
- [ ] **Step 5: Commit.** `feat(desktop): Machines on the phone: a list, then each machine's page`

### Task 9: Docs and the full check

**Files:**
- Modify: `docs/architecture.md` (a short "Machine usage" subsection under Machines: the sampler, the 5 s cadence while clients are connected, the capability, no protocol bump, the WSL and macOS limits), `docs/remote-machines.md` (one bullet in "What it does": each machine's RAM, CPU and disk are shown beside it and in Settings → Machines)

- [ ] **Step 1: Write the two doc changes.**
- [ ] **Step 2: Run the full check from the repository root.** `pnpm typecheck && pnpm lint && pnpm test` should all PASS. Also run `cargo test` in `apps/desktop/src-tauri/core`, which should PASS.
- [ ] **Step 3: Commit.** `docs: machine usage`
