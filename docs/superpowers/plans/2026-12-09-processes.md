# Processes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run a project's dev servers and scripts from Threadgarden: detected scripts and saved commands, held by the service on the project's machine, with a Processes panel, an output tab, a ▶ gutter, a bottom-strip indicator, and the phone.

**Architecture:** A service-wide `ProcessManager` (beside `ChatFiles` in `main.ts`) holds each process in a PTY. It is built on a `PtyCore` extracted from `!`'s `PtyRun`. It's keyed by run folder + entry, persists saved commands and the last run record in SQLite, broadcasts `process.run` and sends `process.output` only to watching connections. The app keeps a `ProcessesState` per machine scope. It renders a fourth side panel, a `process` tab kind with an xterm, a CodeMirror run gutter, and an indicator that reads every scope's runs.

**Tech Stack:** TypeScript, zod (protocol), Node + `node:sqlite` + `@lydell/node-pty` (service), Svelte 5 + SvelteKit + `@xterm/xterm` + CodeMirror 6 (app), vitest, Playwright, the Rust phone core (`apps/desktop/src-tauri/core`).

**Spec:** `docs/superpowers/specs/2026-12-09-processes-design.md`. Read it before any task. This plan decides names and seams; the spec decides behaviour and copy.

## Global Constraints

- **Protocol stays 17.** Everything is additive behind the capability `processes`, advertised only when the PTY module loaded (as `shell`, `main.ts:377-379`).
- The phone core refuses every `processes.*` method: add them to `REFUSED` in `apps/desktop/src-tauri/core/src/methods.rs` and regenerate `methods.json` with `THREADGARDEN_WRITE_FIXTURES=1 cargo test --test contract` (in `apps/desktop/src-tauri/core`). `packages/protocol/test/core-contract.test.ts` must stay green.
- Keystrokes sent to a process (`processes.input`) are never logged or stored. Every failure is a `ServiceError`, and no message mentions `data` (the rule in `server/handlers/shell.ts`).
- Output kept per process: **1 MB**, `PROCESS_SCROLLBACK_CHARS = 1_048_576`.
- One run per entry per run folder. A start of a running entry returns that run; it never starts a second.
- Stop: Ctrl+C, then after `SHELL_STOP_GRACE_MS`, end the process **tree**: SIGTERM to the PTY's session, then SIGKILL after a further grace. On Windows, `taskkill /T /F`.
- **Copy, verbatim from the spec:**
  - "Update Threadgarden on ‹machine› for Processes."
  - "‹machine› is off."
  - "Couldn't read ‹file›"
  - "Stopped by restart"
  - "Run ‹name›" / "‹name› is running: show output"
  - "▶ N processes"
  - "‹n› processes will stop too." (machine update) / "‹n› processes will stop." (quit, restart, self-update)
  - "Add recent output", "Start again", "+ Add command", "Show processes"
- Made-up machine names only in tests and docs (`wobble`, `wobbletron`). The owner's privacy guard blocks real ones.
- No Claude attribution in commits.
- Run before every commit: the touched package's `pnpm --filter <pkg> test`, then `pnpm typecheck` and `pnpm lint` at the root.

## Review Focus

1. **Script names with shell characters** (`"build && rm -rf x"`, `"a;b"`, quotes, spaces as keys in `package.json`). Expected: they are left out of detection, never run through a shell. Test in Task 4.
2. **Double Start** (two clicks, or two devices at once). Expected: exactly one run, and both callers get it. Test in Task 6.
3. **A process that dies at once** (a missing binary, `exit 1`). Expected: ended with its code, its output kept, shown red, and Start again works. Test in Task 6.
4. **The service stops while a process runs, or crashes.** Expected: after start-up it's listed as ended with reason `restart`, never as running. Test in Task 6.
5. **Two devices watching one run, one disconnects.** Expected: the other keeps getting output, and a connection that never watched gets none. Test in Task 6.

---

### Task 1: Protocol — schemas, methods, events, phone core

**Files:**
- Create: `packages/protocol/src/processes.ts`, `packages/protocol/test/processes.test.ts`
- Modify: `packages/protocol/src/index.ts` (export), `packages/protocol/src/methods.ts` (a block after the files block), `packages/protocol/src/events.ts`, `packages/protocol/src/update.ts` (`UpdateStartResultSchema` gains `processes: z.number().int().positive().optional()` on the `started:false` branch), `packages/protocol/test/schemas.test.ts` (method and event lists), `apps/desktop/src-tauri/core/src/methods.rs` (`REFUSED`), the core's `methods.json`

