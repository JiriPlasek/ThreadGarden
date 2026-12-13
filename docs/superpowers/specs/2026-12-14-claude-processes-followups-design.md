# Claude tidies the Processes panel and schedules follow-ups (0.17.2)

## Intent

The owner wants to tell Claude in a chat "add to my processes the ones I really need, remove the ones I don't, and sort them", and have the Processes panel end up that way. They also want Claude to be able to **schedule a follow-up** in its own chat ("check the build again in 20 minutes"). Both ship in the 0.17.2 hotfix, together with the Files tree menu fix.

This reverses one non-goal of the Processes design (`2026-12-09-processes-design.md`): "Claude reading or starting processes on its own (no tool, no MCP server)". Claude may now **read and edit the list**. It still never **starts, stops or reads the output** of a process.

## Goals

- Claude can list what the chat's folder can run: the saved commands in their order, the scanned scripts by file, and which ones run now (names and state only, never output).
- Claude can add or change a saved command, delete one, and set the saved commands' order. The panel shows that order.
- Claude can schedule a message to be sent in its own chat later. It is a normal scheduled send: the chat's scheduled list shows it, and the owner can edit it, send it now or cancel it.

## Non-goals

- Starting, stopping or restarting a process, or reading its output (a later item).
- Ordering or hiding the scanned scripts. They come from the project's files and stay as they are.
- Codex chats. Codex has no Threadgarden tools (see `tg-tools.ts`), so it gets none of this.
- Drag-and-drop ordering in the panel.

## Anti-goals

- **Anything in the codebase deleted or changed.** Claude never edits `package.json`, a Makefile or any project file through these tools. "Remove" only ever deletes a saved command (a row in `threadgarden.db`). Asking to remove a scanned script is refused, and the refusal says it stays.
- **A change without the owner's say.** Every tool that changes something goes through the chat's normal permission prompt (or the chat's permission mode). Only reading runs without asking.
- **Claude waking itself forever.** A follow-up is at least 1 minute and at most 7 days away, and a chat holds at most 5 pending scheduled sends before the tool refuses.

## Approaches

1. **More tools on the existing in-process `threadgarden_app` MCP server (chosen).** They are built next to `suggest_open`, call the service's own `ProcessManager` and scheduled-sends store directly, and need no new protocol method. Processes and the scheduled list already emit their change events, so every open panel updates by itself.
2. Let Claude edit a project file (for example a `.threadgarden/processes.json`). That breaks "nothing in the codebase changes", and the panel would need a new detector.
3. Let Claude call the service's websocket API with a token. That would hand the agent the whole API, far more power than asked for.

## Decided

### Processes tools (Claude chats only)

- `list_processes` (read-only, never asks): the saved commands in panel order (`name: command`); the scanned scripts by file (`package.json: dev, build…`, with their commands); and the runs at or below the folder (`dev · running`). It sends no output.
- `save_process` `{ name, command, replace? }` (asks): adds a saved command at the end of the order. If a saved command already has that name, it is refused unless `replace: true`, which changes that command's line in place. The names and limits are the panel's (`PROCESS_NAME_MAX`, `SHELL_COMMAND_MAX`).
- `delete_process` `{ name }` (asks): deletes the saved command of that name. A name that is only a scanned script is refused with "‹name› comes from ‹file›. Threadgarden never changes the project's files, so it stays." A running one is refused with "Stop ‹name› first." (the manager's own rule).
- `order_processes` `{ names: string[] }` (asks): the saved commands in this order. Names left out keep their relative order after the listed ones. An unknown name is refused, and nothing changes.
- **Order storage:** a new nullable `position INTEGER` column on `process_commands`, added by a migration step (`ALTER TABLE … ADD COLUMN`) that is also run at every open, as `ensureMachineAddresses` is. The list is `ORDER BY position IS NULL, position, name`, so existing commands keep their A–Z order until something sets one. A new command (from the panel or Claude) goes last: `max(position) + 1`, or stays null when none has a position yet. A command the panel adds then still lands where A–Z puts it among other null-position ones, which is today's behaviour.
- Every change emits `processes.changed`, as the panel's own edits do.

### Follow-up tool

- `schedule_followup` `{ message, minutes }` (asks): `minutes` is an integer from 1 to 10080 (7 days). It creates a scheduled send in this chat through the same store `scheduled.create` uses (`sendAt = now + minutes`). It answers with the local time it will send and says the owner can change or cancel it in the chat's scheduled messages.
- Refused when the chat already has 5 pending scheduled sends.

### Wiring

- `ThreadgardenContext` (what a chat's tools may use) gains optional `processes` and `scheduleFollowUp` parts. `LiveSession` fills them from new `SessionHost` deps, which `main.ts` builds from the `ProcessManager` and the scheduled store. When a part is missing (tests, an older wiring), its tools answer "not available here".
- `real-adapter.ts`: only the read-only tools are in `allowedTools` and auto-allowed. The changing tools go through the chat's `canUseTool`, so the owner sees the usual permission card.
- `CLAUDE_APPEND` adds one sentence about the new tools.
- Desktop `tools.ts`: readable summaries for the new tools in the timeline and on the permission card ("Save process · dev: pnpm run dev", "Schedule follow-up · in 20 min").

## Constraints

- No protocol bump; no new protocol method. `PROTOCOL_VERSION` stays 17.
- Copy style as in the existing UI: short, plain sentences.

## Left to the builder

- The exact layout of `list_processes`' text.
- Test placement, following `tg-tools.test.ts` and the processes store and manager tests.
