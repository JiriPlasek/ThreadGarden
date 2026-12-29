/**
 * The WebSocket protocol version, exchanged in `hello`. A UI and a service of
 * different versions do not talk: the UI offers to restart the service.
 * 2 (v1.2): the bucket places and methods, which a v1.1 service rejects.
 * 3 (v1.3): usage limits and scheduled sends (`usage.*`, `scheduled.*`),
 *   project icons (`projects.icon`), agent details on tasks and appearance
 *   settings.
 * 4 (v1.3, the rename): the `threadgarden.<token>` subprotocol and the
 *   `threadgarden` data dir. A pahub service (3) is restarted, and the new
 *   one copies pahub's data over as it starts.
 * 5 — machines: machine identity in hello, devices, pairing, relay.
 * 6 — power: switching a machine on and off through a Tasmota switch.
 * 7 — projects: folders, New project, Clone.
 * 8 — usage per account: the signed-in account on the usage state.
 * 9 — move a chat: `move.*`, the `move` capability, `movedTo` on `chat.open`.
 * 10 — update a machine: update.*, the update capability, update.progress.
 * 11 — a machine that's away: the away capability, messageId on chat.send, sessionId on chat.create; local copies.* and away.*
 * 12 — MCP servers in the chat: mcp.*, chat.wake, mcp.changed, the mcp capability; mcp.add / mcp.remove behind the mcp-config capability.
 * 13 — ! commands: shell.start, .input, .resize, .stop, .get, the shell.run and shell.output events, shell on chat.open, 'command' as a move busy reason, the shell capability.
 * 14 — Sign in to Claude: claude.account, claude.signIn, claude.signInCode, claude.signInCancel, claude.signOut, the claude.account event, the claude-login capability.
 * 15 — chat names on request: chat.regenerateTitle, the title-suggest capability, TITLE_GENERATION_FAILED and TITLE_TOO_SOON.
 * 16 — Continue with the other agent: chat.continue, continuationLinks on chat.open, the chat.continuation event, the continuation capability.
 * 17 — Files in a chat: files.list, .read, .write, .changes, .baseline, .watch, the files.changed event, the files capability; 'loop' as a move busy reason, loops in update.start's answer; files.format, FORMAT_FAILED and the files-format capability; files.resolve and the files-resolve capability; files.definition and the files-definition capability; files.blame, BLAME_FAILED and the files-blame capability; machine.stats, the machine.stats event and the machine-stats capability; machine.history and the machine-history capability; machine.memoryLimit, machine.setMemoryLimit and the memory-limit capability; distro on machine.get.
 */
export const PROTOCOL_VERSION = 17;