**Interfaces:**
- Produces (all exported from `@threadgarden/protocol`):
  - `PROCESSES_CAPABILITY = 'processes'`.
  - `PROCESS_ERRORS = { unsupported: 'PROCESS_UNSUPPORTED', notFound: 'PROCESS_NOT_FOUND', notRunning: 'PROCESS_NOT_RUNNING', failed: 'PROCESS_FAILED', entryGone: 'ENTRY_GONE', nameTaken: 'NAME_TAKEN' } as const`.
  - `PROCESS_SCROLLBACK_CHARS = 1_048_576`, `PROCESS_NAME_MAX = 64`, `PROCESS_CONFIG_FILES = ['package.json','Makefile','makefile','GNUmakefile','justfile','deno.json','deno.jsonc','Cargo.toml','pyproject.toml'] as const`.
  - `ProcessSourceSchema = z.enum(['npm','make','just','deno','cargo','python'])`.
  - `ScriptEntrySchema = { kind:'script', source, file: string /* a PROCESS_CONFIG_FILES name */, name, command, line?: int≥1 }`.
  - `SavedCommandSchema = { kind:'saved', id, name (1..PROCESS_NAME_MAX, trimmed), command (1..SHELL_COMMAND_MAX, trimmed) }`.
  - `ProcessEntrySchema = discriminatedUnion('kind', [ScriptEntry, SavedCommand])`.
  - `EntryRefSchema = discriminatedUnion('kind', [{kind:'script', file, name}, {kind:'saved', id}])`.
  - `ProcessRunSchema`:
    - `runId`, `key` (opaque, stable per run folder + entry), `name`, `command`;
    - `runFolder` (absolute), `entry: EntryRef`, `cols`, `rows`, `startedAt`;
    - `state: 'running'|'stopping'|'ended'`, `endedAt?`, `exitCode?: int|null`, `endReason?: 'exit'|'stopped'|'restart'`;
    - `port?: int`, `url?: string`.
  - `ProcessListSchema = { entries: ProcessEntry[], notes: {file, message}[], runs: (ProcessRun & { folder: string /* run folder relative to the chat's, '' itself, '/' separators */ })[] }`.
  - `ProcessViewSchema = { run, output, offset }` (as `ShellViewSchema`).
  - **Methods**. All are open to paired devices. `sessionId` resolves the chat's folder, as `files.*` do; `folder` is a `FilePathSchema` relative to it.
    - `processes.list {sessionId} → ProcessList`
    - `processes.detect {sessionId, path} → {entries: ScriptEntry[]}`
    - `processes.all {} → {runs: ProcessRun[]}`
    - `processes.start {sessionId, folder, entry: EntryRef} & ShellSize → ProcessRun`
    - `processes.input {runId, data ≤ SHELL_INPUT_MAX} → {}`
    - `processes.resize {runId} & ShellSize → {}`
    - `processes.stop {runId} → {}`
    - `processes.restart {runId} & ShellSize → ProcessRun`
    - `processes.dismiss {runId} → {}`
    - `processes.get {runId} → ProcessView` (also starts watching for this connection)
    - `processes.unwatch {runId} → {}`
    - `processes.saveCommand {sessionId, id?, name, command} → SavedCommand`
    - `processes.deleteCommand {sessionId, id} → {}`
  - **Events:**
    - `'process.run': ProcessRunSchema`
    - `'process.output': {runId, offset ≥0, data}`
    - `'processes.changed': {}` (saved commands changed, or a run was dismissed)

- [ ] **Step 1: Write failing tests** in `processes.test.ts`:
  - `EntryRefSchema` rejects `{kind:'script', file:'../x', name:'a'}` (file must be one of `PROCESS_CONFIG_FILES`);
  - `SavedCommandSchema` trims and rejects an empty name and a 65-char name;
  - `ProcessRunSchema` round-trips a run with `endReason:'restart'`;
  - `UpdateStartResultSchema.parse({started:false,busy:1,processes:2})` keeps `processes`.
  - Add the 13 methods and 3 events to `schemas.test.ts`'s lists.
- [ ] **Step 2:** `pnpm --filter @threadgarden/protocol test`. Expected: FAIL (missing exports).
- [ ] **Step 3:** Implement the schemas, methods and events. Add the 13 methods to `REFUSED` under a `// processes: the phone's own core holds none` comment, and regenerate `methods.json`.
- [ ] **Step 4:** `pnpm --filter @threadgarden/protocol test` and, in `apps/desktop/src-tauri/core`, `cargo test --test contract`. Expected: PASS, and `core-contract.test.ts` green.
- [ ] **Step 5:** Commit `feat(protocol): processes methods and events`.

### Task 2: Protocol — process output snippets

**Files:**
- Modify: `packages/protocol/src/snippets.ts`
- Test: `packages/protocol/test/snippets.test.ts`

**Interfaces:**
- Produces:
  - `OutputSnippet = { kind: 'output'; name: string; command: string; folder: string; text: string }`.
  - `Snippet = FileSnippet | OutputSnippet`.
  - `isOutputSnippet(s: Snippet): s is OutputSnippet`.
  - `wrapSnippet(id, s: Snippet)`.
  - `snippetBlocks(text)` returns both kinds, in order (`SnippetBlock.snippet: Snippet`).
  - `snippetIdFits(id, text)` checks both closing markers.
- Wire format of an output snippet:
  ```
  <process_output id="ab12">
  dev · pnpm run dev · apps/desktop
  ```text
  …output…
  ```
  </process_output id="ab12">
  ```
  The head is `name · command`, plus ` · folder` when `folder` isn't empty. The fence is longer than any backtick run in the text, as in `snippetBody`. The text has ANSI already stripped by the caller.

