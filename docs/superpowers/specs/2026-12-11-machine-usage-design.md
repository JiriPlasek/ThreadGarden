# Machine usage and the Machines page (0.17.1)

## Why

The owner runs chats on several machines (This PC, the Ubuntu PC,
Windows and WSL workers) and wants to see at a glance how loaded each one is,
"The Ubuntu PC is at 90% RAM, so I should not start more there". Today Threadgarden
says nothing about a machine's resources. At the same time, Settings →
Machines has grown into "random boxes thrown around": every machine's fields,
update, auto-resume and power card stacked in one bordered box after another.
It should look as professional as the rest of the app and carry the usage
figures.

This ships alone as **0.17.1**.

## Goals

- Every machine reports its own whole-machine usage: memory, CPU, disk, uptime.
- The places column shows each machine's RAM next to its state.
- Settings → Machines is reworked into a list-and-detail page (layout "A",
  chosen from mockups) with the usage figures built in.
- Cheap: no new dependencies, no child processes, nothing measurable on any
  machine.

## Non-goals

- Usage per chat or per process (considered and dropped: the service does not
  track the claude processes' ids, the process trees would have to be summed,
  and Windows and macOS would need a helper process per reading).
- History, graphs or trends. Only the current reading.
- Alerts or notifications about high usage.
- GPU, network or per-disk figures.

## Anti-goals

- **It never limits anything.** No warnings in New chat or Move chat, nothing
  disabled or confirmed because a machine is busy. A readout only.
- No protocol bump: 0.17.1 must stay a patch that talks to 0.17.0 machines
  and services (protocol 17).
- Losing anything the current Machines page does (see "Keep" below).

## Approaches considered

- **Each service samples itself and pushes an event** (chosen). Works the same
  for This PC and every paired machine, through the existing relay. One small
  event per machine every few seconds.
- The UI polls a method on a timer: a request per machine through the relay
  every few seconds for the same result. Rejected.
- Reading machines over SSH: bypasses pairing, doesn't work on Windows
  workers. Rejected.

Layouts for the page (mockups in `.superpowers/brainstorm/`): A, a list with
meters above a tabbed detail; B, a card per machine with foldable rows; C, a
table with expandable rows. **The owner chose A.**

## The reading (service)

A new module (e.g. `packages/service/src/machine/stats.ts`) samples, using
Node only:

| Figure | Source | Notes |
|---|---|---|
| Memory total / used | `os.totalmem()`, `os.totalmem() - os.freemem()` | On Linux, Node's free memory is MemAvailable, so cache does not count as used. |
| CPU percent, cores | the change in `os.cpus()` times between two samples | Works on every platform (`os.loadavg()` is zero on Windows). The first sample has no CPU figure (null). |
| Disk total / free | `fs.statfs()` on the home directory | The drive the user's home and projects are on. Null if it fails. |
| Uptime | `os.uptime()` | Seconds. |

- It samples **every 5 seconds while at least one client is connected** (local
  UI sockets, relayed sockets, or paired devices on a headless service: the
  existing `onClientCountChange` counts), and stops when none is. Each sample
  costs well under a millisecond.
- Each sample is broadcast as the event **`machine.stats`** to every client.
- A method **`machine.stats`** returns the latest sample (taking one at once if
  none is held), so a UI shows figures as soon as it connects, before the next
  tick.
- Both sit behind a new capability, **`machine-stats`**, which every service of
  this build adds to its `hello` (headless or not). `PROTOCOL_VERSION` stays 17;
  the 17 line in `version.ts` gains the method, event and capability, as
  `files-format` and its siblings did.
- Schema (in `packages/protocol`, e.g. `machine-stats.ts`): `at` (ms),
  `memory {total, used}` (bytes), `cpu {percent: number | null, cores}`,
  `disk {total, free} | null` (bytes), `uptime` (s). Unknown or malformed
  fields read as absent, as elsewhere in the protocol.

