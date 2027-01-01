# Threadgarden architecture

How Threadgarden v1 is built, as it stands. The original design is in
[`docs/superpowers/specs/2026-10-30-pahub-v1-design.md`](superpowers/specs/2026-10-30-pahub-v1-design.md)
(section numbers like §4.2 below refer to it); where the build differs from
it, [Deviations from the v1 design](#deviations-from-the-v1-design) says how
and why. Package-level detail is in each package's README.

## Processes

Threadgarden is three kinds of process:

```mermaid
flowchart TB
  subgraph app["Threadgarden desktop app (Tauri 2)"]
    shell["Rust shell<br/>window, tray, notifications, keychain,<br/>single instance, autostart, service launch"]
    ui["SvelteKit UI (static SPA in the OS webview)"]
  end
  service["Threadgarden service (Node.js 22, detached)<br/>session host · history index (SQLite + FTS5)<br/>watcher · external poller · file index"]
  claude["claude processes<br/>(the user's installed Claude Code, one per live chat)"]
  config[("Claude config dir<br/>~/.claude — read-only to Threadgarden")]
  data[("Threadgarden data dir<br/>threadgarden.db · service.json · logs")]

  subgraph machine["Another machine (v1.4; e.g. a headless Ubuntu PC)"]
    remote["Threadgarden service --headless<br/>(systemd user unit, never exits on idle)<br/>TLS listener on private addresses"]
    rclaude["claude processes<br/>(that machine's Claude Code)"]
  end

  ui -- "WebSocket on 127.0.0.1<br/>(random port, bearer token)" --> service
  ui -- "/relay?machine=id on the same port,<br/>one socket per paired machine" --> service
  service -- "relay: wss:// pinned certificate,<br/>device token in the subprotocol" --> remote
  shell -- "starts detached,<br/>reads service.json" --> service
  ui -- "Tauri commands (native only)" --> shell
  service -- "Agent SDK query()" --> claude
  service -- "SDK listSessions / getSessionMessages,<br/>fs watch (names only), claude agents --json" --> config
  claude -- "writes its own transcripts" --> config
  service --> data
  remote -- "Agent SDK query()" --> rclaude
```

- **The app** is a Tauri 2 shell (Rust) hosting a SvelteKit 5 static UI. Rust
  handles only native concerns: the window and tray, notifications, the OS
  credential store, single instance, start on login, reading dropped images,
  and finding or launching the service. The UI talks to the service directly
  over a WebSocket, so streamed output takes one hop.
- **The service** (`packages/service`) is a long-lived TypeScript process on
  Node.js 22. It owns every Claude Code session Threadgarden runs, the history
  index, external-session polling and the `@` file index, and stores its own
  state in `threadgarden.db` (`node:sqlite`, no native addons). It is TypeScript
  because the Agent SDK, the only official programmatic interface to Claude
  Code, exists for TypeScript and Python only. Release builds run it as one
  esbuild bundle (`service.mjs`) on a Node.js runtime shipped as the Tauri
  sidecar `threadgarden-node`. The one native piece is the PTY module behind `!`
  commands (`@lydell/node-pty`, prebuilt N-API binaries): esbuild leaves it
  external and its files ship in `node_modules/` beside `service.mjs` (see
  `!` commands under Live chats).
- **Dictation engine (desktop shell)**: the Tauri shell pipes the recording to
  a local whisper.cpp `whisper-cli`; nothing leaves the computer.
  `scripts/fetch-whisper-sidecar.mjs` builds it from a pinned whisper.cpp tag
  (static MSVC runtime on Windows; Metal on macOS arm64). On x86_64 it uses
  `GGML_BACKEND_DL` with `GGML_CPU_ALL_VARIANTS`, so the folder holds one DLL
  per CPU generation and every 64-bit CPU runs at its best speed. It ships as
  the Tauri **resource folder** `whisper/` (`tauri.bundle.conf.json`
  `resources` maps `binaries/whisper/` to `whisper/`), not as an `externalBin`,
  because `externalBin` holds one file per binary and this is an exe plus
  DLLs. `dictation.rs` looks for the engine in this order:
  `THREADGARDEN_WHISPER_CLI`, then `<resource dir>/whisper/whisper-cli[.exe]`
  (release builds), then `whisper-cli` on `PATH` (dev builds). The model is
  `ggml-base-q5_1.bin` (multilingual, 59,707,625 bytes), fetched from a pinned
  Hugging Face commit and checked against a pinned SHA-256
  (`dictation_model.rs`). It lives in Tauri's `app_local_data_dir()/models/`,
  not the roaming Threadgarden data dir, so it never syncs with a roaming
  profile, and it is kept for good. `THREADGARDEN_WHISPER_MODEL` overrides it.
  The download streams to a `.part` file, is verified, then renamed. Only one
  runs at a time, it can be cancelled, and a read that stalls for 60 s times
  out. In the UI the mic (`composer/Dictation.svelte`,
  `model-download.svelte.ts`) offers the download after consent, shows
  progress, and starts recording only if the pane is still visible.
  The audio goes to `whisper-cli` on stdin as a WAV with `-otxt -of -`:
  whisper.cpp 1.9 prints no transcript for stdin input unless an output format
  is asked for, and the sidecar's `--smoke` runs these very flags.
  Settings → Voice (`settings/VoiceSettings.svelte`) chooses the microphone
  and the spoken language. They are this webview's own (`voice.svelte.ts`, in
  `localStorage`, since a microphone's id means something only to the webview
  that listed it), not the service's. A chosen microphone that is gone gives way
  to the default. The language reaches the shell in the `X-Dictation-Language`
  header of the raw-body `transcribe_audio` call and becomes `-l`
  (`auto` detects it).
- **Yap mode** shares the mic lock and speech model with short dictation.
  A 16 kHz AudioWorklet (`yap-processor.js`) cuts mono PCM at pauses
  after 20 seconds or at 30 seconds. The webview runs one local transcription
  at a time, stops if 12 segments are outstanding and drains the tail.
  The window's YapHost owns the microphone session across tab changes.
  The minimized bar retains the original machine and folder. New chat can
  suspend its form without a modal layer; opening New chat again while Yap
  holds that form restores Yap instead of replacing it. Only a matching mounted composer
  accepts the result, and minimizing clears the automatic-send selection.
  Completed text is checkpointed per destination in session storage.
  Hiding the app, capture failures and the 90-minute limit stop into review.
  With the `yap` capability, `chat.yap` formats the full transcript on the
  chosen machine as an isolated tool-free one-shot. It checks Claude routing
  like titles, naming the file and setting when it refuses, and keeps Codex
  account and provider selection. A paired device
  may request formatting on its host. While formatting, a headless Linux
  host counts the query as active for idle shutdown. Audio stays on the
  recording device. The Markdown preview shares the chat
  renderer. An explicit `chat.yapSave` creates a timestamped Markdown file
  in the original folder using a create-only write. The phone core itself
  refuses both methods.
  Only explicit prompt sends go through the target composer's submit callback.
- **Dictation on the phone**: the same `dictation.rs`, model and UI, on the
  phone itself. The same script builds the engine with the NDK
  (`--target aarch64-linux-android`) with ggml's Android CPU variants, into
  `gen/android/app/src/main/jniLibs/arm64-v8a/`. Android lets an app execute a
  file only from its native library folder, and unpacks only `lib*.so` files
  there, so the executable is `libwhisper_cli.so` and Gradle unpacks the
  libraries at install (`useLegacyPackaging`). A build without the engine still
  succeeds, so CI and the release check the APK
  (`sign-android.sh --check-engine`). What differs from the desktop: the audio
  goes to `transcribe_audio` as base64 (Android's webview gives Tauri no
  request bodies); the model download trusts Mozilla's roots, compiled in; the
  screen stays on while it records (`keep_screen_on`); and Android's permission
  dialog hides the webview, so a hidden page ends only a running recording, not
  a microphone that is opening.