- [ ] **Step 1: Failing tests:**
  - `snippetBlocks(wrapSnippet('ab12', out))` gives back `out`, with and without a folder;
  - a message holding a `file_lines` and a `process_output` block returns both, in order;
  - an output text containing ```` ``` ```` round-trips;
  - a malformed `process_output` block (no fence) is skipped.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. `FileSnippet` stays shape-compatible: no `kind` field, so stored drafts and history still parse.
- [ ] **Step 4:** Run the protocol tests, then `pnpm typecheck`, and fix the narrowing errors in `apps/desktop` consumers of `snippetBlocks`/`FileSnippet` by narrowing with `isOutputSnippet`. This changes types only; the badge behaviour comes in Task 10.
- [ ] **Step 5:** Commit `feat(protocol): process output snippets`.

### Task 3: Service — `PtyCore` extracted from `PtyRun`, and `killTree`

**Files:**
- Create: `packages/service/src/shell/pty-core.ts`, `packages/service/src/shell/kill-tree.ts`, `packages/service/test/shell/kill-tree.test.ts`, `packages/service/test/shell/pty-core.test.ts`
- Modify: `packages/service/src/shell/run.ts` (built on `PtyCore`; public API unchanged)

**Interfaces:**
- Produces:
  ```ts
  // pty-core.ts
  export type PtyCoreInit = { command: string; cwd: string; cols: number; rows: number;
    env: Record<string, string | undefined>; scrollbackChars: number };
  export type PtyCoreDeps = { pty: PtyFactory; line: (c: string) => ShellLine; now(): number; timers: Timers;
    onChunk(offset: number, data: string): void;   // coalesced, rate-limited, ≤ SHELL_CHUNK_MAX_CHARS
    onRaw?(data: string): void;                    // every byte as it came (PtyRun's transcript)
    onExit(exitCode: number | null, reason: 'exit' | 'stopped' | 'killed'): void;
    /** Second and final stop step; default: today's pty.kill() then pty.kill('SIGKILL'). */
    terminate?(pty: PtyProcess, final: boolean): void };
  export class PtyCore { readonly pid: number; running: boolean; view(): { output: string; offset: number };
    write(d: string): void; resize(c: number, r: number): void; stop(): void; kill(): void }
  // kill-tree.ts
  export type KillTreeEnv = { platform: NodeJS.Platform; signal(pid: number, sig: NodeJS.Signals): void;
    run(file: string, args: string[]): void };
  export const terminateTree: (pid: number, final: boolean, env: KillTreeEnv) => void;
  export const killTreeEnv: () => KillTreeEnv; // real: process.kill, spawn detached+ignored
  ```
- `terminateTree` behaviour:
  - Unix: `signal(-pid, final ? 'SIGKILL' : 'SIGTERM')` (errors ignored), then `run('pkill', [final ? '-KILL' : '-TERM', '-s', String(pid)])`.
  - Windows: `final` only, `run('taskkill', ['/PID', String(pid), '/T', '/F'])`.

- [ ] **Step 1: Failing tests:**
  - `kill-tree.test.ts`:
    - linux non-final calls `signal(-42,'SIGTERM')` and runs `pkill -TERM -s 42`;
    - final uses `SIGKILL`/`-KILL`;
    - win32 final runs `taskkill /PID 42 /T /F`, and non-final does nothing;
    - a throwing `signal` still runs pkill.
  - `pty-core.test.ts`:
    - with `fakePtyFactory`, `scrollbackChars: 10` keeps the last 10 chars at a line start;
    - `terminate` is called with `final=false` after `SHELL_STOP_GRACE_MS` and `final=true` after a second grace;
    - `onExit` gets `'stopped'` after `stop()`.
- [ ] **Step 2:** Run `pnpm --filter @threadgarden/service exec vitest run test/shell`. Expected: the new tests FAIL.
- [ ] **Step 3:** Move spawn, env, coalescing, rate limit, scrollback and the stop sequence out of `PtyRun` into `PtyCore`. `PtyRun` keeps `ShellRun`, its `shell.*` events, `markAppended` and the transcript (via `onRaw`). `!` keeps its default terminate; only processes pass `terminateTree`.
- [ ] **Step 4:** Run the shell tests. Expected: PASS, with `run.test.ts` untouched and green.
- [ ] **Step 5:** Commit `refactor(service): PtyCore under ! runs; killTree for process trees`.

### Task 4: Service — detection

**Files:**
- Create: `packages/service/src/processes/detect.ts`, `packages/service/test/processes/detect.test.ts` (fixtures written to a temp dir in the test)

**Interfaces:**
- Consumes: `ScriptEntry`, `PROCESS_CONFIG_FILES` (Task 1).
- Produces:
  ```ts
  export type Detected = { entries: ScriptEntry[]; notes: { file: string; message: string }[] };
  export const detectFolder: (dir: string) => Promise<Detected>;            // every config file in dir
  export const detectFile: (dir: string, file: string) => Promise<ScriptEntry[]>; // one file, with lines
  export const packageManager: (dir: string, pkg: unknown) => Promise<'pnpm'|'yarn'|'bun'|'npm'>;
  export const SAFE_NAME: RegExp; // /^[\w@:./+-]+$/ — names outside it are left out
  ```
- Rules, as in the spec's Detection section:
  - Lines are 1-based, the line where the key or target starts.
  - Results are cached per file by `mtimeMs` and size.
  - A parse failure adds the note "Couldn't read ‹file›".
  - `pyproject.toml`:
    - `[tool.pdm.scripts]` runs as `pdm run <name>`;
    - `[tool.poe.tasks]` runs as `poe <name>`;
    - `[project.scripts]` runs as `uv run <name>`, only when `uv.lock` exists.
  - TOML is read with the smallest correct approach. If no TOML parser is in the service's dependencies yet, use a line scanner for table headers and `key =` lines only. Don't add a dependency for this.

- [ ] **Step 1: Failing tests**, one per rule:
  - **package.json:**
    - `{"scripts":{"dev":"vite","build":"vite build"}}` with `pnpm-lock.yaml` gives `pnpm run dev` at line 1 of a one-line file. Use a pretty-printed file for the line test: `dev` at line 3.
    - `packageManager: "yarn@4"` beats a `pnpm-lock.yaml`.
    - No lock file means npm.
    - A key `"a && b"` is left out (Review Focus 1).
    - Invalid JSON gives the note `Couldn't read package.json` and no entries.
  - **Makefile:** `.PHONY: x`, `%.o: %.c`, `VAR := 1` and `build: deps` give only `build`, run as `make build`.
  - **justfile:** `_hidden:`, `[private]\nsecret:` and `serve port="8080":` give only `serve`, run as `just serve`.
  - **deno.json:** `tasks.start` gives `deno task start`.
  - **Cargo.toml:**
    - with `src/main.rs`: run, build, test;
    - without it and with no `[[bin]]`: build, test.
  - **pyproject.toml:** a `[project.scripts]` entry without `uv.lock` is left out.
  - **The cache:** a second `detectFolder` with unchanged mtimes doesn't re-read. Spy on `readFile` through an injected `fs`, or assert by mutating the file without changing its mtime.
