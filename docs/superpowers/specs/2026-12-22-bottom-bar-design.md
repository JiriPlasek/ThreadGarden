# The bottom bar: your machines, your items, a day of history

## Why

The left side of the bottom bar lists the running agents. The tabs above it, Needs
you and Running already show them, so the owner reads nothing there. What they do want
to see there is how loaded each machine is, small enough to stay on screen all day, and
coloured when it gets bad. People want different things on such a bar, so they should
choose. And when a machine misbehaved overnight, there should be a way to see what
happened.

## Goals

1. The bar shows each machine's RAM, CPU and disk at a glance, coloured when high.
2. The user decides what is on the bar and on which side: by dragging, by a right-click
   menu, or in Settings.
3. It works with one machine and with twelve, in a narrow window and a wide one.
4. A window shows each machine's last hour and last day. For a paired machine that includes
   the time Threadgarden was closed.
5. The user orders the machines, and the order holds everywhere.

## Non-goals

- GPU (named by a slip of dictation, withdrawn), network, temperature, or use per chat or
  process.
- Alerts and notifications about a busy machine.
- More than 24 hours of history, or exporting it.
- Items the user writes themselves (scripts), colours per item, several bars.
- The phone. It has no bottom bar and stays as it is.

## Anti-goals

- **It never limits anything.** A readout only, as the machine usage design
  (`2026-12-11-machine-usage-design.md`) decided. This design does drop two of that
  document's rules: "no history, graphs or trends", and "stops when nobody is connected".
- **The bar never twitches.** Its figures change every 5 seconds. That alone must not make
  anything move, fold or come back ("Steady", below).
- **Nothing is lost.** Everything on today's bar can be put back, and works as it does now.
- **Colour is never the only sign.** The figure is there too, or in the hover.
- No protocol bump, no new dependency.

## Decided by the owner

- CPU, not GPU. Disk is included.
- Every proposed item is in (the table below).
- Two looks for a machine, with a switch: **icons and figures**, and **little bars**.
- Everything can be dragged from the left side to the right and back.
- **Each machine keeps its own record** of the last 24 hours.
- The customizing works as in the second sketch. All of it is written down below, under
  Dragging, The right-click menu and Settings → Bottom bar.

*(My call)* marks what was decided for them below.

## Approaches

**Where the history lives.**

1. *The app remembers what it saw.* Quickest, and no machine needs an update. But the
   graphs start empty each time Threadgarden opens, so a server that ran out of memory at
   night leaves no trace.