- **Claude Code processes**: each live chat is one Agent SDK `query()` in
  streaming-input mode, which spawns the user's installed `claude`
  (`pathToClaudeCodeExecutable`; no fallback to the SDK's bundled binary) with
  the user's own configuration (`settingSources: ["user","project","local"]`,
  the `claude_code` system prompt preset, `cwd` = the project). They write
  their transcripts to the Claude config dir exactly as in a terminal. A new
  chat's generated title (v1.2) briefly starts one more `claude` process, which
  writes no transcript (see Chat titles under [Data flows](#data-flows)).

- **Other machines** (v1.4, [Machines](#machines)): the same service, run
  headless on another computer (today a Linux PC on the home network, set up
  with [the guide](remote-machines.md)), with its own Claude Code, history
  and chats. The desktop pairs with it once; afterwards the UI reaches it
  through its own local service, which relays each UI socket over TLS pinned
  to that machine's certificate. The webview itself never leaves loopback.

The service is a separate, detached process so that closing or crashing the
window never stops a running agent.

## Lifecycle

**Starting the app.** The shell reads `service.json` from the data dir,
checks that its pid is alive and that `hello` answers on the advertised port,
and otherwise starts the service detached (Windows: a new process group with
no console, breaking away from the app's job object when allowed; Unix: a new
session via `setsid`; stdin and stdout to the null device, stderr appended to
`logs/service-stderr.log`) and waits up to 15 s for a
live `service.json` whose service answers (up to 10 minutes while the
service copies pahub's database, which it does before it listens: about 4 s
per 160 MB). The service takes a lock file in
the data dir, so only one runs per data dir; it listens and writes
`service.json` first and looks for Claude Code (`claude --version`, which can
take seconds) in the background, so the UI can connect at once — requests
that need Claude Code (`system.status`, starting or resuming a chat, resume
checks) wait for that answer. A recorded service that is alive but slow to
answer is not a failure: the extra service started meanwhile exits on the
lock, and the recorded one is used once it answers. If no service answers in
time, the window shows the error with **Retry**. The UI then connects with
the token from `service.json`.

**Data dir and the move from pahub** (v1.3 §9). The data dir is
`threadgarden` under `%APPDATA%`, `~/Library/Application Support` or
`$XDG_DATA_HOME` (`THREADGARDEN_DATA_DIR` overrides it; the old
`PAHUB_DATA_DIR` still does for one release, with a deprecation note). Before
v1.3 it was `pahub`, with `pahub.db`. The shell resolves both dirs and passes
them to the service it starts (`THREADGARDEN_DATA_DIR`,
`THREADGARDEN_LEGACY_DATA_DIR`), so the two never disagree. It looks for
`service.json` in the new dir first, then in the old one: a pahub service
still running there is reached (both subprotocols are offered), its `hello`
reports an older protocol than the app's (12), so the UI shows the
incompatible screen, and **Restart service** stops it (the shell stops a
service recorded in either dir). At start, before it takes its own lock, the
service migrates once (`src/migrate-data-dir.ts`): when the new dir has no
`threadgarden.db` and the old one has a `pahub.db`, it takes the old dir's
instance lock (so no pahub service runs during the copy), copies the database
with SQLite `VACUUM INTO` to a temporary name in the new dir and renames it to
`threadgarden.db`; a half-done copy is never used, and the next start tries
again. The old dir keeps everything it had (logs, `service.json` and the lock
are not copied) and gains a `MOVED-TO-THREADGARDEN.txt`. While a live pahub
service holds the old lock, the service refuses to start (it never runs on an
empty database) and logs why. With an override dir both files live in that
one dir. The API key moves the same way in the shell: it is read under the
credential name `threadgarden`, then `pahub`; a key found under the old name
is written under the new one and deleted under the old one, and saving or
removing the key removes any old entry. The webview's storage (it follows the
Tauri identifier, now `dev.threadgarden.desktop`), the notification permission
and the start-on-login entry are not migrated.

**Crash safety.** The service logs an unhandled rejection or uncaught
exception and keeps running (one stray error must not end every agent); only
a burst of more than 10 uncaught exceptions in a minute ends the process.
Shutdown runs every step even if one fails, and always releases the lock.

**A service that stops unasked** (a crash, a kill) is started again by the
desktop app. Each time the local socket drops or a retry fails
(`ServiceClient.onDown`), `LifecycleState.recover` asks the shell for the
service (`service_connection`: the live one, or a new one it starts) and the
client moves to it, as after **Restart service**; paired machines follow
through their relays. One try runs at a time. A stop the user asked for (an
update, **Quit Threadgarden completely**, **Restart service**) is left alone.
Only a drop after the client was open counts (the first connect has its own
error and **Retry**), and a service that answers the client again by itself is
kept. The reconnecting bar says "The Threadgarden service stopped. Starting it
again…"; after 3 tries whose service never stayed up 30 s (it may die right
after it starts), it says why, with **Retry**. The chats that
were running come back as after any stop of the service (the "Interrupted when
the Threadgarden service stopped" line); the app resumes none of them itself.
The phone's core is part of the app, so it never does this.

**Why a service stopped.** `logs/service.log` in the data dir has a
`service started on 127.0.0.1:<port> (pid <pid>)` line at every start and,
for every shutdown, `stopping: <reason>` (idle, `service.shutdown`, a signal)
and then `stopped`. A death without those lines was not a shutdown: a fatal
error in Node itself (out of memory, a failed assertion) or a kill. For a
service the app started, the app appends `the service (pid <pid>) exited:
<exit code>` to `service.log` when that happens while it runs (as `info`
when another service holds the data dir's lock and answers: two starts raced
and the extra one exited, which the service also logs as `not started`; as
`warn` when the lock names a live process that never answers as a service,
which may have taken a dead service's pid), and the
service's stderr, where Node prints a fatal error, is kept in
`logs/service-stderr.log` (each start marked before the spawn and again with
its pid). Past 1 MB that file's last 1 MB is copied to `service-stderr.1.log`
(after a line saying how much was cut) and the file emptied, at a start, at
every connect and every 10 minutes while the app that started the service
runs, so the two stay near 2 MB in all.
A headless machine's service is not started by the app, so the app keeps
neither for it. On Linux, a WSL worker included, it runs as the systemd user
unit `threadgarden`, whose journal keeps both its stderr and its exit status
(`journalctl --user -u threadgarden`). A native Windows worker, started by
`threadgarden start` (and by the startup entry at sign-in) as a hidden
detached process, keeps neither: only its own lines in `service.log`
(`%APPDATA%\threadgarden\logs`) tell why it stopped.

**Versions.** `hello` exchanges the protocol version and the service version.
The local service must speak exactly the app's protocol (13); any other
version is incompatible: the UI shows a blocking screen that offers to
restart the service. A paired machine's service is accepted one version
either way (12–14, `REMOTE_PROTOCOL_RANGE`; see Versions across machines
under [Protocol](#protocol)). The same protocol with a different
service version (an app update while the old service still runs) shows a thin
"older version" bar instead; Threadgarden never restarts the service on its own,
because that would end running agents. **Restart service** confirms (listing
the running agents), sends `service.shutdown {stopAll: true}`, waits for the
old process to exit and starts the app's version.

**Window and tray.** Closing the window hides it; the app stays in the tray
to post notifications. A second launch focuses the existing window. The tray
offers "Open Threadgarden", "Stop all work…", "Quit Threadgarden (keep agents running)" and
"Quit Threadgarden completely…" (confirms, stops all work, shuts the service down,
exits). Quitting the app alone leaves the service and its agents running; the
next launch reconnects to them. The tray's Quit asks first when files have
unsaved edits (`tray://quit`; with no answer from the window in 2 seconds it
quits anyway). On macOS the app menu's Quit (Cmd+Q) is the app's own item
(`tray::app_menu`) and asks the same way: Tauri's default one sends
`terminate:`, which ends the app before any run event can stop it. The Dock's
Quit and logging out still end it at once.

**Service.** With no live session, no connected client and no pending
scheduled send (v1.3) for 30 minutes the service exits; a headless service
(v1.4) never does. Relayed UI sockets count as clients of the local service. When it stops for any other reason (crash, reboot, shutdown
with live chats), the chats that were live are recorded in `threadgarden.db`, and the
next start shows them as interrupted, ready to resume; one with a `/loop`
resumes by itself (**Loops**, below). The conversation itself
is safe: Claude Code persisted it.

**Live chats** (§4.3). A chat becomes live when a message is sent in it (new
chat or continuing a history chat, with SDK `resume` and the same session id).
**End session** closes the process and returns the chat to history. A live
chat that is idle (no turn running, nothing waiting on the user) for 15 minutes
(setting; 0 disables) is reclaimed: its process is closed, it shows as
paused, and the next message resumes it transparently. Pinned chats, chats
waiting on the user and chats with a running background task (Ruling R29:
closing the process would kill it) are never reclaimed. Closing a tab never
ends a session. Idle Codex chats stay live while the external poller cannot
reach the shared Codex runtime, including when polling is disabled. This
avoids forcing a confirmation on the next send. A reclaimed Codex chat
keeps a history fingerprint:
size and modification time of its journal and Codex's rollout file, and the id
of the last turn its own Codex process ran. The next send skips "Continue this
chat here?" only when Codex's shared runtime (of the chat's own Codex home)
answered and does not report the chat open, and a fresh read matches: same size
and time, and Codex's newest turn is still that own turn. So a turn made in a
terminal after the chat's own last turn, even before the reclaim or after a
clock step back, makes it ask. An unreachable runtime, changed history, End and
a service restart all ask as usual. Two blind spots: an independent `codex
resume` in a terminal that is still open is invisible to the shared-runtime poll,
so it is not detected when it has not run a turn yet, or when its last turn came
before the chat's own last turn (the checkpoint then already includes it).
**Stop** (or Esc) interrupts only the current turn: Threadgarden declares the SDK's
`perTaskStopAffordance` (it renders a Stop per task, wired to `stop_task`), so
the CLI spares running background agents and processes, which are stopped one
at a time from the Activity panel. Without the declaration the CLI would kill
them on every interrupt. End session ends them with the process.
**Stop all work** interrupts and closes every live Threadgarden session; the service
keeps running.

**Clearing a stuck Claude goal.** A goal waiting on a person can run
consecutive evaluations without the tool step or turn end that would let
Claude read the queue. Sending `/goal clear` by itself in a working solo
Claude chat on desktop or phone offers **Stop and clear goal**. The composer
uses the normal Stop action, which returns unread messages to the draft.
It waits for the interrupt acknowledgement and the same chat to go idle
before sending the command. If the chat ends or stays busy for ten seconds
after acknowledgement, the app asks the user to retry. Scheduled sends,
messages with images, team sends and Codex chats keep their usual behavior.

**Loops** (`src/chat/loops.ts`; design
`docs/superpowers/specs/2026-12-10-loops-survive-design.md`). Claude Code keeps a
chat's timers in its process: the wake-up of a `/loop` that paces itself
(`ScheduleWakeup`) and scheduled prompts (`CronCreate`, `/loop 5m …`). A chat with
one is never reclaimed, can't move, and keeps its machine on. `ScheduleTracker`
reads them from the stream, and `Loops` keeps them in `chat_loops`, so they go on
after a restart, an update, a crash or a sign-in. At service start every chat with
a loop that can run resumes (tried again each minute for 10 minutes when it can't),
and so does, at the minute's `tick`, one whose process is gone. A resumed
process gets its scheduled prompts back from Claude Code, but neither the runs
missed meanwhile nor a wake-up. So `Loops` sends one run of each prompt that
missed any (`nextCron` in `cron.ts` says when it was due), and the wake-up's prompt
at its time; the turn that follows sets the next wake-up in the process, which
owns it from then on. A run is done when its turn ends: one cut off is still due
and goes out again, at most 3 times in a row (`tries`, which only a turn that
worked resets) and at least a minute after the last (`MIN_GAP_MS`). A chat whose
turn failed on the sign-in is held until its process restarts or a turn of it
works, whatever other chats do. Turns the process's timers
start are told from the user's by the missing `user_message_uuids` on their
`result`. A mark such as `<<autonomous-loop-dynamic>>` means nothing as a message;
a bare `/loop` goes out for it. `durable` jobs are left to Claude Code. The rows go
when the user ends, archives or deletes the chat, with Stop all work and Quit
Threadgarden completely (`service.shutdown {quit: true}`), and when the model ends
the loop; at start also for a chat that is archived, or whose history is newer than
this service last ran (`loops.aliveAt` in the UI state): an older version or a
terminal had it. Claude Code gives an ended chat's scheduled prompts back at its
next resume, and only a turn of Claude's could delete them. So they are kept in
`ended_jobs` until they would have expired, and the process of a chat that has or
had a loop gets a `UserPromptSubmit` hook (`StartOptions.mayRun`): `Loops.mayRun`
refuses their runs by the prompt, before any request, and `LiveSession` drops the
frames of a refused run. Only a run a timer started is ever refused
(`wakeup_source` on its `command_lifecycle` frame, or the hook's `source`). A
wake-up whose turn a usage limit refused (`cut`) waits for the chat's
automatic message, which then is the loop's prompt (**Continuing after a usage
limit**); Cancel holds it back too (`paused`). If that message failed and the
reset is past (`AutoResumes.holds`), the loop runs by itself. While it waits for
the reset, or the machine is signed out, it doesn't count as a loop, so the machine
may power off. After a sleep (a gap in the ticks) the process has 5 minutes again
to run what came due, before its wake-up is forgotten. A summary's `loop` tells the
dialogs: ending the chat ends it, and a restart of the service doesn't.

**MCP servers** (protocol 12; the design is
`docs/superpowers/specs/2026-11-22-mcp-servers-design.md`, with what the spike
found in [the spike results](superpowers/specs/2026-11-22-mcp-servers-spike-results.md)). A Claude chat's dialog ("MCP servers (this
chat)", also `/mcp` and the chat menu) lists the servers the live session
reports (`mcpServerStatus`) and drives them with `reconnectMcpServer` and
`toggleMcpServer`. An SDK session has no "waiting for approval" state: a
project server it has never been asked about just connects, and the only one
it hides is one rejected earlier in the CLI. So **Not approved** means named in
`<cwd>/.mcp.json` and absent from the status list, and only that raises the
banner. Threadgarden reads only the server names in `.mcp.json`. The one file it
writes is `<cwd>/.claude/settings.local.json` (the two approval lists):
**Approve** adds the name to `enabledMcpjsonServers` and removes it from
`disabledMcpjsonServers` (merging, keeping every other key; the file and
folder are made when missing), then reconnects the server in this chat and in
every other live chat in that folder. There is no restart in place and
nothing approves a server without a click. **Turn off** is saved per project
by Claude Code itself in `~/.claude.json` (Threadgarden never writes to the
Claude config dir). No SDK message reports a status change, so the dialog polls
`mcp.list` while it is open and the service refreshes on `system/init`.
Sign-in uses three methods the SDK implements but does not declare
(`mcpAuthenticate`, `mcpSubmitOAuthCallbackUrl`, `mcpClearAuth`); they sit in
one typed wrapper in `real-adapter.ts`, **recheck them on every SDK update**.
Sign-in links, pasted addresses and tokens only pass through request params and
results: never an event, the database or the log. On a remote machine the
browser can't reach the sign-in callback, so the dialog asks for the address
the browser ended up at ("Paste the address from your browser's address bar").
Claude Code saves the token after a sign-in but does not reconnect the server,
so the dialog reconnects it after a pasted address and, on This PC, offers
"I've signed in" to do the same.
**Add server and Remove** (`mcp.add`, `mcp.remove`; the capability `mcp-config`, added at runtime
beside `mcp`; the design is `docs/superpowers/specs/2026-11-24-mcp-add-server-design.md`, with what
the spike found in [the spike results](superpowers/specs/2026-11-24-mcp-add-server-spike-results.md)).
The dialog's **+ Add server** form and each row's **Remove** (with a confirmation) are there only on
a machine that offers `mcp-config`. Threadgarden never writes Claude Code's config itself: the
service runs Claude Code's own CLI, the same `claude` the SDK uses, in the chat's folder and with the
chat's environment (`claude mcp add-json ... -` with the JSON on stdin, `claude mcp remove`; the
child gets no `CLAUDECODE` or `CLAUDE_CODE_*` variables except `CLAUDE_CODE_GIT_BASH_PATH`, or the CLI refuses stdin). The scopes are
**Me, this project** (`local`, the default), **Me, every project** (`user`) and **Everyone**
(`project`, saved in the project's `.mcp.json`, which is usually committed). Remove shows only for
servers whose `source` is one of those three, and removes from that scope only; claude.ai
connectors and plugin servers get none. Header and environment values (API keys) are masked in the
form, go to the CLI only on stdin (never in process arguments), and are never logged or put in an
event, an error or the database; a refusal from Claude Code is shown word for word with any such
value replaced by `•••`. The status entries of http servers carry header values in `config`, so no
status entry is ever passed on, only the fields the protocol defines. A live chat picks an added
server up by reconnecting it (`reconnectMcpServer`), which works in every scope. A removed server
stays in the live session until its process restarts, so the service restarts the chat's process
between turns: it waits for the turn to end, for open requests, queued messages and running tasks,
and for 30 s of quiet on its periodic retry; until then the dialog says it disappears when the chat
restarts. The mock fakes both (a removal shows at once there, so the restart line isn't covered
by the end-to-end tests).
A chat that isn't running offers **Wake the chat** (`chat.wake`), which goes
through the same resume-safety check as sending. Codex chats have none of this.

**`!` commands** (protocol 13; the design is
`docs/superpowers/specs/2026-11-22-shell-commands-design.md`, with what the spike
found in [the spike results](superpowers/specs/2026-11-22-shell-commands-spike-results.md)).
In a Claude chat that has a session, a message that starts with `!` runs the
rest as a shell command on the chat's machine, in the chat's folder, as the
CLI's own `!` does. Each command is its own fresh pseudo-terminal
(`shell/run.ts`, `@lydell/node-pty`), so `cd`, `export` and sudo's cache don't
carry over. The command goes to the shell as one argument: on Linux and macOS
the user's `$SHELL` when it is bash or zsh, else `bash`, run as `-lic`; on
Windows Git Bash (`CLAUDE_CODE_GIT_BASH_PATH`, else found next to `git`), else
`pwsh.exe` or `powershell.exe` with `-NoLogo -NoProfile -EncodedCommand`
(`shell/shell-line.ts`). A chat has one command at a time (`SHELL_BUSY`); a Codex
chat, or a chat with no session, answers `SHELL_UNSUPPORTED` and a leading `!`
there (and in New chat) stays plain text. The window shows the command as a live
terminal block (xterm, 24 rows, 5,000 lines of its own scrollback): keystrokes go
to the process, so a sudo password or a `[Y/n]` is typed in the block. The service
keeps the last 256 KB of output (`SHELL_SCROLLBACK_CHARS`) for a window that opens
the chat later (`chat.open` carries the run, `shell.get` the scrollback), coalesces
output into one `shell.output` event per 50 ms (at most 64 KB each) and caps it at
512 KB/s: past that the excess is dropped and the screen gets a single
"output skipped here: too fast to show" marker, so a flood never stalls the link or
the window. Closing a tab or window doesn't stop a command; it redraws from the
scrollback when the chat is opened again.

The block sits at the end of the chat while the command runs, then stays where it
ended: right after its `! command` line, or by time when that line isn't in the chat
(`withShell`). A command from before the loaded page shows once that page is loaded.

When the command ends (by itself or by **Stop**), the service appends it to the
chat without starting a turn, in the CLI's format: two user messages sent with
`shouldQuery: false`, `<bash-input>CMD</bash-input>`, then
`<bash-stdout>OUT</bash-stdout><bash-stderr></bash-stderr>` (tag-like text
inside is escaped as the CLI does). `OUT` is the terminal's text with escape
codes removed; past 30,000 characters only the end is kept, behind the note
`Output too large (‹N› characters); only the last 30000 are kept.` (the CLI
keeps the start in a file under `~/.claude`, which Threadgarden never writes
to). Claude sees it with the next user message (during a turn, at its next
step). Appending never changes the chat's status and never emits `chatFinished`:
each such message makes the CLI send a `result` with `num_turns: 0`, which
`LiveSession` ignores. Stop sends Ctrl-C, then kills the process tree after 3 s
if it still runs. End session, Stop all work, Move to… (a running command is a
busy reason, `command`), service shutdown and a crashed Claude process end a
running command too; one ended that way is not appended ("Stopped when the
session ended · not added to the chat"). A running `!` keeps its session from
idle reclaim and counts as busy for the machine's idle shutdown (unlike
background shells), and shows in **Running**. The PTY module loads at start; if
it can't, the service omits the capability `shell` and the window doesn't offer
`!` there ("Update ‹machine› to run ! commands here.").

**Signing in to Codex** (capability `codex-login`). In a Codex chat,
`/login` and `/logout` open the controls for that machine. The service uses
[Codex app-server](https://developers.openai.com/codex/app-server/) with the
configured executable and home. A login replaces the saved credentials for that
home. Imported chats that still use another Codex home retain its login.

The local desktop supports ChatGPT browser sign-in, device codes and API keys.
Browser callbacks target the local machine. Only the local client may submit
an API key (`codex.signInKey`). Paired clients including the phone sign in
with a device code and may sign out after confirmation. A single app-server
process holds a browser or device login open. Only the requesting client
receives the OpenAI URL and any device code. The client polls by an opaque
attempt ID. A transient connection failure keeps the challenge open and retries
status checks with bounded backoff. Leaving the panel cancels the attempt.
The local desktop can cancel an abandoned sign-in without the attempt ID.
The panel clears the code and stops polling after 15 minutes even while offline.
The service expires pending attempts after 15 minutes and retains the last eight
outcomes for 15 minutes each. A failed or forgotten attempt prompts a fresh
account check so a new login is visible after reconnecting.
A successful account change clears cached usage and
restarts live Codex chats between turns.

**Signing in to Claude** (protocol 14; the design is
`docs/superpowers/specs/2026-11-27-claude-sign-in-design.md`, with what the spike
found in [the spike results](superpowers/specs/2026-11-27-claude-sign-in-spike-results.md)).
Claude sign-in and sign-out happen only from a Claude chat, for that chat's machine, on
the desktop and on the phone. `/login` (or **Sign in to Claude** under a turn
that failed on login) opens the sign-in dialog: Claude Code's own link, then the
pasted code, as running `claude` in a terminal on a machine that isn't logged
in. `/logout` asks first ("Sign out of Claude on ‹machine›?") and then signs
Claude Code out there. Switching account is `/logout`, then `/login`. Both
commands open Threadgarden controls even when the SDK reports them. A machine with the capability `claude-login`
answers `claude.account` (the account its chats last reported, read from
usage's stored account, and whether its sign-in has expired or is in progress)
and sends the event `claude.account` when that changes. It never starts Claude
just to answer. A turn that fails on login (`authentication_failed` on the
assistant message) marks the sign-in expired and shows "Claude Code isn't
signed in on ‹machine›, or its sign-in expired." with **Sign in to Claude** under
it. A turn that works clears it. A chat whose process reports an API key or a
cloud provider shows Claude Code's own error instead (a bad key isn't a missing
sign-in).

The sign-in uses the SDK's undeclared login controls (`claudeAuthenticate`,
`claudeOAuthCallback`, `claudeOAuthWaitForCompletion`; `ClaudeLogin` in
`claude-login/login.ts`). `claude.signIn` starts it and answers the manual link,
which works from any device. The owner approves on claude.ai and pastes the code
it shows: `claude.signInCode` hands it over and answers the new account.
`claude.signInCancel` ends it. Every sign-in runs on a short-lived helper
process in the home folder that gets no prompt, denies every tool, stays out of
the chat lists and is closed when the sign-in ends (success, failure, cancel, a
newer start, or 10 minutes). The chat's id in `claude.signIn` only says which
chat asked: a chat's own process could be reclaimed or restarted in the middle
of a sign-in. One sign-in per machine at a time: a new start
replaces the old one. A wrong code ends the sign-in in Claude Code itself, so
the error is `LOGIN_FAILED` with Claude Code's words and the dialog offers
**Start again**. A machine on an API key or a cloud provider (Threadgarden's API
key setting, or a key or provider in the chats' environment) answers
`LOGIN_UNSUPPORTED`, and the dialog offers no **Start again**; `/login` in a chat
whose header reports an API key says "‹machine› uses an API key, so there's no
Claude sign-in." without asking the machine. The API-key-only build
(`THREADGARDEN_API_KEY_ONLY`) doesn't advertise `claude-login`, and its service
answers `claude.signIn` and `claude.signOut` with `LOGIN_UNSUPPORTED`.
Threadgarden never writes Claude Code's login files: Claude Code's own sign-in
does.

`claude.signOut` ends a sign-in still open, runs Claude Code's own
`claude auth logout` on the machine, publishes `claude.account` with no account
and restarts every live Claude chat there, so none keeps the old login. A failure is `LOGIN_FAILED` in Claude Code's words, shown in the
confirmation. A machine on an API key or a cloud provider answers
`LOGIN_UNSUPPORTED`; for an API key the chat says "‹machine› uses an API key, so
there's nothing to sign out of." (without asking, when the chat's header already
reports an API key).

After a sign-in or a sign-out, running Claude Code processes keep the old login,
so every live Claude chat on that machine restarts between turns
(`restartAfterLoginChange`, the restart MCP removals use: it waits for the turn,
open requests, queued messages, running tasks, a `!` command and a `/loop`
timer). A sign-out restarts them all even if running processes turn out to pick
up a new login (`OTHERS_PICK_UP`, which only narrows the restart after a
sign-in). A chat whose last turn failed on login can do nothing useful, so it
restarts without waiting for tasks or a `/loop` timer, which goes on in the new
process (**Loops**, above). A sign-in that was replaced or cancelled restarts nothing.
Codex chats are never touched.

The code, the links and the sign-in's `state` are never logged, and never put in
an event, an error or the database: errors are scrubbed of them (and of any
address or long token) before they leave the service, and the window keeps them
only in the open dialog. The `claude.*` methods aren't local only: a paired
desktop or phone signs a machine in through the relay. The phone's own core
refuses them (it runs no Claude). On an older machine without `claude-login`,
`/login` and `/logout` say "Update ‹machine› to sign in from here." (or "to sign
out").

**Activity panel** (v1.1 §2, v1.3 §2). Each live session folds the SDK's
`system/task_*` and `background_tasks_changed` messages into a task list
(`chat/tasks.ts`), published as `chat.tasks`. An agent's model is on no task
frame: the tracker takes it from the `model` input of the Agent call that
started the task, else from the `message.model` of the subagent's streamed
messages (`parent_tool_use_id`), remembered per tool use id because they
arrive around the task frames in either order. The prompt, spawn depth and
workflow name come from `task_started`. A workflow (`local_workflow`) is
listed with the agents and keeps its Stop; its kind stays `other` on the wire,
so an older app still shows that Stop, and the app groups it by its type. Its
agents have no task frames: the
workflow's own `task_progress` and `task_notification` carry
`workflow_progress` (its agents, with label, phase, state and agent id) and
`workflow_agent_tool_calls`. Neither field is in the SDK's types; both were
read from Claude Code 2.1.341. Each agent becomes a task
`<workflow's id>-<index>` under the workflow, with `agentId` naming its
transcript, so the Timeline shows it as a block once it started. An agent cut
off by the run's end, or skipped, is stopped; a list too big for one frame comes
with cut-down rows, which keep what earlier rows said. Up to 500 agents of
workflows are kept apart from the 200 other tasks, finished ones making room for
open ones, and the bound never drops an open task or a workflow that still lists
agents. When the workflow ends, its agents still open end with it. The UI orders each section (not
ended first, then by end time), nests tasks under their `parentTaskId` and
shows the panel, or the Files panel in its place, as each chat chose
(editor follow-ups §1). The choice is stored per chat with its tabs (the
`workspaces` uiState entry, so it follows a moved chat and goes with its
tab). A chat with none yet shows the last choice anywhere (`activity.open` /
`files.open`). When a chat changes its panel, the other chats on screen with
no choice keep what they showed (they take a copy of the old one); chats
behind a tab keep following the last choice, so a user who never splits sees
one setting, as before. A narrow chat pane opens it as a drawer on request instead. A
subagent's row in the messages takes its status from the same list, by the
task's `toolUseId`: a background agent's Agent call returns as soon as the
agent starts, so the row reads Running (with the elapsed time) until the task
ends; without a task (an old chat) a background launch reads "Started in
background", never Done.

Codex command items appear immediately as foreground shells. A terminal
listed by the thread's app-server joins the same row by item ID, and only
then offers Stop, using its native process ID. A turn ending without a
command result settles the timeline with the last output. Interrupted commands
are marked stopped. Finished foreground commands leave Activity, while
confirmed background terminals keep their rows. For a paired
chat, Activity combines both sessions' tasks, scopes parent links to each
session and routes Stop to the owner.

**Tasks panel.** The agent's own to-do list, in the side panel's place like
Activity (`'tasks'`, `tasks.open`; Ctrl/Cmd+Shift+T; a sheet on the phone).
`foldChecklist` (protocol) builds it from the chat's items: Claude Code's
`TaskCreate` / `TaskUpdate` (only confirmed calls; a `TaskList` answer
replaces the list), its `TodoWrite`, and Codex's plan, which the adapter turns
from `turn/plan/updated` (in no turn item, and absent from Codex's history)
into a journaled `update_plan` call that normalises to a `todo` item.
`chat.open` sends the list folded from the whole history (`checklist`), since
the app holds only the tail; the app folds what it holds on top. A Claude
Code session's `system/init` tools give the header's `todoTool`
(`tasks`, `todos` or `none`); with `none`, the panel offers to turn on
`claudeTodoTools`, which adds `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` to the
sessions Threadgarden starts on that machine (never Claude Code's own
settings: its config dir is read-only to Threadgarden).

## Protocol

`packages/protocol` types every message with zod schemas shared by the
service and the UI; the service validates every request.

- **Transport:** one WebSocket per UI on `127.0.0.1`. The token is offered as
  the WebSocket subprotocol `threadgarden.<token>` and compared in constant
  time; a connection without it is closed (code 4401). For one release the
  service also accepts `pahub.<token>`, and the UI and the shell offer both,
  so a pahub service still running is reached and reports its older protocol
  (v1.3 §9).
- **Remote transport** (v1.4). A headless service also listens for paired
  devices over TLS (`wss://`, default port 47380; [Machines](#machines)).
  Two subprotocols: `threadgarden-pair` for a device being paired (only
  `hello`, `pair.proof` and `pair.claim` run there) and
  `threadgarden-device.<token>` for a paired one. The token is checked before
  the upgrade completes; an unknown token is closed with 4401, a revoked
  device's sockets with 4403. The desktop's UI never opens these itself: it
  opens `ws://127.0.0.1:<port>/relay?machine=<id>` on its local service (with
  the usual local token), and that service relays. The relay closes the UI's
  socket with **4404** (machine unknown, removed or not unlocked), **4409**
  (another certificate answered at the address; nothing was sent), **4403**
  (the machine refused this device: revoked) or **4502** (unreachable, or the
  link dropped: the UI reconnects with backoff and resyncs through
  `chat.since`); **1001** when the local service stops. A link that is back
  within 5 s (`LINK_DROP_GRACE_MS`, the client's `dropGraceMs`) never shows
  the machine as unreachable: its agents, counts, usage and waiting requests
  stay as they were, and the resync on reconnect updates them in place.
  `chat.send` always carries a `messageId`; an answer lost to a drop or a
  timeout is asked again with the same id once the link answers (for up to
  2 minutes, `SEND_RETRY_MS`), so the message goes once and the composer
  learns that it went. A send refused before it left (the link down within
  its grace) waits only for the grace: back, it goes to the machine; gone, it
  goes as any send to a machine that is not connected (its away queue, or an
  error). What a waiting request's card holds (chosen options, typed answers,
  feedback) is kept by the chat's store until the request ends, however it
  ends (a Codex request id can come back after a resume), so a card shown
  again goes on where the user was. The UI also checks
  that the relayed `hello` names the paired machine's id: another id counts
  as a mismatch, like 4409, and the client stops.
- **Versions across machines.** The protocol is 16 (v1.4 was 5; 6 added power
  control, 7 projects, 8 the usage state's account, 9 moving a chat, 10
  updating a machine, 11 a machine that's away, 12 MCP servers in the chat, 13
  `!` commands in the chat, 14 signing in to Claude, 15 chat names on request,
  16 continuing a chat with the other agent). The desktop and its local
  service still need the exact version; a remote service is accepted one version
  either way (15, 16 or 17 for a desktop on 16, `REMOTE_PROTOCOL_RANGE`; the Rust shell keeps its
  own copy of the version in `src-tauri/src/service.rs`). What a machine can do
  is read from the capabilities in its `hello`, not from its version: the
  desktop offers power control only with `power`, New project, Clone and Browse…
  only with `projects`, a machine as a target of Move to… only with `move`, and
  a waiting message for a machine only with `away`, and the MCP servers banner,
  dialog and menu item only with `mcp`, Add server and Remove only with
  `mcp-config`, `!` only with `shell`, Sign in, `/login` and `/logout` only
  with `claude-login`, Fork in a Codex chat only with `codex-fork`, Continue
  in Codex / Claude only with `continuation`, and Rename, Delete, New file and
  New folder in the Files tree only with `files-manage` (0.15.2, no protocol
  bump; an older machine shows them disabled with "Update Threadgarden on
  ‹machine› to rename and delete files."), and the Git panel and the Files
  tree's git markers only with `git` (0.16.0, no protocol bump; an older
  machine shows the panel's icon disabled with "Update Threadgarden on
  ‹machine› for Git."), and the Processes panel, its output tabs and the
  editor's ▶ only with `processes` (no protocol bump; an older machine shows
  the panel's icon disabled with "Update Threadgarden on ‹machine› for
  Processes."; see [Project processes](#project-processes)). A worker in
  WSL on a Windows PC also says `host: 'wsl'` in its `machine` (an optional
  field, no new version; its platform stays `linux`), and the desktop shows it
  as Windows (WSL). `machine.arch` (optional too) says `x64` or `arm64`: the
  card of a machine without `update` says releases have no arm64 build when
  it is arm64. On an older machine the New project and Clone tabs and
  Browse… show disabled with "Update ‹machine› to use this", and Move to… lists
  it disabled with "Update ‹machine› to move chats there"; power control without
  `power` isn't offered at all. A method a service lacks still answers
  `METHOD_NOT_FOUND` (it surfaces as any failed request). A machine outside that
  window shows as needing attention ("Different Threadgarden version").
- **Requests** `{id, method, params}` → `{id, result}` or `{id, error: {code,
  message}}`. Error codes the UI acts on include `GAP`, `RESUME_BLOCKED`,
  `CLAUDE_MISSING`, `NOT_LIVE`, `NOT_FOUND`, `FORK_FAILED` and
  `INVALID_PARAMS`. Methods cover places and lists (`places.counts`,
  `sessions.list`, `projects.*`, `search.quick`), chats (`chat.open`,
  `chat.older`, `chat.since`, `chat.create`, `chat.send`, `chat.respond`,
  `chat.fork`, `chat.end`, model/mode/effort controls, `chat.resumeCheck`),
  Threadgarden-side metadata, drafts, UI state, settings, `files.suggest`,
  `work.stopAll`, `service.shutdown`, `system.status` and (v1.3)
  `analytics.get`. `chat.markSeen` records that the user has seen a chat's
  latest turn ("Your turn", below).
  v1.3 (protocol 3) adds `usage.get` (the account's plan usage; `refresh`
  asks a running chat for a fresh reading) and `scheduled.create`, `.list`,
  `.get`, `.update`, `.cancel` and `.sendNow` (below).
  v1.4 (protocol 5): `hello` returns `machine` (id, name, platform,
  `headless`, home, capabilities); `machine.get` and `machine.rename`;
  `pairing.create`, `devices.list` and `devices.revoke` on the machine that
  is paired with; `pair.proof` and `pair.claim` for the device pairing; and
  `machines.list`, `.pair`, `.unlock`, `.update`, `.remove` for the machines
  this one pairs with and relays to (event `machines.changed`). Protocol 6
  adds the `power.*` methods and the event `power.changed` ([Power](#power)).
  Protocol 7 adds `folders.list`, `.complete`, `.create`, `projects.createIn`,
  `.create`, `.clone`, `.job`, `.cancel`, `.origins` and `github.status`,
  `.repos` ([Projects](#projects)). Protocol 8 adds `account` to the usage state.
  Protocol 9 adds `move.check`, `.target`, `.exportBegin`, `.exportPart`,
  `.abort`, `.importPart`, `.commit` and `.markMoved`, `movedTo` on
  `chat.open`, an optional `id` on `scheduled.create`, and the error codes
  `MOVING`, `MOVED`, `BUSY`, `TOO_LARGE`, `EXPIRED` and `ALREADY_HERE`
  ([Moving a chat](#moving-a-chat)). Protocol 12 adds `mcp.list`, `.approve`,
  `.signIn`, `.submitCallback` and `.act`, `chat.wake`, the event `mcp.changed`
  and the capability `mcp` ("MCP servers" under Lifecycle); it also adds
  `mcp.add` and `mcp.remove` under the runtime capability `mcp-config` (no
  protocol bump). Protocol 13 adds `shell.start`, `.input`, `.resize`, `.stop`
  and `.get`, the events `shell.run` and `shell.output`, `shell` (the run) on
  `chat.open`, `command` as a busy reason of `move.check`, the errors
  `SHELL_UNSUPPORTED`, `SHELL_BUSY`, `SHELL_NOT_RUNNING` and `SHELL_FAILED`, and
  the capability `shell` (`!` commands under Lifecycle). Protocol 14 adds
  `claude.account`, `.signIn`, `.signInCode`, `.signInCancel` and `.signOut`,
  the event `claude.account`, `signIn` on a system item, the errors `LOGIN_FAILED`,
  `LOGIN_NOT_STARTED` and `LOGIN_UNSUPPORTED`, and the capability
  `claude-login` ("Signing in to Claude" under Lifecycle). Protocol 15 adds
  `chat.regenerateTitle`, the errors `TITLE_GENERATION_FAILED` and `TITLE_TOO_SOON`, and the
  capability `title-suggest` (the Rename dialog's wand and Regenerate name,
  shown only for a machine with it; see Chat titles). Protocol 16 adds `chat.continue`,
  `continuationLinks` on `chat.open`, the event `chat.continuation`, the errors
  `TASKS_RUNNING`, `NO_HISTORY` and `SIGNED_OUT`, and the capability
  `continuation` ("Continue with another agent" under Data flows).
  The Timeline adds `chat.timeline`, `chat.timelineDetail` and
  `chat.timelineClose` (no protocol bump: a desktop facing a machine without
  them gets `METHOD_NOT_FOUND`, shows "Timeline needs a newer service" and
  ignores it for `chat.timelineClose`), timing fields on tool calls and system
  items, and an optional `ts` on user items ("Timeline" under Data flows).
  The stable sidebar order adds `sortAt` to chat summaries, projects and
  `chat.status`, and `order: 'stable'` to `sessions.list` (no protocol bump:
  a service that predates it ignores the param and sends no `sortAt`, and a
  caller that does not ask gets the status-first order; "Sidebar order"
  under Data flows).
  The alert links add an optional `events` list to `hello` (no protocol
  bump: a service that predates it ignores the param and sends every event,
  which the link drops unread; see Alert links under the phone).
  Project processes add `processes.list`, `.detect`, `.all`, `.start`,
  `.input`, `.resize`, `.stop`, `.restart`, `.dismiss`, `.get`, `.unwatch`,
  `.saveCommand` and `.deleteCommand`, the events `process.run`,
  `process.output` and `processes.changed`, the `PROCESS_ERRORS` and the
  runtime capability `processes` (no protocol bump;
  [Project processes](#project-processes)).
  Analytics by topic adds `analytics.setTopics` (local only) and an optional
  `byTopic` in the answer of `analytics.get` (no protocol bump: without it the
  app shows no such section; *By topic* under Analytics).
  The Skills button adds an optional `skill` to the commands of
  `chat.commands` (no protocol bump: with a service that doesn't send it, the
  button isn't shown; "Skills button" under
  [Deviations from the v1 design](#deviations-from-the-v1-design)).
  The usage pace adds an optional `history` to the weekly usage window (no
  protocol bump: with a service that doesn't send it, the weekly graph has no
  readings and no "Last 3 h" prediction; "Usage limits" under Data flows).

  under Data flows). Moving a chat adds an optional `begunAt` to the answer
  of `move.exportBegin` (no protocol bump: a desktop facing an older source
  uses its own clock, as before; [Moving a chat](#moving-a-chat)).
- **Local-only methods** (v1.4). Every request is dispatched with its
  origin, `local` (the loopback server) or `remote` (the TLS listener), and
  a method registered `localOnly` answers `FORBIDDEN` to a remote caller
  before its params are read. Local only: `machine.rename`,
  `pairing.create`, `devices.list`, every `machines.*`, the client side of
  power control (`power.probe`, `.pairPlug`, `.rename`, `.configure`,
  `.unlock`, `.list`, `.reading`, `.turnOn`, `.noteMeasurement`),
  `auth.setApiKey` and `service.shutdown`. `devices.revoke` runs remotely only for the caller's
  own device. Everything else (chats, lists, `work.stopAll`, …) is open to a
  paired device: every paired device has full control.
- **Events** `{event, data}` are pushed to every client (a paired device's
  socket whose `hello` named `events` gets only those): `chat.items` and
  `chat.status` per chat, plus list-level events (`sessions.changed`,
  `projects.changed`, `external.changed`, `index.progress`). `needsYou` and
  `chatFinished` (a Threadgarden chat ended a turn) tell the UI when to notify.
  v1.3: `usage.changed` (the usage state), `scheduled.changed` (every
  scheduled send, without image data) and `scheduledSent` (one went out;
  `late` when it was due while the service was not running).
- **Sequencing and resync.** Every `chat.items` / `chat.status` event carries
  a per-chat sequence number, and each chat keeps its last 5,000 events. A
  reconnecting UI asks `chat.since {seq}` for everything after the last seq it
  applied before disconnecting. Broadcasts during the new socket's `hello`
  are covered by that replay and cannot advance the cursor past a missed
  permission request. The UI buffers live events during the replay and merges
  them by seq. When the events are no longer available the service
  answers `GAP` and the UI reloads the chat with `chat.open`. Each service
  start numbers events in a new epoch (`epoch × 2³²`, the epoch persisted and
  advanced at every start), so a seq from a previous service process can never
  match and always gives `GAP`.
  The chats on screen catch up first, including both sides of a team. Other
  chats follow one at a time or when shown. The service also answers `GAP` when
  missed events exceed 1,048,576 characters of serialized data (`SINCE_CHARS`).
  After a timeout, the UI retries `chat.open` for a visible chat after five
  seconds and doubles the delay for each further timeout, up to a minute.
- **Streaming** is coalesced: a chat emits at most one `chat.items` event per
  33 ms, and items are upserted by id (a streamed text item keeps its id while
  it grows; a tool result updates its call).

## Data flows

**History comes only from the Agent SDK.** Threadgarden never opens a transcript
file. The indexer calls `listSessions()` for metadata (title, summary, first
prompt, cwd, branch, `lastModified`, `fileSize`) and, for sessions that are
new or whose `lastModified`/`fileSize` changed since they were indexed,
`getSessionMessages()`. Opening a chat reads it with `getSessionMessages()` and
maps every SDK message to protocol `ChatItem`s (`src/chat/normalize.ts`), the
same mapping live sessions use. Unknown message types and content blocks
become `unknown` items carrying the raw JSON, so a newer Claude Code degrades
to a generic rendering instead of breaking. A chat moved here from another
machine is read through the same SDK calls, given Threadgarden's own session
store (`{ dir, sessionStore }`) instead of the local transcripts
([Moving a chat](#moving-a-chat)). Token totals also need the subagents'
transcripts and what a compaction left behind: the SDK reads those too, in the
background (*Tokens of every reply* under Analytics), and Threadgarden itself
looks only at the sizes and times of the subagents' files.

**Very long histories.** The SDK parses a whole transcript at once, which takes
several times its size in memory, and a long-running chat's transcript can pass
1 GB. `RealAdapter.getSessionMessages` (`src/sdk/history-reads.ts`) keeps that
bounded: callers asking for the same state of a chat share one read; reads run
together only while their files total at most 128 MB, a larger one runs alone;
and a transcript of 64 MB or more is streamed through the SDK's
`importSessionToStore`, which takes about half the memory of a whole read. Of
those, the newest 128 to 256 million characters are kept, so a chat under 256 MB
is there in full, and nothing from before the compaction before the last one.
Search, the changed files and the message counts of Analytics cover what is kept
and, as in every chat, follows the last compaction. Tokens are still counted
from the whole transcript.

**Before that.** `getSessionMessages` answers only from a chat's last compaction
on. What comes before it, and what is not kept of a very long chat, is read when
someone goes back that far: `chat.open` answers `hasMore`, and once `chat.older`
runs out of items it asks `getEarlierMessages` for the part before.
`readEarlier` streams the transcript again, holds the newest 112 to 128 million
characters and stops at the message it was given. It then hands the SDK those
entries cut off where the conversation went on from (`parentUuid`, or
`logicalParentUuid` across a compaction), so the SDK answers with the stretch
before; and again, until what it holds is used up. Turns the user rewound away
from stay out, a part starts at a prompt, and compactions show as dividers. The
service holds the last part read for 5 minutes, for two chats at most. **Load
whole chat** in the app asks for page after page until the first message, shows
how far it is and can be stopped. Codex answers with its whole history.

Measured on Windows on 2026-12-29 with made-up 1 GB chats of 106,000 messages.
Opened: 360 MB at the highest for one compacted every 20 MB, 1.1 GB for one never
compacted. Read back to the first message: 40 to 50 seconds in 7 to 9 parts of
1 to 9 seconds, 1.3 GB at the highest, no step blocking the service for more than
0.2 seconds. The bundled service, started on both while three clients opened
them: 840 MB at the highest, 94 MB once idle. Before 0.22.1, two such chats took
over 4.6 GB within 8 seconds of the start. The app with 108,000 messages (430 MB
of text) loaded: 600 MB, and typing and scrolling as quick as before.

**Watcher.** The service watches `<config>/projects` recursively for
file-system events and maps event names of the form
`<project>/<session-id>.jsonl` to session ids (debounced 500 ms); it never
opens or reads the files, and if the directory does not exist yet it retries.
Changed ids go to the indexer's incremental refresh. Chats moved here are not
in that folder: every append to the store refreshes the chat instead.

**Indexer and full-text search.** Index state lives in `threadgarden.db`: one row per
session (metadata, the `lastModified`/`fileSize` it was indexed at, its
project) and an FTS5 trigram table of user and assistant text. Tool calls,
tool results and thinking are not indexed. A session's text is capped at 2 Mi
characters, keeping the most recent text. Re-indexing a session pages through
its messages (yielding to the event loop between pages), writes the new text
as a staged *generation* of FTS rows, and makes it current with one short
statement; old generations are deleted afterwards. A failure part-way leaves
the previous text searchable, and the event loop never blocks on a large
session. A full sync runs at every start in the background; the UI shows
progress in Settings and works meanwhile.

**Projects.** A project is a working directory that has sessions, grouped by
real path; git worktrees are grouped under their repository (from `git`
metadata, read-only). Display names are directory basenames, disambiguated by
their parent when two collide. The list is ordered pinned first, then by most
recent activity, where activity includes what Threadgarden's live chats are doing
right now: a project rises as soon as a chat in it is active, and
`projects.changed` (at most once a second) tells clients when live activity
changed the order. Each project says whether its folder still `exists`
(a `stat`, cached per folder, refreshed at most every 60 s and after a sync);
the UI groups the missing ones under Missing folders (with "Hide all missing",
which hides each through `projects.update`). At most two checks run
at once and one per volume, so a hung network share delays only its own
folders.

**Project icons** (v1.3). `projects.icon {projectId}` answers the icon a
project already has as a `data:` URL, or null. The service looks in the
project's folder (never the Claude config dir), in order: `<link rel="icon">`,
`shortcut icon` and then `apple-touch-icon` hrefs in `index.html`,
`public/index.html`, `src/index.html` and `src/app.html` (resolved against
the html file's folder and against `public/` and `static/`; remote and
`data:` hrefs are skipped; `%sveltekit.assets%` and `%PUBLIC_URL%` are
dropped); then fixed paths (`favicon.svg|ico|png`, `public/favicon.*`,
`static/favicon.*`, `app/favicon.ico`, `app/icon.*`, `src/app/favicon.ico`,
`src/app/icon.*`, `assets/icon.*`, `icon.png`, `logo.svg`, `public/logo.*`,
`src-tauri/icons/icon.png`, `.github/logo.*`); then the same fixed paths in
each folder of `apps/*` and `packages/*`, alphabetically. A file is used only
when its real path is inside the project's real path (a symlink out of the
project is refused), it is a regular, non-empty file of at most 512 KB, its
extension is png, ico, svg, jpg/jpeg, webp or gif, and its first bytes match
one of those types (SVG: text starting with `<svg`, or `<?xml` containing
`<svg`; SVG only from a `.svg` file). The MIME type comes from the bytes, so a
`favicon.ico` that is really a PNG works. An SVG shown through `<img>` runs no
scripts, and the CSP already allows `data:` images. The search is async and
makes at most 200 file-system calls; directory listings decide which paths
exist, so only present files are stat'ed. At most two searches run at once,
and requests for a project join its search in flight. Answers (null too) are
cached per project: a cached icon stands while its file keeps its size and
mtime (one `stat` per request) and the project is searched again after 10
minutes or when the file changed or vanished. A project whose folder is
missing (the cached folder check above) answers null without touching the
disk. The UI asks once a project's icon element scrolls into view (one shared
IntersectionObserver), applies a burst of answers together on the next frame
(an answer that changes nothing on screen is dropped), keeps the answers in
memory (asking again after 10 minutes, on a projects refresh) and
shows them as rounded images at the row-icon size (1rem: the spec's 16 px,
scaled with the interface size like the other row icons) in the places
column, the chat header and the quick switcher (search hits now carry
`projectId`). Without an icon, or
while it loads, a project gets a letter tile: the first letter or digit of its
name (the base of a disambiguated `parent/base` name) in white, drawn as CSS
content so the row's text stays the name, on one of eight colours picked by a
hash of the project id, each with at least 4.5:1 contrast to white.

**Catalog and paging.** Lists combine three sources: index rows, Threadgarden's own
live chats (status, what they wait for) and external sessions. The live and
external rows (the *overlay*) are small and change constantly, so they are
returned in full on the first page of any place; later pages are index rows
only, keyset-paged and excluding overlay ids, so the cursor never drifts when
a chat changes status. Hidden projects stay visible in Needs you and Running
(an agent waiting for you is never hidden) but are left out of Active (v1.2;
formerly All chats) and the other bucket places.
Running lists the working chats and (Ruling R29) every live Threadgarden chat with a
running background task (an agent or process, not paused or finished), even
while its turn is idle: an idle chat whose dev server still runs is listed
there with its status still idle and its `runningTasks` count, and it counts
in `places.counts.running` and its project's running count. The session host
reports each change of that count, and the service sends `sessions.changed`
for the chat so lists refresh. `backgroundAgents` (no protocol bump: optional,
absent from older services) says how many of those tasks are agents, leaving
out background shells, monitors and a running `!` command; the usage nudge
goes by it.
Titles follow Threadgarden custom title → generated title (v1.2) → Claude Code's own
title → summary → provisional title (v1.2) → first prompt. The summary is
skipped when it equals the first prompt or the chat has a provisional title
(without a title of its own, the SDK's summary is just the latest prompt). All
but a custom title are cut to 80 characters.

**Starting a chat.** New chat sends `chat.create` with the folder, the first
message and the picked model, permission mode and effort. Effort lists the
chosen model's `supportedEffortLevels` (hidden for a model with none) and
starts with Default effort, which sends none. A pick is a start option of that
process (the SDK's `effort`), so unlike the header's `/effort` it does not
change Claude Code's saved default. **Start without a message** (capability
`chat-create-empty`) sends empty text with no images. The service starts the
agent and sends it nothing, writes the chat's row and a `chats_waiting` row
with its model and effort, and records its mode. Like a team's pending agent,
a waiting chat has no transcript, so `db.notStarted` makes it start rather
than resume (also when its process restarts, as after removing an MCP server
or a sign-in), read no history, and keep its row through the sync. The first
message handed to the agent ends the wait and names the chat, as for any
untitled chat; a `!` command's entries, which give it a transcript, end the
wait too. It can't be moved until then. New chat offers it on a
connected machine with the capability, never for a team (whose first message
is its first turn); text typed in New chat becomes the chat's draft, unsent.
An older service would send the empty text, so New chat never asks one.

**Messages sent while Claude works.** Every message goes to Claude Code with
`priority: 'next'`: an idle process starts on it at once, and a working one
reads it at the turn's next step, between two tool calls, as the terminal does
with a message typed while Claude works. (A message with no priority may be
held until the whole turn ends, which is why none goes without one.) Claude
Code reports what happens to each message with `command_lifecycle` frames
(`queued`, `started` when a turn takes it up, then `completed` or
`cancelled`), and `system/status` and `result` frames list the messages a
turn has read. Until a message sent while Claude works is `started`, the
service keeps it out of the transcript and lists it as *queued* in
`chat.status` and `chat.open` (`queued`); then it joins the transcript where
Claude read it, which is also where history has it. The UI shows queued
messages after the conversation, greyed out, as the terminal does (the queue
says how many images a message has, not the images); when Claude reads one it
stays where it is and is no longer greyed. As in the terminal, a turn blocked
on one long tool call (a ten-minute build, a foreground subagent) reads a
queued message only when that call ends. A turn that ends while a message is
still queued is not finished (Claude goes straight on to it, so the chat stays
working until that message's own `result`, or, should one ever come without a
result, until every message taken up since has completed, or until a message
it waited for is cancelled or taken back instead, which no `result` follows); a
message Claude read during the turn does not hold the turn's end back. With a
Claude Code that sends no lifecycle frames, queued messages join the transcript
at the next `result`, where such a CLI takes them up.

As in the terminal, a queued message can be taken back before Claude reads it:
each greyed row has Remove, and Up in an empty message box brings the last one
back into the box to edit (`chat.withdraw`, which sends Claude Code's
`cancel_async_message`; `NOT_QUEUED` once a turn has it). Stop interrupts with
`cancel_queued`, so Claude Code cancels what is still queued rather than
running it next, and those messages, like the ones a process that ended never
read, come back: the service puts their text in front of the chat's saved
draft, one per line (`withReturned`), and emits `messagesReturned` with their
text and images, which the chat's composer, if one is on screen, puts in front
of what it holds. A UI that has not loaded the draft gets the text from the
service; with no composer on screen the images are not kept.

**Your turn.** When a Threadgarden chat's turn ends (a `result` that leaves it
waiting for the user, not one with a message still queued, and not one of a turn
the user stopped from Threadgarden with Stop or Esc), the service stores
the time in `threadgarden.db` (`turn_state`, Threadgarden's own table) and emits
`chatFinished`. In a Claude chat, nor is a `result` while a background agent
or workflow of the chat still runs (`task_type` `local_agent` or
`local_workflow`; a background shell or monitor, a teammate or a workflow's own
agents do not count): Claude Code wakes the main thread when it ends, and the
`result` of the turn the last one's end wakes is the turn end. That `result`
still moves the chat up, names it and ends a handoff; only the unread state and
`chatFinished` wait. When no turn has started (a main-thread `system/init`)
30 s after the last agent ended (`AGENT_WAKE_GRACE_MS`; Claude Code starts none
for some ends), the waiting turn ends then, and so it does when the process is
closed between turns (a restart). Nothing waits after an error `result`, or
after a turn the user's own message started while the agents already ran, if
it started none itself. Stop and End drop the wait, and a process that dies
leaves the chat `failed`, as any crash does. A Codex chat never waits: nothing
is known to wake it. Meanwhile the idle chat is listed under Running (R29).
A question or permission request (`needsYou`) is announced at once, agents or
not. The desktop's lists and notifications and the phone's alerts all follow
`chatFinished` and `unread`, so they agree. A chat is `unread` while its last turn ended after it was last
seen (`chat.markSeen`, also implied by `chat.send` and `chat.create`) and it is
neither waiting on the user nor working. Needs you lists the waiting chats
first, then the unread ones by most recent turn end, and its count includes
both. The two times are ordered by operation as well as by clock, so a turn
end and a seen mark in the same millisecond still compare correctly.
The UI decides what "seen" means: a chat is marked seen while it is the active
tab of a focused window (at once on `chatFinished`, otherwise after the tab
has been shown for a moment, so tabs only passed through stay unread), and it
posts the "finished — your turn" notification only for chats not on screen.

**Sidebar order.** Chats and projects sort by `sortAt`: a chat's last user
message or handoff (a turn that ended, a permission request or a question),
never by streamed output or tool activity, which only the row's time label
(`lastActivity`) shows. It is kept in Threadgarden's own `sidebar_order` table,
raised and never lowered (`Db.raiseSortAt`), so opening a "Your turn" chat or
answering its request leaves it where it is. What raises it: a message sent
from Threadgarden (queued or not), a turn's end, a chat starting to wait on the
user, a newer user message in a transcript the indexer reads again (one typed
in a terminal) or, when no turn of the chat runs that Threadgarden or the
poller knows of and the reply is a minute old, the reply that ended its last
turn (a handoff Threadgarden did not see; an error reply counts), and what the poller sees of an
external chat (it starts working from idle, it stops working, it starts
waiting, it goes from waiting to idle; first seen, it counts from when its
process started). A time more than a minute ahead of the clock is ignored,
so a machine whose clock runs ahead cannot pin a chat at the top. A chat new to the index starts at its last
change; on upgrade, chats start where their last turn ended as Threadgarden
recorded it, else at their last message (statistics), else their last
change, with no transcript read again. `sidebar_seen` keeps the statistics
and turn end this build took into account per chat, so an open acts once on
what an older Threadgarden changed since: its recorded turn ends raise their
chats, the chats it read again get their statistics read again by these
rules, and the rows of chats it deleted go. The table carries each chat's project
and is indexed by `(sort_at, id)` and `(project, sort_at, id)`: `sessions.list`
with `order: 'stable'` keyset-pages on it, a live or external chat taking its
index row's place with its live summary and one not indexed yet merged in by
its key, so the cursor holds no ids and a status change moves nothing (a
cursor of another list or order is refused with `INVALID_PARAMS`). A chat
raised above a cursor shows at the next reload. The project list takes each
project's newest `sortAt` with one index lookup. The first `chat.status`
after a message or a request carries the chat's new `sortAt` (only that one,
not the header updates of a streaming turn), so the UI patches the row and
moves it up in place. It refetches only for Needs you and Running (which list
by status), for a machine that predates `sortAt`, and for a chat not loaded
that rose above the last loaded one, after asking its summary whether the
place lists it (project, bucket, hidden projects; a query's results take no
chat in because it rose). Rises heard while a reload waits on a machine are
applied to its answer, since each comes once. Across machines, the page of such a machine
(its live chats first, by status) is sorted before it is merged, and a desktop
that predates `sortAt` gets the status-first order it merges by. The running
agents (`AgentsState`) ask for that order too: its first page of a bucket
carries every live and external chat.

**Buckets** (v1.2). Every chat is Active, On hold or Archived, stored in
Threadgarden's own `chat_buckets` table. `sessions.list` takes the places `active`,
`onHold` and `archived` (`all` is an alias of `active`), and a project place
lists its active chats unless `include` adds the others; Needs you and Running
span every bucket. `chat.setBucket` moves chats in bulk and refuses, per chat,
to archive one Threadgarden runs (`LIVE`: the UI asks "End this chat and archive
it?", ends it and retries) or one running elsewhere (`RUNNING`); the UI
reports the chats it skipped. Archiving marks chats seen (Ruling R32). A hold
whose time runs out (checked at startup and every 60 s) returns the chat to
Active as `backFromHold`: listed under Needs you, announced with
`chatBackFromHold`, and cleared by `chat.markSeen` (which the UI sends when the
chat is viewed, as for unread chats) or a message. Bucket and project lists
keep it at its place in the sidebar order, like an unread history chat (Ruling R34). A hold that ends while its chat works or waits on
the user is not flagged until the chat is idle, and so is not announced then;
the UI announces it at its next connect. The UI announces holds that end
together in one notification, and, once per hold, the ones that ended while no
window was connected (it keeps the announced ids in `uiState`, and forgets an
id when its chat is put on hold again). An archived chat returns to Active
when it is sent a message, or when it runs as an external session, which
Threadgarden notices only while external-session polling is on (and `claude agents`
is available). Sending a message to a chat on hold ends the hold too (Ruling
R36). `chat.archiveOlder` archives a place's idle, seen, unpinned chats older
than N days (with `dryRun` for the confirmation's count, Ruling R35). A
coordinator and its threads move together only when all their unarchived
chats qualify and no thread is queued. Quick
search ranks archived matches after all others and flags them, keeping up to
3 places for them (at most half the results), and the UI lists them in their
own group.

**Switch agent in this chat** (capability `agent-switch`). Desktop and phone
offer the provider beside the model picker on a connected machine. The first
switch explains what will be shared. During a turn you can interrupt or wait.
Waiting is local to the open chat view and can be cancelled. A running shell,
background task, user-scheduled send or loop must finish or be stopped before
switching. A loop still counts when its process has stopped. A successful
switch cancels the old agent’s automatic continuation after a usage limit.
To schedule work for that agent again, switch back to it first.

`chat.switchAgent` links two native session IDs in `agent_pairs`, keeping their
permissions, models and effort settings independent (a team turn takes the
active agent's permission mode, see below). The first switch starts
an idle session with no user message. The pending row survives history scans
until the first send. Only the active ID appears in the sidebar. Both remain
readable by ID. Sends, wakes and loop resumes targeting the inactive ID are refused.
The tab, colour, file workspace and draft follow the switch.
Chat and Turns combine the two streams by user turn time, with provider marks.
Native actions such as forking, timeline detail and controls use the selected
agent. Moving the pair to another machine is unavailable.

On a normal send, the service appends the other agent's new context using the
recipient's stored cursor. The cursor matches the last two shared items by
content near the saved offset, even when disk history has different item IDs.
A changed history that no longer matches the cursor
gets a fresh bounded extract. The extract includes the title, folder, messages,
completed tool calls and task lists. For long gaps it adds an extractive summary
of selected messages and tool outcomes alongside the recent transcript. Images,
thinking and permission prompts stay with the original provider. To prevent
Claude Code from expanding file references or changing its thinking mode, the
service replaces `@` with `＠` only at the start of a token followed by non-space
text, and `ultrathink` with `ultra-think` in quoted history sent to Claude. A note
explains how to restore the original spelling. Email addresses and embedded
`@` characters stay intact. The direct user prompt stays intact. Slash commands
keep their original input. The context remains in the receiving provider's
history. Threadgarden strips the marked suffix from the displayed prompt and
future handoffs. A queued prompt may be withdrawn, so its cursor is left
unchanged and the next send may repeat some context.

**Downgrading** to a service without `agent-switch` on this database lists both
native chats separately. That service shows raw `<threadgarden-context>` blocks
in the receiving chat’s history and cannot enforce the inactive agent’s schedule
restrictions.

**Continue with another agent** (protocol 16, capability `continuation`). A
chat's state menu offers **Continue in Codex** or **Continue in Claude**, on its
own connected machine and only when that machine's `hello` lists `continuation`;
Continue in Codex shows disabled, with the reason, where `chat.models` lists no
Codex model for the chat's folder. Confirmation (`chat.continue`) ends the source
session and starts a distinct native session of the other agent in the same
folder; the source stays readable. No inference is asked of the source agent, and
no native session, credentials, permissions or prompt cache is converted.

Everything that can refuse runs while the source still runs: the target's runtime
(`CODEX_MISSING`, `CLAUDE_MISSING`, `API_KEY_REQUIRED`) and, for a Claude target,
a sign-in this machine knows has expired (`SIGNED_OUT`; Codex's sign-in can only
be known by starting Codex), the folder, another process holding the chat
(`RESUME_BLOCKED`), background tasks or a `/loop` wake-up the source holds
(`TASKS_RUNNING`: ending would kill or drop them), and the strict history read of
an established chat (`NO_HISTORY` when nothing is readable). The export is written
once before anything stops, so a disk that refuses it refuses early. Only then is
an owned source's turn stopped, and nothing refuses after that: if the turn has
not stopped within ten seconds, `STOP_FAILED` says the stop couldn't be
confirmed (it may still land) and nothing was continued. A queued message the
stopping turn took up after all shows in that turn, not among the pending
instructions. What the stopped turn added is read from the same session
(same item ids, so nothing twice), and the source is ended exactly as `chat.end`
ends it: the host lets it go, its cached history is dropped and it is indexed. The
move lock is held throughout, so sends, wake-ups and moves wait (`MOVING`).

The export is `<dataDir>/handoffs/<target>/history.md` (folder 0700, file 0600),
a folder per target so a Claude target gets exactly that folder as an additional
directory (`additionalDirectories`) and reads it without a permission prompt. Every
process the target starts (a resume, a restart after a failed turn) gets it while
the history waits, and none once it is gone. What it holds, as the
confirmation says: the chat's title and folder path; user and assistant messages,
subagents' too (one over 12,000 characters or 400 lines keeps its start and end;
lines over 1,000 characters are wrapped); each tool call's input and output, task
lists and notes trimmed to their first and last 15 lines (each line and the whole
capped); messages still queued as "Pending instructions", newest kept first within
12,000 characters (they also return to the source's message box, as with any
stop); then turns newest first, rendered only while they fit. The whole file is
capped at 60,000 characters and 1,800 lines (more than three images of a message
are counted, not named, and backtick runs over 50 are shown by their length so no
line passes 1,000 characters), so it fits one call of Claude Code's
Read tool (2,000 lines, 25,000 tokens); the file says how many turns and queued
messages were left out. Thinking, images and opaque provider records are not
copied, and terminal escapes and control characters are removed. Section headings
carry a random marker, and every message, tool input and output sits in a code
fence longer than any backtick run inside it, so text from a tool or a file can't
pass for a turn and a trimmed message leaves no fence open. The target's first
message names the file's path as it is. The file is deleted once the target ends
a turn that succeeded; a failed one (a limit, a sign-in, an overloaded API) leaves
it for the retry. A sweep at start and then hourly removes a file whose target
this machine doesn't know after an hour, any file after a week, and the single
`<target>.md` files of the first build.

A local `chat_continuations` row links source and target. It is written just
before the target starts (a failed start forgets it), so a retry finds a target
that started even if a later step failed, and nothing after the start fails the
request. `chat.open` returns `continuationLinks` only for chats this machine knows
(a target that failed to start and is gone after a restart is hidden, and its row
forgotten after a day), and `chat.continuation` sends both chats' links when a
target starts, so every open view updates. A chat that already continued is not
offered Continue again; it shows its link. Links stay on their machine: a moved
chat's links are not carried, and the moved-away copy left here still opens (it
names where the chat went). Client-chosen target ids make retries idempotent (the
desktop keeps a chat's target id until a continuation succeeds); a recorded target
this machine no longer knows is started again. The phone core refuses local
`chat.continue` (it runs no agents); a remote machine's scope handles it normally.

**Chat titles** (v1.2). Claude Code titles only its terminal sessions, so a
chat Threadgarden starts gets a provisional title at once: the first sentence of the
first line of its first message (also set when Threadgarden continues a chat that
has no title of any kind). After the chat's first turn, if "Name new chats
automatically" (`autoTitles`, on by default) is on, the service asks a small
model for a 3–6 word title, at most once per chat, at most two at a time and
with a 20 s timeout. The request is one Agent SDK `query()` with a string
prompt, which starts one more `claude` process: model `haiku`, a naming system
prompt, the first message and the start of the first reply (2,000 characters
in all), `persistSession: false` (`--no-session-persistence`: no transcript),
`settingSources: []`, no tools (`tools: []`, `strictMcpConfig`), one turn and
no thinking, with the same `claude`, environment and authentication as the
user's chats. Because it loads no settings, it is skipped (Ruling R33) when
the user, project or local settings set `apiKeyHelper`, `awsAuthRefresh`,
`awsCredentialExport`, `customHeadersHelper`, `forceLoginGatewayUrl`,
`gcpAuthRefresh`, `modelOverrides`, `otelHeadersHelper` or `proxyAuthHelper`, or an `env` variable
about where a request goes, its account, its connection or what is reported
about it (`ROUTING_ENV` in `chat/title-routing.ts`), or cannot be parsed, so it
never goes around the provider the user chose. Such a variable counts even when
set to `""`, which cancels one the shell exported. Any other variable, like a
package manager's, does not stop it. The answer is cleaned (its first line, without
quotes, labels or end punctuation; more than 10 words is no title) and stored
in Threadgarden's own `chat_titles` table, next to the provisional title; any failure
keeps the provisional title and is logged at debug level, without content. A
generated title is cleared when Claude Code's own title of the chat changes
later (a rename in the terminal). While the query's process runs it is listed
by `claude agents`: the poller counts its session id as Threadgarden's own while it
runs and for 15 s after it ends, so it never shows as an external chat.
**Chat titles.** A new chat gets a provisional title from its first message.
With "Name chats automatically" (`autoTitles`, on by default) enabled,
Threadgarden considers the first and recent substantive main-thread user and
assistant messages (at most 12,000 characters). Tools, child transcripts,
internal handoff notes, queued messages and unfinished output are excluded.
The model returns a short title, or an explicit keep/defer decision if the
current name is adequate or the task is still unclear.

An initial check runs after the first substantive user message receives a reply.
The next check requires three additional substantive user messages; subsequent
checks require five additional messages and at least 30 minutes since the last valid check. Checkpoints survive service restarts;
opening a chat alone never generates a title. The answer is read as JSON even
inside a Markdown code fence or a sentence. A failed check (a malformed
answer, a timeout, a provider error) keeps the old name and does not consume
the refinement interval, but the next automatic check waits 5 minutes,
doubling with each failure in a row up to 6 hours (`title_failures`), so a
chat whose naming keeps failing does not pay for a call at every turn end; a
valid answer starts over. Existing native names are not automatically taken
over. A native rename relinquishes automatic naming, and names set in
Threadgarden are protected by an atomic revision even when renamed away and
back while a request is running. A name no one chose is no rename: one of
Threadgarden's own, or the interim name Codex's TUI makes of a thread's first
message until its generated title comes (whitespace collapsed, past 60
characters its first 59 and `…`); a rename to anything else, the message's
opening words included, counts as the user's, and so does Codex's generated
title, which can't be told from a `/rename`. The naming schedule
(`title_checks`, `title_failures`) goes with a deleted chat and with one moved
to another machine; like the rest of Threadgarden's metadata, the name stays
with the old copy, so a moved chat is not named automatically on the target.

The magic wand beside the **Rename chat** field (also opened with F2) suggests
a name into the draft only. Saving remains explicit; cancelling keeps the
saved name and suggestion requests do not advance automatic checkpoints.
`chat.regenerateTitle` suggests unless the client asks to save (`apply`).

**Regenerate name** in the chat header asks for a new name and saves it,
including for old and paused chats, without resuming them. Both use a prompt
without the automatic check's "keep the current name" answer, so a click
always asks for a name; when the answer is the current name the header says
so. It works when automatic naming is off. A chat the user named keeps the
new name as their own (automatic naming stays off until they clear the name
in Rename); a chat named automatically gets it as its generated name. A newer
message or intervening rename prevents stale work from overwriting it.
Requests are serialized per chat, with at most two running globally and a
timeout covering preparation as well as model work (20 seconds for Claude,
30 for Codex, which starts an app-server per request). A request takes the
place of the chat's automatic check still waiting, takes a new name a running
one saves, and is shared by a repeat while it runs, so a click is not billed
twice (a save while the wand's suggestion runs saves that answer). A new
request for a chat comes at least 2 seconds after the last, and at most 20
start in a minute over all chats (`TITLE_TOO_SOON` otherwise): each is a paid
call a paired device could send at will. Ending the chat cancels its automatic
check but not a request the user made. Answers lose terminal escapes and
control and format characters (zero-width, bidi overrides) before they are
checked. Names remain Threadgarden metadata; no native transcript or title is
written.

Claude title requests use one tool-less, nonpersistent Agent SDK query through
`haiku`, with the user's authentication. Settings that could route the query
elsewhere still skip it (Ruling R33). Codex uses the original conversation's
provider and login (the configuration's when the chat recorded none), on the
model its catalog describes as fast and cheap or whose id says `mini` (when
the provider is OpenAI's own; else the chat's model) at the lowest reasoning
effort the catalog lists for it (none named when it lists none), in an ephemeral native thread with tools, extensions,
MCP servers and project instructions disabled, and verified read-only
permissions. Title query processes are hidden from external chat listings
while running and for 15 seconds afterwards. Naming never sends a message to
or resumes the source conversation, so it does not change that conversation's
prompt cache. The isolated request has its own inference cost and may be uncached.

**Analytics** (v1.3). Most statistics come from the same `getSessionMessages`
walk that indexes a session's text (`src/history/stats.ts`), so they cost
no extra read: per local calendar day and model, user and assistant messages
of the main conversation; tool calls by name and Agent/Task calls by
`input.subagent_type` (tool-use ids count once); messages per day and hour;
and the first and last message time. That walk gives the main conversation
from its last compaction on, so messages and tool calls before it, and
subagents' own, are not in these figures. Tokens are gathered apart, from
every reply (*Tokens of every reply*, below). Tool results, `isMeta`/compaction
entries, subagent prompts and CLI envelopes other than typed commands are
not user messages; replies of the `<synthetic>` model are skipped. Unknown shapes count as absent. A
message without a timestamp takes the previous one's, else the session's
creation time. The rows live in Threadgarden's `stats_sessions` (per-session
totals and a `version`), `stats_days`, `stats_hours`, `stats_tools` and
`stats_agents`, keyed by day first, and are replaced in one transaction
whenever the session is indexed again and deleted with it. The same
transaction adds and subtracts them in `stats_all_*`, the sums over every
session, so the all-projects view never scans per session.
`stats_sessions.total_tokens` (all four kinds, summed when the row is
written) is what the chat lists show beside a chat's age
(`ChatSummary.totalTokens`): a page joins one row per chat, and the reads
over every chat that never show it (the catalog's corpus, analytics titles)
leave it out.

*Tokens of every reply.* Both providers count input, cache reads and writes,
and output once each. Codex reports cumulative usage per thread. The adapter
records the differences by turn, falling back to the last request when
there is no baseline or the counter resets. These totals measure tokens processed across requests,
including repeated context. A chat's tokens and cost include its subagents'
replies and those from before a compaction. `stats_replies` keeps each API
reply of a chat once, by message id (Claude Code writes one entry per content
block, each repeating the id and usage; a forked subagent repeats its
parent's replies), with its own local day, its model and its input, output,
cache-read and cache-creation tokens (the 1-hour cache writes also apart).
Replies are only ever added; the tokens in `stats_days` are their sums. They
never count as messages or activity and never move a chat in the sidebar.
They come from three reads, all through the SDK:

- The index walk adds the replies it sees, on the spot.
- Once per chat, in the background, all its transcripts are read whole:
  `importSessionToStore` with a store that keeps nothing. It gives every
  entry, compacted or not, and every transcript under the chat's `subagents`
  folder: subagents of subagents lie beside the others, a workflow's agents
  in deeper folders. A chat moved here is read from its store instead.
- After a later index of the chat (a turn ended), also in the background,
  `listSubagents` and, for the transcripts that are new or changed,
  `getSubagentMessages`. The SDK does not say when one changed, so the service
  looks at the files' sizes and times (`history/subagent-files.ts`; it never
  opens them) and keeps what it saw in `stats_subagents`. One that grew is
  read again at most once a minute, and a chat running outside Threadgarden is
  looked at once a minute. When the conversation starts at another message
  than before (it was compacted), the main transcript alone is read whole
  once more.

`getSubagentMessages` starts at a subagent's last compaction, as
`getSessionMessages` does for the chat. So for a subagent that compacted and
ran after its chat was first gathered, only the replies since then count,
plus any read while it ran. Reading them all would mean reading every
transcript of the chat again.

Codex reports usage only while Threadgarden runs the chat. Each thread reports
its own, so the adapter records an agent's per turn in the chat's journal,
under the agent's model; the index walk then has it all. Chats run in a Codex
terminal have no usage in their history, agents or not.

*The background.* `stats_sessions.version` says how far a chat is:
`MAIN_STATS_VERSION` after its index walk, `STATS_VERSION` once all its
transcripts were read. Chats below that (new ones, and ones an older
Threadgarden indexed) are gathered after a sync or refresh, newest first; the
full-text index is left alone. Chats without any statistics are walked first,
four per turn of the indexer's serial queue, with the usual event-loop yields
between slices of 100 messages. The transcripts are read outside that queue,
one chat at a time, so refreshes of changed chats never wait for them, and a
chat whose turn just ended goes first. Chats mid-turn wait for their next
index; a session that cannot be read is skipped until the next start.

*Estimated cost.* `history/prices.ts` has the API list prices. 1-hour cache
writes cost twice the input price, others the 5-minute price. Models without a
price are named and left out. Analytics sums the days in its range.
`chat.open` and `sessions.summaries` add a chat's own sum
(`ChatSummary.estimatedCost`) once the chat is at `STATS_VERSION`; list rows
do without it. The chat header shows it as `≈ $1.23` (on the phone, in the
header's menu) unless the chat runs on an API key, which shows the cost Claude
Code reports. It is an optional field, with no protocol bump: an older app
ignores it, and with an older service nothing shows.

*A team's usage.* A team (`agentPair`) lists as one row, its active agent's,
so its summaries also carry both agents together (`ChatSummary.teamUsage`):
`totalTokens` on every summary, `estimatedCost` where the chat's own is sent,
once both agents are at `STATS_VERSION`. The list row and the header (and its
phone menu) show these, saying "Claude and Codex together"; the team controls
keep each agent's own figures. An optional field, like `estimatedCost`: with
an older service a team shows its active agent's figures, as before. On an API
key the header still shows the cost Claude Code reports, Claude's only.

`analytics.get {range, projectId?, detailed?}` aggregates in SQL: ranges end today
(the service's local day); "all time" starts at the first day with a message
or a reply's tokens and is bucketed by week (Mondays) past 120 days. Chats wholly
inside the range count with their stored totals, so only the ones crossing
its start are summed per day. The title words come from the titles the app
shows (the catalog's cached corpus): English function words, chat filler,
numbers, words under three letters and a word every one of five or more
titles shares are left out. `pending` counts the chats still waiting for
the backfill; the UI refreshes while it is not zero.

The desktop starts with all online machines. Each machine answers for its
own calendar and current chat catalog. Moved-away copies are excluded.
The desktop combines the answers, names unreachable machines and keeps
each chat and project attached to its source machine. Topic grouping
remains a local setting. Servers without the optional `details` field
still contribute their summary, with an indication of missing detail.

With `detailed` enabled, the service calculates totals per project and
runtime before bounding the reply. Each machine returns up to 500 chats,
prioritising estimated cost, repeated tool calls and token use. Byte
limits also apply to long labels and rankings. A partial list suppresses
high-cost comparisons. For a complete list with at least five positive
estimates, high cost means at least $1 and four times the median positive
estimate. A possible loop means at least 20 calls to one tool making up
at least 80% of calls and at least ten per user message. This can include
legitimate batch work. Neither flag changes the running chat.

Plan limits come from live Usage readings grouped by provider and account
on contributing machines. They cover the entire account even with a
project selected. The estimate extrapolates the average pace since the
window began, only for fresh readings with a known duration and reset.
It is hidden early in a window and when access is blocked.

*By topic* (design
`docs/superpowers/specs/2026-12-10-analytics-topics-design.md`). Once the user
presses **Group by topic** (`analytics.setTopics`), `ChatTopics`
(`chat/topics.ts`) sorts the chats in the background with the request the
Claude chat names use (`chat/small-model.ts`). `TOPICS` is the fixed set; any
other answer counts as a failure. A call takes up to 20 chats, the last changed
first, each with its name and the start of its first four messages (about 1,200
characters at most). Calls run one at a time, at least a second apart, and only
while nothing is being indexed. A chat is sorted once, when it has a reply, no
turn of it runs and it hasn't changed for a minute. Codex chats are left out.

- `topic_sorting` holds the switch and the wait after failed calls;
  `chat_topics` holds a chat's topic with `TOPICS_VERSION`, or its own failures
  (after 5 it stays without a topic). So a restart goes on where it stopped.
- It pauses while Claude Code can't run or isn't signed in, while a usage limit
  that covers the small model is reached, when settings would route the request
  elsewhere (Ruling R33), and after a failed call (5 minutes, doubling to 6
  hours). `byTopic.paused` gives the reason, and the section says it.
- Turning it off aborts the running call and starts no other. The topics stay.
- `analytics.get` only reads: it never starts a call. The row without a topic is
  the totals minus the sorted chats, so the rows always add up to the tiles.
  While chats are being sorted the UI refreshes without dimming the charts.

The UI shows Analytics as a tab among the chat tabs
(`TabsState.analyticsOpen`/`analyticsShown`). It opens first in the focused
group and can move to any group like a chat ([Editor groups](#editor-groups)),
but it is not in the list of open chats, so loading, "Your turn" and
notifications never see it. While it is in front of the focused group no chat
is active; the chat it covered comes back when it closes, and is what the saved
layout remembers.

**Chat view.** `chat.open` returns the last N items of the SDK history merged
with the live session's items (the live version wins for anything both have),
plus the current seq. For a nonempty page, any unanswered requests older than
the page come separately in `pendingBeforeTail`. They can be answered at once
without changing the cursor for `chat.older`. A later page or a live answer
supersedes each request by item id. The normalized history of a chat is cached (bounded at
about 32 Mi characters across chats) while the chat's indexed size and mtime
are unchanged, or for the life of the session object while Threadgarden holds the
chat. Older items page in with `chat.older`. While a turn of a chat
Threadgarden runs is working and nothing since the latest user message streams,
runs a tool or waits on the user (`quietTail` in `chat/rows.ts`), the list
ends with a "Waiting for Claude…" row and the seconds waited; it appears after
400 ms of quiet, so back-to-back outputs never make it flicker.

Below each of your messages is when it was sent (`UserItem`), in the turn's end
line's form (`finishedAt`); a queued, nested or untimed one has none, and it is
left out of a copy.

**Turns.** A chat can be shown as Turns instead (the Chat/Turns/Timeline
switch in its header, chosen per chat and remembered for the app's run; every
chat opens as Chat): each user message, then one box of at most 20rem with
the main thread's replies up to the next message, which scrolls on its own,
then the line that ended the turn ("Turn finished · …"), below the box so that
scrolling never hides it. An end followed by more replies (a background
notification started another turn) stays in the box. It is a projection of the
items the chat already has (`chat/concise.ts`), with no request of its own:

- Tool calls, thinking, to-dos and informational notes are left out (what a
  `!` command printed stays: it is that turn's answer, and the command's live
  block shows as in Chat). Requests waiting for an answer, warnings, errors
  and unrecognised items stay, the last compact as in Chat. A user message is
  cut at 3,000 characters, as in Chat.
- A subagent or background task shows once it has finished, as one line
  (`CompletedTask`: its outcome and when it ended, its summary inside; on two
  where it is narrow), where it ended: at its notification, else its call, else at its end time among the turns' timestamps, else in the
  latest turn. One that ended before the loaded page shows when that page is
  loaded. A notification is read from a system item's `detail` with the
  protocol's `parseTaskNotification`, the parser the service's normalisation
  and the Timeline use; a command's output that reads like one is not one.
- The list is a `MessageList` of its own (`ChatState.conciseView`: its own
  heights and anchor). Each box is a small virtual list (`ConciseTurn`, a turn
  can hold hundreds of replies) that follows its newest reply while at its
  bottom, as the list does, and otherwise keeps the reply at its top in place.
  A box keeps its key when an older page brings its prompt or earlier replies
  (`groupConciseTurns` remembers which rows were in which box), so neither the
  box nor the list moves; the memory of boxes that are gone is dropped.
- The composer is hidden and disabled, as in the Timeline: Add to chat and
  editing a scheduled message switch the chat to Chat first. The Activity
  panel's "Show in the chat" reveals a finished agent's line in Turns, and
  switches to Chat only for what Turns does not show.

**Timeline.** A chat can be shown as its Timeline instead (the same switch;
every chat opens as Chat): calendar blocks for its turns and agents on a shared,
folded time axis, with a strip of recorded activity per block and a details
panel. The rule is that it costs nothing unless it is shown:

- Opening a chat in the Chat view builds no timing data. A history read records
  reply timing (`Normalizer` `observe`) only for the Timeline's own reads; the
  one exception is a live session, which records it as messages stream in (a
  few numbers per reply, bounded, kept across process restarts), because the
  transcript is read only once while Threadgarden holds the chat.
- `chat.timeline` builds the projection (`chat/timeline.ts`) from the chat's
  view and keeps it on the history cache entry, counted in its budget, for one
  revision of the chat (holder or indexed file, seq, status; each minute while
  a block runs). Agents' activity comes from their own transcripts
  (`getSubagentMessages`; for Codex, the child thread after checking it
  descends from the chat), cached apart within a memory budget and read again
  only when an agent settled, or at most once a minute while it may still
  change and runs live or its parent changed. A workflow's agents come from
  the live task list only, so they show while Threadgarden runs the chat; a
  past run shows as the workflow's call without its agents (the run Claude
  Code saves is a file under `~/.claude/projects`, which Threadgarden does not
  read). Reads go two at a time,
  round-robin between chats; the first answer waits at most 1 s and then says
  `pending`, and the desktop asks again.
- `chat.timelineDetail` pages a block's messages: a turn's from the
  projection, an agent's through the SDK's `limit`/`offset`, kept normalized so
  a further page reads only what follows (a running agent's at most every 10 s
  for new steps). An earlier item a later page updated comes back with it; the
  desktop upserts by id. An unreadable agent falls back to what the chat shows
  of it.
- A team chat's Timeline shows both agents: the desktop reads `chat.timeline`
  for each session (`ChatsState.timeline`, `state/team-timeline.ts`), tags each
  block with its provider and prefixes the peer's ids with `peer:`, so a
  detail read goes to the session the block came from and leaving closes
  both. Each agent's turns get a main column of their own (Claude's first;
  Smart split runs them side by side), their agents share the lanes, and a
  wait between messages starts only once both agents' turns ended.
- The desktop reads once on open, again on a change of the chat's seq (a team's: either session's)
  (debounced) and every 5 s only while a block runs; it draws only the blocks
  near the viewport. Leaving the Timeline sends `chat.timelineClose`, which
  drops the chat's waiting reads and frees its paged details; a machine without
  it lets them lapse within 30 s, once no Timeline read renews them.

**Attachment tags.** The plain-text contenteditable editor renders `[Image #N]`
and `[Pasted text #N +K lines]` as non-editable, atomic attachment chips. On
the phone the box is a plain textarea (`PlainEditor`) where the tags stay text:
checked on Android 15 with Gboard, the chip editor lost an autocorrected word
typed after a chip (it re-renders under the keyboard's edit) and could not
delete a chip, since Gboard sends no Backspace key, only a
`deleteContentBackward` input, by then with the deleted character already
selected. Both editors delete a tag whole on that input too.
Image attachment inserts a tag at the caret; text pasted over 8 lines or 800
characters collapses. Badges preview on hover or keyboard focus; clicking pins
the preview until an outside click or Escape. Scrolling over a pasted-text
badge scrolls its preview without a click. This also works in sent messages.
Previews render in the document body, outside the virtual list's transformed
and clipped rows. Their measured bounds determine above/below placement;
scrolling and resizing update the badge anchor and keep the popup in the viewport.
Caret movement and deletion treat a chip as one unit. Copy/cut carries the
actual attachments, renumbered on paste, alongside a plain-text representation.
The editor maintains text/selection history for undo, including IME edits.
Removed tags exclude their attachments from send,
while registries remain in memory for undo. Those registries live by draft key
in `InteractionState`, so tab switches keep them. Draft writes, scheduling and
the away queue carry expanded CLI-style `<pasted_content>` blocks, parsed back
on load, and the images with their tags' numbers. A draft's images are stored
beside its text (`draft_images`) and written only when they change: `drafts.set`
without `images` keeps the stored ones, unless the text is empty, which (as
from a client that knows no draft images) clears the draft. The phone's own
store keeps text only: its This PC has no chats. Claude gets
what the terminal sends: the service unwraps the blocks back to the text as
typed and lists the pastes in the SDK's `inline_pastes`, and the CLI wraps them
(CLI 2.1.319 does, in the same `<pasted_content>` form, which is what the
transcript then shows) or sends them plain. Each sent image carries the number
of its tag (`ImageRef.number`); the transcript keeps the images but not their
numbers (the SDK drops the CLI's own `imagePasteIds`, and those it gives a
message sent through the SDK are its own), so the service keeps them by message
uuid (`sent_images`) and the normalizer puts them back, live and in history. A
terminal message's images get numbers only when its text has exactly one tag
per image, in order; otherwise, like images with no tag in the text, they show
as thumbnails rather than on a guessed badge. Parsing and readable summary
helpers live in the protocol package.

**External sessions and resume safety** (§4.4, §6.3). The poller runs
`claude agents --json --all` every 2 s while the window is visible and every
10 s while it is hidden, parses it leniently, and drops Threadgarden's own sessions
(by session id). If the command is missing or fails, the feature hides itself
and says why in settings. Before Threadgarden continues any chat it does not hold
live, `chat.send` runs the command again (fresh, not the last poll):

- **blocked** when the session is listed with a live pid or as working or
  blocked: the UI explains why and offers the hand-off commands
  (`claude --resume <id>`, `claude attach <short id>`) and End the process
  (`external.stop`, below);
- **ok** when it is listed only as finished without a pid, or not listed;
- **unverified** when the command cannot be run: the UI asks the user to
  confirm, and also warns when the transcript was modified in the last 2
  minutes (from the indexed `lastModified`, never a file stat).

**`@` mentions.** `files.suggest` lists a project's files with
`git ls-files --cached --others --exclude-standard` in a git repo, or a
`.gitignore`-aware walk elsewhere, cached for 30 s per project, and ranks them
with fuzzysort. Mentions are sent as plain `@path` text and expanded by Claude
Code exactly as in the terminal (verified below).

**Settings** are one row per key in `threadgarden.db`, read back over the
schema defaults (`Db.getSettings`). Each stored value is checked on its own:
an invalid or corrupt one reads as its default and never resets the others,
and the v1.3 appearance fields read an unknown value (a newer accent) as
their default. Patches (`settings.set`) are validated strictly.

**Appearance (v1.3).** The UI applies the theme as `data-theme` on `<html>`
and the appearance settings next to it: `data-accent` (graphite, the
pre-v1.3 neutral look and the default, or blue, teal, green, violet, rose,
amber), `data-light-style` (default, warm), `data-dark-style` (default, dim,
midnight) and `data-ui-font` (inter, system); a custom code font becomes
`--font-mono` on `<html>`, its names reduced to letters, digits, spaces and
`_-.` (`sanitizeFontFamily`, in the protocol) and quoted. The token
overrides are in `apps/desktop/src/routes/themes.css`; the defaults have
none, so the default look is the stylesheet as it was. The UI keeps a copy of
these settings in `localStorage`: `app.html` applies it before the first
paint, and the service's settings replace it once connected. A unit test
cascades the real stylesheets for every theme, style and accent and checks
WCAG AA (4.5:1) for text pairs and the primary button in all of them. (The
default light muted text is 0.54, darkened in v1.3 from shadcn's 0.556, which
was 4.34:1 on the muted grey.)

**Named themes.** The style lists also hold 21 named looks. Ten follow
popular editor colour schemes: dark `github-dark`, `one-dark`, `dracula`,
`nord`, `tokyo-night`, `catppuccin-mocha`, `gruvbox-dark`; light
`github-light`, `solarized-light`, `catppuccin-latte`. Each sets every
colour token from its published palette (MIT; credits in `themes.css`),
mixing muted text and an error red from its own colours where the palette
has none that meets AA. Eleven are our own palettes: dark `synthwave`,
`cyberpunk`, `retro-terminal`, `forest`, `ocean`, `autumn`; light `desert`,
`sakura`, `matcha`, `lavender`, `peach`. System still switches between the
chosen light and dark look. With the default accent (graphite) a named theme
shows its own primary, and the ring and selection tint follow it; any other
accent replaces the primary (and so the ring and tint), and the theme's
surfaces, bars and text stay. Settings shows the looks as two galleries of
small cards (radio buttons), each card painted by its look's own tokens.

**Trying a look.** While Settings is open, the whole app shows the theme,
look, accent and fonts being edited. They are a preview on top of the saved
settings (`SettingsState.preview`; the app applies `settings.appearance`).
Code blocks and the terminal follow it too. Save saves it as before. Cancel,
the close button, Escape or a click outside clears it, and the saved look
comes back. A preview is never sent to the service and never cached. The
overlay behind Settings is lighter than other dialogs', so the app can be
judged. The dialog's title row and its buttons stay put; only the middle
scrolls.

An older local service refuses a look it doesn't know with INVALID_PARAMS and
only the schema's words, no field name. So when a patch the app's own schema
accepts and that sets an appearance choice is refused that way
(`isOlderServiceRefusal`), Settings says the service is older and needs a
restart, instead of the raw message. The dialog stays open with the preview.
While the "older version" bar shows, the Appearance section says so up front.

Named looks are two-tone: the sidebar, the chat list and the bars have their
own colour around the chat. The tokens: `--sidebar` (places), `--list` (the
chat list), and for the tab bar and the bottom bar `--bar`,
`--bar-foreground`, `--bar-muted-foreground`, `--bar-border`, `--bar-accent`
and `--bar-accent-foreground` (a hovered or open running agent). The `.bar`
class (layout.css) paints a bar and points muted text, borders and the
accent inside it at the bar tokens. Status and diff colours are five token
families in Tailwind's shade numbering: `needs-you` (was amber), `working`
and `success` (emerald), `your-turn` (blue) and `danger` (red), plus
`--link`. A named theme sets one colour per family and the shades the
components use are mixed from it (themes.css). The built-in styles keep
their look: the bar is `muted` at 40% as before, the list the page
background, the families Tailwind's own values, which a test checks.

Code blocks follow the look (`src/lib/code-themes.ts`): the built-in styles
keep shiki's `github-light` and `github-dark`; a theme after an editor scheme
uses shiki's theme of that scheme (`github-light-default`,
`github-dark-default`, `one-dark-pro`, `dracula`, `nord`, `tokyo-night`,
`catppuccin-latte`, `catppuccin-mocha`, `gruvbox-dark-medium`,
`solarized-light`); our palettes get a theme made from a few syntax colours
(`paletteTheme`), each AA on that look's code blocks. The highlighter loads a
theme the first time a look needs it, and a change of look highlights the
open messages again.

No protocol bump: they are new values of `darkStyle` and `lightStyle`, which
read an unknown value as `default` (service, phone core and the UI's cache).
A patch with one is rejected by an older local service, which only happens
while an app update waits for **Restart service** (the "older version" bar);
remote machines never get appearance settings.

**Usage limits** (v1.3, `src/usage/usage.ts`). Every live session streams
`rate_limit_event`s (`rate_limit_info`: `status`, `resetsAt`,
`rateLimitType`, `utilization`, overage fields); the normalizer renders none
of them. The service keeps the latest value per window, account-wide on that
machine (every chat of a service is the same account), in `threadgarden.db`
(`usage_limits`, with the time it was observed), and broadcasts `usage.changed`
when what the UI shows changes. Usage is per machine, grouped by account
(protocol 8, usage-per-account design): each session reports its account
(`accountInfo()`), the state carries it (`account`: kind, email, provider, plan), and a
service that learns another email than the one its windows were read for
forgets those windows (`windowsOf`, the normalised email they belong to; the
refused chats stay). The desktop gives every machine scope its own `UsageStore`
(This PC's is the singleton `usage`; a paired machine's is fed by that
machine's `usage.get` and `usage.changed`), and `UsageAccounts`
(`src/lib/state/usage-accounts.svelte.ts`) and `groupUsage`
(`src/lib/usage/accounts.ts`) merge the machines into one entry
per account: the same claude.ai email is one entry with the newest reading per
window, while a machine with no known account, an API key or a provider is an
entry of its own (never guessed onto an account). The meter shows a chip per
entry and the Usage dialog a section per entry; a machine that is off shows
its last state "as of" the time it was seen. A chip shows its provider's logo
(Claude or Codex) and the figures, never the account or machine names: those
are in its hover, its accessible name and the Usage dialog. A chat reads its refusal and the
reset behind "When the limit resets" from its own machine's store, never
This PC's. Accepted limitations of an account switch: a usage reading or
`rate_limit_event` from a process still on the old login can arrive after
the switch dropped the old windows (and is kept as the new account's), and
the new account's first event can land before its `accountInfo()` answer and
be dropped with the old windows (the next reading repopulates it within
seconds).
Claude Code 2.1.314 sends `resetsAt` in epoch seconds and `utilization` as a
fraction (read from its bundle: the reset is `Math.floor(Date.now()/1000)+…`
and its own usage answer multiplies by 100); Threadgarden stores epoch ms and
percentages, and also accepts milliseconds and ISO times. A turn is refused
by a limit when its assistant message carries the API error `rate_limit`, or
a rate-limit event is `rejected` without overage carrying it; the chat stays
marked (its limit notice) until a later turn goes through or the reset
passes. With the Usage view open, `usage.get {refresh: true}` asks a live
session for the SDK's experimental
`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({skipBehaviors:
true})`: looked up at run time (an SDK without it offers no reading), at most
once a minute, 10 s timeout, parsed leniently (`rate_limits` windows,
`model_scoped`, `extra_usage`, `subscription_type`, `rate_limits_available`);
any failure or other shape is logged and the event data stands. Threadgarden never
starts a Claude process to read usage.
When a limit holds is one rule (`state/usage.svelte.ts`), shared by the chips,
the Usage dialog, the store's timer, a chat's limit notice and the nudge. A
window with a reset time holds until then. A status seen without one lapses
one window after it was seen (`resetBy`: 5 hours for `five_hour`, a week for
the weekly and per-model windows), since that window must have reset by then.
Codex's refusal is a bare `current` window, which may be its 5-hour or its
weekly limit, so it never lapses by time: it holds until a newer usage reading
(`source: 'usage'`) of the account, whose windows then say what holds
(`liveWindows`; `groupUsage` leaves it out from then on, so it never leads a
chip or claims to have reset). A chat's refusal without a reset time follows
the same rule (`refusalHolds`), so the chat's notice and the chip agree. The
service publishes a status without a reset time again when it is seen again,
and a repeated refusal with its new time, since the app goes by those times.
The Usage dialog shows each account as a card, with a bar per window and
Extra usage with its spending; the bare Overage status is not listed (it showed
as a full red bar whenever extra usage is off), and an account whose reading
had only that says "No plan limits reported".
Each bar of a window of known length has a tick at how much of it has passed
(use short of the tick is under pace; usage-pace design, `src/lib/usage/pace.ts`).
The weekly window also keeps its readings (`history`, `historyAfter`): its use
in whole percent, recorded when it changes and at least every
`USAGE_HISTORY_HEARTBEAT_MS` (an hour) while the service reads it, in the same
`usage_limits` row, at most 500 (the newest kept), and started over when the
window resets. A reading a little below the last one counts as the last: events
and usage readings round apart. Use that goes down by `USAGE_RESET_DROP` (3) or
more means the limit was reset before its time (by the user or by Anthropic; the
window still ends when it did): the reading is recorded as it is, the week's
readings stay, and a status from before it goes. The
desktop reads a gap longer than the heartbeat as hours nobody watched, so the
heartbeat is a contract between a remote machine's service and the desktop:
changing it needs both sides to agree. A reading that only adds a heartbeat
changes nothing the bars show, so it sends no `usage.changed`; the dialog gets
it from `usage.get` when it opens. An account used on several machines merges
their readings of the same window (`groupUsage`). Under the weekly bar,
`WeeklyGraph` draws the readings over the week, the even pace and two
predictions to the reset: at the week's average rate, and at the rate of the
last 3 hours (not known across hours nobody watched). After a reset before its
time (`lastReset`) the readings from before are drawn faint and the predictions
go only by those since, so for 3 hours neither is known.
No protocol bump: `history` is optional, and a malformed list reads as absent.
An older desktop ignores it; with an older service the graph has no readings
and no "Last 3 h" prediction.
**Nudge me to use unused agents** (`nudgeIdleAgents`, Settings → Notifications,
desktop only, off by default): the bottom bar's chip of an account that could
take work now is tinted and gives a little shake every few seconds (tinted
only with reduced motion), and its hover says "Ready for work"
(`idleChipKeys` in `usage/chips.ts`). That is a login account with a chip and
a connected machine, none of whose limits is used up (Extra usage and the
limits of one model, such as weekly Opus, don't count: the other models are
free), with no refusal that holds (unless a used-up limit of one model explains
it), and no chat of it on its machines (Codex chats for Codex, the others for
Claude) working, with background agents running, with a `/loop` (`loop`), or
with a message waiting for the limit's reset (continuing by itself, or sent
"when the limit resets"; it goes out shortly after the reset, so the account
isn't idle then either). A background shell or a `!` command (a dev server) is
no work for the account.

**Scheduled sends** (v1.3, `src/usage/scheduled.ts`). Stored in
`scheduled_sends` (text, images as the composer sent them, `send_at`, state
`pending` / `sending` / `failed`; sent and cancelled ones are deleted). One
timer waits for the earliest due send (re-checking at least hourly, and on
the service's minute tick). A due send goes out through the `chat.send`
handler itself, so it resumes a chat Threadgarden is not running, behind the same
resume-safety check. A chat's sends go out in order, one per turn: the next
waits while the chat works or waits on the user and until the turn the
previous one started has ended (its `result`). While a window is known to be
rejected with a reset ahead, a due send moves to that reset plus 30 s
instead of being refused. One the limit still refuses moves to the new reset
once (`rescheduled`), then becomes `failed` for the user (Send now, Edit or
Cancel). A failed send (resume blocked, Claude Code missing, the chat crashed
mid-turn) keeps its error. At start, sends that fell due meanwhile go out
marked late (a line in the chat and in the notification says so), and one
that was `sending` when the service stopped is not sent again (it may have
gone out): it becomes `failed` for the user to check. A send is bound to its
chat's turn and status only once the agent has it (`handed`): while the chat is
still being resumed, an old `failed` says nothing about it.

**Continuing after a usage limit** (`src/usage/auto-resume.ts`, the
`auto-resume` capability, no protocol bump; design
`docs/superpowers/specs/2026-12-10-auto-resume-design.md`). When a usage limit
refuses a chat's turn, `AutoResumes` schedules "Continue from where you left
off." for the reset plus 30 s: a scheduled send marked `auto`. A refusal counts
only with a full window behind it (`byUsageLimit`), and the reset is the one of
the limits that hold this chat (`resumeAt`), not of another model's weekly
window. Codex's reset comes from its usage reading. The table `auto_resumes`
has one row per cut-off chat, from the refusal until a turn goes through:
`cut_at`, `reset_at` (null while unknown), `after_reset` (the reset it was
already continued after: the next must be later, so it can't spin), `wanted`
(0 after Cancel, Stop and the like: for that reset, also when a timer of the
chat's process is refused again, unless the user writes to the chat) and
`send_id`. The refusals are restored from it at start, before the sends start;
a chat put away meanwhile isn't continued. Only a reply of Claude's ends a
refusal (`observeReply`): a command Claude Code runs itself (`/effort`,
`/context`) also ends a turn, but asks no limit, so the message waits on, or
again when the user typed the command. For Codex any turn that wasn't refused
ends it. Everything the user does with the chat takes the message back: a
message (it goes first, also when the automatic one is already waiting for the
chat to resume; if it can't be sent, the automatic one waits again), Stop, Stop all
work, ending, archiving, putting on hold, deleting or moving it (one taken back
while its chat is being resumed starts no process),
a message of their own scheduled for the reset or earlier, the setting
(`autoResume`, per machine) and **Quit Threadgarden completely**
(`service.shutdown {quit: true}`; a restart or an update doesn't send `quit`,
so there it survives). At most 3 (`AUTO_RESUME_AT_ONCE`) continued chats
work at once per account, in the order they were cut off; the others are marked
`waiting`, and the next goes when one's turn ends or waits on the user, after
the limit was looked at again. The user's own sends don't count and don't
wait. `RefusedChat.canResume` tells the notice to offer **Continue at reset**
(`scheduled.create {auto: true}`).

**Fork** calls the SDK's `forkSession(id, {upToMessageId})`, which writes a new
session file next to the original and leaves the original untouched; the
fork is indexed at once so it can be opened. `forkSession` reads a local
transcript, which a chat moved here does not have, so forking one answers
`FORK_FAILED` "Not available for a moved chat yet". A Codex chat forks with
Codex's `thread/fork` through the chosen message's whole turn, reply
included, so only messages of turns that ended without an error (a stopped
turn too) offer it;
a fork of the whole chat while a turn runs stops at the newest finished turn.

## Experimental Claude and Codex teams

Enable **Claude and Codex together** in Settings under Agents on desktop or
This phone on mobile. This preference starts off on each device. Switch agents
once in a chat to pair its two native sessions. The team selector then offers
solo, both answer, by mention, a lead who can delegate, or Smart split. Start a message
with `@Claude`, `@Codex` or `@both` to override the initial recipient. In mention
mode an unaddressed message goes to the active provider and there are no
automatic follow-ups. In lead mode the peer joins only when asked. Once invited,
either agent can hand the task back within the round limit. Both-answer mode
always schedules the first two turns unless interrupted.

The first recipient gets the user's direct prompt unchanged. For a handoff to
Claude, the copy of the original request and the peer's suggested task are quoted
like switched history. The header explains the substitutions when used. Only
the team coordinator can send to the inactive agent during a reserved turn.

The machine hosting the pair advertises `agent-team`. It owns the run, so a
phone disconnect does not abandon the second turn. A run reserves both session
IDs. In sequential modes the service hands the workspace to one agent at a time, waiting for the
turn and tracked background agents to finish. This coordinates turns within
the pair. Other chats, external editors and detached shell processes can
still change files. Both providers see the same working folder and receive
the paired conversation's incremental history, including trimmed tool calls
and results. Both accounts can incur usage. The permission mode is the one
picked in the active agent's composer: before a team turn of the other agent,
the service sets that agent to the same mode, which it keeps (its own chat then
shows it). A mode Threadgarden does not offer, such as Codex's own configuration,
is left as it is.

During a team run, follow-ups wait on the host in send order. Each starts a new
team turn after all handoffs or parallel assignments finish. The queue retains
the message, attachments, roles, mode and round limit. Use Up in an empty
composer to edit the last queued message or Remove to discard one. Stop all
or a failed run returns unsent messages to the shared draft.

New chat can start a team directly when the Agent team setting is on (on the
phone, the phone's own setting), the machine advertises `agent-team-create`
and offers Codex. The agent choice **Claude + Codex** shows the team mode, who
starts, each provider's model, effort and permission mode, and the folded Team
settings (rounds, goal budget, roles). `chat.createTeam` carries both
client-made session IDs, the lead and the first message. The host writes the
pair as rows only, both agents pending with their saved choices and permission
modes, then hands the message to the team coordinator as its first run. If
that run is not accepted, the host ends any process it started and deletes
both rows, so the dialog keeps the message and a retry with the same IDs starts
clean; a retry while the first call is in flight waits for it. A team is never
queued for a machine that is not connected. The desktop seeds the chat's team
controls by the pair's key (machine and both IDs), so the settings appear
whichever agent leads. The dialog keeps its team choices between opens; model
and effort picks only on the same machine.

The team rows offer each provider's model and effort independently. Changes
during a run apply from that agent's next turn. Hosts advertising
`agent-team-choices` also save choices for a paired agent between processes
without waking it. Older hosts offer changes only for running sessions.

Smart split requires the host capability `agent-team-split`. Without a leading
mention the active agent first plans without editing. Its final line can assign
each provider a list of relative files. Missing, invalid or overlapping lists
leave implementation to the planner. Otherwise both work concurrently once,
with no further delegation. The reservation lasts until both turns settle.
These assignments are cooperative instructions. Neither provider is sandboxed
to its file list. Shared dependencies and commands can still cause conflicts.
Use sequential modes when strict turn ordering matters.

A role entered in the team controls supplements the provider's repository
instructions. This device saves role edits immediately in local storage for
the machine and pair of sessions, even before the first send. Reopening the
pair restores the roles for future team messages. Clearing both fields removes
the entry. Removing a paired machine clears all its saved roles on this device.

In both-answer and lead modes a final line such as
`@Codex review the changes for missing tests` requests another turn. Only a
final line from the top-level assistant addressed to its peer can trigger
a handoff. Agents often continue a longer request as a list, so the mention
line may also be followed only by list items and lines indented under them.
Those lines are part of the request. A mention followed by plain text stays
part of the body. The request after the mention may be at most 4,000 characters
(`TEAM_HANDOFF_MAX` in the protocol package). The peer sees the conversation,
so long plans belong above that line. Every Claude and Codex chat learns this
limit from Threadgarden's instructions (`CLAUDE_APPEND`, `CODEX_INSTRUCTIONS`),
and each team turn's header repeats it. A longer handoff to the peer ends the run
with an error that says the peer was not asked. A round permits at most one turn per provider. The default is
three rounds and the service enforces a maximum of ten. Individual Stop
excludes that member for the rest of the run. Stop all cancels pending
handoffs and interrupts the current member. A failed turn ends the run.
Shared goals require the host capability `agent-team-goal`. In any non-solo
team mode, start a message with `/goal` and an objective, for example
`/goal Fix the failing import and verify with the regression suite`.
The composer sends a dedicated goal request. This overrides the selected
routing mode for one run and leaves solo provider commands unchanged.
The active agent starts. Both alternate in the same folder with their
configured roles. The normal round limit is ignored. The goal budget in
Roles counts individual turns across both accounts, including verification.
It defaults to 20 turns and the service enforces a maximum of 100. A request
without a budget gets the default. Reaching it ends the run. The budget
cannot limit tokens or spending within a turn.

A final `@progress <result and next step>` passes work to the peer. The
report has the same 4,000-character limit as a handoff.
A final `@complete` asks the peer to verify. Two consecutive confirmations
finish the goal. The coordinator relies on the agents to evaluate evidence.
A blocker, missing status, or repeated progress report among the last 20
(case and whitespace ignored) ends the run. Reworded reports can evade
this check. Stop all interrupts the active turn. Stopping either member
prevents further handoffs. Send a new goal to continue after a stop.
Follow-ups sent during a goal wait until it ends, then run in order as
ordinary team turns. Stop all or a failed goal returns them to the draft.

Runs live in memory and do not restart with the service.

## Coordinator threads

Threads are experimental and off by default. Enable `chatThreads` in Settings →
Agents or in a paired machine's Chats tab. The limit per coordinator
(`chatThreadsAtOnce`) defaults to three and includes threads waiting for an
answer. See the [design](superpowers/specs/2026-12-30-coordinator-threads-design.md).

A Claude or Codex chat (the coordinator) proposes a plan, the owner approves it
on a card or gives that live chat permission in advance, and the service starts the other chats (its threads), each in a git
worktree of its own. A thread is an ordinary chat with a link to its
coordinator, and can't start Threadgarden threads itself. It can still use
native subagents if its provider enables them. The coordinator limit counts
Threadgarden threads only. Teams are separate, and a chat that
Claude and Codex share can't coordinate. The capability is `chat-threads`, with
no new protocol version: an older client sees threads as ordinary chats.

- **Code** (`packages/service/src/coordinator/`): `coordinator.ts` holds the
  rules, `store.ts` the tables, `worktrees.ts` the git work, `deliveries.ts`
  and `report.ts` the reports, `messages.ts` the coordinator's messages to its
  threads, `thread-changes.ts` the line counts, `archive.ts` the folders of
  archived threads. `turn-events.ts` puts
  what the chats tell in order, and `wiring.ts` connects it all to the service.
  The tools are in `chat/thread-tools.ts`, the methods (`chatThreads.*`) in
  `server/handlers/chat-threads.ts`.
- **The tools:** `propose_threads`, `list_threads`, `read_thread`,
  `message_thread`, `commit_thread`, `stop_thread` and `archive_thread`, in Claude's in-app tool
  server and as Codex dynamic tools. A Claude chat has them while the setting is
  on. Turning it on restarts the live ones that lack them, each once it is at
  rest. A chat that already has threads keeps the tools when the setting is
  turned off, and can go on with those threads but not propose new ones. Codex
  fixes a chat's tools when the chat starts, so every new one but a thread gets
  them. Each call checks the setting. Older Codex chats retain their original
  tool definitions. Only version 2 supports requesting effort and archiving.
  The tools reach only the caller's own threads.
- **Approval** happens inside `propose_threads`. By default it asks even in
  bypass mode. The owner can leave threads out, choose each agent and effort,
  and set the permission mode. Titles and tasks stay as proposed. The mode
  can't be Plan. A plan has at most 8 threads.
  The card may stay open for days: `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0`, set for
  chats with these tools only, keeps Claude Code from moving the call to the
  background, whatever the user's own `CLAUDE_AUTO_BACKGROUND_TASKS` says.
  The card presets Auto. A Claude thread that shows in its first turn that it has
  no Auto is set to Accept edits, unless the owner picked a mode meanwhile, also
  by approving a plan or a request's offer to change it.
- **Automatic starts** require a separate owner action, `chatThreads.setAutoStart`,
  for one live coordinator. The header's `threadStart` tells connected clients
  whether it asks, starts automatically or is off. Its revision changes each time
  so a delayed confirmation cannot restore a revoked grant. The agent can check the
  current permission and available effort levels with `list_threads`. A grant ends when revoked, when the
  process ends or when Threads is disabled. A pending card still needs an answer.
  The owner can choose default effort per agent when granting permission.
  An effort requested in `propose_threads` takes precedence for that task. Available
  levels come from `chatThreads.effortLevels` and are checked again for each
  plan. Automatic starts use Auto permissions and skip all extra ignored files.
- **Storage:** `chat_threads` has a row per thread (task, initial effort, state, branch, starting
  commit, folder, project, messages left), `chat_thread_reports` the reports not
  delivered yet, and `chat_thread_holds` the coordinators nothing may be sent to
  by itself. The line counts live in memory. They are measured at the end of each
  of a thread's turns that ends by itself (not a stopped or cut-off one) and after
  `commit_thread`. `chatThreads.list` and
  `list_threads` have threads at rest that still have a folder measured again, each
  at most once a minute.
- **The folder:** `<data dir>/worktrees/<short name>-<random suffix>`, on the branch
  `threads/<name>`, from the commit the coordinator's folder was on at the
  approval. In a repository with a branch named `threads`, git allows no such
  name, so it is `threads-<name>` there. The name is made from the title, with a
  number when it is taken. A fresh suffix keeps a new thread from inheriting
  another folder's saved commands or process access when a branch name is reused.
  The folder name is at most 40 characters. On Windows git is told to allow long paths.
  Uncommitted changes aren't there. `CLAUDE.local.md`,
  `.claude/settings.local.json` and what `.worktreeinclude` matches are copied, as
  far as git ignores them. Only paths shown on the plan that still qualify at
  approval are copied. The service's own git calls here run without hooks and
  `core.fsmonitor`, which a thread may have edited.

**States.** `queued` waits for a place: `chatThreadsAtOnce` threads (3, from 1 to
6) work at a time for each coordinator, in plan order. `working` and `needsYou`
hold a place. A turn the owner starts in a thread doesn't wait for one, so more
can work then. A turn that ends well leaves `ready`, or `done` when the thread
has no changes since its start. `ready` becomes `done` once the owner reviewed
it, or when a list request or `commit_thread` measures it and finds nothing
uncommitted and the branch's commits in what the coordinator's own work tree has
checked out. The measurement at a turn's end doesn't do that. `failed`, `stopped` and
`interrupted` (the service ended meanwhile) are the other ends. A turn that a
usage limit refused isn't over while auto-resume will continue it; with an
unknown reset that counts for 6 minutes, then the thread is `failed`.

**Reports.** The end of a turn the coordinator started stores a report: title,
agent, outcome, branch, changes and the last message, cut at 4,000 characters.
It goes out when the coordinator is idle, together with any others that
gathered, and starts a turn there. A turn the owner started in a thread doesn't:
the report of the last such turn goes along with the next one, or with the
owner's next message to the coordinator (not with a `/` command), hidden from the
chat's view. It is forgotten once that message was read, and waits again when it
was withdrawn or never read. The reports are quoted and marked as another agent's
words. When the coordinator's process ends
before it began on a report, the report is stored again and waits for the owner
or for a turn that ends well. When the service is stopped then, it is stored
too, and goes out once the coordinator next comes to rest or another report
comes. A service that is killed outright in that moment loses it, and a report
whose turn was cut off after it began isn't sent again.
The coordinator may send a thread 5 messages until the owner writes in either
chat.

**Stopping.**

- Stop or End in a coordinator holds it: its threads go on, but no report,
  message or queued thread goes out until the owner writes to it. A restart that
  cut threads off, or found some queued, does the same.
- A stopped turn sends no report, whoever stopped it. After the owner's stop the
  coordinator can't message the thread until the owner has written in it. Nor can
  it message a thread the owner archived, until it is brought back.
- `chatThreads.stopAll` stops the running threads and drops the queued ones.
- Codex lets a stopped turn's command run on. For a thread the service ends it:
  on Stop the commands of that turn, on End all that the thread left. On Linux,
  Codex kills only its sandbox's outer process and the command goes on inside, so
  the service also kills the processes that have the thread's id in their
  environment (`sdk/codex-leftovers.ts`). A service that such a command started
  drops the id at its start, so its own agents are spared. Any other Codex chat's
  commands stay as they are.

**Codex and commits.** Git's data for a linked worktree lies in the main
repository, which Codex's sandbox keeps read-only. In Accept edits a Codex thread
can edit and test, but a commit has to ask the owner. In Auto it can ask to leave
the sandbox and its reviewer may allow that, so it sometimes commits itself and
sometimes reports that it couldn't. `commit_thread` covers the rest: the service
commits what a thread at rest left, on that thread's branch only. The coordinator
is to see to that, not the owner: the report of a finished thread with uncommitted
work tells it to, unless the owner started that turn, as the work may be theirs and
half done. The repository's git folder is never made writable for Codex, as that
would open its hooks and config too.

**Archiving and what is kept.** A coordinator can call `archive_thread` on
one of its own finished chats. The service checks that the thread is idle,
has no pending work or open files, and has no uncommitted changes. Work
awaiting review must first be reviewed or merged. A successful archive uses the
same bucket and worktree cleanup as an owner archive. `list_threads` marks
archived threads even if their folder remains.

A thread stopped in the queue can have a plan entry but no chat. The service
marks eligible entries with `canArchive`. The coordinator can use
`archive_thread` on its own entries and the owner can use `chat.setBucket`
with `stoppedThreadsOnly` to archive or restore them. The service rechecks
each entry so a stale request cannot move a real chat. Restoring a stopped
entry leaves it stopped. Neither operation needs to stop sibling threads.

A coordinator with running or queued threads is
refused (`THREADS_RUNNING`), and one with a live process as any chat is (`LIVE`).
Otherwise its threads are archived with it and their processes ended. The folder
of an archived thread is removed only when all of this holds:

- The thread's agent process has ended, and none of Threadgarden's live chats or
  project processes, nor an agent found running outside Threadgarden, is in the
  folder. Other processes aren't looked for: one that a thread started and
  that outlived its agent is not seen, and the folder can go while it runs.
- The folder is on a branch and has no uncommitted or untracked files, and no
  other repository or worktree inside (`node_modules` isn't searched).

Its git-ignored files go with it. After the folder, the branch is deleted, but
only when its commits are in the starting commit or in the branch checked out in
the coordinator's own work tree, which may itself be a linked one. When a check
fails, what it guards stays. When git fails halfway through the
removal, the folder counts as removed and what is left of it stays on disk. A
thread without its folder can be read, not continued. Deleting a thread's chat
touches neither folder nor branch. Coordinators and threads can't be moved to
another machine, switched to the other agent or used as a team.

**Lists.** With `nest: true`, `sessions.list` leaves out threads that lie under
their coordinator and gives them in its row (`threads`). Active, On hold,
Archived and project lists do this, and so do searches in them. Needs you and
Running don't: there each thread is a row of its own with `threadOf`. Elsewhere a
thread is nested while both chats are archived or neither is, and otherwise a row
of its own with `threadOf`. When the coordinator was deleted or moved away, its
threads are listed as ordinary chats. A thread's finished turn doesn't notify or
mark the chat unread, since its coordinator reports it. Once the coordinator was
deleted it does both.

**Desktop.** `ThreadPlanCard` recognizes only the service's internal proposal.
The owner selects tasks in their original order, assigns agents and chooses
an optional effort from the levels offered for each agent's default model.
The service checks effort against the original card for the selected agent.
An effort requested by the coordinator is preselected. The owner can override
it or reset it to the provider default. The shared permission mode starts at Auto.
Bypass requires confirmation.
The service validates the answer against the original proposal before reporting
approval. A later error creating a worktree belongs to its thread.

The visible list requests `nest` for both paging and bucket counts. A thread
without a chat can appear in the list while queued. The coordinator's overview
uses the summary to show agents and states without opening their chats.
The overview remembers its collapsed state per machine and coordinator on
this device. Nested sidebar rows use the live chat's background task count
when available and otherwise use `runningTasks` from the nested summary.
While the coordinator's Timeline is visible, the client requests the turns of
its nested chats with `chat.timeline` and `turnsOnly`. Each thread has its own
lane on the same time axis. The client keeps the original chat and block IDs
for detail reads. Threads without a chat have no turns to draw.
On desktop, `TabsState` remembers open threads and the selected conversation
under their coordinator. The tab strip shows them alongside the coordinator's
files. The selected chat owns the composer, shortcuts and file workspace.
Closing the top-level tab checks for unsaved edits across all its children.
The coordinator's Threads panel loads the complete group, including archived
children. Review asks for the
files changed since the starting commit and fetches each patch by its exact
path. Only a successful, visible file list for a ready thread triggers
`chatThreads.reviewed`. A status refresh leaves the open patch in place.
Review never merges changes.

Archive can finish before cleanup. The service records whether it kept or
removed the branch when it removed a worktree. Older rows can have an unknown
outcome. Use `git worktree list` to locate leftover worktrees.

**What real agents showed.** `test/real/chat-threads.real.test.ts` gives a failing
test to a Claude and then to a Codex coordinator, each with one Claude and one
Codex thread. Run on 2026-12-30 with Claude Code 2.1.354, SDK 0.3.314 (Sonnet 5.6)
and Codex 0.177.4 (gpt-6-luna) on Linux. The first point is that test; the others
come from single probes on the same day:

- Both runs ended with the fix committed on both branches, two reports, and no
  request but the plan (37 s and 58 s). In one the Codex thread couldn't commit
  and the Claude coordinator used `commit_thread` unasked; in the other the
  Codex thread committed itself. Later a Codex coordinator only told the owner
  that a thread couldn't commit. Since the report tells it to, it did so unasked
  in the one run made; the test still asks if it doesn't.
- Both agents held the plan's call for three minutes and went on normally. For
  Claude the service sets the limit of a call to 7 days. Claude's Auto mode let the
  call through to the card.
- With `CLAUDE_AUTO_BACKGROUND_TASKS=1` in the environment, Claude Code moved
  the call to the background after 2 minutes, which ended the turn and cancelled
  the card. With the variable the service sets now, a card answered after 132
  seconds started its thread.
- Claude Code expands `@file` in a message, but not in a tool's result. Reports
  to a Claude coordinator replace the sign, so nothing is expanded there either.
- With a model without Auto (Haiku 4.5), `init` still says `auto`; a `status`
  message says `default` less than a second later. The service heeds either and
  sets Accept edits. There a Claude thread's commit asks the owner.
- A Codex chat has the thread tools again after its process restarts. Resumed at
  once after End, it could fail with "already has an active writer"; a resume now
  waits for the old process to go, for at most 5 seconds, and worked both times.
- An interrupted Codex turn gave a result at once, each time it was tried. A
  `sleep` that a thread ran was gone within 0.1 seconds of Stop, and of End.
- A new Codex thread could be archived right after End, also from its first turn.
- A task that starts with `/compact` reached a Claude thread as text.

## Files in a chat

A chat's project files, in the chat (protocol 17, `files` capability). Design:
`docs/superpowers/specs/2026-12-04-files-in-chat-design.md`.

- **Service** (`packages/service/src/files/`, handlers in
  `server/handlers/files.ts`): `files.list`, `.read`, `.write`, `.changes`,
  `.baseline`, `.watch`, `.format` ([Format on save](#format-on-save)) and
  the `files.changed` event, answered by the machine the chat runs on (the
  phone's core refuses them; it asks that
  machine through the relay). Every path is relative to the chat's working
  folder, `/`-separated; `project-path.ts` resolves it with realpath and
  refuses anything outside (`OUTSIDE_PROJECT`), symlinks and junctions
  included. Paired devices already run agents there, so this guards against
  mistakes, not a new trust boundary.
- **Reading and saving** (`content.ts`): text (with its line ending, and
  `lossy` when it isn't UTF-8: read-only), an image, or a binary note; text
  up to 5 MB, images up to 10 MB. A version is `<mtime>:<size>:<sha1>`. A save
  sends the version it read; a file that changed since is refused with
  `CHANGED_ON_DISK` (checked again just before the rename), and the save goes
  through a temp file and `replaceFile` (#89), keeping CRLF.
- **Listing** (`listing.ts`): folders first, cut at 5000 entries;
  gitignore through `git check-ignore --stdin`, given at most 0.5 s (a busy
  git leaves entries unmarked; `.git` and `node_modules` are always hidden).
  git runs by its full path from PATH (`which.ts`), never from the project.
- **Changes** (`changes.ts`, `store.ts`): "Edited in this chat" comes from the
  transcript's edit tool calls, sub-agents and Codex patches included,
  worktree paths left out. "Changed since this chat started" is `git diff`
  plus untracked files against the commit checked out when the service first
  saw the chat (kept in `file_starts`). A diff's baseline: the original the
  agent reported, else the service's snapshot taken when it saw the first
  live edit start (`file_baselines`, at most 200 MB per chat), else the
  start commit. Edits made while the service wasn't watching only have git.
  A file back to its baseline is not "edited", nor is a new file deleted
  again. Against the start commit that is git's own test, so both lists
  agree: the file, cleaned as `git add` would (line endings, filters), is
  the commit's blob (one `git hash-object --stdin-paths` for every file).
  Against a snapshot it takes the same bytes. Against the agent's record
  (`originalFile`, which may have lost the file's CRs) it takes the same
  bytes, or, both valid UTF-8, the same text once CRLF is read as LF; a file
  that isn't UTF-8 is compared byte for byte. A file with no known baseline,
  or past 5 MB, stays listed. Recorded baselines are compared by size before
  their content is read from the database, and an answer is kept while the
  file's size and times stay. "Since start" is `git diff`, which leaves out
  a file put back. (A diff tab reads CRLF as LF, so a file only converted
  shows "No changes" there while the lists still name it.)
- **Watching** (`watch.ts`): each connection names the files it has open per
  chat, and (`changed`, optional) the files its Files panel lists: these are
  watched alike, but aren't open tabs (`open_tabs`), a path not allowed is
  skipped, and they get at most half of the connection's folders, and of
  the service's. While the
  panel shows, a change notice for its chat asks for `files.changes` again
  (once the notices settle, 300 ms); it also asks when the panel opens, when
  a turn ends, and on Refresh. Linux watches each file's folder; Windows and macOS watch the chat's
  folder once, recursively (a watched folder can't be renamed on Windows, so
  only that one is held). Watches are dropped on disconnect, and when the
  chat ends, moves or is archived; the UI sends its set again. When a
  machine connects (again), its chats' tabs read what they couldn't read
  while it was away, and check the rest (a newer file reloads a clean tab,
  or shows the bar over unsaved edits).
- **File actions** (`manage.ts`, `trash.ts`; the `files-manage` capability,
  0.15.2, no protocol bump; design
  `docs/superpowers/specs/2026-12-06-file-actions-design.md`): `files.rename`,
  `files.delete` (with `dryRun`, which only says whether the item would go to
  the bin, and `trash`, what the confirm promised) and `files.mkdir`. The item
  is the link itself for a link: its folder is resolved and must be inside the
  chat's, and the chat's folder itself is never a target (`OUTSIDE_PROJECT`).
  A rename never overwrites (`EXISTS`; a change of case only is allowed): a
  file moves by a hard link, which fails when the name is taken. On a Windows
  disk (Windows, or WSL for `/mnt/<letter>/…`) a new name Windows wouldn't keep
  as typed (a trailing dot or space, a colon, a device name) is
  `INVALID_NAME` (`names.ts`), and so is a delete through one: the shell would
  act on another item (`...` is its folder). The dry run says whether the bin
  would take the item: the Recycle Bin through Windows PowerShell by its full
  path, the path passed as an encoded argument (not a network drive, not off
  by its setting or the `NoRecycleFiles` policy, the item within its size; a
  drive whose bin can't be told is tried, the sink keeping it a recycle);
  `~/.Trash` or a volume's `.Trashes/<uid>` on macOS;
  the freedesktop trash on Linux only when it already exists on the item's
  filesystem. The delete then does what the confirm said. `trash: true` goes
  to the bin or fails with `TRASH_FAILED`: on Windows `IFileOperation` with
  recycling asked and no UI, a progress sink aborting any delete that isn't a
  recycle, and a path `GetFullPath` would change refused; on macOS
  `NSFileManager trashItemAtURL` in a JXA script through `/usr/bin/osascript`
  (Put Back works, no Full Disk Access needed; whether it's a folder is passed,
  never read from the disk). A link never goes to a bin, on any system (the
  Trash or the shell may follow one to a folder outside): the dry run says
  "for good", `trash: true` is `TRASH_FAILED`, and `rm` removes the link
  only. `trash: false` deletes for good. The app answers a `TRASH_FAILED` with a second question ("The bin
  refused: … Delete … for good?") before it sends `trash: false`. After each action the
  watched files at those paths are told at once (`FileWatches.touch`) and the
  file index forgets the folder. In the app, the tree's menu
  (`FileTreeMenu.svelte`) and in-place name fields; this chat's tabs follow a
  rename (unsaved edits too; a clean tab at the new place gives way only after
  the machine renamed, and not if it got edits meanwhile) and close on a
  delete, after a confirm that names
  any unsaved file (`files/file-actions.ts`). On the phone, a long press opens
  the same items as a sheet.
- **UI**: a Files button next to Activity (Ctrl+Shift+E, Cmd+Shift+E on macOS) opens the Files
  panel (`components/files/FilesPanel.svelte`): the tree, a filter, Show
  hidden, and the two Changed sections. Each chat has its own tabs
  (`ChatTabRow.svelte`): the Chat tab, then file and diff tabs, in editor
  groups ([below](#editor-groups)), kept per chat in `uiState` `workspaces`
  (`state/workspaces.svelte.ts`). A file tab is
  CodeMirror 6, loaded on first use (`lib/editor/load.ts`; the chat view's
  bundle never holds it), coloured from the look's tokens. A clean tab reloads
  quietly on `files.changed`; one with unsaved edits shows "Changed on disk"
  with Reload and Keep mine. Closing a tab or chat, moving the chat and
  quitting ask first when edits are unsaved. A moved chat's tabs follow it,
  its files with their unsaved edits (Move without saving keeps them too):
  they are read and saved on the new machine from then on, checked against
  the copy there (the same text saves over it; another text, or none, shows
  the bar, saying the chat moved). A diff tab is
  `@codemirror/merge`, unified or side by side. "Open in editor" (This PC
  only, `src-tauri/src/project_files.rs`) opens known document types and
  shows anything else in its folder.
- **The phone**: the same panel as a sheet, one tab at a time.

## Editor groups

The chat tabs and each chat's own tabs (Chat, files, diffs) are split the same
way, as VS Code's editor groups
([`2026-12-04-editor-groups-design.md`](superpowers/specs/2026-12-04-editor-groups-design.md)).
They replace #116's and #119's side by side, where Ctrl/Cmd+click picked the
tabs. Both levels can be split at once; tabs never cross levels. The phone has
no groups: one tab at a time.

- **The model** (`state/layout.svelte.ts`): one `LayoutState<T>` for both
  levels. Its tree has groups as leaves (their tabs and the active one) and
  row or column splits inside, with each child's share. At most 4 groups per
  level (`GROUPS_MAX`), one of them focused. A tab is in one group and moves,
  never copied, so there is one editor per file. The tree is immutable: every
  change makes a new root and tidies it (`normalized`). A group left with no
  tabs closes and its room goes to its neighbour, a split left with one child
  becomes that child, and a split inside one of the same direction joins its
  parent. `TabsState.layout` holds the chats and the Analytics tab;
  `Workspace.layout` holds a chat's tabs, its Chat tab among them (never
  closed, in any group).
- **Splitting** (`split`): a tab dropped on a group's edge makes a new group
  on that side. Next to a neighbour in the same direction it joins the parent
  split and takes half of that group's room. Otherwise the group and the new
  one make a split in its place, so rows and columns nest. A group's only tab
  can't split off onto its own group, and a fifth group is never made, unless
  the move empties the tab's own group.
- **Dragging** (`layout/tab-drag.svelte.ts`, one `TabDrag` per level):
  pointer events, not HTML5 drag and drop, which WebView2 and WebKitGTK handle
  unreliably and Tauri's file drop takes over. A press on a tab that moves
  past 4 px starts a drag: the pointer is captured and a ghost follows it.
  Over a group of the same level, the outer quarter of each side
  (`EDGE_ZONE`) previews a new group there, shaded over the half it would
  take. The middle shades the whole group (the tab moves into it). Over a tab
  row, a mark shows the place between two tabs (a reorder, or a move into
  that group), and a row held near its side scrolls. Releasing anywhere else,
  Esc, a cancelled pointer, a lost capture, the window losing focus or the
  tab leaving the page cancel it and change nothing. Esc goes no further, so
  it never stops a turn, and the click after a drag is swallowed. A tab's
  right-click menu also has Split right, Split down and Move to group.
- A chat's tab can have a colour, given in its right-click menu
  (`TabColorRow`). It is the chat's (`TabsState.colors`, `uiState` key
  `tabs.colors`, by chat key): it stays when the tab closes and follows a moved
  chat. The tints keep titles readable in every look (`e2e/tab-colors.spec.ts`
  measures them).
- **On screen** (`components/layout/LayoutView.svelte`, `GroupView.svelte`,
  `layout/geometry.ts`): each group is placed absolutely in its level's box,
  from the tree, rather than nested in elements per split. The groups'
  elements stay in the page in the order they were first seen, whatever their
  place on screen. A split, a move or a collapse only restyles a group's
  element and never mounts it again: a chat keeps its scroll, draft and
  focus, a streaming chat isn't torn down, an editor keeps its undo. The
  catch: after a split to the left or top, Tab and a screen reader follow the
  page, not the screen. Everything numbered ("group N", Ctrl+1–4) follows the
  screen, and each group's `aria-flowto` names the next one on screen. Inside
  a chat, the chat itself is still made once and its element moved into
  whichever group shows the Chat tab. Each group has its own tab row
  (`TabsBar`, or `ChatTabRow` inside a chat) above its active tab.
- **Sizes:** dividers drag (the sizes are kept on release), take the arrow
  keys (Shift for bigger steps), Home and End, and equalise their split on a
  double-click. No group gets smaller than 280 × 160 px (`GROUP_MIN_PX`,
  nested splits adding up, `minSize`). When the box can't hold them all, only
  the focused group shows, filling it; the others stay mounted and hidden,
  with a note, and come back once there is room. A chat's composer fits a
  group at its minimum: its footer is a container query, so the cache notice
  truncates, and below 20rem Stop and "Send when the limit resets" show as
  icons only.
- **Keys** (`components/layout/TabKeys.svelte`, one window listener for both
  levels) act on the focused chat's own groups, with VS Code's bindings.
  Ctrl/Cmd+\ moves the active tab into a new group on the right; on a group's
  only tab it does nothing, since a tab is never copied. Ctrl/Cmd+Alt+Left and
  Right move it to the previous or next group in reading order; past the
  last, into a new group on the right. Ctrl/Cmd+1 to 4 focus a group. The
  group then takes the keyboard focus (its editor, else its text box). Top-level
  groups are split by dragging or from a tab's menu. Ctrl/Cmd+W, Ctrl+Tab and
  Ctrl/Cmd+S act on the focused group's active tab, or on the focused chat's
  file or diff tab when one is in front. Esc in a file group never stops the
  turn. The focused group's chat is "the chat" for shortcuts, the window
  title and "your turn".
- **Saving** (`storedLayout`): the tree by tab ids, with its sizes and the
  focused group. The chat tabs are saved in `uiState` `tabs` on This PC's
  service as `{open, active, layout, focused}`. `open` and `active` (the
  focused group's chat) are still written so that builds before editor groups
  can read the tabs. The Analytics tab isn't saved; a group showing it saves
  the chat it covers. A chat's tabs are saved per chat in `uiState`
  `workspaces` as `{tabs, active, split: null, layout, focused}`, and not at
  all while only the Chat tab is open.
- **Restoring** (`checkedLayout`): a saved tree is made valid before use.
  Unknown tabs (a key that doesn't parse, a file tab not in the list) and
  repeated ones go, empty groups go, nesting is mended, sizes that aren't one
  positive number per child become equal, and missing or repeated ids are
  made. A tree deeper than 12 is refused. Groups past the fourth give their
  tabs to the fourth, so no tab is lost. A listed tab in no group (an older
  build changed the list) joins the focused group. A layout that can't be
  read becomes one group of the listed tabs.
- **Older layouts** (`migrateSplit`, in `tabs.svelte.ts` and
  `workspaces.svelte.ts`): a layout saved before editor groups has no
  `layout`. #116's `split` (`keys`, `sizes`, `focused`) and #119's (`tabs`,
  `sizes`, `focused`) become a row of groups, one per tab of the split (at
  most 4), with their sizes. The focused tab's group also takes every other
  open tab, in tab order. Without a split, one group holds every tab.
- **Where a file opened from the chat goes** (`Workspace.openFromChat`): a
  suggestion card, a path link, the Files panel and quick open all open
  through it. It picks `lastEditorGroup`: the most recently focused group that
  isn't the one holding the Chat tab (the layout keeps its groups in order of
  focus). With none, the file becomes a new tab in the chat's group, in front.
  A tab already open comes forward where it is. Lines given are selected and
  scrolled into view once (`revealLines`). If the side panel is a drawer
  showing Files, it closes so it doesn't cover the file.
- **The side panel:** Files or Activity stays at the right of all of a chat's
  groups. It docks where the chat keeps its floor beside the panel at its
  narrowest (240 px); the floor is the groups' `minSize`, at least 360 px to
  read. Each chat view decides on its own (`sidePanelOverlay`), so only a
  crowded one gets the drawer: two plain chats side by side dock from about
  1760 px, and a chat with its tabs in two groups from an 800 px pane.

## Format on save

Save formats the file with the project's own tools first (protocol 17,
`files-format` capability; the design's "Format on save"). The chat's machine
formats; the editor decides when.

- **Which tools** (`packages/service/src/files/format.ts`): they are looked
  for from the file's folder up to the chat's folder, and the nearest config
  wins.
  - JS, TS, JSON, CSS, HTML, Markdown, YAML, Svelte, Vue and similar: Biome
    (`biome.json(c)`, for the types Biome formats), else dprint
    (`dprint.json` and its variants), else Prettier (a Prettier config file,
    or a `prettier` key in `package.json`).
  - Then `eslint --fix`, when an ESLint config is found (flat, legacy, or
    `eslintConfig` in `package.json`) and ESLint lints the file type (JS, TS,
    Vue, Svelte, Astro). It runs also when no formatter is set up. ESLint
    reads stdin with `--fix-dry-run --format json`, so it writes nothing;
    `ESLINT_USE_FLAT_CONFIG` is set where ESLint 8 or 9 wouldn't read the
    config by itself.
  - Python: Ruff (`ruff.toml`, or `[tool.ruff]` in `pyproject.toml`), else
    Black (`[tool.black]`).
  - Rust: rustfmt, with the nearest `Cargo.toml`'s edition. Go: gofmt.

  Prettier's "No parser could be inferred" and dprint's "No plugin found"
  mean "not for this file": skipped, not a failure. When no tool applies, the
  answer's `content` is null.
- **Installed copies only.** Node tools come from `node_modules` and run with
  the service's own node and the package's own `bin` script (checked to be
  inside the package). Never a `.bin` shim (a `.cmd` on Windows, which needs
  a shell), never `npx`. Ruff and Black come from the project's `.venv`, else
  PATH. rustfmt and gofmt come from PATH, with `RUSTUP_AUTO_INSTALL=0` so
  rustup never installs a toolchain. Every program runs by its full path: on
  Windows, a bare name with a project folder as the working folder would run
  a program from that folder. The one download: dprint fetches the plugins
  its config lists the first time (its cache can't be checked reliably from
  outside); the time limit still holds.
- **`node_modules` only inside the project.** It is looked for from the
  config's folder up to the top of the git work tree the chat's folder is in
  (a monorepo's hoisted packages), else in the chat's folder alone. Never in
  a disk's root or a folder the home folder is inside (`/`, `/home`,
  `C:\Users`). Anyone can create those (`C:\node_modules`,
  `/tmp/node_modules`), and a package planted there would otherwise run as
  "the project's Prettier" on every save. Running the project's own tools
  runs project code on the chat's machine; the chat's agent can already do
  that, so this adds no reach.
- **Running** (`formatContent`): the text goes in on stdin and comes back on
  stdout. Each tool gets 10 s (`FORMAT_TIMEOUT_MS`), then its whole process
  tree is killed (its process group, or `taskkill /T` on Windows). Output may
  be up to `FILE_TEXT_MAX`. The file's line endings and BOM are put back. An
  empty answer for a non-empty file is a failure, never an emptied file.
  ESLint's exit 1 (problems left) still applies its fixes.
- **The protocol:** `files.format {sessionId, path, content, eol}` answers
  `{content: string | null, tools, note?}`, behind `FILES_FORMAT_CAPABILITY`
  (`files-format`), which a service lists with `files`. The phone's core
  refuses it; the chat's machine answers. `tools` names what ran
  (`["prettier", "eslint"]`). A failure is `FORMAT_FAILED` with the tool's
  first error line (no colours, paths relative). A later tool failing keeps
  the earlier ones' text: when ESLint fails after Prettier (a slow type-aware
  config, or ESLint set up but not installed), the answer is Prettier's text
  with `note` saying why. `note` is optional, an addition to protocol 17.
- **Saving** (`lib/files/file-doc.svelte.ts`): Save sends `files.format`,
  puts the answer in the editor as one undo step (as a diff, so the cursor
  stays put), then sends `files.write` with the version it read, as any save
  does. A failure, or no answer within 25 s (`FORMAT_WAIT_MS`), saves the
  text unformatted with a quiet note ("Saved without formatting: …"). An
  answer with a `note` saves the formatted text and says "Saved, partly
  formatted: …". Typing while it formats wins: the text from when Save was
  pressed is written, and the typing stays.
- **Format document** (Shift+Alt+F) formats without saving. Save pressed
  while it runs waits for it, so what is written is what the editor shows.
- **Ctrl/Cmd+K then S** saves once without formatting
  (`lib/editor/save-keys.ts`). Inside an editor Ctrl+K waits up to 1 s for S.
  Any other key, or the wait running out, opens the quick switcher as before,
  with a letter typed meanwhile in its search; Esc, or the editor losing
  focus, just ends the wait.
- **The setting:** "Format files on save" in Settings (`formatOnSave`, on by
  default), kept per device in `uiState` `files.formatOnSave`. The phone saves
  through the same `FileDoc`, so it formats too.
- **An older machine** (no `files-format`) is never sent `files.format`:
  Save writes the text as it is and says nothing. Format document says
  "formatting needs a newer Threadgarden on this chat's machine".

## Blame in the editor

Who last changed each line, when, and why, as GitLens shows it (protocol 17,
`files-blame` capability; design `docs/superpowers/specs/2026-12-05-git-blame-design.md`).
Desktop only: the phone shows no blame.

- **The service** (`packages/service/src/files/blame.ts`): `files.blame
  {sessionId, path}` runs `git blame --porcelain` on the file as it is on
  disk, by git's full path (`gitWith`) with `cleanEnv`, `-c safe.directory=`
  (as format on save) and `--literal-pathspecs`, in the file's own folder (a
  repo nested in the chat's folder counts). 5 s per git call
  (`BLAME_TIMEOUT_MS`); a failure or timeout is `BLAME_FAILED` with git's own
  words (`gitDetail`: the first line of its stderr). A `blame.ignoreRevsFile`
  the repo lacks (a global `.git-blame-ignore-revs`) makes git stop with
  "could not open object name list": blame runs again with
  `--no-ignore-revs-file`, which drops the list. One `git show
  --no-show-signature` per 100 commits adds their full messages.
- **The answer:** `version` (the file's version as `files.read` gives it; a
  file saved while it is blamed is blamed once more), `lines` (one `{commit}`
  per line, `null` for a line not
  committed yet) and `commits` (each commit's author, email, time in ms,
  summary and message once). No blame is an answer, not an error: `noBlame`
  is `not-repo`, `untracked` (git doesn't track it, or the repo has no commit
  yet), `binary` (a NUL in the first 8 KB) or `too-large` (over
  `FILE_BLAME_MAX`, 2 MB).
- **Cached** by file (its real path, size and mtime) and HEAD, 64 files: the
  same file at the same commit is answered without running blame. No-blame
  answers and failures aren't kept.
- **The app** (`lib/files/file-doc.svelte.ts`): a file tab asks when it
  shows and for each new version (a save), keeping the saved text the answer
  describes; an answer about another version than the one read is dropped.
  A commit changes blame, not the file, so it asks again when the window gets
  the focus back, when a turn ends (`ChatView`), and when the Files panel
  asks for the chat's changes again (`FilesBrowser`'s `onChanges`: a turn's
  end, a watched file changing on disk, Refresh); the service's cache keeps
  that cheap.
- **Unsaved edits** (`lib/editor/blame.ts`, in the lazy editor chunk): the
  editor keeps the changes from the saved text to its own (a diff when blame
  comes, then each edit composed on). The stretch of lines they touch is
  matched to the saved lines by a line diff, so a line moved by edits keeps
  its commit, a deleted line takes nothing from its neighbours, and a line
  that matches none (typed, changed, a duplicated line's second copy) reads
  "You · not committed yet".
- **Inline:** faint text at the end of the cursor's line, "‹author›, ‹age›
  ago · ‹title›", once the cursor rests there 150 ms. Setting "Show blame on
  the current line" (`files.blameInline` in `uiState`, on by default).
- **The gutter:** the file tab's Blame toggle (`files.blameGutter` in
  `uiState`, for every tab), left of the line numbers: author and age on the
  first line of each run of a commit, every line shaded by its commit's age
  (rank in the file, newest strongest). A `gutter` with `lineMarker`, so only
  the lines on screen are drawn, and each line's blame is memoised.
- **The card:** hovering the inline text or a gutter entry shows the short
  hash with Copy, the author and email, the date and the full message. From
  the keyboard, Alt+B (⌥⌘B on macOS; `file-blame-card`) opens it for the
  cursor's line with Copy focused, and Esc goes back to the editor. B for
  blame, the same shape as Add to chat's Alt+K: never Ctrl+Alt+B, which is
  AltGr+B on Windows and types `{` on Czech, and Option+B alone types on
  macOS.
- **No blame:** a machine without `files-blame` is never asked, and the
  toggle says "Update Threadgarden on ‹machine› for blame"; a file with
  `noBlame` (or a failure) says why there. The phone's core refuses
  `files.blame`.

## Git in a chat

A Fork-like Git panel per chat, and git status markers in the Files tree
(0.16.0; the `git` capability, no protocol bump; design
`docs/superpowers/specs/2026-12-07-git-panel-design.md`, plan
`docs/superpowers/plans/2026-12-07-git-panel.md`). The protocol
(`packages/protocol/src/git.ts`) has `git.status`, `.stage`, `.unstage`,
`.discard`, `.diff`, `.applyHunk`, `.commit`, `.branches`, `.checkout`,
`.createBranch`, `.deleteBranch`, `.fetch`, `.pull`, `.push`, `.log`,
`.show`, `.stash`, `.stashList`, `.stashApply`, `.stashDrop`, `.continue` and
`.abort`, all on the repository that holds the chat's folder, with paths
relative to its top (`GitStatus.chatPrefix` is where the chat's folder is; a
change outside it is "Elsewhere in the repository"; every path is a
`GitPathSchema` path). Errors: `GIT_ERRORS` (`NOT_A_REPO`, `STALE`,
`HOOK_FAILED`, `DIRTY`, `AUTH`, `DIVERGED`, `CONFLICT`, `REJECTED`, `LOCKED`,
`GIT_FAILED` with git's own words), and `OUTSIDE_PROJECT` and `TRASH_FAILED`
as `files.*` has them. A hunk is named by its ranges (always at git's default
3 lines of context) and the sha1 of its lines, and a stash by its index and
sha, so a hunk of a file that changed since, or a stash list that moved, is
`STALE`, never applied somewhere else. The service's binding rules are in
`git.ts`'s comments. The service sends `git.changed` when HEAD, the index or the
refs change, and after its own writes. The phone's core refuses every
`git.*` method (the phone asks the chat's machine). In the app,
`lib/git/git-client.ts` makes the calls for one chat (`gitClient(conn,
sessionId)`), and `lib/git/git-status.svelte.ts` keeps each chat's status,
shared by the Git panel and the Files tree (`gitStatusFor(chatKey)`, dropped
once the chat's tab is closed and no panel shows it): one request at a time
(one more after it, however many were asked), asked again while a panel
shows it (`markVisible(chatKey)`, which returns the function that undoes it) on `git.changed`, on `files.changed`
once the notices settle (300 ms), when one of the agent's tool calls that
can write ends, when a turn ends, on the window's focus, and every 10 s
(skipped while a request runs); its `generation` counts `git.changed`, for the
views that read more than status. No recursive watch of the worktree. The
app's tests run against an in-memory repository, `tests/git/stub.ts`.

### GitHub pull requests

The optional `github-pull-requests` capability adds `github.pullRequests` on
the chat’s machine. The desktop and phone ask for a session ID’s open PRs
when the user expands **Pull requests** in the Git panel and every two
minutes while open. The service uses the same default remote as Publish
(`origin` or the sole remote). It runs a read-only GraphQL query through the
machine’s `gh`, fixed to github.com, with owner and repository as variables.
Only summaries of the 50 most recently updated open PRs and the total count
come back. PR links found in loaded messages and tool results are matched
on the device. **Ask for review** appends an unsent prompt containing the
validated PR URL. Creating a PR, requesting a human review and merging
happen on GitHub.

### Git in a chat (service)

`packages/service/src/vcs/` (a folder named for what it does, so its paths
don't read as git commands), registered by `server/handlers/vcs.ts`; the
service adds `git` to `hello` wherever it serves `files`.

- **The repository** (`repo.ts`) is the work tree git names for the chat's
  folder (`rev-parse --show-toplevel`, `safe.directory=` reset), with its git
  folder and its shared one, so a linked worktree (a `.git` file) and a top
  above the chat's folder both work. git runs by its full path through its
  own runner from `files/git.ts` (4 at once), in the top, with
  `core.askPass=` emptied, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`,
  no askpass variables, and `GIT_EDITOR=true` and `GIT_SEQUENCE_EDITOR=true`.
  Commands given paths get `GIT_LITERAL_PATHSPECS=1`; commands that run hooks
  (commit, switch, pull, push, stash, continue) take no paths and leave it
  unset, so a hook's own globs still work. Fetch, pull and push run SSH with
  `BatchMode=yes`, added to the user's own `core.sshCommand` or
  `GIT_SSH_COMMAND` when there is one.
- **The write lane** (`GitLanes` in `files/git.ts`): one repository's writes
  (keyed by its shared git folder) run one at a time, in order; a read waits
  for the writes asked before it. Reads keep the 15 s limit, local writes get
  60 s, and commits (hooks), continue, abort, fetch, pull and push 2 minutes.
  At the limit the call fails at once and git is stopped with everything it
  started (a hook's own children too): its own process group on Linux and
  macOS, `taskkill /T /F` on Windows.
- **Push** names what it pushes: the current branch to its upstream
  (`refs/heads/<b>:<branch.<b>.merge>` on `branch.<b>.remote`), or to the same
  name on the default remote when publishing, never with a `+`, and with
  `remote.<r>.mirror=false`. So `push.default`, a remote's push refspecs and
  a mirror remote never push more than that one branch, or force it.
- **Errors:** a leftover `index.lock` is `LOCKED`; a commit that failed with
  no refusal of git's own while a commit hook is there is `HOOK_FAILED` (git
  prints nothing when a hook refuses); a missing login is `AUTH` at once; a
  pull with no strategy set runs `--ff-only` (`DIVERGED`); a pull that left
  a merge or rebase is `CONFLICT`; `[rejected]` is `REJECTED`. Everything
  else is `GIT_FAILED` with git's own words (the last 64 KB, stdout too).
- **Paths:** stage (`add -A`), unstage (`reset -q`) and discard
  (`restore --worktree`) take theirs on stdin
  (`--pathspec-from-file=- --pathspec-file-nul`). Discard sends untracked
  files through `files.delete`'s own code (`deletePath`: the bin,
  `TRASH_FAILED`, for good only when told), before it restores any tracked
  file. A path status gives that the protocol can't carry (a `\` in a name on
  Linux) is left out.
- **Hunks** (`diff.ts`): the patch is parsed as bytes, so a CRLF line keeps
  its `\r` and a hunk is applied (`git apply`, `--cached` and `-R` as the
  action needs) from the service's own fresh diff; no hunk with the id, or a
  patch that no longer applies, is `STALE`. An untracked file's diff is made
  by the service (one hunk adding every line), never with `--no-index`;
  staging that hunk checks its id and then runs `git add` on the file, so
  `core.autocrlf` and eol attributes apply as they would to any add.
- **`git.changed`** (`watch.ts`): a repository is watched while its chats
  call `git.*` (five minutes after the last call). Each work tree's git
  folder (HEAD, the index, the sequence files) is watched on its own, so a
  second linked worktree is seen too; the shared folder (packed-refs) and the
  refs are watched once per repository and tell every work tree on it.
  Changes are gathered for 200 ms, then each chat on it is told; the
  service's own writes tell every chat on the repository at once, whether
  they worked or not.
- **Tests:** `test/vcs/` on real temp repositories, a bare `origin`, a
  login-wall HTTP server for `AUTH`, and an isolated git config (no system
  config, a global one of the test's own).

## Project processes

A chat's dev servers and scripts, run and watched from Threadgarden (the
`processes` capability, no protocol bump; design
`docs/superpowers/specs/2026-12-09-processes-design.md`). A process belongs to
a folder on a machine, not to a chat: it is one run per entry (a detected
script or a saved command) per run folder, every chat whose folder holds the
run folder sees it, and ending, moving or deleting a chat never touches it.
The protocol (`packages/protocol/src/processes.ts`) names a chat by
`sessionId` and a folder relative to it; the phone's core refuses every
`processes.*` method.

- **The owner** is the service-wide `ProcessManager`
  (`packages/service/src/processes/manager.ts`), built in `main.ts` with the
  PTY, a database and the handlers of `server/handlers/processes.ts`. The
  service advertises `processes` only when the PTY module loaded, as it does
  `shell`. Each run is a `PtyCore` (the core `!` runs on) in a fresh PTY, in
  the run folder, through the same shell line, with a chat's environment
  without the Settings API key. The service builds every script's command
  itself from the file (`detect.ts`: `package.json` scripts with the
  project's package manager, Makefile targets, `justfile` recipes,
  `deno.json(c)` tasks, Cargo, and `pyproject.toml` only where the command is
  unambiguous); only saved commands carry a command line from the client.
- **Methods:** `processes.list` (a chat's entries, notes on files it couldn't
  read, saved commands and the runs at or below its folder), `.detect` (one
  config file's entries with their lines, for ▶), `.all` (every run, for the
  indicator), `.start`, `.input`, `.resize`, `.stop`, `.restart`,
  `.dismiss`, `.get` (the run and its scrollback; it starts watching),
  `.unwatch`, `.saveCommand` and `.deleteCommand`. Events: `process.run` (a
  run started, changed state, found its port, ended) and `processes.changed`
  (saved commands changed or a run was dismissed) go to every client;
  `process.output` (`runId`, `offset`, `data`) only to the connections
  watching that run, and a closed connection drops its watches. Keystrokes
  (`processes.input`) go to the PTY and nowhere else: never logged or stored.
- **Running and stopping:** a start of a running entry returns that run.
  Each run keeps its last 1 MB of output (`PROCESS_SCROLLBACK_CHARS`), and the
  first 64 KB are scanned for a local or LAN address (`ports.ts`), which gives
  the run its port and link. Stop sends Ctrl-C, then ends the process tree
  after `SHELL_STOP_GRACE_MS` (`terminateTree` in `shell/kill-tree.ts`:
  SIGTERM to the PTY's process group and `pkill -s` on its session, then
  SIGKILL after a further grace; `taskkill /T /F` on Windows). Restart is Stop, then Start once the old run has ended. A
  running process keeps the desktop service from its idle exit and a
  headless machine awake (`IdleMonitor`'s `processes`), and counts as busy
  for a machine's update ("‹n› processes will stop too.").
- **Persistence:** `processes/store.ts` keeps saved commands
  (`process_commands`, a name unique per folder) and every run's record
  (`process_runs`, by its key) in `threadgarden.db`. Service shutdown ends
  every run; after a restart the ones that were running show "Stopped by
  restart".
- **The app:** `lib/state/processes.svelte.ts` (`ProcessesState`, one per
  machine scope) keeps every run from `processes.all` and `process.run`, and
  the output of the runs a view holds. The Processes panel
  (`components/processes/ProcessesPanel.svelte`, a fourth side panel, Mod+Shift+J
  and "Show processes" in the ⋯ menu) lists, under a filter, the runs
  (Running, Finished), the saved commands and each config file's scripts.
  A run's output is a `process` workspace tab (`ProcessTab.svelte`, `▶ name`: an xterm, Stop, Restart, Start again and
  Add recent output, which hands output to Claude as a `process_output`
  snippet). `editor/run-gutter.ts` puts ▶ ("Run ‹name›") beside each entry
  of a config file in the editor. `ProcessesIndicator.svelte` is "▶ N
  processes" on the bottom bar (a row on the phone's home screen), listing
  the runs of every connected machine. Quit, Restart service and This PC's
  own update name the runs that will stop.
- **Tests:** the manager and handlers with a fake PTY (`test/processes/`,
  `test/server/processes-handlers.test.ts`), detection with fixtures, and
  `apps/desktop/e2e/processes.spec.ts` against the mock, whose fake terminal
  answers `npm run dev` like Vite.

### Agent requests

**Processes → Agent requests** starts off for every folder. The service
resolves the chat's folder for `processes.setAgentAccess` and stores the
choice in `process_agent_access`, keyed like saved commands. All chats in
that exact folder on this machine share the switch. Turning it off cancels
outstanding requests, including a restart waiting for the old run to exit.
It leaves running processes alone. Older services omit `agentAccess` from
`processes.list` and the app hides the switch.

With access on, `list_processes` returns the ids of saved commands and
detected scripts in the chat's folder. The four other tools take one such
id. `start_process`, `stop_process` and `restart_process` require a writable
chat mode. Commands run as the machine user outside the agent sandbox.
`process_output` returns up to 120 recent lines and 12,000 characters from
the current or last run. This excerpt may contain secrets. Agents cannot
send keystrokes or supply a command line, path or run id through these tools.

Each action and each excerpt needs a fresh approval, including in bypass
mode. `LiveSession` builds the card with the resolved name, command and
folder. `AgentProcesses` checks the entry, run and grant again before
acting. Stopping the turn cancels pending requests. Claude's existing
saved-command tools and ability to list commands without output are
unchanged when the switch is off.

## Claude in Threadgarden

Chats that Threadgarden runs know where they run: Claude can point the user at
files, and the user can send it lines from an editor (the design's "Claude in
Threadgarden"). Nothing opens, and nothing from the editor reaches Claude,
unless the user does it. No protocol change: the cards are drawn from the tool
call, and links and Add to chat are UI only.

- **The tools** (`packages/service/src/chat/tg-tools.ts`): every Claude chat
  the service runs gets an in-process SDK MCP server, `threadgarden_app`
  (`mcpServers`, `sdk/real-adapter.ts`), with these tools:
  - `suggest_open(path, line?, endLine?, reason?)` and
    `suggest_diff(path, source?)` check the path as `files.*` do (inside the
    chat's folder, symlinks resolved) and answer that a button is shown,
    which opens only if the user clicks it. A path outside the folder, a
    folder, a line past the end, an empty path or a NUL is refused with a
    plain message Claude can act on, and so is a missing file, except for
    `suggest_diff` (a deleted file still has changes to show).
  - `open_tabs()` lists the chat's files open in Threadgarden: the paths in
    the connections' `files.watch` sets, never their text, unsaved edits or
    selection.
  - Since 0.17.2 (design `2026-12-14-claude-processes-followups-design.md`):
    `list_processes()` lists the chat folder's Processes panel (saved
    commands in their order, the scripts found in the project's files, the
    runs by name and state, never output). `save_process(name, command,
    replace?)`, `delete_process(name)` and `order_processes(names)` edit
    only the saved commands (`ProcessManager`; the order is the nullable
    `process_commands.position`, added by `ProcessStore` at every open). A
    scanned script is refused and stays: nothing changes a project file.
    `schedule_followup(message, minutes)` makes a normal scheduled send in
    the chat (`ScheduledSends`), 1 minute to 7 days away, refused while the
    chat has 5 waiting. `main.ts` hands these to each chat through
    `SessionHost` (`tgTools`); without them the tools say they aren't
    available.
- **Permissions.** `suggest_open`, `suggest_diff`,
  `open_tabs` and `list_processes` change nothing. `allowedTools` lists
  exactly those names (`TG_READ_TOOLS`), and `canUseTool` allows them too, in
  case Claude Code asks anyway (a managed setting can drop allow rules). The
  saved-command and scheduling tools follow the chat's permission mode.
  The four process actions above request approval inside the SDK tool
  handler after resolving the target. The outer permission check defers
  to that handler only for those exact tools on our in-process SDK server.
  A project server named `threadgarden_app__x` produces names with the
  same prefix and still follows the normal permission rules. The server isn't called `threadgarden`, so a project's own
  `threadgarden` server in `.mcp.json` isn't hidden. Ours is left out of the
  chat's MCP list (`mcp/state.ts`). A project server named `threadgarden_app`,
  which ours hides, isn't shown as waiting for approval.
- **The prompt:** `systemPrompt` is the `claude_code` preset with an `append`
  (`CLAUDE_APPEND`). It says that Claude runs in Threadgarden with the chat's
  files in tabs beside it, what the tools do and that nothing opens unless
  clicked, to write paths as `src/app.ts:42` or `src/app.ts:42-50` (they
  become links), and that the user may send lines as a quoted block headed by
  their path and lines.
- **Codex** chats get the same text without the tool sentences
  (`CODEX_INSTRUCTIONS`) as the thread's `developerInstructions`, after the
  user's own `developer_instructions` from `config/read` (a thread's would
  replace them). An older Codex without `config/read` keeps the user's, and
  Threadgarden adds nothing to the instructions. The app-server receives
  five `threadgarden_*` process tools as dynamic tools when a thread starts.
  They share Claude's process handlers and approvals. Resuming a thread
  preserves its original tool set, so a thread created before these tools
  were available may need to be replaced with a new one.
- **Cards** (`components/chat/items/SuggestionCard.svelte`, from
  `ToolCallRow`): a `suggest_open` call shows as a card, "Open
  src/greet.ts:12", with Claude's reason under it. It is drawn from the tool
  call's input, with no transcript item of its own, so it survives a reload as
  the call does. A refused call shows why, with nothing to click. A click
  opens the file through `openFromChat`, the lines selected and scrolled into
  view (with only `endLine`, at that line); a `suggest_diff` card opens the
  diff. Nothing opens until the click. A missing file is looked up by its
  path ending, as a path link is (below).
- **Path links** (`lib/files/links.ts`): in Claude's text and in tool output,
  a path to a file inside the chat's folder is a link that opens it the same
  way: `src/greet.ts`, `src/greet.ts:12`, `src/greet.ts:5-9`,
  `src/greet.ts#L5-9`, and absolute paths inside the folder (a Windows folder
  in any case, with either separator). In prose a path needs a folder or a
  line, so "Node.js" and "e.g." stay text; a whole inline code span or a
  markdown link's target may be a bare name (`package.json`). URLs, e-mail
  addresses, domains and version numbers never are, and nothing in a code
  block is. Whether the file is there is asked on click.
- **A path that isn't there** (`components/X.tsx:54-63` written right after
  naming `libs/pay/`) is looked up by its ending: `files.resolve {sessionId,
  path}` answers up to 20 of the project's files that end with it by whole
  parts (`a/components/X.tsx`, never `a/bcomponents/X.tsx`), and `more`, how
  many past those. It searches the list quick open searches
  (`FileIndex.endingWith`: `git ls-files`, or the folder walk outside git),
  ignoring case on Windows and macOS. A file Claude has just made is found:
  a `Write` (or a Codex add or move) seen live drops the folder's list, and
  finding nothing in a list over a second old lists again. One opens at the
  lines; several open a picker (`components/files/FilePicker.svelte`, styled
  like quick open, "N more: use Ctrl+P" under it); none says "Can't find X in
  this chat's folder.", as a machine without `files-resolve` does without
  being asked. "X isn't in this chat's folder" is kept for a path that really
  leads outside it (`OUTSIDE_PROJECT`). Only the latest click's answer opens
  anything: one from an earlier click, or from before the view showed another
  chat, is dropped. The phone's core refuses `files.resolve` like the other
  `files.*` methods. The system prompt asks Claude (and Codex) for the full
  path from the working folder every time.
- **Paths with brackets**, as SvelteKit's `src/routes/[slug]/+page.svelte`,
  are links as a whole inline code span or a link's target. In plain prose
  the brackets end the path, so they are not.
- **Add to chat:** Alt+K (⌥⌘K on macOS, `editor/add-to-chat-key.ts`), or Add
  to chat in the right-click menu of a file or diff tab. It takes the
  selection, or the cursor's line when nothing is selected, as the editor
  shows it: unsaved edits, either side of a diff. Up to 200 lines; the badge
  shows which were kept. It goes into that chat's composer as a badge
  (`[src/greet.ts:5-9]`), and the focus moves there. Not Ctrl+Alt+K: on
  Windows that is AltGr, which types `ł` on a Czech layout.
- **Snippets on the wire** (`packages/protocol/src/snippets.ts`): on send, a
  badge becomes a fenced block headed by `path:lines` ("(before the changes)"
  for a diff's old side), inside a `<file_lines id="…">` marker, like a
  paste's. Drafts, Up recall, a returned message, the history and the phone
  read it back as its badge; previews show `[path:lines]`. Snippets are kept
  by id, so the same lines added twice with different text stay apart
  (`[a.ts:5-9 #2]`), and paths with brackets work. Codex chats take them too.
- **The phone:** cards and links open the file in the file sheet. The file
  and diff sheets' header has an Add to chat button, as there are no keys or
  right-click.
- **What Claude sees:** editor content only when the user sends it, as a
  snippet or an @ mention. `open_tabs` gives paths only. No selection, cursor
  or unsaved text is shared on its own; the design chose this over Claude
  Code's IDE protocol, which shares the selection automatically.

## Editor keys, quick open, side panel, icons

#125. Keys are given as on Windows and Linux; macOS's are listed where they
differ.

- **VS Code's keys** (`lib/editor/vscode-keys.ts`, in the lazily loaded
  editor chunk; the Editor group of `shortcuts.ts`): line comment Ctrl+/,
  block comment Shift+Alt+A, move line Alt+↑/↓, copy line Shift+Alt+↑/↓,
  delete line Ctrl+Shift+K, a new line below or above Ctrl+Enter /
  Ctrl+Shift+Enter, next match Ctrl+D, all matches Ctrl+Shift+L, add a cursor
  with Alt+click or Ctrl+Alt+↑/↓, box select Shift+Alt+drag, indent and
  outdent Ctrl+] / Ctrl+[, find Ctrl+F, replace Ctrl+H, go to line Ctrl+G,
  fold and unfold Ctrl+Shift+[ / ]. macOS uses VS Code's own: ⌘ for Ctrl, and
  ⌥⌘F (replace), ⌃G (go to line), ⌥⌘↑/↓ (add a cursor), ⌥⌘[ / ] (fold).
  Diff tabs get the same keys.
- **Physical keys:** the keys match `event.code`, the key's place, as VS Code
  does, not the character it types. Comment is the key right of the full stop
  on every layout: `/` on a US layout, `-` on a Czech one. Matching the
  character would put a key in a different place per layout, or nowhere where
  the character needs Shift. The shortcuts help names each editor key by what
  the layout types, where the webview can read the layout: Ctrl+- on Czech
  Linux. (Windows differs, below.) CodeMirror's own bindings for the same commands are removed, so
  another key that types the same character doesn't run them too.
- **Windows: virtual-key codes for punctuation:** VS Code on Windows matches
  keys by their virtual-key code, so Threadgarden does too there, for the
  punctuation keys (`keyCode` in WebView2: `/` is 191, `[` 219, `]` 221).
  On Czech, 191 is the ´ key, so comment is Ctrl+´, and the key that types
  `-` is the interface's Ctrl+-, in the editor too. On German, comment is
  Ctrl+#. These keys never match with Alt, so AltGr still types. Letters
  and digits keep their place. The help names the key from a table of known
  layouts (Czech, Slovak, German, French, Swiss, Spanish, Italian, taken
  from Windows' layout tables), told apart by `getLayoutMap()`. On another
  layout: where the key was pressed, kept per layout so a switch between
  layouts doesn't carry it over; else what the layout types on the key's US
  place; else the US name. The last layout read names the keys while the
  help reads it again.
- **German split key:** on German, Ctrl+# (the US Ctrl+\ place) is comment,
  so split right has no key while an editor has the focus. VS Code is the
  same.
- **No key does two things:** a listed key pressed in an editor is the
  editor's, even when its command can't apply (a read-only file, no line
  above), and never reaches the window's keys. Ctrl+/ in a file comments and
  doesn't open the shortcuts help. The interface size keys (Ctrl+= / Ctrl+-)
  ignore a key a handler already took, so on Czech or German Linux and
  macOS, where the comment key types `-`, Ctrl+/ doesn't also shrink the
  interface.
- **No Ctrl+Alt+character off macOS:** Windows sends AltGr as Ctrl+Alt, and
  Czech and many other layouts type characters with it (AltGr+Q `\`, AltGr+F
  `[`, AltGr+K `ł`). A Ctrl+Alt+character binding would eat the character.
  So none of Threadgarden's is one, and CodeMirror's own (`Mod-Alt-\` indent
  selection, `Ctrl-Alt-[` / `]` fold all, `Mod-Alt-g` go to line) stay on
  macOS only, where ⌥⌘ is no AltGr. That is why go to line is Ctrl+G and Add
  to chat is Alt+K. Ctrl+Alt with an arrow is fine: arrows type nothing.
- **Ctrl+K stays the quick switcher,** matched by its letter as before. Inside
  an editor it is the Ctrl+K S chord from `save-keys.ts`, which waits up to
  1 s for S ([above](#format-on-save)); Shift+Alt+F comes from there too. The
  switcher never opens over another modal dialog, quick open included: that
  one keeps the keys.

- **Quick open** (Ctrl/Cmd+P, `components/files/QuickOpen.svelte`, desktop
  only) finds a file of the chat in front by name through `files.suggest`
  (the @ picker's ranking). Ctrl+P is read by its letter (`event.key`), as the
  window's other keys are; only the editor's keys go by their place. With
  nothing typed it lists the chat's open files first. Arrows, or Ctrl+P
  again, move; Enter or a click opens the file through `openFromChat`, and
  its editor takes the focus. Enter pressed while a search is still out opens
  the first file of the latest answer. It says so when the machine has no
  files support or isn't connected.

- **The side panel's width** (`lib/side-panel.ts`): the left edge of the
  Files and Activity panel drags from 240 px to half the window. Beside the
  chat it never gets so wide that the chat, or its groups' `minSize`, drops
  below its minimum; as the drawer over a narrow chat, it covers at most 90 %
  of the chat. Arrow keys move it (Shift for bigger steps), Home and End go
  to the limits, and a double-click resets it to 18rem. The width is kept per
  device in `uiState` `sidePanel.width`; docked, the panel shows narrower
  when the chat needs the room.

- **File icons** (`lib/files/icons.ts`, `components/files/FileTypeIcon.svelte`):
  195 SVGs from Material Icon Theme 5.41.0, unchanged, in
  `apps/desktop/static/file-icons/`. They are static assets shown with
  `<img>`, never inlined into the app's code. An icon is picked by a
  well-known name (`package.json`, `Dockerfile`, `.gitignore`, `CLAUDE.md`,
  `tsconfig.*.json`, `.env.*`), then by the longest known extension
  (`a.test.ts` before `a.ts`), else a generic file icon. Folders have open and
  closed icons, and some well-known folders their own. Light looks use the
  theme's `_light` variant where it has one. The icons show in the Files tree,
  the Changed lists, each group's tab row and quick open. The theme's MIT
  notice is in `static/file-icons/LICENSE` and the README's License section;
  `icons.test.ts` checks that the folder holds exactly the icons in use.

## Go to definition

Design: `docs/superpowers/specs/2026-12-05-editor-followups-design.md`, item 3.
Exact for TypeScript and JavaScript through the project's own TypeScript;
found by search for every other language. Desktop only.

- **The protocol:** `files.definition {sessionId, path, line, column,
  content?}` (1-based; `content` is the file's unsaved text, sent only while
  it has edits) answers `{targets: {path, line, column, preview}[], via:
  'typescript' | 'search', outside?}`, at most 20. Additive in protocol 17,
  behind `files-definition`. The phone's core refuses it like the other
  `files.*` methods. A machine without the capability is never asked: F12
  says "Update Threadgarden on ‹machine› to go to definitions."
- **TypeScript** (`packages/service/src/files/definition.ts`): for `.ts .tsx
  .mts .cts .js .jsx .mjs .cjs`, when a `typescript` package is in the
  project's `node_modules`. It is looked for by format on save's rules, from
  `format.ts` (`projectCodeFolders`): from the file's folder up to the top of
  the git work tree as git says, with `safe.directory=` reset (else the chat's
  folder), only in the user's own folders, never a disk's root or above home.
  So a repo git doesn't trust never has its TypeScript loaded. The language
  service is built for the nearest `tsconfig.json` or `jsconfig.json` up to
  that top; a solution-style config (`files: []` with `references`) is
  followed to the referenced project that holds the file. tsconfig `plugins`
  are dropped. As in tsserver, a referenced project (`references`) is read
  from its source (`useSourceOfProjectReferenceRedirect`): F12 lands in
  `lib/src`, built or not, never `lib/dist/*.d.ts`.
- **The worker** (`ts-worker.ts`): the services run in a worker thread, so
  building one for a big project never blocks the service. Its code is a
  string run with `eval`, since the service ships as one bundled file. One
  service per config, at most 2: the least recently used goes before a new
  one is built, so no more than two programs are ever held. None is kept past
  10 minutes unused. A service is built again when its tsconfig, or one it
  extends by a path, has a new modification time; the open file keeps its
  version while its text is the same, so asking again rebuilds nothing. The
  worker's heap is a quarter of the machine's memory, from 512 MB to 1536 MB
  (two big programs fit; running out stops only the worker). The worker goes
  after 10 minutes idle, and is stopped when a request goes 2 minutes
  unanswered. When it hangs, runs out of memory or crashes, the next request
  starts a new one, and the projects it was working on use search for 10
  minutes (logged), rather than being built again on every F12. TypeScript
  gets 5 s, finding it included, and search runs alongside: on a timeout, an error or no
  answer, search's answer comes within those 5 s. The worker keeps building,
  so the next F12 is exact. A `typescript` without
  `createLanguageService` (TypeScript 7, native) means search.
- **Only the chat's folder:** targets outside it (a hoisted package, a
  sibling folder, TypeScript's `lib.*.d.ts`) are dropped. When only those
  remain the answer names the package or file (`outside`), and F12 says
  "‹name› is defined outside this chat's folder (‹package or file›)." Targets
  in the folder's own `node_modules` open like any file.
- **Search** (`search-definition.ts`): the name at the position, and
  definition patterns for the file's language family: JS/TS/Svelte/Vue,
  Python, Rust, Go, Java/Kotlin/C#, C/C++, Ruby, PHP, else generic ones. It
  runs `git -c safe.directory= grep -n -z -I -E` over the tracked files of
  the chat's folder with those extensions, with the user's `grep.fullName`,
  `grep.column` and `grep.fallbackToNoIndex` turned off (patterns are
  written once, with `[:blank:]` for git and ` \t` for JavaScript). Outside git (not a repo, or
  one git refuses) it reads the file index's list (its walk and caps). The
  open file is searched in its unsaved text. Ranking: the open file, then the
  files it imports (relative imports, Python modules, `#include`, `mod`), then
  by folder distance. At most 20, within 3 s. Lines end as TypeScript's do
  (CRLF, CR, LF, U+2028, U+2029), and a name is read by code point, so
  astral-plane letters count.
- **The app:** F12 (`lib/editor/definition.ts`, keys in `definition-keys.ts`
  from the `file-definition` and `file-back` shortcuts) asks for the name at
  the cursor. Ctrl+click (⌘-click on macOS) moves the cursor there and asks;
  the name is underlined while the key is held over it. Alt+click still adds
  a cursor. One target opens through `openFromChat` with the cursor at its
  line and column (`revealAt`); several open the `FilePicker` ("Definitions of
  ‹name›", each `path:line` with its line's text); none says "No definition
  found for ‹name›." After 300 ms without an answer the tab's details bar
  says "Finding definition…". As with path links, only the latest ask's (or
  link click's) answer opens anything. The logic is in `ChatView` and
  `lib/files/definition-ask.ts`; the note shows in `FileTab`.
- **Back and forward** (`lib/files/jump-history.ts`): each chat keeps where
  its last 20 jumps started, on its `Workspace`, so the way back outlives the
  chat view (made again on each chat-tab switch). Alt+←/→ go back and forward
  (AltGr+← is not back). On macOS it is Ctrl+- and Ctrl+Shift+-, as VS Code,
  matched by the character typed ("-"), not the physical key: the label holds
  on any layout (on a Czech one the US Minus key types "="), and macOS's
  WebKit gives no layout map to name the key by instead. A new jump drops the
  way forward.

## The bottom bar

`components/bar/BottomBar.svelte` (design:
[`2026-12-22-bottom-bar-design.md`](superpowers/specs/2026-12-22-bottom-bar-design.md))
shows the items the user put on it: the left side's from the left, the right
side's at the right, the free space between. The phone has none.

- **Items.** `lib/bar/items.ts` names the thirteen, where each is at first
  (Machines left; Updates, Processes, Limits and Stop all work right; the others
  hidden) and holds the pure changes to that. An item with nothing to show takes
  no room and keeps its place. What an item opens belongs to the bar, so a
  process's output outlasts the process.
- **What is stored.** `BottomBarState` keeps the three lists, the look of the
  machines and their figures on This PC's service (`uiState` key `bottomBar`).
  Each part is checked by itself: an unknown item is ignored, and one in none of
  the lists goes where it is at first, so another version's arrangement never
  costs an item. Nothing is written before the stored one was read.
- **When space runs out** (`lib/bar/fit.ts`, pure, from the widths that
  `lib/bar/measure.ts` reads in the page): every item takes its short form,
  machines fold into "+N" down to three, items leave for "⋯", machines fold down
  to one. What gave way comes back only with 16 px to spare. It stays laid out
  unseen (`data-folded`), since laying it out anew for each measuring would cost
  ten times as much (13 machines in Chromium: 12 ms instead of 1). What has
  a room of its own (`data-fixed`, a percentage) can change without any measuring.
  The panel of "⋯" (`BarMore`) closes when a click in it leads elsewhere.
- **Machines** are those that are on and report their load, as icons with
  percentages or as little bars, where a high figure is written out too. "+N"
  shows the worst high figure of the machines in it. A click on either opens
  [the Machines window](#the-machines-window). While RAM is on the bar it isn't
  in the machines' headings (`BottomBarState.showsRam`).
- **Asked only while it is on the bar.** Connection times a `machine.stats`
  request to each paired machine every 15 s (`state/machine-pings.svelte.ts`,
  which forgets the times once nobody watches), Spend asks each machine for seven
  days of analytics, at most once a minute (`state/spend.svelte.ts`), and Git
  counts as an open Git panel. Limit forecast reads what the Usage dialog has
  (`usage/pace.ts`).
- **Arranging it.** A drag moves an item along the bar and across the free space
  (`lib/bar/item-drag.svelte.ts`, with pointer events: the browser's own drag
  doesn't reach the page in the app's window on Windows). The right-click menu
  (`BarMenu`) hides, shows and moves items too, and so does Settings → Bottom
  bar, which applies at once rather than with Save. A drag on a running agent's
  chip moves the chip, so that item has a grip.

## Machines

v1.4 lets the desktop run chats on another computer: a **machine** is one
Threadgarden service. The design is
[`2026-10-31-remote-machines-design.md`](superpowers/specs/2026-10-31-remote-machines-design.md);
this release covers pairing, the connection, chats on a paired machine,
[power control](#power), [new projects and clones](#projects) and
[moving a chat](#moving-a-chat), [a machine that's away](#a-machine-thats-away)
and analytics across online machines. The owner's setup steps are in
[Remote machines](remote-machines.md).

**Identity.** Every service has a machine id (random, made once, kept in
`threadgarden.db`) and a name (the host name until renamed: Settings →
Machines on the desktop, `threadgarden rename <name>` on a headless one).
`hello` returns both. The desktop calls its own machine **This PC**.

**Headless mode** (`threadgarden serve --headless [--port <port>]`; the
Linux package's systemd user unit runs it). The service never exits on idle
and opens a **remote listener**: one TLS server per private IPv4 address of
the machine (10/8, 172.16/12, 192.168/16, 100.64/10; never `0.0.0.0`, never a
public address), all on one port (47380 by default). It re-reads the
addresses every 60 s and moves the listener when they change (a DHCP lease,
Wi-Fi coming up late); with none it does not listen until one appears.
`service.json` records where it listens, which `threadgarden status` and
`threadgarden pair` print. The TLS identity (an EC P-256 self-signed
certificate valid from a day ago, so a device whose clock is behind still
accepts it, for 20 years) lives in `<data dir>/tls/` with mode 0600; an
unusable one (unparsable, a key that does not match, a file missing) is
replaced and the log says so; paired devices then see another certificate
and must pair again. A desktop service opens the same listener only while
the owner has **Let my phone connect** on ([The phone](#the-phone)).

**Native Windows.** `threadgarden start` launches `serve --headless` as a detached,
hidden process under the signed-in Windows user and waits for an authenticated
`hello`. `stop` uses local `service.shutdown`, waiting up to 30 seconds before
ending the process tree. The worker inherits that user's environment and uses
their Windows Claude config, repositories and tools; an inherited
`ANTHROPIC_API_KEY` is dropped as on a desktop, and only
`THREADGARDEN_ANTHROPIC_API_KEY` gives sessions a key (`buildSessionEnv`'s
`keyFrom`). The installer adds a per-user startup entry (`HKCU\…\Run`,
"Threadgarden headless") that runs the stable launcher's `start` hidden at
sign-in: no service, task or stored password, so Windows keeps the user's
credentials (Git, `gh`) available to it. It has no power capability or
idle-shutdown handlers; WSL keeps its Linux power behavior. Its firewall rule
covers Private and Domain networks only.
The desktop on the same PC shares the data directory and instance lock.

`pnpm build:headless --platform windows` builds the Windows x64 zip with
`install.ps1`, `VERSION`, `bin/node.exe`, `bin/threadgarden.cmd` and `lib/service.mjs`.
The per-user install at `%LOCALAPPDATA%\threadgarden-headless` holds version folders,
a `current` directory junction, a stable `bin/threadgarden.cmd` and `node/node.exe`.
The firewall names the stable executable, so updates need no elevation. Updates
download the zip, verify its checksum and run `apply.ps1` in detached PowerShell;
`apply.pid` identifies it while it works. It waits for the restarted service's
`last.json`, restoring the old junction, executable and launcher on failure.
The Linux update format and systemd launcher are unchanged.

**Packaging.** `pnpm build:headless` (`scripts/build-headless.mjs`) writes
`dist-headless/threadgarden-headless-<version>-linux-<x64|arm64>.tar.gz` and
its `.sha256`: the service bundle, the pinned Node.js runtime, the
`threadgarden` launcher, the systemd user unit and `install.sh`. CI builds the
x64 package on Linux, checks its file modes and checksum and keeps it as the
`threadgarden-headless` artifact. `install.sh` refuses root, needs a running
user systemd manager, installs to `~/.local/share/threadgarden-headless/<version>`
(`current` points at it; the previous version is kept, older ones removed),
links `~/.local/bin/threadgarden`, explains and asks for `sudo loginctl
enable-linger` (so the user unit starts at boot without a login), then
enables and restarts the unit. Its test (`test/packaging/install.test.ts`)
runs it on Linux with stub `systemctl`, `loginctl` and `sudo`.

**Pairing** (`machine/devices.ts`, `machine/pairing-client.ts`). On the
headless machine `threadgarden pair` asks its service for a code
(`pairing.create`, local only): 12 characters of an unambiguous alphabet,
shown as `XXXX-XXXX-XXXX`, single use, valid 5 minutes, held in memory only;
a new code replaces the old one, and the fifth wrong claim kills it. The
listener admits pairing sockets only while a code is live (otherwise HTTP
503), at most 4 at once, each closed after 60 s, with 4 KiB frames. On the
desktop, Settings → Machines → **Add machine** sends `machines.pair` to the
local service, which connects on the pairing subprotocol accepting any
certificate, notes the one presented, and sends `pair.proof` with a random
nonce only. The machine answers HMAC-SHA256(code, its certificate
fingerprint + nonce); the local service computes the same over the
certificate it saw, so a machine that does not know the code, or a man in
the middle relaying the real machine's proof under another certificate,
fails here and **the code is never sent**. Only then does `pair.claim` send
the code and the device name. The machine stores the new device with the
sha256 of its token (never the token itself); the local service stores the
machine (id, name, address, port, the certificate as the pin, its device id
there) in its `machines` table and returns the token to the UI once. The
UI keeps it in the OS credential store (service `threadgarden`, account
`machine:<id>`, beside the API key; in memory in a browser) and hands it to the local
service with `machines.unlock` after every connect; the service holds it in
memory only. Pairing refuses this machine itself and one already paired
before the code is sent.

**The relay** (`server/relay.ts`). For each paired machine the UI opens
`/relay?machine=<id>` on its local service, which opens a link to the
machine (`wss://`, the certificate checked against the pin before anything is
sent, the device token in the subprotocol) and pipes the two sockets. Frames
go through verbatim both ways; the relay never parses, logs or rewrites
them. Frames the UI sends before the link is up wait for it (10 s, then
4502). The link is pinged 15 s after the last ping was answered, and one that
brings nothing at all within 15 s of a ping is dead (a Wi-Fi drop sends no
close): it is ended and the UI told 4502. Any byte counts, not only the pong,
which on a slow link waits behind a large reply still coming in. The link is
looked at every second; a look more than 5 s late means this device slept, so
the link is pinged at once and has 3 s to answer. A certificate date error is a clock problem, reported as
unreachable (and logged), not as another machine. Moving a machine
(`machines.update` with a new address or port; the pin stays) closes its
relays 4502 so the UI reconnects to the new address; removing it forgets the
token first, closes its relays 4404 and then, if asked and the machine can be
reached, revokes this device there (`devices.revoke` with its own device id).

**The desktop** (`apps/desktop/src/lib/state/machines.svelte.ts`). One
`ServiceClient` per machine, each relayed, with its own stores (a
`MachineScope`); every chat and tab key includes the machine id, so the
same session id or project path on two machines never collide. A machine's
status is **On**, **Connecting…** or **Unreachable** (retrying), or **Needs
attention** with a reason: "This address answers as a different machine"
(4409), "This device was removed on ‹machine›" (4403), "Pair again" (no
usable token: none in this PC's keychain, the keychain failed three reads in
a row, `machines.unlock` refused it with `INVALID_PARAMS` or `NOT_FOUND`, or
the relay still closes 4404 after the token was handed over again) or
"Different Threadgarden version". A relay closed 4404 or 4401 (e.g. the local
service restarted and lost the token) is Connecting… while the UI hands the
token over again and reconnects, once per start of the local service; a
`machines.unlock` that times out or fails inside the service is Connecting…
too, tried again after 1 s, doubling up to 30 s (when the local link is down,
at its next open; never while the relay is open). On the phone the core reads
the token itself, so a 4404 there is Pair again at once.
A request for a method a machine's older service lacks (`METHOD_NOT_FOUND`)
fails with "Not supported on ‹machine›. Update Threadgarden there." (its
client knows the name; This PC's keeps the raw error). With a paired
machine the places column shows one group per machine (name, state, its
projects; collapsible), in [the user's order](#the-machines-window), This PC
first until there is one; Needs you, Running, the bottom bar,
buckets and Ctrl/Cmd+K cover every connected machine, and their rows carry
a machine chip. A chat's header names its machine; the New chat dialog has a
machine picker. Notifications come from every connected machine and name it.
**Stop all work** stops every connected machine's work (Ruling R17);
restarting or quitting the service acts on This PC only. A restart of the
desktop or its service changes nothing on the machine: the relays reopen and
the UI unlocks the machines again from the keychain. Analytics includes each
connected machine by default.

### Power

A machine with a Tasmota switch (protocol 6) can be turned on and shut down
from the desktop. A headless service advertises the capability `power` in
`hello`; the desktop offers the power methods only for such machines.

**One interface.** `packages/service/src/power/` holds a `PowerSwitch`
interface (switch on and off, read watts, arm and disarm the cut, arm and clear
a wake, describe the switch) and its one implementation, `tasmota.ts` and
`switch.ts`, which talks to Tasmota's HTTP API (`/cm?cmnd=…`, user `admin`) with
Node's `fetch`, sending the `Referer` the device expects. It has two shapes: a
Zigbee bridge driving a named plug (`ZbSend`), and a Wi-Fi plug (`Power`). Other
kinds of switch would be new implementations; the machine logic does not change.

**Who owns what.** The desktop's local service holds the **client hub**
(`power/hub.ts`): the switch configuration per machine, probing and pairing a
plug, installing the rule, reading watts and turning on. It never polls. The
window polls the plug through it (`state/power.svelte.ts`), every 60 s while
the window is visible, every 5 s while a machine is starting or shutting down,
and not at all while hidden. The machine's own service keeps a copy of the
configuration (`power-switch.json`, mode 0600; `power.adopt` hands it over),
and owns **idle detection** (`power/idle.ts`, a minute tick; keep awake is
persisted), the **push check** (`power/push-check.ts`) and the **shutdown
sequence** (`power/shutdown.ts`): check, postpone or pause, arm the cut (and
a wake) on the switch, stop chats, `systemctl poweroff` (the installer's polkit rule allows
exactly that for the service's user). A worker in WSL (`power/windows-host.ts`,
detected once at start) has Windows power off instead: `shutdown.exe /s /t 0`
through interop. It never shuts down while someone is signed in at the PC unless
`power.shutdown` says `despiteSignedIn` (then with `/f`; idle never does), and
when Windows has a restart pending it stops the 900 s cut (`RuleTimer8 0`) once
the arming has started it, so an update on the way down is never cut. If the switch cannot be reached or
refuses, the sequence stops before powering off: a machine that cannot be
switched on again must stay on, and its power status says why. The UI derives
the state (Off, Starting…, On, Shutting down, Unreachable) from the link status,
the machine's `power.changed` status and the plug's reading; high watts after
the link was lost never read as Starting…

**The rule** (`power/rules.ts`). Threadgarden writes one rule, marked by its
content, into a free rule slot, plus a few Tasmota resources (RuleTimer 6–8,
Var14–15, Mem11–14, Timer16); the list is in
[Remote machines](remote-machines.md#45-what-threadgarden-changes-on-your-switch)
and nothing else on the switch is changed. Arming sets a counter and a 5 s
timer that makes the plug report its watts; six readings in a row below the
"off" line (about 30 s) switch the plug off, a reading at or above the line
resets the count, and an arm still set after 900 s cuts too (`Rules#Timer=8`
does the same cut), for a machine that hung at the end of its shutdown. That
is safe because every disarm of a machine that stays on is retried until the
switch answers, and no new sequence arms meanwhile: when a sequence stops
before its poweroff, when the poweroff is refused, and when the service is
still running 5 min after `systemctl poweroff` was accepted (a real shutdown
stops it within seconds). The service's close disarms only a sequence that has
not sent its poweroff yet, and a wake or cycle (`Event tgw`) ends any arming.
Every reading the plug
reports counts, not only the timer's: while the desktop also reads the plug
during a shutdown (every 5 s), the cut can come after about 15 s, but still only
after six readings under the line. The service also disarms at every start
(retrying until the switch answers, since the network may come up after the
service), so a machine started by hand while armed is never cut. A wake is
Timer16 set to 5 minutes before a scheduled message, in the switch's own local
time (read from the device), and cycles the plug when it is on but in standby;
a cycle records its time like a cut, and a Turn on from the desktop clears a
pending wake. Turn on cycles a plug in standby only on a fresh reading (the
bridge's `LastSeen` within 5 s).

**The password** is entered once in Settings and goes to the local service in
the request; it is stored in the OS credential store (account
`power:<machine-id>`, beside the device token) and handed back with
`power.unlock` after each start. On the machine it is in `power-switch.json`,
because that service arms the cut with every client closed. It is never logged,
returned or shown. Tasmota has no TLS, so it crosses the LAN in clear text; the
switch is reached from services only (the webview's CSP does not allow it) and
should stay on the home network.

### Projects

New chat starts in an existing folder, a new project or a clone, on any
machine whose service has the capability `projects` (protocol 7; the design is
[`2026-11-02-new-project-and-clone-design.md`](superpowers/specs/2026-11-02-new-project-and-clone-design.md),
the owner's steps are in [Remote machines](remote-machines.md#starting-projects)).
An older machine offers only Existing folder.

**The service builds every path** (`projects/folders.ts`, `projects/maker.ts`):
`~` is its own home, and the desktop shows only paths the service returned,
so a Windows desktop browsing a Linux machine never joins or splits one. The
folder browser lists folder names only (hidden ones only when typed), never
file contents. A name is GitHub's (`A-Za-z0-9._-`, at most 100, not `.` or
`..`, not ending in `.`; on Windows not a device name such as `CON`).
**Create in** is remembered per machine (`projects.createIn` in the ui state);
the first time it is `~/threadgarden/projects` on a headless machine (made
when first used) and elsewhere the parent of the most recently active
project, else the home folder.

**git and `gh`** (`projects/github.ts`) run with `GH_PROMPT_DISABLED=1`,
`GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`, hidden windows and a timeout (a clone has
only Cancel), so a locked keyring or a password prompt is an error, never a
hang. GitHub goes through the machine's own `gh` as whoever is signed in
there; Threadgarden stores no GitHub token. New repos are `--private`, and
nothing is pushed. A clone is a job: `projects.clone` answers at once with
the job (or `existing`, when the target is already a clone of the same repo),
the dialog's Clone tab polls `projects.job` every second (three failed polls
in a row give it up) while the dialog keeps its machine and tab, and Cancel,
or closing the dialog, calls `projects.cancel`. A clone of the same target
asked for while a cancelled one is still being removed waits for the removal,
so a half-made folder never reads as `existing`.

**Git access and writes.** Besides its data dir, Threadgarden now writes in
one more way, on any machine: New project and Clone **make a new folder** and
run `git init` (with the tick, `gh repo create` and `git remote add origin`)
or `git clone` in it. Everything that can be checked runs first (Claude Code
runnable, the folder free, the repo name free). A failed or cancelled step
removes only the folder this call or job made; once the GitHub repo exists
nothing is removed, and the dialog offers Start there. Each machine records
what it made (`projects.made`: path, repo, kind, time) for the later plan-2
items; only those folders may later be changed more freely. Threadgarden
never touches a folder it did not make (it only reads `git remote get-url
origin` there, to mark the repos This PC has and to recognise a clone already
in place) and never deletes a GitHub repo.

### A machine that's away

While the desktop isn't connected to a machine (Off, Unreachable or Connecting),
its chats are read from a copy and replies wait in a queue (protocol 11,
capability `away`; the design is
[`2026-11-04-away-machine-design.md`](superpowers/specs/2026-11-04-away-machine-design.md),
the owner's view is in [Remote machines](remote-machines.md#when-its-off)).
Both live in the **local** service's database, one set per desktop, never on
the machine, and are reached only by local callers.

**The copy** (`away/copies.ts`; `copies.saveLists`, `.saveChat`, `.get`,
`.chat`, `.tails`). While connected, the desktop saves a machine's projects,
info and chat list, and the last 10 items of each chat (user text, assistant
text and permission requests), at most 500 chats. The whole list is read again
at most every 30 s while connected, and at once when the link opens; the chats a
`sessions.changed` names are copied 2 s after it, and a link that drops then
doesn't stop a copy under way. The copy is
text only, whatever the client sends: a user message keeps how many images it
had (`imageCount`), never their data, and a permission request's long strings
are cut to 4,000 characters. A stored row that no longer parses reads as no
copy. The UI marks everything read from it, shows no chat on it as running, and
never opens a link to the machine to look.

**The queue** (`away/queue.ts`, `away/deliverer.ts`; `away.queue`, `.list`,
`.cancel`, `.retry`, event `away.changed`). A message is written to disk before
the composer clears. The deliverer runs in the local service, so the window can
be closed. Every 5 s while rows wait (once a minute when every machine waited on
has been unreachable for 3 minutes with no start running; a new row, Retry,
unlock or an opened link looks fast again), for each machine with rows waiting:

- If the plug reads Off (or below `offWatts`), it calls `power.turnOn`. A
  machine that may be running is never turned on, and without power control the
  rows just wait for a link.
- A start has 5 minutes. A gap of more than 90 s between two looks means the
  device slept, and the window begins again. Running the whole window without
  an answer fails the rows with reason `start`, and they wait for `away.retry`;
  a new message for that machine counts as a retry, and so does the relay's
  link to it opening (the machine came up late).
  Refused rows still wait for Retry.
- When the link opens, rows go out in order per chat. A chat's later rows fail
  with an earlier refused one, which keeps the order, and go again on Retry.
- **Exactly once:** the row id is the `messageId` of `chat.send`, and a new
  chat's id is the `sessionId` of `chat.create`, chosen by the desktop. The
  machine remembers both, so a resend after a lost answer does nothing twice
  (a remembered `messageId` reads as accepted before any move check). For a
  machine without the `away` capability, the desktop's copy API refuses with
  `AWAY` and the machine is never asked; the desktop shows "Update ‹machine› to
  send while it's off". It also refuses for a machine known neither from a hello
  nor from its copy ("‹machine› hasn't been seen yet"), and for one whose link
  can't open (`mismatch`, `incompatible`), whose message would wait forever.
- While a chat has a row still to go (any but a refused one), later messages
  for it also go to the queue, even if the link is open, so none overtakes it;
  Schedule is hidden meanwhile. A new chat on an away machine opens at once
  under its final id, with "Starting ‹machine›…".

### Machine usage

Each machine's memory, processor and disk use is on show (designs:
[`2026-12-11-machine-usage-design.md`](superpowers/specs/2026-12-11-machine-usage-design.md),
[`2026-12-22-bottom-bar-design.md`](superpowers/specs/2026-12-22-bottom-bar-design.md)).
The service samples itself (`machine/stats.ts`, with Node's `os` and `fs`; only
a Mac's memory takes a child process) every 5 s for its clients, whether the local window, a relayed
one or a paired device; with none connected, that timer is stopped.
`machine.stats` returns the latest reading and the same reading is
pushed as an event; both sit behind the `machine-stats` capability, and the
protocol stays at 17. A Linux service also reports its `distro` (from
`/etc/os-release`) in `hello`. The desktop keeps the latest reading per machine
(`state/machine-stats.svelte.ts`): [the bottom bar](#the-bottom-bar) shows
RAM, CPU and disk, Settings → Machines shows them as meters, and the places
column shows RAM beside the machine's state while the bar doesn't (amber from
80 %, red from 90 %; the figure is written out, or is in the hover of a little
bar). Nothing is ever limited or disabled because a machine is busy. In WSL the
reading is WSL's own share, not the Windows PC's. On macOS Node counts files kept
in memory as used, so a healthy Mac would read as nearly full: `vm_stat` is asked
instead and counted as Activity Monitor does (`machine/mac-memory.ts`), with
Node's figure as the fallback.

**The last 24 hours.** The service also keeps a record of itself
(`machine/history.ts`), whether or not anybody is connected, so that what went
wrong at night can be seen in the morning: a reading every 10 s, a row a minute
in the table `machine_history`, in whole percent (the highest RAM, the average
CPU, the last disk). A row is written once its minute is over, and after every
reading while RAM is at 90 % or more, as a machine that runs out of memory may
kill the service next. Old rows are deleted once there are two days of them, not
with every write: after a crash the clock can be wrong for a while, and by that
clock the last day would be the first thing to go. `machine.history` answers with
an entry for each of the last 1,440 minutes, null where the service didn't run,
behind the `machine-history` capability, which a service without its database
doesn't have. The timer holds no process open, and neither the idle exit nor the
idle shutdown counts it as activity.

**Memory limit.** On Linux the headless service and the agents it runs share one
limit, `MemoryMax` of its systemd unit (75 % in `packaging/headless`). Settings →
Machines → Memory changes it: `machine.memoryLimit` and `machine.setMemoryLimit`,
behind the `memory-limit` capability (`machine/memory-limit.ts`). systemd alone
keeps the value: `systemctl --user set-property` applies it at once and writes a
drop-in that updates leave alone, and the service reads `memory.max` of its own
cgroup, so a limit set in a terminal shows too. A limit under 2 GB, or under 1.1
times what the programs use now, is refused, since Linux would end agents to get
below it. The capability is missing when the service does not run as its unit, or
when the unit has no `memory.max` (cgroup v1, as in some WSL installs).

### The Machines window

`components/machines/MachinesWindow.svelte` shows one machine's RAM and CPU over
the last hour or day, beside the list of them all. A click on a machine on the
bottom bar opens it, as do "+N", Connection and Power there, "Machines" in
Ctrl/Cmd+K and "History" in Settings → Machines. It and Settings take each
other's place. The phone has none.

- **A machine's day** (`lib/machines/load-history.ts`) is the record it keeps of
  itself, and what the app saw since it started, which goes on with every
  reading. The record is asked for while somebody looks at the machine
  (`state/machine-history.svelte.ts`), and again when it connects or its clock
  was set. A machine too old to keep one has only what the app saw, and the
  window says since when. That a machine keeps one is remembered with its version
  (`machines.versions`), for the window to say so of a machine that is off.
  Minutes are kept by the machine's own clock and shown by this PC's: the
  readings tell how far apart the two are. While they come, the newest is the
  last minute of the day, though it may be a minute off this PC's.
- **The graphs** (`lib/machines/graph.ts`, `LoadGraph.svelte`) have a point for
  every minute of the hour, or for every five of the day: the highest RAM and the
  average CPU. A line goes over two missing minutes; after more the machine
  wasn't running, and it breaks. The pointer or the arrow keys read both graphs
  at one moment. The drawing is hidden from screen readers, which get the same
  from the titles and a live region. That one is filled by a key, never by a
  reading: these come every five seconds.
- **The order of the machines** is made in its list: by dragging, with Alt+↑ and
  Alt+↓ or by the right-click menu. It is stored as the drag ends (`uiState` key
  `machines.order` on This PC's service, `state/machine-order.svelte.ts`), and
  `MachinesState.list` has it for every place that lists machines. So the first
  one may be any: code that means This PC asks for `machines.local`. A drag makes
  a new `list` at every step, so an effect that asks something of each machine
  reads `machines.usual`, which has them without the user's order. A machine
  not in it, such as one paired later, comes after the others. The default icons
  still follow the service's order, and so does the phone.

The mock service starts with a made-up day behind it (`testing/mock-load.ts`):
a build, a peak of its RAM and a while when it was off.

### Updating a machine

**Update** brings a headless machine to the newest release from Settings →
Machines (protocol 10; the design is
[`2026-11-03-machine-update-design.md`](superpowers/specs/2026-11-03-machine-update-design.md)).
The machine updates itself: `update.start {version, force}` makes its service
download the release from GitHub, check the checksum and unpack it
(`update/updater.ts`), then hand the install to a script in a transient
systemd unit of its own (`update/apply-script.ts`), because the install
restarts the service. The script runs install.sh with `sudo -n`, so a step
that needs a password (lingering, the polkit rule) fails at once rather than
wait. Such a step is recorded as skipped (for the card's note) only when it is
known to be missing: lingering is off, or the rule is missing or not the
release's, or, where the rules directory can't be read, `pkcheck` says no. A
system with no rules directory, a rule nobody can tell about, and WSL (which
needs no rule) are not recorded; `install.log` has the word. install.sh gets 5
minutes; a stop signal (the unit stopped, the machine shutting down) rolls back
too. The script puts the previous version back if the new one does not answer
within about 90 seconds, and tries the restart once more if it fails. What must outlive the restart (the pending update, the
skipped steps, how the last update ended, `install.log`) is in
`<data dir>/update/`. While the script runs, the old service checks every 10
seconds that its unit (on Windows, its process) is still there: one that ended
without restarting the service ends the update as failed. At each start, a
skipped step from the last update that is in place by now (`loginctl`
says Linger=yes; the polkit rule is the release's, or, only where it can't
be read, `pkcheck` allows power-off) is dropped from its note.
Progress reaches the desktop as `update.progress`
events and `update.status`. `update.latest` (local only) asks GitHub, on This
PC, for the newest release; the desktop compares it with each machine's
version from `hello`, shows the button and puts a dot on Settings while one
is behind. With chats working, `update.start` answers `{started: false,
busy}` unless `force` is set. A chat that only waits for its `/loop` isn't
busy: the loop goes on after the update. An older service ends its loops and
counts them in `loops` (protocol 17), so the confirm can say "1 /loop will
stop". While an update runs (until the new version's
start ends it), idle shutdown counts the machine as busy. The mock service pretends all of it
(`mock.failNextUpdate`, `mock.setBusy`, `mock.resetUpdate`; local callers
only), so the Playwright spec needs no systemd or GitHub.

### Moving a chat

**Move to…** carries a chat to another machine with its whole conversation,
subagents included, and back again (protocol 9, capability `move`). The
design is [`2026-11-02-move-chat-design.md`](superpowers/specs/2026-11-02-move-chat-design.md)
and the spike that settled how it works is
[`2026-11-02-move-chat-spike-results.md`](superpowers/specs/2026-11-02-move-chat-spike-results.md);
the owner's steps are in [Remote machines](remote-machines.md#moving-a-chat).
A move happens only when the owner asks for it; nothing moves on its own.

**The store is the moved chat's home.** A chat is `{ machineId, sessionId }`,
and a move changes only the machine: the session id is kept. The conversation
travels through the Agent SDK's session store, never as a file copy. On the
source, `importSessionToStore(sessionId, store, { includeSubagents: true })`
reads the local transcript into a store in memory (only reading Claude Code's
files). On the target, the entries go into Threadgarden's own `SessionStore`
(`move/store.ts`), in `threadgarden.db`: `store_entries` holds them per
session and `subpath` (`''` is the main transcript, others a subagent's), in
order, deduplicated by `uuid` (an entry without one is appended as it is). The
store answers `load` and `listSubkeys` for any `projectKey`, since the SDK asks
with the key of the target's folder. Every later turn resumes with
`query({ resume, sessionStore, cwd })`, and every read (index, chat view,
resume) passes `{ dir, sessionStore }` to `listSessions`, `getSessionInfo` and
`getSessionMessages` (`historyOf`). For a resume from a store the SDK runs
Claude Code with a temporary `CLAUDE_CONFIG_DIR` and deletes it afterwards, so
new turns reach only `store.append()`: a moved chat lives in Threadgarden's
data dir on the target, never under `~/.claude`, and `claude --resume` in a
terminal there does not list it. Each append refreshes the chat's index entry
and moves its listed time, since the projects watcher never sees it.

**Moved chats** (`moved_chats`) are `here` (it lives in this store, in the
folder `cwd`, and came from the peer machine) or `away` (it went to the peer;
this machine's copy is old). An away chat is left out of every list and
count. `chat.open` answers it with `movedTo`, and the desktop shows it
read-only: "Moved to ‹machine› — this copy is read-only." with **Open it on
‹machine›**. `chat.send` to it answers `MOVED`. Claude Code's own transcript of
it is never touched: Threadgarden hides it. A chat that comes back to a
machine holding its away copy becomes `here` again, its store replaced by the
returning entries, so the owner sees one chat with the whole history (the
stale local transcript stays, untouched and shadowed). An away chat whose
copy here is in the store (it lived here in the store, then moved on) is read
from the store and stays indexed, so `chat.open` still shows it. Forking a
`here` chat is refused (`forkSession` reads a local transcript).

**Before anything moves** (`move.check` on the source, `move.target` on the
target, both read-only):
- **Busy:** a live chat mid-turn (`turn`), waiting on a permission prompt or a
  question (`prompt`), or with background tasks running (`subagents`) can't
  move. The dialog offers Stop the chat: the turn's stop, or for background
  agents End session (`chat.end`), which ends the chat's process. A chat
  Threadgarden does not run that resume safety finds running in another
  Claude Code process, a terminal's or a background session (`terminal`),
  can't move either: "This chat is running in Claude Code outside
  Threadgarden". A live chat whose process holds a `/loop` wake-up or a
  scheduled prompt (`loop`, protocol 17; after the other reasons) can't move
  either, since moving would drop it: the dialog says so and offers End
  session, which stops the loop with the chat's process. A reason the desktop
  doesn't know (a newer machine's) shows as "The chat is busy on ‹machine›."
  with End session; the desktop never parses `move.check` with the schema, so
  a new reason needs no protocol bump to be shown.
- **Git** (`move/git-state.ts`) runs only `rev-parse`, `symbolic-ref`,
  `config --get remote.origin.url`, `status --porcelain`, `rev-list` and
  `for-each-ref`. A missing folder or one outside a work tree is `notRepo`;
  otherwise `clean` or `dirty` with the branch (null when detached; then
  `sha`, the commit, optional with no protocol bump), the origin URL, the changed files (untracked, non-ignored ones included) and the
  commits not pushed: those the upstream lacks, or with no upstream those on
  no remote branch. A git failure is an error, never "clean".
- **The folder there:** a recent folder (or `<Create in>/<repo name>`) whose
  own `origin` is the same repository, preferring the one on the chat's branch,
  then a clean one with no live chat; with none, `<Create in>/<repo name>`
  (`matched: false`). `inUse` says when the chosen folder is on another branch
  while chats run there, or (on a desktop) has the owner's uncommitted changes.
- **The target is on.** An Off target with power control is turned on
  (`power.turnOn`) and the move waits until its link is On, at most 10
  minutes ("Starting ‹target›…"; Cancel gives up). One without power control
  that is not On can't be chosen ("‹target› (off)" in the list), and one that
  goes off after it was chosen is refused: "‹target› is off". `move.target`
  is asked once the target is on; when the target was off for the checks and
  its folder is `inUse`, the move stops there, before `move.exportBegin`
  ("Nothing moved: the folder on ‹target› is in use."), so the dialog shows
  the warning and Move anyway first.

A dirty project, a folder that isn't a git repo or a folder in use moves only
with **Move anyway**; **Ask Claude to commit and push** sends that request in
the chat instead.

**The move** is driven by the desktop (`apps/desktop/src/lib/move/move-chat.svelte.ts`),
which talks to both services; neither service calls the other.
1. `move.exportBegin {sessionId, exportId}` on the source. The desktop makes
   `exportId`, and the same id again (a lost answer) gives the same answer. It
   **locks** the chat first and only then checks it is not busy, so no turn
   can start in between; while locked, `chat.send` answers `MOVING`. A chat
   that is itself `here` is exported from the store. The export is cut into
   parts of at most 4 MiB of JSON (a long key's entries are split between
   parts); a chat over 512 MiB answers `TOO_LARGE`.
2. `move.exportPart` from the source, `move.importPart` into the target, part
   by part (the target holds open imports for 10 minutes, 512 MiB at most).
3. `move.commit {importId, sessionId, cwd, from}` on the target takes the
   chat only if the target has no copy of it or holds it `away`; one that
   lives here, or a local chat here that never moved away, answers
   `ALREADY_HERE` ("This chat is already on ‹target›") and nothing is stored,
   so a duplicate import can never delete newer history. A folder that isn't
   a full path or is inside Claude Code's config dir is refused first, before
   the parts are looked at. It creates the chat's folder, empty, when it is
   missing (Claude Code starts in it; Claude then clones the repo into it),
   never touches an existing one, and refuses a file at that path
   (`NOT_A_FOLDER`). It ends any process it had for
   the chat, stores the entries as the chat's whole history, marks it `here`
   and answers its summary once indexed (waiting at most 5 seconds for a busy
   index queue; `summary` is null past that, and the chat is listed once it
   is indexed). **From here the move is done**; any
   failure before it leaves the chat where it was, and the desktop sends
   `move.abort` to unlock it. The transfer calls are idempotent: the desktop
   asks again with the same ids after a lost answer (three tries, waiting up
   to 2 minutes each for the machine to be On again). The target keeps the
   ids of the imports it committed for an hour in its db (`move_commits`), so
   a commit asked again answers as committed, after a restart too. If the
   commit's answer never comes, the dialog says "The move may have reached
   ‹target›; check there before moving again."
4. `move.markMoved {exportId, sessionId, begunAt, to}` on the source marks
   the chat `away`, ends its process there and unlocks it. `begunAt` is when
   the move began by the source's own clock: `move.exportBegin` answers it
   (optional, no protocol bump; with an older source the desktop sends its
   own clock's time). So markMoved works without the source's memory of the
   export: after the 10-minute lock ran out, past the hour, or after a
   restart. A chat that came back to the source since (its last commit there
   is after `begunAt`) is left as it is (`{}`). One that went on on the source
   after the lock ran out answers `EXPIRED`: the chat stays on the source (its
   tab goes back there) and the desktop says "The move took too long and
   ‹source› went on with this chat, so it stays there. The copy on ‹target› is
   left as it was." A lost answer is asked again at once while the source is
   on. A source that is not on doesn't hold the tab and the first note: they
   go on, the dialog says "The old copy on ‹source› is still shown; it is
   hidden once ‹source› is back" (no Retry meanwhile), and markMoved is asked
   again once the source is back (waiting up to 2 minutes, as in step 3). The
   scheduled sends and the draft follow once markMoved is done, by that
   retry or by any later Retry (`carry` on the pending mark; a draft written
   on the target meanwhile stays). The source's draft is asked for before
   the tab moves, so an `EXPIRED` answer can tell it from one written there
   since. A markMoved that still fails is kept in the app (by the chat on
   the target): the dialog and the chat there both say "The old copy on
   ‹source› is still shown" with Retry, so closing the dialog loses nothing.
   A Retry that answers `EXPIRED` also brings the scheduled sends and the
   draft back to the source; a draft written on the source since the move
   stays there. A lock nobody ends lets go after 10 minutes.
5. The chat's pending **scheduled sends** are re-created on the target with
   the same id (`scheduled.create` with that `id` again returns it unchanged,
   or makes a failed one pending again with the new text and time), then
   cancelled on the source: one waiting for the limit reset follows the
   target's own reset, a timed one keeps its time. While a chat is locked or
   away, its sends stay pending on the source rather than fire into it. The
   **draft** follows too.
   The chat's **name, pin and bucket** (with its hold) follow it as well, set
   on the target with `meta.update` and `chat.setBucket` (no protocol
   change): read from the source's `sessions.summaries` while the chat is
   locked, just before the commit, and set once markMoved is done or has
   failed (not after `EXPIRED`: the copy on the target is left as it was),
   before the first note. Only what the target lists otherwise is set, every
   value explicitly, so nothing left from an earlier stay there remains. The
   name: a custom name the target had goes first; only a name the target
   doesn't then show on its own is set as the chat's custom name (and, should
   that go wrong part way, the carried name all the same). A target that
   hasn't listed the chat yet (its commit answered `summary: null`) is asked
   again, three times in all; one that still doesn't gets the pin only, since
   it can't say which name it would show and refuses the bucket of a chat it
   can't list (`NOT_FOUND`). A name the
   target shows too (the first message, Claude Code's own title, the name
   Threadgarden gave it when it lived there) stays automatic, so naming goes
   on after a move back; Threadgarden's generated name on a machine the chat
   never lived on becomes its custom name there (no method sets a generated
   one). The first note is a message, so it brings an archived or on-hold
   chat back to Active (R36). Other metadata (unread, the naming schedule)
   stays with the old copy.
6. The **tab** follows the chat to the target.
7. **Claude's first note:** one user message sent in the chat on the target,
   whose first line is `[Threadgarden] This chat moved from ‹source› to
   ‹target›.` (`move/note.ts`). It names the folder, the repo and the branch,
   asks Claude to clone the repo into the folder if it is empty (`git clone
   ‹origin› .`), else fetch, and then check out the branch (a detached
   HEAD: its commit; one not pushed, moved anyway, is only on the source, so
   the note says so and asks Claude to stop and ask), never to stash, reset, overwrite or switch a working
   copy with changes or one other chats use (stop and ask instead), and says
   what Move anyway left behind. The chat shows it with a small **Sent by
   Threadgarden** label and no Fork. If it fails to send, the chat on the
   target says so with **Send again**.

Threadgarden runs no git that writes for a move (no clone, fetch, checkout,
push, stash or worktree): getting the repo ready is Claude's work in the
chat. Its only filesystem write besides its data dir is the chat's empty
folder in step 3. Tests and the mock service inject the git reads (`moveGit` in
`startService`) and the folder check (`folderStat`).

## The phone

The Android app ([phone.md](phone.md)) is the same SvelteKit UI in Tauri's
Android webview, with a one-column layout (`components/phone/`) picked by
platform (`native.isPhone`), never by width. It has no local machine and runs
no Claude Code, and the app contains no Node. Its menu (`PlacesColumn`) has no
Analytics. A Usage row (`PhoneUsageRow`) sits there, with
the bottom bar's chip rules (`usage/chips`), and opens the Usage dialog.

The coordinator arrow adds a Threads screen between Chats and a chat. Its
history entry carries both the machine and coordinator IDs. Back dismisses a
dialog first, then retraces that path. The original list stays mounted during
the detour to preserve its search. Alerts and Recent chats open a chat directly.
While browsing Places, Chats or Threads the active tab is hidden. It neither
marks messages seen nor suppresses native alerts.

- **The core** (`apps/desktop/src-tauri/core`, a plain Rust crate) takes the
  local service's place. It listens on `127.0.0.1` on a random port with a
  random bearer token per process, so the UI's loopback contract is unchanged.
  It answers the local methods the screens call: `hello` (an empty, non-headless
  `linux` machine), settings, `uiState`, drafts, empty chat lists for the local
  scope, and `machines.*` with pairing (proof before code, as
  `machine/pairing-client.ts`). Everything else is a deliberate
  `METHOD_NOT_FOUND`. `core-contract.test.ts` parses every answer with the
  protocol's schemas, from fixtures the core writes (`core-answers/`), so the
  two can't drift. It also serves `/relay?machine=<id>` as the service does,
  over a pinned TLS link that checks the certificate before the token is
  sent.
- **Alert links:** one more link per machine, apart from the screens', that
  alerts on `needsYou` and `chatFinished` ("‹machine›: ‹chat› needs you", or
  "finished") unless that chat is on screen (`alerts.setActive`). It never sends
  `ui.visibility` or `power.adopt`, which would change state for the machine's
  other clients. It pings every 15 s, and a dropped link retries from 2 s,
  doubling to 60 s, sooner on a network change. Its `hello` carries
  `events: ["needsYou", "chatFinished"]`, and the machine sends that socket
  only those (a Set check per socket in the remote server's `broadcast`;
  answers are never filtered). One table in `alerts.rs`, `ALERT_EVENTS`,
  is both that list and what the link reads, so they can't drift. Without the
  list a machine sends every chat's streamed output (about 180 MB in a busy
  hour); a busy mock turn is about 12.8 kB of events without it, 0.3 kB with.
  A machine from before the list sends everything anyway, and the link drops
  what isn't an alert unread. The screens' relays never send the list: they
  need every event.
- **The plug:** the core talks to the Tasmota switch itself, with the hub's
  rules: a fresh reading, the minimum off time, one operation at a time, a
  standby cycle only through the desktop's own rule for that plug. It never
  writes anything else to the bridge.
- **The Android service** (`CoreService`, a `specialUse` foreground service)
  hosts the core with the permanent notification, so it outlives the screens.
  It restarts at boot only if it was connected, and Disconnect stops it.
- **Secrets:** device tokens and plug passwords live in one file encrypted with
  an AES-GCM key from Android's Keystore (`KeystoreSecrets`), excluded from
  backup. A Keystore key that's gone (a restored phone) means pairing again.
- **The main PC's listener:** Let my phone connect turns on the headless
  service's remote listener on a desktop: the same private addresses,
  port and pairing, its TLS identity made the first time and kept, the choice in
  its own table (not in `settings`, which paired devices can change). While it's
  on the desktop never exits when idle; off, every device socket closes at once.
- **Updates:** the core asks GitHub's API for the latest release (the webview's
  CSP allows loopback only) and the screens offer its
  `threadgarden-<version>.apk` through the browser. The release workflow signs
  the APK with the owner's Android key.

## Security model

- **Loopback and token.** The service binds `127.0.0.1` only, on a random port.
  The token is 32 random bytes (hex), regenerated at every service start, and
  stored only in `service.json`, written atomically with mode `0600` in the
  user's data dir. Every connection must present it.
- **Remote listener** (v1.4, [Machines](#machines)). A headless service
  always opens it; a desktop only while Let my phone connect is on
  (`phoneAccess.set`, local only: a paired device gets `FORBIDDEN`). It binds the
  machine's private IPv4 addresses only (10/8, 172.16/12, 192.168/16,
  100.64/10), never a wildcard or public address, and speaks TLS with a
  self-signed certificate. Nothing goes through a cloud service: the desktop
  connects to the machine's address on the local network.
- **Pinning.** A device pins the machine's certificate at pairing. Every
  later link checks it during the TLS handshake, before the device token is
  sent, so an address that now belongs to another device (a DHCP lease, a
  `.local` name answered by another host) never receives the token; the UI
  shows "This address answers as a different machine" and Settings → Machines
  lets the owner change the address while keeping the pin.
- **Pairing.** A code is single use, lives 5 minutes in memory only, and dies
  after five wrong claims. The machine proves it knows the code (an HMAC over
  its certificate fingerprint and the device's nonce) before the device sends
  it, so neither a wrong address nor a man in the middle learns it. Until a
  code is live the listener refuses pairing sockets (HTTP 503); with one
  live, at most 4 at once, each closed after 60 s, frames up to 4 KiB, and
  only `hello`, `pair.proof` and `pair.claim` run on them. Before pairing,
  `hello` and `pair.proof` leave the machine's home folder out.
- **Connection limits.** Each listening address holds at most 64 TCP
  connections, and one remote IP address at most 32 of them, so a single host
  can't take every slot (generous, because devices behind one router, such as
  a Tailscale subnet router, share its address). A connection over either
  limit is cut before its TLS handshake; one that doesn't finish its handshake
  within 10 s is closed.
- **Device tokens.** 32 random bytes, sent only in the WebSocket subprotocol,
  never in a URL. The machine stores only their sha256; the desktop keeps the
  token in the OS credential store and its local service holds it in memory
  while unlocked. Revocable from either side: `threadgarden revoke <id>` on the
  machine (its sockets close with 4403 at once), or Remove in Settings →
  Machines, which forgets the machine and asks it to revoke this device.
  Every paired device has full control of the machine's chats (the owner is
  the only user); setup, pairing, device and machine management, the API key
  and shutdown are local-only methods a paired device cannot call.
- **The webview stays on loopback.** The CSP is unchanged: `connect-src`
  allows the Tauri IPC origins and `ws://127.0.0.1:*` only. Remote traffic
  leaves through the local service's relay, which pins the certificate; a
  webview cannot pin a self-signed certificate, and widening the CSP would
  open the UI to the network.
- **Content Security Policy:** `default-src 'self'`; `connect-src` only the
  Tauri IPC origins and `ws://127.0.0.1:*`; `img-src 'self' data: blob:`, so
  remote images in model output are never fetched (no tracking pixels);
  `style-src 'self' 'unsafe-inline'` (Svelte and the UI components set inline
  styles; model output never carries `style` attributes, see the sanitizer
  below); no objects, no forms, `base-uri 'self'`.
- **Markdown sanitizer.** Model output is rendered with `marked` and sanitized
  by a dedicated DOMPurify instance with an allow-list of plain document
  markup: no scripts, styles, forms, iframes, event handlers or `style`/`class`
  attributes from the model. Code blocks are highlighted (shiki, lazy-loaded)
  from text and pass a second, separate allow-list.
- **Navigation guard** (`navigation.rs`). The main webview may only show the app's
  own origin (and the dev server under `tauri dev`); any other top-level
  navigation is refused.
- **ChatGPT** (`chatgpt.rs`). On Windows and macOS, the desktop tab hosts
  chatgpt.com in a separate `chatgpt-web` child webview of the main window.
  Only Windows and macOS enable Tauri's `unstable` feature. Linux keeps
  a separate window because the pinned runtime packs WebKitGTK children
  vertically and ignores their positions. **Open in browser** is available
  on all three platforms.
  The site keeps the same private data directory (on macOS, data store
  identifier) as the earlier window. The browser has a separate sign-in.
  - The child sits above the app's HTML. `components/chatgpt/embed.ts`
    measures a placeholder in logical pixels and serializes changes across
    tab moves. It hides the child for hidden groups, unmounts and open
    dialogs. Floating menus, tooltips and notices hide the child only when
    their rectangles overlap the placeholder. Window events refresh
    the bounds on minimize, restore and scale changes. Hiding keeps the
    current page alive. A collapsed section below the site holds local API
    history and key removal controls.
  - Only this webview may navigate to the listed HTTPS hosts for ChatGPT,
    OpenAI sign-in and Google, Microsoft and Apple sign-in (no non-default
    port or credentials). Its navigation handler opens refused HTTP(S) pages
    and new windows in the default browser. Other schemes are dropped.
    The main navigation guard remains in force. Desktop capabilities,
    commands and dropped image paths are restricted to the `main` webview,
    since granting the whole window would also grant its children.
  - The website handles chat history and plan limits. The previous API
    client's IndexedDB history stays local and its keychain entry can only
    be removed.
- **Links** open in the system browser through the opener plugin, whose
  capability allows only `http://` and `https://` URLs.
- **Dropped files.** The webview receives dropped files only as paths. Image
  bytes are read by one Rust command that accepts only paths from the most
  recent drop, only PNG, JPEG, GIF and WebP, and only up to 5 MB, checked
  before reading. Other dropped files become `@` mentions, never read by Threadgarden.
- **API key.** Kept in the OS credential store through the `keyring` crate
  (Windows Credential Manager, macOS Keychain, Secret Service), sent to the
  service after each `hello`, and held there in memory only, never stored or
  logged.
- **Title requests.** With "Name chats automatically" on, bounded excerpts of
  the main user/assistant conversation (12,000 characters at most) are sent to
  the chat's provider for initial naming and occasional refinements. An
  explicit **Regenerate name** does the same when the setting is off. Codex
  uses the conversation's model, provider and original login in an ephemeral,
  tool-less, read-only thread; Claude uses a tool-less, nonpersistent `haiku`
  query through the user's Claude authentication, respecting Ruling R33.
- **Topic requests.** Off until the user presses **Group by topic** in
  Analytics. Then each Claude chat's name and the start of its first four
  messages (about 1,200 characters at most) are sent once in the same kind of
  `haiku` query, under the same ruling. Codex chats are never sent. Only the app
  on this machine can turn it on.
- **Folders and git** ([Projects](#projects)). Threadgarden makes new folders
  and runs `git init` or `git clone` in them (New project, Clone), and never
  changes or removes a folder it did not make. `gh` and git never prompt, and
  no GitHub token is stored. A move ([Moving a chat](#moving-a-chat)) only
  reads git, and makes at most the chat's new folder, empty, when it is
  missing.
- **Formatting and Claude's tools.** Format on save runs only the project's
  installed tools, by full path, and looks for `node_modules` only inside the
  project, never in a disk's root or above the home folder
  ([Format on save](#format-on-save)). The `threadgarden_app` tools only check
  paths inside the chat's folder and show a card; Claude sees editor content
  only when the user sends it ([Claude in Threadgarden](#claude-in-threadgarden)).
- **`!` input is forwarded, never recorded.** `shell.input` data goes to the PTY
  and nowhere else: not into an event, the database, the event log, the service
  log, an error message, the scrollback or the transcript text, and never to
  Claude. A sudo password typed in the block is not echoed by the terminal, so
  it is not in the output either. Commands themselves are shown in the chat, so
  don't put a secret in one. Paired devices may use `shell.*` (as they may
  `chat.send`): a paired device already runs Claude Code, with its Bash tool,
  on the machine.
- **Moved chats** live in Threadgarden's own data dir (`threadgarden.db`) on
  the machine they moved to. On the way a transcript passes through the
  desktop: over loopback for This PC's service, over the pinned TLS link for
  a paired machine.
- **Permissions.** Threadgarden offers the default, acceptEdits, plan, auto
  and bypassPermissions permission modes. The SDK's `default` mode is labelled
  "Ask before acting". Settings has a saved `defaultPermissionMode` for new
  chats, initially `default`; the New chat picker starts with that preference
  each time it opens and sends the selected mode explicitly, including to
  another machine. Calls to `chat.create` without a mode use the service's
  preference. Selecting bypass in a chat picker or as the saved default
  requires confirmation; cancelling keeps the previous mode. Non-root sessions
  start with the SDK's `allowDangerouslySkipPermissions`, so a running chat can
  switch to bypass. Root sessions omit this flag because the CLI refuses to start
  with it, and refuses bypass itself: on a root service a new chat asking for
  bypass (the saved default or an explicit choice) starts in `default`
  instead, with a warning line in the chat saying why, and a chat continued
  there in bypass resumes in `default`.
  The `chat_permissions`
  table records each chat's mode when its process starts, its picker changes,
  or the SDK reports a different mode in `system/init` or `system/status` (a
  repeated one is not written again). Resume, crash recovery, and history
  headers use that record; a fork inherits it. A chat's row goes when the chat
  is deleted (its transcript vanished) or moved away; Move to… does not carry
  the mode over. A chat without a record (one from before modes were
  recorded, begun in the terminal, or moved here) continues in the saved
  default, and its header shows that mode until then; from its first start
  here it has a record, so a later change of the default leaves it alone. Its
  real earlier mode cannot be read: the SDK's history API drops the
  transcript's `permissionMode`, and Threadgarden never reads transcripts
  itself. Bypass is chosen in a picker or inherited from a saved choice
  (including the saved default an unrecorded chat continues in), and "always allow"
  suggestions that would switch a session to bypass are filtered out.
- **Capabilities.** The window gets only the Tauri permissions it uses: core
  defaults, notifications, the open-folder dialog, clipboard write, autostart
  and URL opening.

## Performance

The budgets in §8 are requirements. The techniques that meet them:

- Lists and search come from SQLite (WAL); the SDK is asked only about
  sessions that changed.
- Indexing runs in the background, incrementally, and yields between pages.
- Chat lists and message views are virtualised (fixed-height rows and
  section headers in the chat list; measured rows in the message view, and
  in each Turns box).
- Streaming is coalesced to one update per 33 ms; markdown rendering is cached
  per item.
- The quick switcher keeps a prepared fuzzysort corpus of titles and projects,
  and drops stale answers.
- Dialog overlays have no backdrop blur: re-blurring the window behind the
  Ctrl+K dialog cost tens of milliseconds per keystroke on software-rendered
  webviews.

Automated tests enforce the budgets: `pnpm test:perf` for the service, over a
synthetic corpus of 1,000 sessions in 50 projects with one 2,000-message
session, and `pnpm test:e2e` for the UI in Chromium against the mock service.
CI runs them with `THREADGARDEN_PERF_SLACK=3`. Measured on the development machine
(Windows 11) with slack 1:

| What | Budget | Measured |
| --- | --- | --- |
| Full-text search over 1,000 sessions | 150 ms | max 15.7 ms |
| Quick switcher query (service side) | 50 ms | max 10.4 ms |
| `@` suggestions over 200k files | 50 ms | max 17.3 ms |
| Event-loop delay while building a 200k-file index | 50 ms | max 15.0 ms |
| Event-loop delay while indexing a 20 MB session | 50 ms | max 9.2 ms (221 ms total) |
| Event-loop delay while finding the icons of 50 worst-case projects at once | 50 ms | max 17.3 ms (577 ms total) |
| Service idle memory after indexing 1,000 sessions | 150 MB | 101.6 MB RSS (112.0 MB with v1.3 statistics) |
| `analytics.get` over 5,000 sessions in a year, any range, all or one project | 50 ms | max 22.3 ms ("all time"; 30 days 5.8 ms) |
| The same with every chat sorted by topic | 50 ms | max 31.9 ms ("all time"; one project 12.6 ms) |
| Gathering statistics of the 2,000-message (20 MB) session | 20 ms | 3.6 ms collect, 0.8 ms write |
| Event-loop delay while backfilling statistics (the 20 MB session and 200 others) | 50 ms | max 5.8 ms (144 ms total) |
| Search / `analytics.get` while 1,000 sessions are backfilled | 150 / 50 ms | max 25.0 / 4.9 ms |
| A sidebar page over 10,000 chats (first, 100 pages deep, a project's, after a chat moved) / the project list | 5 / 5 ms | max 1.6 / 2.4 ms |
| A query's sidebar page over 10,000 chats | 50 ms | 6.3 ms |
| Switching to an open tab | 50 ms | median 9.5 ms |
| Switching to an open tab shown as Turns (one turn of 600 replies) | 50 ms | median 29.8 ms |
| Opening a history chat | 150 ms | median 22.0 ms |
| Ctrl+K, per keystroke (UI, end to end) | 50 ms | max 22.5 ms |
| Composer keystroke | 16 ms | median 1.3 ms, p90 2.2 ms |

UI timings run from the input event to the DOM showing the result plus a
forced layout. Against a real history of about 500 sessions, the bundled
service settled at about 70 MB after its first full index. The first full
index reads each transcript once through the SDK (`getSessionMessages`
parses the whole file on every call, so paging it, as the first versions did,
was quadratic in transcript length). Re-measured on 2026-10-30 against the
same real history (512 sessions; the indexer alone, run in-process into a
temporary data dir, `~/.claude` only read): 77 s with one read per session
(512 SDK reads), against 108 s for the paged version (718 SDK reads). The
peak memory stayed about the same (558 MB vs 552 MB): it is set by the SDK
holding the largest transcript fully parsed, which one read per session
cannot avoid (since 0.22.1 one of 64 MB or more is not: *Very long histories*). Threadgarden's own chats are not re-indexed while a turn streams; they
are indexed once the turn ends. App launch times (§8: 800 ms warm, 2 s cold) are not
measured automatically; the release checklist covers them by hand.

## Authentication

By default Threadgarden never handles credentials: each session's `claude` process
inherits the environment of the Threadgarden service, minus `ANTHROPIC_API_KEY`
on a desktop, so it runs on the user's Claude Code sign-in (or a gateway token
or cloud provider set in the environment or Claude Code's settings). If the
user sets an API key in Threadgarden's settings, `buildSessionEnv`
(`packages/service/src/sdk/real-adapter.ts`) adds it as `ANTHROPIC_API_KEY`
for every session Threadgarden starts; on a desktop that is the only way a
session gets an API key from the environment. The SDK's `env` option replaces
the child environment, so the copy keeps `PATH`, `HOME`, proxies and
everything else.

An `ANTHROPIC_API_KEY` inherited from the service's environment is dropped on
purpose. Interactive Claude Code asks once before such a key replaces the
subscription login and remembers a refusal; an SDK session never asks and
always uses the key (below, and Claude Code's
[authentication precedence](https://code.claude.com/docs/en/authentication#authentication-precedence)).
Passing it through quietly billed chats to the API for a user who expected
their plan, with a key left in the environment for other tools. A key in Claude Code's own
settings (an `env` block, `apiKeyHelper`) is the user's Claude Code
configuration and still applies.

A headless service keeps an inherited key (`keepInheritedKey`). Its
environment comes only from its systemd unit (inside a WSL worker's distro
too), which someone wrote on purpose, and the key set in a desktop's Settings
never reaches a remote machine (`auth.setApiKey` is local only). So
`Environment=ANTHROPIC_API_KEY=…` in `systemctl --user edit threadgarden` is
how a machine runs on an API key instead of a sign-in.

### Verified behaviour (spec §5.5)

Checked on 2026-10-30 with Claude Code 2.1.314 and
`@anthropic-ai/claude-agent-sdk` 0.3.314 on Windows 11, signed in with a
subscription, using the opt-in real test
(`pnpm --filter @threadgarden/service test:real`, `test/real/smoke.real.test.ts`).

| Session environment | `accountInfo()` | `system/init` `apiKeySource` |
| --- | --- | --- |
| No `ANTHROPIC_API_KEY` | `apiProvider: "firstParty"`, `subscriptionType` set (the plan name), `email` set, no `apiKeySource`, no `tokenSource` | `"none"` |
| `ANTHROPIC_API_KEY` set (dummy value) | `apiProvider: "firstParty"`, `apiKeySource: "ANTHROPIC_API_KEY"`, `tokenSource: "claude.ai"`, no `subscriptionType`, no `email` | not observed (no turn was run) |

What this shows:

- Without a key, sessions run on the stored subscription login.
- With `ANTHROPIC_API_KEY` in the session environment, an SDK-mode session
  reports the key as its credential (`apiKeySource: "ANTHROPIC_API_KEY"`) and
  no longer reports the subscription, even though the stored login is still
  present (`tokenSource: "claude.ai"`). No approval prompt for the key
  appears in SDK mode.

What was **not** verified: that requests are actually billed to the key.
No real key was available, and with the dummy key no prompt was sent, to
avoid a failing API call. The check stopped at `accountInfo()`, which needs
only the session's initialize handshake. Verify this with a real key before
relying on API billing (send one short prompt with a real key and check the
key's usage in the Anthropic Console).

So the status bar's authentication label can come from `accountInfo()`:
`apiKeySource` present means an API key; otherwise `subscriptionType` and
`apiProvider` identify the login or a third-party provider.

### Other facts from the same run

- The `sessionId` Threadgarden passes to the SDK for a new chat is the
  `session_id` in `system/init`, so the chat id is known before the CLI
  answers.
- A user text message sent through streaming input is **not** echoed back as
  a `user` SDK message, so the user item that `LiveSession` adds locally
  appears exactly once.
- A startup failure arrives as a `result` (`error_during_execution`) with
  `startup_failure_reason` and the CLI's message in `errors`. After it, the
  SDK's message iterator throws. Threadgarden sets
  `CLAUDE_CODE_STARTUP_FAILURE_RESULTS=1` so the CLI writes that result for
  every known cause. Checked with `proxy_invalid` (an unparsable
  `HTTPS_PROXY`), which fails before any API call.
- Running the service from inside a Claude Code terminal (inherited
  `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, …) did not change the session id
  or the authentication.

## Finding `claude`

`packages/service/src/sdk/claude-path.ts` hands the SDK the user's installed
`claude` as `pathToClaudeCodeExecutable`; there is no fallback to the SDK's
bundled binary. SDK 0.3.314 runs a path ending in `.js`/`.mjs`/`.ts`/`.tsx`/`.jsx`
with `node` (or `bun`) and spawns anything else directly with
`child_process.spawn` and no shell. On Windows that means a `.cmd` or `.bat`
launcher (what `npm install -g` creates) cannot be started. So discovery
prefers `claude.exe` everywhere. A `claude.cmd` is used only after resolving
it to the program it starts (npm's `cli.js` or a native `.exe`). If that
program cannot be determined, cannot be spawned or is missing, discovery
reports `unrunnable` with an explanation.

## Verified against the real Claude Code

`pnpm --filter @threadgarden/service test:real` (`test/real/service.real.test.ts`)
runs the whole service over the WebSocket against the installed `claude`, the
user's login and their real history, in a throwaway git repo with a temp data
dir. Last run on 2026-10-30 with Claude Code 2.1.314 and SDK 0.3.314 on
Windows 11, signed in with a subscription. What it established:

- **User message ids survive.** The uuid Threadgarden gives a user message it sends
  through streaming input is the uuid of that message in the transcript, so
  `chat.open` merges history and live items without duplicates, and a fork
  from a message sent in the current process targets the right message.
- **Fork** (`forkSession` with `upToMessageId` = a user message) contains the
  conversation up to and including that message and nothing after it.
- **Permission round trip.** `echo … > file` in the temp repo raised a Bash
  permission request through `canUseTool`; allowing it ran the command.
- **Resume after End session.** Right after `chat.end`, `claude agents` no
  longer lists the session as live, so the resume check answers `ok` at once,
  and the resumed process continues the same conversation.
- **`@file` mentions** sent as plain text are expanded by Claude Code in SDK
  mode exactly as in the terminal: the model answered from the file's content
  with no tool call.
- **`/compact`** sent as plain text runs the CLI's compaction. Live, the SDK
  emits a `compact_boundary`, then the summary as a synthetic user message,
  then the command output (`<local-command-stdout>Compacted</…>`) as a replayed
  user message. In history (`getSessionMessages`), the boundary message is
  absent, the summary is a user message flagged `isCompactSummary`, and
  **only the compacted conversation is returned**: messages from before the
  compaction (except those Claude Code preserves) no longer appear when the
  chat is reopened. This is the SDK's view of the transcript; Threadgarden reads
  what came before on demand, through the SDK too (*Very long histories*).
- **CLI-written user messages.** History stores slash commands as
  `<command-name>/x</command-name>…<command-args>…</command-args>` and their
  output as `<local-command-stdout>`, and `!` shell commands as
  `<bash-input>` / `<bash-stdout>` / `<bash-stderr>`. The normalizer renders
  these as the typed command, a system line, and a compaction divider (see
  `cliUserMessage` in `src/chat/normalize.ts`), as the terminal shows them.
  Entries the CLI injects as user turns (Ruling R27) — `<task-notification>`
  (background task results), `<agent-message>` (subagent hand-backs),
  `<teammate-message>`, `<cross-session-message>` and `<coordinator-relay>` —
  become one collapsed system notice with a short label (the task summary,
  or "Report from a subagent", …) and the full text on demand; the
  `<local-command-caveat>` entry is hidden, as in the terminal. The list is
  closed: any other tag still renders as the user's text.
- **Loaded skills** (checked 2026-11-06 with Claude Code 2.1.319). When the
  model calls the Skill tool, the live stream carries the skill's
  instructions as a user message flagged `isSynthetic`, whose text starts
  `Base directory for this skill: <dir>` followed by the SKILL.md body; the
  transcript flags it `isMeta`, and `getSessionMessages` leaves it out. A
  `/skill` typed as a message emits no user message live at all. The
  normalizer turns a synthetic or meta message of that shape into one
  collapsed system notice, "Skill: <folder name>", with the instructions on
  demand, nested under the subagent that loaded it; the same text without
  either flag (typed by the user) stays the user's message.
- **Read-only.** All 1,794 files under the real `projects/` dir (except the
  temp repo's own project dir) and `settings.json` were hashed before the
  service started and after it shut down, around indexing the whole history,
  opening, paging, renaming and pinning an old chat, searching, and the chat
  operations above. Nothing changed except two transcripts of other Claude
  Code sessions running at the time, which only grew.
- **Indexing** the real history (about 500 sessions) from an empty data dir
  took 92 s, and 135 s in a run alongside a release build. Those runs paged
  each transcript; with one read per transcript the indexer alone now takes
  77 s for the same history (see Performance).

**Title query** (v1.2). One real `RealAdapter.oneShot` with the options above
(`buildOneShotOptions`), run on 2026-10-31 with Claude Code 2.1.314 on Windows
11 and a subscription login, from a new empty temp folder with the message
"help me set up eslint for a svelte project":

- `haiku` answered "Setting up ESLint for Svelte" in about 3 s, unchanged by
  the sanitizer.
- No project folder appeared under `projects/` (folder names compared before
  and after), none for the temp folder in particular, and no file anywhere
  under the config dir was named after the query's session id: no transcript.
- `claude agents --json --all` listed the query's session id as busy while it
  ran, and no longer listed it at the first poll after it ended (under 0.4 s),
  well within the 15 s grace.

**Messages sent while Claude works.** Probed on 2026-11-06 with Claude Code
2.1.319 and SDK 0.3.314 on Windows 11 (a subscription login, `haiku`), one
streaming-input `query` per case, the follow-up sent with `priority: 'next'`
unless said otherwise:

- Every message gets `command_lifecycle` frames keyed by the uuid it was sent
  under (`queued`, `started`, `completed`; `cancelled` for one a turn ran when
  that turn was aborted), with or without `--replay-user-messages`; `system/init`
  lists the `msg_lifecycle_v1` capability. `system/status` (`requesting`) and
  `result` carry `user_message_uuids`, the messages the turn has read.
- A follow-up sent 1 s after a new chat's first message ran as a turn of its
  own after the first one; sent while the first turn was making tool calls,
  it was `started` right after the next tool result and answered in the same
  turn, whose `result` listed both messages. History
  (`getSessionMessages`) has it there, as a user message with the uuid it was
  sent under.
- `priority: 'next'` to an idle process starts a turn at once.
- A slash command (`/effort low`), idle or queued behind a turn, runs with no
  model turn but still ends with a `result` (`num_turns: 0`) after its output.
- Probed again on 2026-11-12 (same versions), a follow-up queued while a 15 s
  `sleep` ran: `interrupt` with `cancel_queued` (the SDK's undeclared
  `interrupt({ cancelQueued: true })`; `interrupt_cancel_queued_v1` on init)
  sent the follow-up's `cancelled` frame, then answered with it under
  `cancelled`, then the turn's `result`; it never ran. A plain `interrupt`
  answered with it under `still_queued`, and it ran as the next turn.
  `cancel_async_message` (the SDK's undeclared `cancelAsyncMessage(uuid)`)
  answered `true` after the follow-up's `cancelled` frame, and the turn went on
  without it.
- A follow-up sent while a 30 s foreground command ran was read only when the
  command ended. `priority: 'now'` did not help: it waited for the command too,
  then cancelled the turn. `backgroundTasks()` once the command was running
  returned the tool call at once ("Command was manually backgrounded by
  user"), the follow-up was answered within 4 s, and the command's end came
  later as a task notification that started a new turn. Called before the
  command's `task_started` (the shell takes a few seconds to start on
  Windows), it moved nothing.

`test/real/shell.real.test.ts` (the spike, checks C1 to C5) ran against Claude Code 2.1.318
and 2.1.330 with SDK 0.3.314 on Windows 11 (Linux and macOS are for the hardware
check and CI; the full results are in [the spike results](superpowers/specs/2026-11-22-shell-commands-spike-results.md)):

- The CLI writes a `!` command as two user entries, `<bash-input>…</bash-input>`
  and `<bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>` (both tags
  always), and escapes `<` and `>` in the output. Past 30,000 characters it keeps
  the start and writes the rest to a file under its config dir; Threadgarden keeps
  the end instead.
- A message appended with `shouldQuery: false` starts no turn and reaches Claude
  with the next user message (appended during a turn, it joins that turn's next
  model call). It is not echoed on the stream, but each one brings
  `command_lifecycle` frames, a `system` `init` and a `result` with `num_turns: 0`.
- Claude Code's Bash tool uses Git Bash on Windows when it is installed (the
  `CLAUDE_CODE_GIT_BASH_PATH` file must be `<Git>\bin\bash.exe`), else PowerShell;
  on Unix the user's bash or zsh.
- `@lydell/node-pty` 1.2.0-beta.18 runs under the bundled Node 22 with no rebuild
  (N-API) on Windows x64 and Linux x64; Ctrl-C, resize and kill (the whole tree)
  work. Its exit code can't tell Stop from a crash on Windows, so "stopped" comes
  from the service's own state.

`test/real/smoke.real.test.ts` covers the lower-level facts recorded under
[Authentication](#authentication) (session id, no echo of sent messages,
startup failures, which credential a session picks).

## Deviations from the v1 design

Decisions made during the build that change behaviour described in the design:

- **Stopping background sessions.** The design kept sessions run by other processes hand-off only. Threadgarden now also stops a background session that Claude Code's background service runs, via the documented `claude stop <id>` (`external.stop`), after a confirmation; only ids shaped like `claude agents` short ids are passed. A chat another Claude Code process holds (a terminal, an editor's agent) can be ended too, with End the process, shown beside the chat header's "Running in another Claude Code process" and in the blocked banner: `external.stop` ends the pid `claude agents` lists for that chat (Claude Code checks it against the process's start time), with its child processes on Windows (`taskkill /T`) and SIGTERM elsewhere, and waits until the chat leaves the list. Both the header and blocked banner always ask for confirmation, regardless of the last reported status. The warning covers any running turn, unsent input and background tasks or dev servers. The banner only offers stopping when a fresh resume check finds a usable pid or background short id. If exit is not confirmed within five seconds, the message says the signal was sent and more time may be needed. The chat header's End session and pickers still apply only to chats Threadgarden itself runs.
- **Bypass mode** (§6.4). Left out at first; now offered as "Bypass
  permissions" in the mode pickers after confirmation. Non-root sessions set
  the SDK's dangerous opt-in; root sessions omit it so the CLI can start.
  "Always allow" suggestions that would switch to bypass are still dropped.
- **Notification clicks** (§6.2 "clicking it opens the chat"). Tauri's
  notification plugin reports no clicks on desktop. Clicking a notification
  focuses Threadgarden; if the window gains focus within 30 s of a needs-you
  notification, Threadgarden selects Needs you and opens the chat when it is the only
  one waiting.
- **Images in markdown** (§6.4 "images"). Remote images are not loaded (the
  CSP allows only local, `data:` and `blob:` images); they render as links.
  Pasted and dropped images in the composer work as designed.
- **Links** open in the system browser through the opener plugin
  (http/https only), never inside the app.
- **Copying from a chat.** A selection that includes a reply's Markdown is
  copied as Markdown (`markdown-copy.ts`, Turndown with Joplin's maintained GFM
  plugin): headings, lists (numbered ones keep their numbers), links, tables
  and fenced code with its language, never a code block's label or Copy
  button. Text is not escaped, since Claude's own Markdown wasn't. Paths made
  file links copy as their text. The same cleaned selection goes along as
  HTML for rich editors. Part of one code block copies as just that code; a
  user's message, a tool row or a diff in the selection keeps its lines as
  written, without what the browser's copy leaves out (line numbers, diff
  marks, screen-reader text). A selection without Markdown copies as the
  browser copies it. The Copy button on a turn's footer copies what the agent
  wrote in that turn (`turn-text.ts`: its text only, no tool calls, thinking
  or subagent output) as Markdown. Settings → General → "Copy replies as
  Markdown" (on by default; this device's `uiState` key `chat.copyMarkdown`)
  turns this off: selections are then left to the browser's own copy, and the
  footer's Copy puts plain text on the clipboard (the rendered reply's text,
  list items marked, table cells tab-separated, no code block controls).
- **Dropped files** (§6.4). Dropped PNG, JPEG, GIF and WebP files up to 5 MB
  are attached as images; any other dropped file becomes an `@` mention
  (relative to the chat's folder when inside it, else the quoted absolute
  path). Pasted text that is an absolute path inside the chat's folder becomes
  an `@` mention.
- **Claude Code slash commands** (§6.4). `/model`, `/permissions` and
  `/effort` open the matching header picker. A fixed list of other
  terminal-only commands (`/config`, `/login`, `/logout`, `/doctor`, `/vim`,
  `/terminal-setup`, `/ide`, `/resume`, `/exit`, `/theme`, `/status-line`, …)
  is shown greyed out with a reason and never sent as text. The list needs
  upkeep as Claude Code changes.
- **Codex slash commands** (§6.4). The composer combines session-scoped
  `chat.commands` with Threadgarden controls. A folder lookup belongs to Claude.
  `/compact` is available in existing Codex chats even during discovery.
  `/review` starts an inline review of local changes, a base branch, a commit
  or a custom request. The `codex-review` capability also enables it as the
  first message. Compaction and review wait behind a running turn.
  `/plan` switches permission mode before sending an optional prompt.
  `/status`, `/diff`, `/fork`, `/new`, account commands and other shortcuts use
  the app's own controls. `/init` and `/recap` prepare editable prompts.
  Known [CLI-only commands](https://developers.openai.com/codex/cli/slash-commands/)
  show guidance when searched. Other text, including absolute paths, stays text.
- **Live Codex controls.** In an unpaired solo chat, machines advertising
  `codex-goal` support `/goal` to inspect, edit, set, pause, resume or clear the
  thread goal. These operations go directly to the app-server through
  `codex.goal`. Setting or resuming a goal can start work immediately. Pausing
  or clearing lets the current turn finish. Use Stop to interrupt it.
  With `codex-catalog`, `/mcp`, `/apps`, `/plugins` and `/hooks` show searchable,
  read-only lists. The service returns bounded display metadata through
  `codex.catalog`. Both methods require a live chat.
- **Skills button.** Next to Attach images, the composer lists the chat's
  skills with their descriptions (`SkillsButton.svelte`, `composer/skills.ts`)
  and puts the one picked in front of the message, unsent. Claude uses
  `/name ` and Codex uses `$name `. What was
  typed stays as its arguments; a skill already in front gives way. It reads
  the same `chat.commands` as the `/` menu, so it works for any machine and on
  the phone. Each command there carries `skill`: its full name
  (`plugin:skill`), `null` for a command that isn't a skill, absent when that
  isn't known. For Claude the service takes it from the `skills` of the session's
  `system/init`, matched by name or alias (2.1.335 lists `/pdf` as
  `anthropic-skills:pdf`). The SDK's `builtin` can't tell: bundled skills
  (`/simplify`) have it, and so does `/model`. `init` comes only with a
  process's first message; until then the folder's remembered list stands in if
  it has the marks (one kept by an older version doesn't). Without marks, or
  without skills, there is no button; the composer asks again when a turn
  starts or ends and when the machine connects. Opening the list asks for a fresh
  one. Skills are grouped only by what their full name has before the colon.
  The button is off while the box holds a `!` command, and works in a
  scheduled message being edited.
  Live solo Codex chats list enabled skills for the working directory via
  `skills/list`. Both the slash menu and the `$` picker insert `$name `. The
  service resolves a leading skill name to its native path on the machine
  for a new turn or a steer. If lookup fails the typed text goes through
  unchanged. A `skills/changed` event invalidates the lookup.
- **Model and effort pickers.** Claude Code can report a full model id in
  `system/init` and an alias in its model list. The header looks for an exact
  value first, then a matching `resolvedModel` in `chat.models`. Both the name
  and the effort levels come from that row. Codex uses the catalog default
  for `codex:default`. A paused chat can show the remembered Claude list
  or Codex catalog without starting a turn. In solo mode, changing either setting
  runs the same resume check as sending, then calls `chat.wake` and applies
  the choice. If the list has no matching row, **Wake to load models** asks
  the chat's own process for a fresh list without sending a prompt. Team
  settings save choices for each paused agent without waking it and update
  the choices held in memory so the next turn uses the new settings.
- **Effort** is set with `/effort <level>`, as in the terminal, so Claude Code
  also saves the pick as the model's default and it outlives a restart, an
  update, a fork or a move. The command waits behind the running turn,
  anything queued and earlier picks, so until the last pick's command has run
  (its `completed` frame, the `result` listing it, or on a CLI that reports
  neither, its own turn's `result` by count, ended at the latest by the turn of
  a message sent after it) a reading can only confirm the pick; a model change
  ends the wait. A Stop that cancels the command takes the pick back, also from
  the effort a restart would pass. The header shows the level Claude Code
  applies, read with `get_settings` (`applied.effort`) on the session's first
  `system/init`, after every `result` and after a model change. A CLI that
  answers the read with "Unsupported control request subtype", or fails it
  three times in a row, is not asked
  again; any other failure skips that reading. `null` shows as "No effort" and
  a numeric thinking budget as "Custom effort". `Query.getSettings` exists at
  run time but is not in SDK 0.3.314's `Query` type, so it is looked up by
  name: recheck it on every SDK update. Codex: with no chosen effort a thread
  runs, and the header shows, the effort `thread/start` reports (Codex's
  config, else the model's default); after a model switch turns send `null`,
  which Codex runs at the new model's `defaultReasoningEffort` from
  `model/list`, shown in the header, or "Default effort" when the catalog
  names none.
- **`@` file index freshness.** The project file list is cached for 30 s and
  not watched, so a new file can take up to 30 s to appear in suggestions.
- **Search index cap.** Each session's indexed text is capped at 2 Mi
  characters, keeping the most recent text; very old text in very long
  sessions is not searchable (the chat view still shows everything).
- **Titles.** Every title but a custom one (generated, Claude Code's own,
  summary, provisional, first prompt) is cut to 80 characters, since the SDK
  summary may itself be the first prompt. Chats Threadgarden starts get Threadgarden's own
  provisional and generated titles (v1.2, see Chat titles under Data flows),
  because Claude Code titles only its terminal sessions.
- **Lists.** Live and external chats are returned in full on the first page of
  a list, so a first page can exceed the page size by that many rows. Hidden
  projects are left out of Active (formerly All chats), but their chats
  still appear in Needs you and Running.
- **Running agents**, an item of [the bottom bar](#the-bottom-bar) that is off
  it at first, lists every live Threadgarden chat (needs-you, working and
  idle, since an idle live chat still holds a process; idle ones that are
  archived are left out) plus external sessions that need you or are working.
  It is sorted needs-you → working → idle until you drag a chip. Then your
  order wins: the list as shown is saved on drop (`uiState` key
  `agents.order` on This PC's service, chat keys), and a chip not in it, such
  as a chat that newly needs you, joins at the end in the usual order.
- **Moving tabs and chips.** A drag on a running agent's chip moves it, like
  browser tabs; held near a side, it scrolls them, and Escape ends the
  move where it is. A drag on a chat tab goes through the editor groups' drag
  ([Editor groups](#editor-groups)): into its row or another group's, or onto
  a group's edge, and Escape cancels it. A drag on the empty space between
  them, or the mouse wheel, scrolls. Ctrl+Shift+Left/Right moves the focused
  tab in its row. The tab order is saved with the tab layout (`uiState` key
  `tabs`). Touch keeps its own scrolling and moves nothing.
- **Messages that produce no item.** SDK messages that carry no content for
  the reader (progress, status, rate-limit and init events, the CLI's
  `command_lifecycle` frames, which only move queued messages into the
  transcript, successful hook output, which the terminal does not show
  either) produce no chat item. `system/permission_check_status`
  updates the existing running tool row with "Checking permission…" until
  `done` or the tool result; it never adds a separate chat item. Failed hooks and other
  content-bearing system messages appear as system lines. Truly unknown types
  still render raw, and consecutive unknown items are collapsed into one
  expandable "N unrecognised items" row.
- **Streamed text ids.** A streamed assistant text keeps the id it got when
  streaming started; the service maps the final message's uuid to it, so
  history and live views match up. Forking works from user messages, which
  keep the uuid Threadgarden sent (verified above).
- **Resume checks** run `claude agents` on demand even when background polling
  is turned off in settings; the setting only controls polling and display.
- **Service version mismatch** (§4.2). Only a different protocol version is
  treated as incompatible (blocking screen); a different service version with
  the same protocol shows a thin bar with **Restart service**.
- **Where authentication and the Claude Code version show:** in the chat
  header, not a separate status bar.
- **API-key-only build** (§5.5): `THREADGARDEN_API_KEY_ONLY=1` (for one
  release also the old `PAHUB_API_KEY_ONLY=1`, with a deprecation note) at build time
  (Vite `define` in the UI, esbuild `define` in the service bundle) hides the
  inherit option; the service refuses to start or resume a chat without an
  API key (`API_KEY_REQUIRED`), and offers no Claude sign-in (no `claude-login`;
  `claude.signIn` and `claude.signOut` answer `LOGIN_UNSUPPORTED`).
- **Restored tabs** are not all loaded at launch: the active tab's chat is
  opened, the others show a title and status from `sessions.summaries` and
  load their history when first shown (a full transcript read each).
- **Indexing defers Threadgarden's own streaming chats.** A transcript that grows
  with every streamed message is re-indexed once its turn ends, not on every
  watcher event.
- **Paused chats and external sessions.** Only a *live* Threadgarden chat (one with
  a process) counts as Threadgarden's own: when a paused or failed chat is running in
  a terminal, it is listed as that external session and resume is blocked.
- **Release configuration.** Bundling the sidecar and the service is in a
  separate `tauri.bundle.conf.json` passed with `--config`, because Tauri
  checks at compile time that sidecar binaries exist, which would break
  `cargo test` and `tauri dev` without a fetched sidecar.
- **v1.3 usage and scheduled sends** (builder's calls on the v1.3 spec §3).
  Edit puts a scheduled message back into the composer, which then saves it
  (Save, or Stop editing to put the earlier draft back) rather than
  cancelling it, so an abandoned edit loses nothing; clicking its time
  changes the time. While a limit is known to refuse (a rejected window with
  its reset ahead), a due send waits for that reset instead of going out to
  be refused; that wait does not use up its one reschedule. A send that was
  going out when the service stopped becomes failed rather than being sent
  twice. Which chats a limit refused is kept in memory only (the usage
  windows are persisted), so a restart clears the notices. The new methods
  raise the protocol version to 3. There is no keyboard shortcut for Usage;
  it is in Ctrl/Cmd+K.