- [ ] **Step 2:** Run `pnpm --filter @threadgarden/service exec vitest run test/processes/detect.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(service): detect a folder's runnable scripts`.

### Task 5: Service — store

**Files:**
- Create: `packages/service/src/processes/store.ts`, `packages/service/test/processes/store.test.ts`
- Modify: `packages/service/src/history/migrations.ts` (append `PROCESS_TABLES` to `steps` and to `ensured`)

**Interfaces:**
- Produces:
  ```ts
  export const PROCESS_TABLES: string; // process_commands(id PK, folder_key, folder, name, command, at, UNIQUE(folder_key,name));
                                       // process_runs(key PK, run_json, at)
  export const folderKey: (abs: string, platform: NodeJS.Platform) => string; // lower-cased on win32
  export class ProcessStore {
    constructor(raw: DatabaseSync, platform: NodeJS.Platform);
    commands(folder: string): SavedCommand[];                 // by name
    saveCommand(folder: string, c: { id?: string; name: string; command: string }): SavedCommand; // NAME_TAKEN ServiceError
    deleteCommand(folder: string, id: string): boolean;
    command(folder: string, id: string): SavedCommand | undefined;
    putRun(run: ProcessRun): void;  dropRun(key: string): void;  runs(): ProcessRun[];
  }
  ```

- [ ] **Step 1: Failing tests:**
  - save, then list by name;
  - a duplicate name in the same folder throws `NAME_TAKEN`, while the same name in another folder is fine;
  - on `win32`, `C:\P\App` and `c:\p\app` share commands;
  - `putRun` replaces by key;
  - `runs()` returns parsed runs and skips a row with damaged JSON.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. The migration step follows `FILE_TABLES`.