**The OS name.** The list shows "Ubuntu", not just "Linux". *(Builder's call.)*

- A Linux service reads `NAME` from `/etc/os-release` once at start.
- It sends it as a new optional `distro` field on hello's `MachineInfo`, the
  same way `arch` was added.
- When the field is absent (older machines, or a file that can't be read), the
  UI shows "Linux". Windows and macOS show "Windows" and "macOS". A WSL worker
  shows "WSL".

**Known limits, accepted:**

- A WSL worker sees WSL's own memory limit, not the Windows host's. The UI says
  "WSL's share" next to its memory.
- macOS counts only free pages as free, so a Mac reads fuller than Activity
  Monitor says. _Changed on 2026-12-23:_ with RAM on the bottom bar a healthy Mac
  would be red all the time, so `vm_stat` is asked there, the one child process.

## The UI

### Tones

The same rule for every figure: **amber at 80% and above, red at 90% and
above**, otherwise neutral. The colours are the app's usage colours
(`needs-you-500` and `danger-500` bars, the `-700`/`-400` text pair, `bg-primary`
neutral bar), as in `UsageDialog.svelte`. The figure is always written out, so
colour is never the only signal. Meters are `role="meter"` with values, like
the usage bars.

### Places column (`MachineHeading.svelte`)

After the state label, an "On" machine shows ` · RAM 91%` in its tone. Its
title (hover) gives all the figures, e.g. "RAM 14.6 / 16 GB · CPU 37% · Disk
120 GB free". No reading yet, an older machine without the capability, or a
machine that isn't On: nothing extra is shown.

### Settings → Machines, layout A (`MachinesSettings.svelte`)

```
Machines                                           [+ Add machine…]
┌──────────────────────────────────────────────────────────────────┐
│ ● This PC · Windows · 0.17.1        RAM 48%  CPU 12%  Disk 61%   │ ← selected
│ ● Ubuntu PC · Ubuntu · 0.17.1       RAM 91%  CPU 37%  Disk 52%   │   (meters under each)
│ ● Studio · WSL · 0.17.0 · 0.17.1 available   RAM 83% …           │
│ ● Laptop · Off · last seen 2 h ago        No readings while it's off │
└──────────────────────────────────────────────────────────────────┘
┌ Ubuntu PC      RAM 14.6 / 16 GB · CPU 37% of 8 cores · Disk 120 GB free · up 6 days ┐
│ Connection | Power | Updates | Chats                                                  │
│ (the selected tab's content)                                                          │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

- **The list**: one row per machine, This PC first, then the paired machines in
  their existing order. Each row has the state dot and label (from
  `machineState`), the name, the OS (Windows, Ubuntu/Linux, macOS, WSL), the
  version, "x available" when behind, and three small meters (RAM, CPU, Disk)
  with percentages. A machine that isn't On says why in place of the meters
  ("No readings while it's off", or its attention reason). A machine without
  the capability shows no meters. Rows are a single-select list (arrow keys
  move, the selected row is marked for assistive technology).
- **Selection**: This PC is selected when the page opens (on the phone, see
  below). If the selected machine is removed, the selection moves to This PC.
  **Opened from a machine** (the places column's "Open settings" on a machine
  that needs attention), the page selects that machine and opens its
  Connection tab, where the fix usually is. On the phone it goes straight to
  that machine's page. `interaction` carries the machine id for this.
  *(Builder's call.)*
- **The detail**: the machine's name, the exact figures on its top line, then
  tabs:
  - **Paired machine:** **Connection** (name, address and port, the extra
    addresses with "Also reachable at…", Save and Remove: today's fields and
    behaviour), **Power** (`PowerSettings`; no tab when the machine has no
    power control, decided by the same rule `PowerSettings` uses today, so a
    Windows or macOS worker shows no empty tab; if the open tab disappears,
    Connection opens instead), **Updates** (`MachineUpdate` and the
    version line), **Chats** (`AutoResumeSetting`; no tab when the machine
    doesn't support it).
  - **This PC:** **Phone** (`PhoneAccess`: Let my phone connect, pairing code,
    paired devices). Its own updates stay in Settings → Updates (that category
    exists already), so This PC has no Updates tab. *(Builder's call: the
    mockup showed one, and it would only have repeated the Updates category.)*
- **The unconfirmed-removal note** ("…may still list this PC: run
  `threadgarden devices`…") stays, under the list.
- Styling uses the app's existing pieces: the `rounded-md border` list,
  `text-muted-foreground text-xs` labels, `fieldClass` inputs, `Button`
  variants, and a tab strip matching the app's (an underline on the selected
  tab). No new UI library.

### Phone

The phone lists no This PC and shows `PlugCard` instead of `PowerSettings`, as
today. On the phone the list is the page. Tapping a machine opens that machine's
page inside Settings, with a back control. The page shows its sections
(Connection, Power, Updates, Chats) stacked under small headings instead of
tabs. The meters wrap under the name, so a row is two lines.

## Keep

Everything the current page does: immediate edits (not part of Settings'
Save), the draft-versus-`machines.changed` merge and focus rules, validation
messages, the extra-address focus handling, the Remove confirmation and its
focus return to the heading, the `onStartAtSignIn`/`startOnLogin` props through
to `PhoneAccess`, the accessible names that keep long machine names from
widening Settings, and `AddMachineDialog`.

## Tests and docs

- Service: the sampler's figures (fake `os`/`fs`), CPU from two samples, start
  and stop with the client count, the method answering before the first tick,
  the capability in `hello`.
- Protocol: the schema accepts a reading and tolerates missing fields.
- UI: tone thresholds, the heading's RAM text and title, the list (rows, the
  off state, no meters without the capability), tab sets for This PC, a paired
  machine and one without auto-resume, selection after Remove, and the phone's
  drill-down.
- `docs/architecture.md` gains a short "Machine usage" note. `docs/remote-machines.md`
  mentions the readout. The release notes cover it.

## Left to the builder

Module and file names. How the UI state holds the latest reading per machine
(likely beside `machines.svelte.ts`). The exact byte formatting (GB with one
decimal is the target). How the phone's drill-down hooks into Settings'
existing phone navigation. Splitting `MachinesSettings.svelte` into smaller
components.
