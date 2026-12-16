# Start the service again when it stops unasked

Short design, approved 2026-12-16.

## Intent

When the local service stops while the app is open (a crash, a kill), the
window says "Reconnecting to the Threadgarden service…" for good: the client
keeps retrying the dead service's port, and only starting the app, **Restart
service** or a failed update ever start a service. Every machine is reached
through the local service, so all of them show as unreachable too, until the
user restarts the app. The app should bring its service back by itself.

## Decided

- **When the local socket drops or a reconnect fails,** the desktop app asks
  the shell for the service (`serviceConnection()`: the live one, or a new one
  it starts) and reconnects to it, as **Restart service** does after its stop.
  Paired machines follow through their relays, as after a restart.
- **A deliberate stop is left alone:** stopping for an update, **Quit
  Threadgarden completely**, and **Restart service** (which reconnects itself).
- **The banner says what happens:** "The Threadgarden service stopped. Starting
  it again…" while the shell looks for it or starts it.
- **No endless loop:** after 3 tries in a row whose service never stayed up
  30 s, it stops and the banner says "The Threadgarden service stopped and
  could not be started again", with the reason and **Retry**.
- **Only after a drop:** the first connect keeps its own error and **Retry**,
  and a client the service answers again by itself is not moved.
- **Chats that were running** come back as after any stop of the service
  (the "Interrupted when the Threadgarden service stopped — send a message to
  resume" line); this change resumes none of them, since a half-done turn run
  again could repeat what it already did.
- **Desktop only.** The phone's core is part of the app. Its bar is the same
  component and keeps saying "Reconnecting…".

## Open

- **The installer run by hand** ends the app and the service with the Restart
  Manager (`windows/hooks.nsh`), in no documented order. If the app outlives
  its service for a moment, it may start the service again from the install
  folder and lock `threadgarden-node.exe`. Ending the app first, in its own
  Restart Manager session, would rule that out; it needs a real installer run.

## Not in it

Keeping agents alive across a service crash, a supervisor outside the app, and
anything on headless machines (systemd restarts those already).

## Approaches

1. **The UI recovers through `serviceConnection()` (chosen).** It covers any
   service, also one an earlier run of the app started, and reuses the path
   **Restart service** and the failed update already take (new port and token,
   relays).
2. The shell watches the process it spawned and starts another. It misses a
   service started by an earlier run of the app, and still has to hand the UI
   the new port and token.
3. An OS-level supervisor (a Windows service, a launch agent): far bigger, per
   platform, for the same result.

## How (builder's calls)

- `ServiceClient.onDown(cb)`: called each time the socket closes or fails to
  open while the client keeps retrying (not after `close()`, a `'stop'`, or an
  incompatible service).
- `LifecycleState` owns it: `recover()` on every `onDown`, at most one at a
  time; `restarting` and `restartFailure` for the banner, `retryRestart()` for
  its button; a flag set by the deliberate stops (cleared when they fail, and
  by **Restart service** once the shell found the fresh service). The count of
  tries resets when the client had stayed open 30 s.
- The reconnect after a found service is not awaited: a service that dies
  before the socket opens would never resolve it, and the socket's next failure
  comes back to `recover()` instead.
- Tests: the client's `onDown`; recovery to a new port; no recovery after an
  update's stop; giving up after 3 tries and **Retry**.