- [ ] **Step 4:** Run the store tests and `test/history/migrations*`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(service): store saved commands and process runs`.

### Task 6: Service — `ProcessManager` and ports

**Files:**
- Create: `packages/service/src/processes/manager.ts`, `packages/service/src/processes/ports.ts`, `packages/service/test/processes/manager.test.ts`, `packages/service/test/processes/ports.test.ts`

**Interfaces:**
- Consumes: `PtyCore`, `terminateTree`/`KillTreeEnv` (Task 3), `detectFolder`/`detectFile` (Task 4), `ProcessStore` (Task 5), schemas (Task 1).
- Produces:
  ```ts
  export const findAddress: (text: string) => { port: number; url: string } | null; // ANSI stripped first
  export type ProcessManagerDeps = { pty: PtyFactory; line: (c: string) => ShellLine;
    env: Record<string, string | undefined>; store: ProcessStore; platform: NodeJS.Platform;
    emit(e: EventMsg): void; now(): number; timers: Timers; killTree?: KillTreeEnv; newId?: () => string };
  export type Watcher = { clientId: string; send(e: EventMsg): void; onClose(cb: () => void): void };
  export class ProcessManager {
    constructor(deps: ProcessManagerDeps); // stored runs still running/stopping → ended, endReason 'restart'
    list(chatFolder: string): Promise<ProcessList>;
    detect(chatFolder: string, path: string): Promise<ScriptEntry[]>;
    all(): ProcessRun[];
    start(chatFolder: string, folder: string, entry: EntryRef, size: ShellSize): Promise<ProcessRun>;
    input(runId: string, data: string): void; resize(runId: string, size: ShellSize): void;
    stop(runId: string): void; restart(runId: string, size: ShellSize): Promise<ProcessRun>; dismiss(runId: string): void;
    view(runId: string, watcher?: Watcher): ProcessView; unwatch(runId: string, clientId: string): void;
    saveCommand(chatFolder: string, c: { id?: string; name: string; command: string }): SavedCommand;
    deleteCommand(chatFolder: string, id: string): void;
    runningCount(): number; close(): void;
  }
  ```
- Behaviour pinned here:
  - **Key:** ``${folderKey(runFolder)}\0${entry.kind === 'script' ? `script:${entry.file}:${entry.name}` : `saved:${entry.id}`}``.
  - **Run folder:** `resolve(chatFolder, folder)`. It must stay inside `chatFolder` and exist, else `INVALID_PARAMS`. A saved entry requires `folder === ''`.
  - **Commands:** the command is rebuilt from `detectFile` at start, and a missing entry gives `ENTRY_GONE`.
  - **Start:**
    - Starts are serialised per key: a start already in flight or a running run returns the same `ProcessRun`.
    - Starting over an ended run replaces it (new `runId`, the old output dropped).
  - **Events:** `process.run` on every state change and on the first `findAddress` hit. Address scanning stops once a port is found or after the first 64 KB.
  - **Output** goes only to watchers: `view(runId, watcher)` registers one, its `onClose` drops it, and `unwatch` drops it.
  - **Restart:** stop, wait for `onExit`, then start the same entry. While stopping, a second restart returns the same promise.
  - **Dismiss:** only ended runs (else `PROCESS_NOT_RUNNING`); it drops the stored record and emits `processes.changed`. `saveCommand` and `deleteCommand` also emit `processes.changed`. Deleting a saved command with a live run gives `INVALID_PARAMS` "Stop ‹name› first."
  - **Persistence:** every run change is `putRun`.
  - **`close()`:** marks the closing state, then each run's terminate with `final=true`. Runs ending during close record `endReason:'restart'`.
  - **`runningCount()`** counts runs whose state isn't `ended`.

- [ ] **Step 1: Failing tests** (`fakePtyFactory`, a temp folder with a `package.json`, an in-memory `node:sqlite` db with `PROCESS_TABLES`):
  - `findAddress`:
    - `'\x1b[32m➜  Local: http://localhost:5173/\x1b[0m'` gives `{port:5173, url:'http://localhost:5173/'}`;
    - `0.0.0.0:3000` and `[::1]:8080` match;
    - `see https://vitejs.dev` doesn't match.
  - start `dev` gives a running run whose command is `npm run dev`, and `process.run` is emitted.
  - **Review Focus 2:** two concurrent `start` calls give one PTY spawned and the same `runId`.
  - **Review Focus 3:** the fake PTY exits with code 1 at once, so the run is `ended`, `exitCode 1`, `endReason 'exit'`, `view` still has the output, and `start` again gives a new `runId`.
  - **Review Focus 4:**
    - a store holding a running record gives, from a new manager, `all()[0]` with `state 'ended'` and `endReason 'restart'`;
    - `close()` on a live run records `restart`.
  - **Review Focus 5:**
    - watchers A and B, and connection C never watching: output reaches A and B, not C;
    - after A's `onClose`, output reaches B only.
  - `stop` calls `terminate(final=false)` after the grace, through a fake `KillTreeEnv` (the run's pid is the PTY's).
  - `restart` gives a new run of the same key after the old one exits.
  - `dismiss` of a running run throws `PROCESS_NOT_RUNNING`; of an ended one it removes it from `all()` and emits `processes.changed`.
  - a script removed from `package.json` gives `ENTRY_GONE` on start.
  - `folder: '../x'` gives `INVALID_PARAMS`.
  - `list(chatFolder)` includes a run started in a nested folder `apps/web` with `folder: 'apps/web'`, and excludes a run from a sibling folder.