2. ***Each machine keeps its own record* (the owner's choice).** One entry a minute in the
   service's own database, for 24 hours. Paired machines record with Threadgarden closed,
   and the record survives a crash. Costs one update per machine, and a method and a
   capability in the protocol.
3. *This PC records for all.* One place to update, but every graph has a hole whenever this
   PC sleeps, which is when servers work alone.

**How a machine looks on the bar.** Icons and figures (readable without hovering), little
bars (2 to 3 times as many fit), and a figure with a small graph (dropped: the widest, and
the window has the graphs). The owner took the first two.

**The large window.** Every machine as a row with small graphs, or a list with one machine's
graphs beside it. *(My call, told to the owner: the list. Its graphs are large enough to
read a time from.)*

**Ping.** The local service already pings each link every 15 s, but the relay would have to
measure it and a new event would have to carry it. Instead the app times a light request
itself *(my call)*: no service change, every machine that reports its load answers it, and
it is the delay the user really feels.

## Two parts

Two pull requests, each fit to ship alone *(my call)*:

1. **The bar**, and the machines' record without a view of it. The record comes first so
   that a machine updated once for part 1 has a full day waiting when part 2 arrives.
2. **The Machines window** and the machine order.

---

# Part 1: the bar

```
┌─────────────────────────────────────────────────────────────────────────────────────┐
│ 🖥 ▤48% ⚙12% ⛁61%   ▣ ▤91% ⚙37% ⛁52%   +2       ▶ 2 processes  ✳ 5h 45% · Week 71%  ◉ Stop all work │
└─────────────────────────────────────────────────────────────────────────────────────┘
  left side: machines                       free space            right side: today's items
```

`BottomBar.svelte` takes the place of `AgentsStrip.svelte` in `AppShell.svelte`. What the
strip holds today becomes the item "Running agents". The bar keeps its height (`h-8`).
Items on the left side start from the left, items on the right side end at the right, and
the free space lies between. With every item hidden the bar stays, empty, so that a
right-click can bring them back.

## The items

| Item | Shows | Short form | A click opens | Gone while | At first |
|---|---|---|---|---|---|
| Machines | each machine that is on | the same | Settings → Machines, that machine | no machine has a reading | left |
| Agent counts | "3 working · 1 needs you" | icons and numbers | Needs you if any wait, else Running | never ("No agents working") | hidden |
| Running agents | today's list | the same (it scrolls) | the chat, as today | never ("No agents running") | hidden |
| Connection | the slowest machine's icon and ping, "42 ms" | the same | as a machine | no paired machine is on | hidden |
| Power | "86 W · off in 12 min" | "86 W" | as a machine | no plug has a reading | hidden |
| Git | "feat/login ±6" | "±6" | the Git panel | no chat in front, or not a repository | hidden |
| Scheduled messages | "2 scheduled · 14:00" | "2" | the chat whose message is next | none wait | hidden |
| Spend | "≈ $14.20" and seven small columns | "≈ $14.20" | Analytics | nothing answered yet | hidden |
| Limit forecast | "Week runs out Sat 14:00" | "Sat 14:00" | the Usage dialog | no forecast is known | hidden |
| Updates | today's notice | the version, its button and × | as today | no update | right |
| Processes | "▶ 2 processes" | "▶ 2" | its list, as today | none | right |
| Limits | today's chips | each chip's first figure | the Usage dialog, as today | no account | right |
| Stop all work | today's button | its icon | asks, as today | never (disabled with nothing to stop) | right |

An item that is gone for now keeps its place in the order, and what it has open stays open
(a process's output, say, when the last process ends). Every item has a hover text with the
whole story, an accessible name in words, and can be reached with the keyboard.

After the update everyone gets the arrangement under "At first". The release notes say how
to bring the old list back: right-click the bar, Running agents.

### Machines

- **Which.** The machines shown as On that have a reading, in `machines.list` order. One
  that is off, unreachable or too old to report takes no room; the left column says how it
  is. A link that drops and returns within the app's grace (`LINK_DROP_GRACE_MS`, 5 s)
  changes nothing here: as today, the machine counts as on and keeps its last reading.
- **Icons and figures.** The machine's icon, then an icon and a percentage for each chosen
  figure: RAM, CPU, disk.
- **Little bars.** The machine's icon, then one thin bar per chosen figure, stacked in the
  same order. A figure that reaches 80 % is also written out behind the bars, and stays
  until it has been below 75 % for a minute, so a CPU that jumps about doesn't make the bar
  jump *(my call)*.
- **Tones** as everywhere (`usageTone`): amber from 80 %, red from 90 %. The owner asked for
  red at 95 % "or something like that"; one rule for the whole app serves better *(my
  call)*.
- **Which figures** is the user's choice, all three at first. The last one left can't be
  unticked. A CPU not read yet shows "—"; a disk that can't be read is left out.
- **Hover**: name and system, then RAM used of total, CPU cores and disk free, each with its
  percentage, how many agents work there, and its ping when that is known. "WSL's share"
  stays beside a WSL machine's memory.
- **"Disable icons"** (Settings → Machines) puts the machine's name, cut short, in place of
  its icon.
- **RAM leaves the machines' headings** in the left column while Machines is on the bar with
  its RAM figure, so it isn't there twice. Otherwise, and on the phone, the headings keep it.
  The arrangement decides, not what fits: a machine folded into "+N" doesn't get it back, so
  resizing the window changes nothing in the left column *(my call)*.

### The others, where they aren't simply today's

- **Agent counts** are the numbers beside Needs you and Running in the left column
  (`power.needsYouCount(places.counts.needsYou)`, `places.counts.running`), so the two
  never disagree.
- **Running agents** takes the room the others leave and scrolls within it, as today. It
  asks for no more than 150 px, however long the list.
- **Connection.** Every 15 s the app times a `machine.stats` request to each paired machine
  that is on, one at a time per machine, and keeps the middle one of the last three. Only
  while the item is on the bar and the window is visible. That request is answered from
  memory and doesn't count as activity for idle shutdown. Amber from 150 ms, red from
  500 ms, and red "no answer" once one has waited 5 s *(my call)*. The hover lists every
  machine.
- **Power** adds up the plugs' readings (`power.reading(id).watts`) and gives the soonest
  idle shutdown (`power.machine(id).shutsDownAt`). It asks nothing beyond today's polling.
  The hover has a line per machine.
- **Git** is the status of the chat in front, from the store the Git panel uses. The bar
  counts as a panel that shows it (`markVisible`), so it is read as often as the panel
  reads it. ± is the number of changed files. The hover adds ahead and behind.
- **Scheduled messages** are all that will go out by themselves, on every machine: messages
  with a time, those waiting for a limit's reset (a chat that then continues by itself
  counts too), and those waiting here for a machine that is off. The time is the next one's;
  without any there is only the number. A message that failed comes first, in red: "1 not
  sent". The hover lists them. *(The sketch said "Queued messages". The app says "Queued"
  for what is typed while an agent works, so the item keeps to the app's "scheduled".)*
- **Spend** is today's cost, and the last seven days as columns, over all machines that are
  on: `analytics.get {range: '7d'}`, the sum of `tokens.costDays`. Asked when the item
  appears, when a machine connects, and after its history changed (`sessions.changed`), at
  most once a minute per machine (the service answers in a few ms). The hover gives each
  day, names the machines that aren't counted, and says what Analytics says: "Estimated at
  API list prices; your plan costs what it costs."
- **Limit forecast** says the next thing that happens to a limit of any signed-in account
  *(my call)*:
  - a used-up one resets: "5h resets 15:00", red; or
  - one runs out before it resets: "Week runs out Sat 14:00", amber;

  whichever comes first. So a weekly limit that is used up for days never hides one that
  runs out within the hour. With neither ahead, it says where the one heading highest ends:
  "Week ends ≈ 71%". The hover has a line per limit.

  The limits are the 5-hour one and the weekly ones, per model too. A week's forecast is the
  *week pace* of `usage/pace.ts`; its *last 3 h* line would jump about, so it is only in the
  hover. The 5-hour forecast is new there: the same straight line, not known for the first
  30 minutes. Accounts whose machines are all off are left out, as their figures are old.
  With several accounts the provider's logo leads.

## When space runs out

In this order, and only as far as needed:

1. **Words.** Every item takes its short form, all at once.
2. **Machines** fold from the end of the order into "+N", down to three.
3. **Items** leave for a "⋯" at the end of the bar: Running agents, Git, Connection, Power,
   Scheduled messages, Spend, Agent counts, Updates, Limit forecast, Processes, in this
   order. "⋯" opens a small panel with them, in full and working. It closes when a click in it
   leads elsewhere, or it would lie over the dialog that opened.
4. **Machines** fold further, down to one.

Machines, Limits and Stop all work never leave. Should even they be too wide, the Limits
chips are cut off, never Stop all work. In the sketch, a 1400 px window held six machines as
icons and figures and fifteen as little bars.

- **"+N"** never hides trouble: when a folded machine has a figure at 80 % or more, the chip
  shows the worst one, as machine icon, figure and tone ("+6 🚀 ⚙95%"), for as long as one
  stays beside little bars. Its hover lists the folded machines with their figures. A click
  opens the worst one, or else the first.
- **Steady.** Percentages have a fixed room, in tabular figures, so neither 9 % nor 100 %
  pushes anything aside. The bar decides again when its width, its arrangement or what is on
  it changes, or when it really overflows. Something folded comes back only with 16 px to
  spare.
- **A high figure is the one exception** *(my call)*. Written out beside little bars or on
  "+N", it may move what stands after it: it is meant to be noticed, and it stays at least a
  minute. The bar always keeps room for one of them, so the first folds nothing. Several at
  once may.
- The bar's measured width decides, not a fixed breakpoint. `UsageMeter`'s own 1200 px rule
  goes; the bar sets its `compact`.

## Dragging

- **Pointer events**, as for the tabs (`layout/tab-drag.svelte.ts`). The browser's own drag
  and drop doesn't work in the app's window on Windows: Tauri's file drop takes it.
- A press on an item that moves more than 5 px picks the whole item up, all machines
  together. A ghost follows the pointer. The item takes its place among the others as the
  pointer passes their middles. The middle of the free space parts the left side from the
  right; without free space, the border between them does.
- Releasing keeps it there and saves. Escape, a cancelled pointer or a window that loses
  the focus puts it back. A drag never clicks what it began on.
- **Running agents** has a drag of its own, which stays: a drag on a chip moves the chip. So
  this item gets a small grip at its start, visible on hover and focus, that moves the item.

## The right-click menu

On an item: **Hide ‹item›**, **Move to the left side / right side**, a line, then every item
with a tick to show or hide it, a line, **Customize the bar…**. On the free space, the same
without the first two. An item shown again goes to the end of the side it has "at first"
(for a hidden one: Agent counts, Running agents, Connection and Power left, the others
right). It is the app's own context menu, so the keyboard's menu key opens it too.

## Settings → Bottom bar

A page of its own after Appearance, not on the phone.

```
Bottom bar    Drag items between the lists, or on the bar itself. Changes apply at once.
┌ Left side ────────┐ ┌ Right side ───────┐ ┌ Hidden ───────────┐
│ ⠿ Machines      👁 │ │ ⠿ Updates       👁 │ │ ⠿ Agent counts  ⊘ │
│                   │ │ ⠿ Processes     👁 │ │ ⠿ Running agents ⊘│
│                   │ │ ⠿ Limits        👁 │ │ ⠿ Connection    ⊘ │
│                   │ │ ⠿ Stop all work 👁 │ │ …                 │
└───────────────────┘ └───────────────────┘ └───────────────────┘
Machines show  [✓] RAM [✓] CPU [✓] Disk   [ Icons and figures | Little bars ]   Reset
```

- Rows drag within a list and between them, with pointer events. The eye hides or shows an
  item. The grip is a button: with the keyboard on it, ↑ ↓ move the item within its list
  and ← → to the next one, and a live region says where it is now.
- **At once**, like the Machines page, not with the dialog's Save *(my call)*. The bar is in
  view behind the dialog and is the same arrangement that dragging on it changes. So the
  page never has an "unsaved" dot, and Cancel doesn't undo it.
- **Reset** brings back the arrangement, figures and look "at first".

## What is stored

In `uiState` on the local service, as the tabs and their colours are: key `bottomBar`, with
the three lists (`left`, `right`, `hidden`), the look and the chosen figures.

- Every part is checked on its own. One that can't be used falls back to its default, an
  unknown item is ignored, and an item in none of the lists (a later version's) goes where
  it is "at first".
- Written only once the stored value has been read, with changes made before that applied on
  top, as `TabColors` does: a failed read never costs the user their arrangement.
- The bar draws nothing until the value was read or the read failed, so it never shows one
  arrangement and then another at start.

## The machines' record (service)

- **When.** As long as the service runs with its database, whether or not anybody is
  connected: a reading every 10 s, from the same sources as today (`machine/stats.ts`). The
  5 s sampler for connected apps stays as it is, and each has its own CPU baseline.
- **What.** One row a minute, in whole percent: the **highest** RAM, the **average** CPU, the
  last disk. The highest, because a build can fill the memory and be killed within seconds,
  and one look a minute would miss it *(my call)*.
- **Written** when the minute ends, and after every reading while RAM is at 90 % or more, so
  running out of memory leaves its trace even if the service is killed for it. The database
  doesn't wait for the disk (WAL, `synchronous=NORMAL`), so a power cut can cost the last
  entries.
- **Where.** Table `machine_history (minute INTEGER PRIMARY KEY, ram, cpu, disk)`, `minute`
  being minutes since the epoch, `cpu` and `disk` null when unknown. As a migration step
  and in `ensured`, for the reason given there.
- **Kept** for 24 hours, and at most two days: once there are more than two days of rows, all
  but the last 24 hours' are deleted. Not with every write, as this said at first: after a
  crash a machine without a battery for its clock starts in the past, and by that clock the
  whole last day lies in the future. The answer never has more than the last 24 hours in it.
- **Cost**, measured on the development PC: under 1 ms per reading, 0.1 ms per write, 32 KB
  for a day.
- **It keeps nothing awake.** The timer holds no process open, and neither idle exit nor
  idle shutdown counts it.
- **Gaps** are the times the service doesn't run. A paired machine's never stops for being
  idle, and starts with the machine; a native Windows worker starts only when someone signs
  in. This PC's exits 30 minutes after Threadgarden was quit with no work left (unless
  phones may connect).
- **Protocol.** `machine.history` answers with one entry per minute, null where nothing was
  recorded: `{ from, ram: [], cpu: [], disk: [] }`, about 13 KB. Read-only and open to paired
  devices, like `machine.stats`. Behind a new capability `machine-history`, which a service
  without a database doesn't have. `PROTOCOL_VERSION` stays 17, whose note in `version.ts`
  gains them. The phone core lists every method (`src-tauri/core/src/methods.rs`, and the
  fixture `core-answers/methods.json`).

---

# Part 2: the Machines window

```
┌ Machines   [ Last hour | Last 24 hours ]                                            × ┐
├────────────────────────────┬──────────────────────────────────────────────────────────┤
│ Machine        RAM   CPU   │ ▣ Ubuntu PC   Ubuntu · up 6 days                Settings │
│ ⠿ 🖥 This PC    48%   12%   │ RAM 91%  29.1 of 32 GB · highest 99% at 03:41             │
│ ⠿ ▣ Ubuntu PC  91%   37%   │   100% ┤- - - - - - - - - - - - - - - - - - - - - - - 90%  │
│ ⠿ ⌂ Studio     35%    4%   │    50% ┤▁▁▁▂▂▂▂▃▃▃▃▄▄▄▄▄▅▅▅▆▆▆▇▇                          │
│ ⠿ ▭ Laptop     Off         │     0% ┴──18:00────────00:00────────06:00────────12:00──  │
│                            │ CPU 37%  of 16 cores · average 22%                        │
│                            │   (the same graph)                                       │
│                            │ Disk 52% · 446 GB free    Ping 4 ms    Agents working 4   │
└────────────────────────────┴──────────────────────────────────────────────────────────┘
```

A dialog. A click on a machine, on "+N", on Connection or on Power now opens it, on that
machine, in place of Settings → Machines. Its **Settings** button leads there.

Two more ways in, for a bar with none of those on it *(my call)*: a "Machines" command in
the Ctrl/Cmd+K switcher, beside Usage and Analytics, and a "History" button on a machine's
page in Settings → Machines. The window then takes the place of Settings.

- **The list** has every machine, in the user's order. One that isn't on shows its state
  (`machineState`) in place of figures. Arrow keys move the selection.
- **The range** starts at the last 24 hours and is remembered while the app runs.
- **The graphs**: RAM and CPU, one line each in the Analytics charts' blue with a faint fill,
  0 to 100 %, a dashed line at 90 %, clock times below. Built as `WeeklyGraph` is, in SVG by
  hand. The hour draws every minute. The day draws 5-minute steps, the highest RAM and the
  average CPU of each. Up to 2 missing minutes are bridged; a longer gap breaks the line.
- **Hover**: one crosshair across both graphs, with the time and both figures. The arrow
  keys move it too. Beside each title stand the highest RAM with its time, and the average
  CPU, of the range; a screen reader gets the same as a sentence.
- **Below**: disk, ping (not for This PC; measured while the window is open), agents working.

**Where the points come from.** On opening, and whenever a machine connects while it is open,
the app asks `machine.history`. From then on the 5-second readings extend it, combined per
minute as the service does. The app combines those from its start for every machine, so a
machine without a record still has what was seen. Times are shown by this PC's clock: the
difference to the machine's is known from its last reading.

**What it says when there is less:**

| State | It shows |
|---|---|
| an older service | what the app saw, and "Readings since 14:05. Update Threadgarden on ‹machine› to see the whole day." |
| off or unreachable | what the app saw before, and "Its own record comes back with it." |
| nothing yet | "No readings yet." |
| the request failed | what the app saw, and "Couldn't load the last day." with Try again |

## The machine order

- Drag a machine in the window's list (pointer events). Without the mouse: Alt+↑ ↓ on the
  selected row, or Move up / Move down in its right-click menu.
- Stored in `uiState` as `machines.order`, a list of ids, by each desktop for itself, as its
  tabs are. `MachinesState.list` applies it: the machines in it first, then the others as
  today (This PC, then the service's order). The phone has no way to set one and stays as
  it is.
- So it holds wherever that list is shown: the bar, the window, the left column's groups
  (which today put This PC first by themselves), Settings → Machines, New chat, Move chat.
  The Limits chips keep their order: they are accounts, not machines.
- **This PC is no longer always first.** Code that takes the first machine to mean This PC
  must ask for `machines.local` instead (`MachinesSettings` falls back to `listed[0]`).
  Default icons go on following the service's order, so nobody's icon changes.

---

# Tests and docs

**Part 1**

- App, unit: what is stored (defaults, broken parts, unknown and new items, a change before
  the read, a failed read); what gives way at which width, as a function of measured widths;
  the "+N" chip's worst figure; the steadiness rules; ping, counts, spend and forecast from
  given data; RAM in the heading with and without Machines on the bar.
- App, components: dragging left to right and back, Escape, no click after a drag; the menu;
  the Settings page with mouse and keyboard.
- Service: the minute's figures with a fake clock and sources, the early write, the pruning
  (and a clock that is wrong for a while), the method, the capability with and without a
  database, and that idle exit and idle shutdown don't see it. Two test files list all
  capabilities.
- End to end (`e2e/bars.spec.ts`): the bar stays tidy at both sizes with everything on; an
  item dragged to the other side is still there after a reload. Its tests of the running
  agents must put that item on the bar first.
- Tests that render `AgentsStrip` for the limits, processes or Stop all work move to the bar.

**Part 2**

- App: the order everywhere it is shown, This PC in the middle, icons unchanged; joining the
  record with live readings; gaps, clock differences and every row of the table above; the
  graphs' points and hover.
- App: every way into the window, and between it and Settings.
- End to end: open the window from the bar, change the order, see it on the bar.

**Docs**, each with its part: `docs/architecture.md` (Running agents strip, Moving tabs and
chips, Machine usage), `docs/release-checklist.md` (moving chips), the README's machines line
and pictures (from the mock build only), and a `Website:` line in each pull request.

# Left to the builder

File and component names. How the bar is measured, as long as no wrong arrangement is ever
painted. The ghost's look, exact sizes, icons (Lucide, as the sketch) and spacing. The shape
of `bottomBar`'s value. How the hover cards are built (`ui/tooltip` fits). Where the minute
combining lives so that the service and the app do it alike. How the window lays itself out
when it is narrow.
