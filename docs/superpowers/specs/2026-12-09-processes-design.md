# Processes: run a project's dev servers and scripts from Threadgarden

Design, 2026-12-09. Asked by the owner the same day (vault: To decide → "Start processes Threadgarden owns"): "a 'play' button like VS Code or Zed does when you open the file", and "if we could detect package.json (and other configs for different projects) can we put some icon top right and clicking it open some dialog for starting stopping and managing these runnable processes". Shaped with the owner in conversation; the owner approved each part and picked the approach.

## Intent

The owner wants to start a project's **dev server** (and similar scripts) without a terminal, with **Threadgarden holding the process**: it keeps running while chats come and go, on whichever machine the project lives, and the owner can see at a glance what's running, read its output, restart and stop it. Claude stays out of it unless the owner hands output over.

## Goals

- **Find what can run** in a chat's folder: scripts from `package.json`, Makefile targets, `justfile` recipes, `deno.json` tasks, `Cargo.toml` (run, build, test), `pyproject.toml` scripts. Plus **saved commands** the owner adds per project (owner's ask), e.g. `compose` → `docker compose up`.
- **A green ▶ in the editor gutter** beside each runnable entry in an open `package.json`, Makefile, `justfile` or `deno.json`, like VS Code and Zed.
- **A Processes button** in the chat header beside Activity, Files and Git, opening a **Processes side panel**: what's running, the detected scripts, the saved commands, with start, restart and stop.
- **Output as a tab** in the chat's tab row (the owner's pick of approaches): a **▶ dev** tab beside file and diff tabs, a live terminal you can type into, which Side by side can put next to the chat.
- **An indicator in the bottom strip** (owner's ask): "▶ 2 processes" while anything runs on any connected machine, opening a list of them across machines with restart and stop.
- **Hand output to Claude only on request** (owner's choice): select lines and **Add to chat** (Alt+K, as in the editor), or **Add recent output**. Either drops the text into the composer, unsent.
- **The phone:** the panel, the output tab, start, stop, restart, reading output, and an indicator.

## Non-goals

- Claude starting processes or reading their output on its own. (Since 0.17.2 Claude may list the panel and edit its saved commands and their order: `2026-12-14-claude-processes-followups-design.md`.)
- Reaching a server on another machine from This PC: that's the separate "Port forwarding" item in the vault.
- Starting processes automatically: not at app start, not after a service restart, not when a chat opens.
- A general terminal panel; `!` already covers one-off commands in a chat.
- ▶ in the gutter on the phone.
- Process groups, dependencies between processes ("start db, then api"), environment editors, `.env` handling beyond what the shell and the script already do.
- Detecting scripts in every subfolder of a monorepo. Detection reads the chat's folder only; a nested `package.json` gets its ▶ when opened.

## Anti-goals

- **A process that ends without the owner knowing.** A crash stays listed in red until dismissed; a service restart shows "Stopped by restart".
- **An orphan.** Stopping a process stops everything it started (a `pnpm dev` that spawned `vite` must not leave `vite` holding the port).
- **Stop all work killing the dev server.** Stop all work stops agents only; processes have their own stop.
- **Twins.** One run per script per folder; ▶ on a running one shows it, never starts a second.
- **Claude seeing output the owner didn't hand over.**

## Approaches

1. **Service-held PTY processes, panel for control, output as a tab (chosen by the owner).** The service on the project's machine holds each process in a PTY, reusing the `!` machinery (`node-pty`, `PtyRun`'s coalescing and rate limits). The panel lists and controls; output opens as a tab in the chat's tab row, full width and splittable beside the chat, as the Git panel opens diffs as tabs.
2. Everything in the side panel (list above, output below). One place, but the panel is narrow: dev-server logs wrap badly and can't sit beside the chat at a useful size.
3. A dialog with the list and output (the owner's first wording). Roomy, but it covers the chat, so the owner can't watch the server while talking to Claude, and no other manager in the app is a dialog.

Not considered further: running processes from the desktop's Rust side (This PC only, and they'd die with the app, which defeats "Threadgarden holds it"); plain pipes instead of a PTY (no colours, no input; dev servers change behaviour without a TTY, and node-pty is already there).

## Decided

### What a process is

- **A process belongs to a folder on a machine, not to a chat.** Its identity is the machine, its **run folder** (an absolute, normalised path), and its **entry**: a detected script (source file + name) or a saved command (its id). Every chat whose folder holds that run folder sees it; ending, moving or deleting a chat never touches it.
- **The run folder** is the folder of the file it came from: the chat's folder for detected scripts and saved commands; a nested `package.json`'s own folder when started from its ▶.
- **Where the panel shows it:** a chat's Processes panel shows processes whose run folder is the chat's folder or below it. Worktrees are their own folders: a dev server started in a worktree chat shows in that worktree's chats, not the main checkout's.
- **One run per entry per run folder.** Starting one that runs focuses its output instead.
- **Held by the service** on that machine, under a service-wide owner (a `ProcessManager` built in `main.ts` beside `ChatFiles`), not a `LiveSession`. It runs in a fresh PTY in the run folder with the service's environment, through the same shell `!` uses (`shell-line.ts`).
- **Commands come from the service, not the client.** For a detected script the client sends the run folder, the source file and the name; the service reads the file and builds the command itself. Only saved commands carry a command line from the client (stored by the service on save), the same trust as `!`.

### Detection

Read from the chat's folder only, re-read when the panel opens and when one of the files changes (through the existing file watching). Each detected entry has a source, a name, the command it runs, and the line it sits on (for ▶).

- **`package.json` `scripts`:** run with the project's package manager: the `packageManager` field first, else by lock file (`pnpm-lock.yaml` → pnpm, `yarn.lock` → yarn, `bun.lock`/`bun.lockb` → bun), else npm. Command: `<pm> run <name>`.
- **Makefile** (`Makefile`, `makefile`, `GNUmakefile`): explicit targets at the start of a line, not special (`.PHONY`, `.DEFAULT`…), not pattern rules (`%`), not variable assignments. Command: `make <target>`.
- **`justfile`:** recipes, not private ones (leading `_` or `[private]`). Command: `just <recipe>`.
- **`deno.json` / `deno.jsonc` `tasks`:** `deno task <name>`.
- **`Cargo.toml`:** `cargo run` (when there's a binary: `[[bin]]` or `src/main.rs`), `cargo build`, `cargo test`.
- **`pyproject.toml`:** only entries whose command is unambiguous. *Builder's call* which tables qualify (e.g. `[tool.pdm.scripts]` → `pdm run <name>`, `[tool.poe.tasks]` → `poe <name>`; `[project.scripts]` via `uv run <name>` only when `uv.lock` exists). Anything unclear is left out; a saved command covers it.
- A file that fails to parse is skipped with a quiet note in the panel ("Couldn't read Makefile"); it never blocks the others.

### Saved commands (owner's ask)

- **+ Add command** in the panel: a **name** and a **command line**, saved per project folder on that machine (the chat's folder). Edit and Delete on each. They run in the chat's folder.
- Stored by the service in SQLite (a new table, as `FILE_TABLES` is added in `files/store.ts`), so every device sees the same list.
- Names are unique within a folder; deleting a running one asks to stop it first.

### Running, stopping, output

- **Start (▶).** **Stop (■)** sends Ctrl+C, then ends the process **tree** if it's still alive a few seconds later: on Unix, signal the PTY's process group (the shell is a session leader), then SIGKILL; on Windows, end the tree (`taskkill /T`). **Restart (⟳)** is Stop, then Start, once the old one has ended.
- **Input:** any connected device showing the output can type into it, as with `!`.
- **Output:** the service keeps the last ~1 MB per process (more than `!`'s 256 KB: dev servers run for hours) and streams new output to every client, with the same offset scheme and gap recovery as `shell.output`. A finished run keeps its output until it's started again or dismissed.
- **Ports:** when output prints an address like `http://localhost:5173` (ANSI stripped; localhost, 127.0.0.1, 0.0.0.0, `[::1]` or a LAN address), the process gets that port, shown on its rows and as a link. On This PC, and on a WSL worker of This PC (WSL forwards localhost), the link opens in the browser. *My call:* on another machine it's shown as text with the port, since reaching it is the port-forwarding item.
- **States:** running, stopping, exited (code), stopped (by the owner), stopped by restart. Exited with a non-zero code shows in red until dismissed or started again; exit 0 and stopped ones show quietly.
- **Service shutdown** ends every process (a `step(...)` in `main.ts`'s close). Each run's record (entry, run folder, start time, state, last port) is kept in SQLite, so after a restart the ones that were running show **Stopped by restart** with ▶, along with their last output if the builder keeps it (*builder's call*; the record alone is required).
- **The service stays up while a process runs** (from the intent: Threadgarden holds it). A running process counts as activity for the desktop service's idle exit (`IDLE_EXIT_MS` in `main.ts`), so closing the window or quitting to the tray leaves the dev server running until it's stopped. *My call.*
- **A running process keeps a headless machine awake** (owner's choice, 2026-12-09). `IdleMonitor` (`power/idle.ts`) counts any running process as busy, so the idle power-off waits until every process has ended or been stopped. Its comment that background shells don't count stays true for `!`-style shells and Claude's own background shells; it gains a `processes` input. Wherever the power settings explain what counts as busy, running processes are named.
- **Machine update:** the update confirmation names running processes ("2 processes will stop too."), as it does for `/loop`s. `UpdateStartResult` gains an optional `processes` count, and running processes count as busy for the confirm.
- **Everything else that ends This PC's service names them too** (*my call*, consistent with the update): Quit completely, Restart service, and This PC's own app update (`ServiceDialogs.svelte`, `updates.svelte.ts`) add "‹n› processes will stop." when any run, from the local `processes.all`.
- **Move chat:** unaffected (processes aren't the chat's).

### The app

**The Processes button** in the chat header, beside Activity, Files and Git:

- Shown when the chat's folder has anything runnable, saved or running; the header's ⋯ menu always has **Show processes**, so a saved command can be added in a folder with nothing detected.
- A small dot on it while a process in this folder runs and the panel is hidden (as Activity's working dot).
- It's a fourth side panel: `SidePanel` gains `'processes'`, remembered per chat like the others, mutually exclusive with them. *Builder's call:* a free shortcut, listed in the shortcuts dialog.
- On a machine without the `processes` capability: disabled with "Update Threadgarden on ‹machine› for Processes."; on an away machine the panel shows only "‹machine› is off." (*my call:* no last-known lists, so the away copy doesn't change).

**The Processes panel**, top to bottom:

```
 Processes                                   
 [ Filter ]
 RUNNING
  ● dev                                ⟳ ■
    :5173 · 12m · pnpm run dev
 FINISHED
  ✕ test                               ▶ ✕
    exited 1 · 2m ago
 SAVED
  ▶ compose    docker compose up       ✎ 🗑
  + Add command
 PACKAGE.JSON
  ▶ build
  ▶ lint
  ▶ tauri
 MAKEFILE
  ▶ release
```

- Clicking a row (or ▶) opens its output tab. Running rows show uptime and port; ✕ dismisses a finished run.
- Running holds only what runs. An ended run moves to Finished, and its script is back in its file's list.
- The filter keeps the rows with every word typed, in all sections (a saved command's command line counts too); Esc clears it.
- Processes started from a nested `package.json` show under Running with their folder relative to the chat's.

**The output tab** (a new tab kind `process` in `workspaces.svelte.ts`, id from the process identity, kept across restarts like file tabs):

```
 ▶ dev · pnpm run dev · ~/projects/threadgarden · This PC · 12m · :5173 ↗   [⟳] [■] [Add recent output]
 ┌───────────────────────────────────────────────────────────────────────────────────────┐
 │ VITE v6.0.3  ready in 412 ms                                                          │
 │ ➜  Local:   http://localhost:5173/                                                    │
 └───────────────────────────────────────────────────────────────────────────────────────┘
```

- An xterm terminal, themed like `!` blocks (reuse `ShellBlock`'s setup and `shell-theme.ts`), fitting the tab.
- When the process has ended: its last output, the exit line, and **Start again**.
- Closing the tab never stops the process.
- Opened in another chat of the same folder, it's the same process and output.

**Handing output to Claude** (owner's choice):

- **Add to chat** (Alt+K, and in the terminal's right-click menu) adds the selected terminal text.
- **Add recent output** adds the last screenful, at most 200 lines (`SNIPPET_MAX_LINES`).
- Both strip ANSI and land in the composer as a snippet badge (`[dev output · 40 lines]`), unsent, through the existing `addToChat` → `composer.addSnippet` path. This needs a snippet kind for process output beside `FileSnippet` (`packages/protocol/src/snippets.ts`), wrapped on send so Claude reads it as quoted output of `‹command›` in `‹folder›`, and parsed back into a badge in history like file snippets.

**▶ in the editor:**

- A gutter between the line numbers and the fold arrows (the `hunk-actions.ts` pattern: a `GutterMarker` with a button) on files named `package.json`, `Makefile`/`makefile`/`GNUmakefile`, `justfile`, `deno.json(c)`, beside each runnable entry's line.
- The lines come from the same detection, done on the service for that file's folder, so the editor and the panel agree, and refreshed after a save.
- A quiet outline ▷, solid green on hover. A running entry's marker is a solid green ▶; clicking it opens its output tab. Hover: "Run ‹name›" / "‹name› is running: show output".
- Shown in file tabs only, not diffs; not on the phone.

**The bottom-strip indicator** (owner's ask), in `AgentsStrip.svelte` before the usage meter:

- "▶ N processes" while any process runs on any connected machine; also shown (red) while a crashed run waits to be dismissed. Hidden otherwise.
- Clicking opens a popover listing them across machines: name, project, machine (when several are paired), uptime, port, ⟳ ■, and ✕ for finished ones. Clicking a row opens a chat of that folder (the most recent one, as the strip opens chats) with the output tab focused. *Builder's call* what happens when no chat of that folder exists (e.g. open the project's newest chat, or show the output in the popover's own view).
- Fed by a service-wide list the app subscribes to per connected machine (like `AgentsState`'s feeds).

**Phone:**

- The Processes panel opens as the drawer the other panels use; the output tab works in the phone's single tab row; Add to chat uses the tab's button.
- No bottom strip on the phone: *builder's call* where its indicator sits in `PhoneShell` (e.g. a row on the home screen with the same list).

### Protocol

- **Protocol stays 17.** Additive methods under a new capability, `processes`, advertised only when the PTY loaded (as `shell`). The Rust core refuses them (`REFUSED` in `core/src/methods.rs`, regenerated `methods.json`; `core-contract.test.ts` stays green). An older machine gets "Not supported on ‹machine›. Update Threadgarden there." through the existing `METHOD_NOT_FOUND` mapping.
- **Methods** (names binding, field details to the builder). They take a `cwd` (the chat's folder or a run folder), checked by the service to be an existing directory the service already knows as a project folder or below one:
  - `processes.list { cwd }` → detected entries (with source, name, command, line), saved commands, and the runs under `cwd`.
  - `processes.detect { file }` → the entries of one config file, with lines, for ▶.
  - `processes.all` → every run on the machine, for the indicator.
  - `processes.start { cwd, entry }` + size; `processes.input`, `processes.resize`, `processes.stop`, `processes.restart`, `processes.dismiss { runId }`; `processes.get { runId }` → the run and its output tail (for gaps and first open).
  - `processes.saveCommand { cwd, id?, name, command }`, `processes.deleteCommand { cwd, id }`.
- **Events:** `process.run` (a run's state changed, port found) goes to every client, as `shell.run` does. `process.output` (`runId`, `offset`, `data`) goes **only to clients watching that run** (*my call:* dev servers print for hours, and the phone shouldn't receive output it isn't showing): `processes.get { runId }` starts watching and returns the tail, `processes.unwatch { runId }` stops, and a closed connection drops its watches.
- **Gating:** the app calls `processes.*` only on machines whose `hello` lists the capability; never on the phone's own core.
- **Errors:** `PROCESS_UNSUPPORTED`, `PROCESS_NOT_FOUND`, `PROCESS_NOT_RUNNING`, `PROCESS_FAILED` (spawn failed, with the message), `ENTRY_GONE` (the script vanished from its file), `NAME_TAKEN`.

## Constraints

- Reuse, don't fork, the `!` machinery: the PTY factory, shell line, output coalescing, rate limiting and the `ShellOutput` client class. Where `PtyRun` is chat-shaped (transcript, `sessionId`, `onEnd` appending to the chat), extract the shared core rather than copying it.
- Keystrokes forwarded to a process are never logged or stored (the `!` rule).
- The panel and detection never slow the chat: detection is cached per folder and refreshed on change; `processes.all` is one small list.
- Tests follow the repo's patterns: detection parsers as unit tests with fixtures; the manager with a fake PTY (as `PtyRun`'s tests); handlers; protocol schema lists (`schemas.test.ts`); component tests for the panel, tab, gutter and indicator; the e2e mock service gains processes.

## Left to the builder

The exact protocol fields; the shortcut; the pyproject tables; whether last output survives a service restart; the phone indicator's place; what the indicator does for a folder with no chat; the gutter's exact visuals; copy beyond what's quoted here.