- [ ] **Step 2:** Run `pnpm --filter @threadgarden/service exec vitest run test/processes`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(service): ProcessManager holds project processes`.

### Task 7: Service — handlers and wiring (capability, idle, update, shutdown)

**Files:**
- Create: `packages/service/src/server/handlers/processes.ts`, `packages/service/test/server/processes-handlers.test.ts`
- Modify:
  - `packages/service/src/main.ts`:
    - build the manager beside `ChatFiles`;
    - capability when `pty` loaded;
    - register handlers;
    - `step('processes', () => processes?.close())` before `'sessions'` in both close paths;
    - the idle-exit condition at `main.ts:1914` gains `|| (processes?.runningCount() ?? 0) > 0`;
    - `IdleMonitor` gets `processes: () => processes?.runningCount() ?? 0`;
    - updater deps `busyCount` add the running count, plus a new `processCount`.
  - `packages/service/src/power/idle.ts` (`IdleMonitorOptions.processes?: () => number`; busy when > 0; doc comment updated)
  - `packages/service/src/update/updater.ts` (`processes` in the busy answer when > 0)
  - `packages/service/src/testing/mock-main.ts` (wire a manager with `mockPty` so e2e has processes)
- Test: `packages/service/test/power/idle.test.ts`, `packages/service/test/update/updater.test.ts` (extend)

**Interfaces:**
- Produces: `registerProcessHandlers(router, deps: { manager: ProcessManager; cwdOf(sessionId: string): Promise<string | null | undefined> }): void`.
  - A missing folder throws `FILES_ERRORS.noProject`.
  - `processes.get` passes `{clientId: ctx.clientId, send: ctx.send, onClose: ctx.onClose}` when the context has a socket.
  - Native PTY failures become `PROCESS_NOT_RUNNING`, as `shell.ts`'s `native()` does.

- [ ] **Step 1: Failing tests:**
  - **Handlers:**
    - `processes.start` for an unknown session gives `NO_PROJECT`;
    - `processes.input` with an unknown run gives `PROCESS_NOT_RUNNING`, and the error message doesn't contain the input data;
    - `processes.get` over a context with `send` delivers later output to that context only.
  - **idle.test:** a machine with no chats and `processes: () => 1` is busy; with `() => 0` it goes idle as before.
  - **updater.test:** busy with 2 running processes answers `{started:false, busy:2, processes:2}`.
  - **main:** add a check to the existing service start test, `hello` capabilities include `processes` when a fake PTY is given.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement and wire.
- [ ] **Step 4:** `pnpm --filter @threadgarden/service test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(service): processes handlers; processes keep the service and machine awake`.

### Task 8: App — `ProcessesState` per machine scope

**Files:**
- Create: `apps/desktop/src/lib/state/processes.svelte.ts`, `apps/desktop/src/lib/state/processes.svelte.test.ts`
- Modify:
  - `apps/desktop/src/lib/state/scope.ts`: `MachineScope.processes`, both store sets, and `wireScope` calls `processes.init(api)`.
  - `apps/desktop/src/lib/state/app.ts`: the local scope.
  - `apps/desktop/src/lib/state/shell-output.ts`: no change; it's reused with `PROCESS_SCROLLBACK_CHARS`.
  - `apps/desktop/src/lib/projects.ts`: `supportsProcesses(m)`.

**Interfaces:**
- Produces:
  ```ts
  export class ProcessesState {
    runs = $state.raw<ProcessRun[]>([]);          // processes.all, kept by process.run events
    running = $derived(...);                       // runs not ended
    failed = $derived(...);                        // ended, endReason 'exit', exitCode ≠ 0
    listVersion = $state(0);                       // bumped on processes.changed and process.run (panels re-list)
    init(api: Api): void;                          // events + onReconnect/onOpen → refresh; METHOD_NOT_FOUND → runs []
    refresh(): Promise<void>;
    list(sessionId: string): Promise<ProcessList>;
    detect(sessionId: string, path: string): Promise<ScriptEntry[]>;
    /** Output of a run, watched while held; release() unwatches when the last holder lets go. */
    hold(runId: string): ShellOutput;  release(runId: string): void;
    start(sessionId: string, folder: string, entry: EntryRef, size: ShellSize): Promise<ProcessRun>;
    stop(runId: string): Promise<void>; restart(runId: string, size: ShellSize): Promise<ProcessRun>;
    dismiss(runId: string): Promise<void>; input(runId: string, data: string): Promise<void>;
    resize(runId: string, size: ShellSize): Promise<void>;
    saveCommand(sessionId: string, c: { id?: string; name: string; command: string }): Promise<SavedCommand>;
    deleteCommand(sessionId: string, id: string): Promise<void>;
    latest(key: string): ProcessRun | undefined;   // newest run of a key
  }
  ```
  A gap in `process.output` (`push` returns `'gap'`) re-reads it with `processes.get`, one read at a time, as `syncShell` does.

- [ ] **Step 1: Failing tests** with the fake `Api` the other state tests use:
  - `init` then `refresh` fills `runs`;
  - a `process.run` for a new run appends it, and one for a known run replaces it;
  - `hold` twice then `release` once doesn't unwatch, and the second `release` sends `processes.unwatch`;
  - a gap triggers one `processes.get`;
  - `METHOD_NOT_FOUND` on `processes.all` leaves `runs` empty without throwing;
  - `processes.changed` re-fetches `all` and bumps `listVersion`.
- [ ] **Step 2:** `pnpm --filter desktop exec vitest run src/lib/state/processes.svelte.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement and wire into scopes.
- [ ] **Step 4:** Run the desktop tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(app): processes state per machine`.

### Task 9: App — the process output tab

**Files:**
- Create:
  - `apps/desktop/src/lib/terminal/xterm.ts`, a shared terminal setup extracted from `ShellBlock.svelte:111-120`, using `shell-theme.ts`;
  - `apps/desktop/src/lib/components/processes/ProcessTab.svelte`;
  - `apps/desktop/src/lib/components/processes/ProcessTab.test.ts`.
- Modify:
  - `apps/desktop/src/lib/components/chat/items/ShellBlock.svelte` (uses `xterm.ts`);
  - `apps/desktop/src/lib/state/workspaces.svelte.ts` (tab kind);
  - `apps/desktop/src/lib/components/files/ChatTabRow.svelte` (label, icon, menu);
  - `apps/desktop/src/lib/components/chat/ChatView.svelte` (`tabContent` and the tabpanel label).

**Interfaces:**
- Consumes: `ProcessesState` (Task 8).
- Produces:
  - `NewTab` and `WorkspaceTab` gain `{ kind: 'process'; key: string; name: string; folder: string; entry: EntryRef }`.
  - `tabIdOf` gives `process:${key}`. `storedTab` validates it and drops it when the fields are bad.
  - `createTerminal(el: HTMLElement, o: { onInput(d: string): void; onResize(s: ShellSize): void }): { term: Terminal; write(d: string, reset?: boolean): void; selection(): string; dispose(): void }`.
  - `ProcessTab` props: `{ scope: MachineScope; sessionId: string; tab: ProcessTabSpec; machineName: string; local: boolean; onAddToChat(s: OutputSnippet): void }`.
- Behaviour:
  - The header shows `▶ name · command · folder · machine · uptime · :port ↗`. The port link opens the URL in the browser only when `local`; that's true for This PC and its WSL worker (`host === 'wsl'` on This PC).
  - Buttons: Restart, Stop, and Add recent output. When ended: the exit line and **Start again**, which calls `start` with the tab's `folder` and `entry`.
  - Alt+K and the context menu item **Add to chat** add the selection.
  - **Add recent output** adds the last `rows` lines, at most 200.
  - The text is stripped of ANSI with the same function the service uses. Move `terminalText` into a place both can import, or use the desktop's equivalent if one exists.
  - Closing the tab only calls `release`.
  - The tab label is `▶ name`, with a dot while running and red when failed.

- [ ] **Step 1: Failing tests** with `@testing-library/svelte` and the fake scope:
  - a running run renders the header with `:5173`;
  - Stop calls `processes.stop`;
  - an ended run with code 1 shows "Start again", and clicking it calls `start` with the tab's entry;
  - Add recent output calls `onAddToChat` with `kind:'output'`, `name:'dev'` and ANSI-free text;
  - `workspaces`: a stored process tab survives `restore`, and one missing `key` is dropped.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the desktop tests. The `ShellBlock` tests must stay green. Expected: PASS.
- [ ] **Step 5:** Commit `feat(app): process output tab`.

### Task 10: App — output snippets in the composer and history

**Files:**
- Modify:
  - `apps/desktop/src/lib/components/composer/tags.ts`: `ChatSnippet = Snippet`, a label for output snippets, and `capped` cuts output to `SNIPPET_MAX_LINES` from the end.
  - `Composer.svelte`'s `addSnippet`.
  - `ChatView.svelte`'s `addToChat`: it accepts `Snippet`.
  - Wherever user messages render snippet badges (`UserText.svelte`, recall).
- Test: `apps/desktop/src/lib/components/composer/tags.test.ts` (extend)

**Interfaces:**
- Produces: `snippetLabel(s)` gives ``[${s.name} output · ${lines} lines]`` for an output snippet (``[${s.name} output · 1 line]`` for one line). File snippets are unchanged.

- [ ] **Step 1: Failing tests:**
  - the label for 40 lines is `[dev output · 40 lines]`;
  - two output snippets of `dev` give `[dev output · 40 lines]` and `[dev output · 40 lines #2]`;
  - a 300-line output is cut to its **last** 200 lines;
  - a sent message with a `process_output` block reads back as a badge.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the desktop tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(app): process output as a chat snippet`.

### Task 11: App — Processes panel and header button

**Files:**
- Create: `apps/desktop/src/lib/components/processes/ProcessesPanel.svelte`, `apps/desktop/src/lib/components/processes/SavedCommandForm.svelte`, `apps/desktop/src/lib/components/processes/ProcessesPanel.test.ts`
- Modify:
  - `workspaces.svelte.ts`: `SidePanel` and `isPanel` gain `'processes'`.
  - `settings.svelte.ts`: `processesOpen`, `setProcessesOpen`, `PROCESSES_KEY`, mutually exclusive, following `gitOpen`.
  - `shortcuts.ts`: `processes-toggle`. Use Mod+Shift+J unless a test of the table shows a clash; then pick a free one and list it.
  - `ChatHeader.svelte`: an IconButton "Processes panel", the ⋯ menu's "Show processes", and the phone dropdown.
  - `ChatView.svelte`: `processesShown`, `TOGGLES`/`CLOSERS`, rendering the panel.

**Interfaces:**
- Consumes: `ProcessesState.list/start/stop/restart/dismiss/saveCommand/deleteCommand/listVersion`, and `supportsProcesses`.
- Produces: `ProcessesPanel` props `{ scope; sessionId; machineName; away: boolean; supported: boolean; onOpenRun(tab: NewTab & { kind: 'process' }): void }`.
- Behaviour, as in the spec's panel sketch:
  - Sections: Running (with each run's relative folder when nested), one per source file, and Saved with "+ Add command".
  - It re-lists on open, on `listVersion` changes, and on `files.changed` for the detected files. Use the existing `files.watch` for those paths, keyed like the Files panel's watches.
  - The header button shows when the list has any entry, saved command or run.
  - A dot on the button while a run in this folder is running and the panel is hidden.
  - Unsupported: the button is disabled with "Update Threadgarden on ‹machine› for Processes."
  - Away: the panel shows "‹machine› is off."

- [ ] **Step 1: Failing tests:**
  - with a fake list holding `dev`, `build` and saved `compose`, the sections render, and ▶ on `dev` calls `start('s1','',{kind:'script',file:'package.json',name:'dev'},…)` and `onOpenRun`;
  - the add form rejects an empty name and shows `NAME_TAKEN` as "‹name› is already a command here.";
  - away renders "wobble is off.";
  - unsupported renders the update line;
  - settings: opening processes closes git, and the state is remembered through `uiState`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the desktop tests, including the shortcuts table test. Expected: PASS.
- [ ] **Step 5:** Commit `feat(app): Processes panel`.

### Task 12: App — ▶ in the editor gutter

**Files:**
- Create: `apps/desktop/src/lib/editor/run-gutter.ts`, `apps/desktop/src/lib/editor/run-gutter.test.ts`
- Modify:
  - `apps/desktop/src/lib/editor/editor.ts`: a compartment `runGutterSlot`, the handle method `setRunMarks(marks: RunMark[])`, and the option `onRun?(name: string): void`.
  - `apps/desktop/src/lib/components/files/FileTab.svelte`: for config file names, call `processes.detect` after load and after save, and map the runs to marks.

**Interfaces:**
- Produces:
  - `type RunMark = { line: number; name: string; running: boolean }`.
  - `runGutter(marks: RunMark[], onRun: (name: string) => void): Extension`. Follow the `HunkMarker` pattern in `hunk-actions.ts`: a `<button>` with the title "Run ‹name›" or "‹name› is running: show output", and an accessible gutter (`hearButtons`).
  - `isRunnableFile(path: string): boolean`: the base name is in `PROCESS_CONFIG_FILES`, minus `Cargo.toml` and `pyproject.toml`.
- Behaviour:
  - ▶ starts the entry with `folder` set to the file's folder relative to the chat, then opens its tab.
  - A running entry's marker opens its tab.
  - Not on the phone (`isPhone`). Not in diff tabs.

- [ ] **Step 1: Failing tests:**
  - `isRunnableFile('apps/web/package.json')` is true, and false for `Cargo.toml` and `notes.json`;
  - an editor with marks `[{line:3,name:'dev',running:false}]` renders one button with the title "Run dev" on line 3;
  - clicking it calls `onRun('dev')`;
  - `running:true` gives the title "dev is running: show output".
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the desktop tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(app): run buttons in package.json, Makefile, justfile, deno.json`.

### Task 13: App — bottom-strip indicator and phone indicator

**Files:**
- Create: `apps/desktop/src/lib/components/processes/ProcessesIndicator.svelte`, `apps/desktop/src/lib/components/processes/ProcessesList.svelte` (shared by the popover and the phone), `apps/desktop/src/lib/components/processes/ProcessesIndicator.test.ts`
- Modify: `apps/desktop/src/lib/components/layout/AgentsStrip.svelte` (before `<UsageMeter />`), `apps/desktop/src/lib/components/phone/PhoneShell.svelte` (a row on its home screen, opening `ProcessesList` in the phone's sheet or dialog)

**Interfaces:**
- Consumes: every scope's `processes.runs` (`scopes.all()`), `machineNameOf`, places/sessions for the project name and a chat to open.
- Behaviour:
  - The pill reads "▶ N processes" ("▶ 1 process" for one). It's red while any failed run waits to be dismissed, and hidden when there are no runs.
  - Rows show name, project, machine (when `machines.several`), uptime, port, ⟳ ■, and ✕ for ended runs.
  - Clicking a row opens the newest chat whose folder holds the run folder, with the tab `process:<key>`.
  - With no such chat, it opens `ProcessTab` in a `Dialog` (the spec's builder call, settled here).

- [ ] **Step 1: Failing tests:**
  - two scopes with 1 running run each show "▶ 2 processes";
  - only an ended exit-1 run shows the pill in its failed style, and ✕ calls `dismiss`;
  - no runs render nothing;
  - clicking a row with a matching chat calls `tabs.openTab` and opens the process tab.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the desktop tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(app): processes indicator in the bottom strip and on the phone`.

### Task 14: App — confirms that name running processes; power copy

**Files:**
- Modify:
  - `apps/desktop/src/lib/state/machine-updates.svelte.ts`: `prepare()` returns `processes`.
  - `apps/desktop/src/lib/components/MachineUpdate.svelte`: `askText` adds "‹n› processes will stop too." ("1 process will stop too.").
  - `apps/desktop/src/lib/components/ServiceDialogs.svelte`: the Quit completely and Restart service descriptions add "‹n› processes will stop." from `scopes.local().processes.running.length`.
  - `apps/desktop/src/lib/state/updates.svelte.ts`: This PC's self-update confirm, the same line.
  - The power settings' idle-shutdown hint (find the text that says what counts as busy, in `PowerSettings.svelte` or `PowerLineFields.svelte`): name running processes.
- Test: the existing tests of these components and states, extended.

- [ ] **Step 1: Failing tests:**
  - `askText` with `{busy:0, loops:0, processes:2}` ends with "2 processes will stop too.";
  - the quit dialog with 1 local run includes "1 process will stop.";
  - with 0 runs, neither line appears.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the desktop tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(app): name running processes before they stop`.

### Task 15: End to end, docs, full verification

**Files:**
- Create: `apps/desktop/e2e/processes.spec.ts`
- Modify:
  - `packages/service/src/testing/mock-pty.ts`: a scripted `npm run dev`. It prints `VITE ready` and `➜  Local: http://localhost:5173/`, then waits until Ctrl+C.
  - The sample project (`packages/service/src/testing/sample-project.ts`) gains a `package.json` with `dev` and `build`.
  - `docs/architecture.md`: a short Processes section.

- [ ] **Step 1: Write the e2e spec:**
  - open a chat in the sample project; the Processes button is visible;
  - open the panel: it lists `dev` and `build`;
  - ▶ dev opens the `▶ dev` tab showing "VITE ready" and `:5173`;
  - the bottom strip shows "▶ 1 process";
  - Stop leaves the tab showing "Start again", and the pill is gone;
  - open `package.json` from Files: a "Run dev" button is in the gutter.
- [ ] **Step 2:** `pnpm test:e2e -- processes`. Expected: PASS once the mock is wired. Fix whatever fails.
- [ ] **Step 3:** Run the whole verification: `pnpm typecheck && pnpm lint && pnpm test`, then `pnpm test:e2e`. Expected: all green. Record any known flake from `docs/ci-flakes.md` by name, not by guess.
- [ ] **Step 4:** Commit `test(e2e): processes; docs: architecture`.
