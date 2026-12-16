# Start the service again when it stops unasked — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the local service stops unasked, the desktop app finds or starts one and reconnects, instead of retrying a dead port for good.

**Architecture:** The local `ServiceClient` tells listeners each time its socket drops or a retry fails (`onDown`). `LifecycleState`, which already owns stopping and restarting the service, answers with `serviceConnection()` and the app's `reconnect`, skips deliberate stops, and gives up after 3 tries that never got the client open. `AppShell`'s reconnecting bar shows what happens.

**Tech Stack:** Svelte 5 runes, TypeScript, Vitest with `@testing-library/svelte` and the `FakeServer` in `apps/desktop/tests/service/fake-ws.ts`.

**Spec:** `docs/superpowers/specs/2026-12-16-service-restart-design.md`

## Global Constraints

- Desktop only: nothing changes on the phone (`isPhone`).
- Copy, exactly: "The Threadgarden service stopped. Starting it again…" and "The Threadgarden service stopped and could not be started again: <reason>" with a **Retry** button.
- At most 3 tries in a row (`RESTART_ATTEMPTS = 3`); the count resets when the client had stayed open 30 s (`RESTART_STABLE_MS`).
- No protocol, service or shell (Rust) change.

## Review Focus

- A service that is alive but slow to answer: `serviceConnection()` returns it once it answers; no second service keeps running (the shell's existing lock handles it) — covered by the shell, not retested here.
- A service that dies right after it answered (a crash loop): the socket's failures count as tries, and the 3rd gives up — test in Task 2.
- An update's stop: no service is started while the installer replaces the runtime — test in Task 2.
- "Restart service": its own stop does not race a recovery — test in Task 2.
- Several drops while a recovery runs: one `serviceConnection()` at a time — test in Task 2.

---

### Task 1: `ServiceClient.onDown`

**Files:**
- Modify: `apps/desktop/src/lib/service/client.ts`
- Test: `apps/desktop/tests/service/client.test.ts`

**Interfaces:**
- Produces: `onDown(cb: () => void): () => void` on `ServiceClient` — called each time a socket closes or fails to open and a retry is scheduled; never after `close()`, an `onClose` `'stop'`, or an incompatible service.

- [ ] **Step 1: Write the failing test** `'onDown fires for every drop and failed retry, not after close()'`: connect to a `FakeServer`, register `onDown`, `server.refuse = true; server.drop()`, wait until it was called at least twice; `client.close()`, then no further calls.
- [ ] **Step 2: Run** `pnpm --filter desktop exec vitest run tests/service/client.test.ts` — FAIL (`onDown` is not a function).
- [ ] **Step 3: Implement** a listener set notified from `scheduleRetry` (its only callers are the failed `new WebSocket` and `onclose` after the stop checks).
- [ ] **Step 4: Run** the same command — PASS.

### Task 2: Recovery in `LifecycleState`, the banner, the docs

**Files:**
- Create: `apps/desktop/src/lib/components/ReconnectingBar.svelte` (the bar `AppShell` and `PhoneShell` each had inline)
- Modify: `apps/desktop/src/lib/state/lifecycle.svelte.ts`, `apps/desktop/src/lib/components/layout/AppShell.svelte`, `apps/desktop/src/lib/components/phone/PhoneShell.svelte`, `docs/architecture.md` (Lifecycle)
- Test: `apps/desktop/tests/global/lifecycle.test.ts`

**Interfaces:**
- Consumes: `ServiceClient.onDown` (Task 1); `init`'s first parameter becomes `Api & Pick<ServiceClient, 'onDown'>` (both callers pass a `ServiceClient`).
- Produces: `RESTART_ATTEMPTS = 3`, `RESTART_STABLE_MS = 30_000`; `restarting: boolean` and `restartFailure: string | null` (`$state`); `recover(): Promise<void>`; `retryRestart(): void`.

- [ ] **Step 1: Write the failing tests** in a `describe('a service that stops unasked')`:
  - `'is started again and the client reconnects to it'`: `server.refuse = true; server.drop()`; `native.serviceConnection` clears `refuse` and returns port 2 → `server.live?.url === 'ws://fake:2'`, `app.connection.status === 'open'`, called once.
  - `'is left alone after an update stopped it'`: `await app.lifecycle.stopLocalService()`, then drop with `refuse` → `serviceConnection` not called.
  - `'gives up after three tries, and Retry tries again'`: `serviceConnection` rejects with `service-start-timeout: …` → after 3 calls `restartFailure` contains it, no 4th call; render `AppShell`-free check via `app.lifecycle.retryRestart()` → a 4th call.
  - Review fixes: a service that dies soon after the client opens counts as a try; a client the service answers again by itself is left alone; **Restart service** brings back a fresh service that dies before the socket opens; a failed **Quit completely** leaves recovery on; the first connect is left to its own error.
  - `'one try at a time'`: `serviceConnection` held on a promise while the client fails several retries → called once.
- [ ] **Step 2: Run** `pnpm --filter desktop exec vitest run tests/global/lifecycle.test.ts` — FAIL.
- [ ] **Step 3: Implement** in `lifecycle.svelte.ts`: `onDown` → `recover` (desktop only); `onOpen` resets the count and `restartFailure`; a private `stopping` flag set by `stopLocalService`, `quitCompletely` and `restartService` (cleared by `startLocalService` and when `restartService` ends); `service-version-mismatch` marks the connection incompatible and stops. The reconnect after a found service is not awaited.
- [ ] **Step 4: Implement** `ReconnectingBar.svelte`: failure text with **Retry** (`lifecycle.retryRestart`), else the starting-again text while `restarting`, else today's "Reconnecting…"; both shells use it.
- [ ] **Step 5: Update** `docs/architecture.md` (Lifecycle): a paragraph on a service that stops unasked.
- [ ] **Step 6: Run** `pnpm --filter desktop test`, `pnpm --filter desktop typecheck`, `pnpm --filter desktop lint` — all pass.
- [ ] **Step 7: Commit** `feat(app): start the service again when it stops unasked`.
