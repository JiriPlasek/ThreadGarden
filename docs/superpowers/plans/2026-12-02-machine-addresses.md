# More Than One Address per Machine: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A paired machine has an ordered list of addresses (home, then Tailscale, say). The desktop and the phone reach it at whichever works, home first, with a staggered start.

**Architecture:** The first address stays in `address`; the others are stored beside it as `extraAddresses`. A new staggered dial ("first link to open wins") replaces the single dial at every place that connects to a paired machine: in the Node service (desktop) and in the Rust core (phone). Settings → Machines edits the list. There's no protocol bump: the new fields and params are optional, and `machines.*` are local-only.

**Tech Stack:** TypeScript (zod, `ws`, `node:sqlite`, vitest), Rust (tokio, tokio-tungstenite, serde), Svelte 5.

**Spec:** `docs/superpowers/specs/2026-12-02-machine-addresses-design.md`

## Global Constraints

- `PROTOCOL_VERSION` stays 16. Every schema change is additive and optional.
- At most 4 addresses per machine, at least 1, no duplicates (compared trimmed, case-insensitive). Each one passes `MachineAddressSchema` (TS) / `address()` (Rust).
- Stagger delay default: 1500 ms (`ADDRESS_STAGGER_MS` in TS, `Timing::address_stagger` in Rust). Tests set it small.
- The whole dial stays bounded by the existing link timeout, counted from the first address's start (TS `timeoutMs`, Rust `Timing::link_timeout`, `UNPAIR_TIMEOUT(_MS)` for unpair).
- Every attempt stays pinned to the machine's certificate. A losing attempt is closed or cancelled and never used.
- Error when every address fails: `refused` beats `pin` (mismatch) beats `unreachable`. A `refused` ends the dial at once, cancelling the rest.
- Pairing is unchanged: one address, which becomes the first.
- Tests and docs use made-up machine names only (`wobble`, `wobbletron`).
- Commits: conventional style as in `git log`. No Co-Authored-By trailer, no "Generated with Claude Code", no Claude attribution anywhere.
- `pnpm` isn't on PATH on this machine: use `corepack pnpm`.

## Review Focus

1. **The same address twice,** e.g. `Desk.local` and `desk.local ` with a trailing space, or a duplicate of the first: rejected with "Each address only once." (Tasks 2, 4, 6).
2. **Removing the first address:** the next one becomes first (`address`). The relays end and reconnect on the new list (Tasks 2, 4).
3. **Every address hangs:** the dial fails after the link timeout from the first start, not after N × timeout (Tasks 3, 5).
4. **A loser connects just after the winner:** it's closed, and it's never handed to the caller or left open (Tasks 3, 5).
5. **A UI facing an older local service without `addresses`:** the listing lacks `addresses`. The UI shows only Address and hides "Also reachable at…", so extras can't be silently dropped (Task 6).

---

### Task 1: Protocol schemas

**Files:**
- Modify: `packages/protocol/src/machines.ts` (`PairedMachineSchema`; export `MAX_MACHINE_ADDRESSES = 4` and `MachineAddressesSchema`)
- Modify: `packages/protocol/src/methods.ts:166-174` (`machines.update` params)
- Test: `packages/protocol/test/schemas.test.ts`

**Interfaces:**
- Produces:
  - `MAX_MACHINE_ADDRESSES: 4`.
  - `MachineAddressesSchema`: `z.array(MachineAddressSchema).min(1).max(4)`, refined so there are no duplicates by `trim().toLowerCase()`, with the message `Each address only once.`
  - `PairedMachineSchema.addresses?: string[]`.
  - `machines.update` params `addresses?: string[]` (`MachineAddressesSchema`).

- [ ] **Step 1: Write the failing tests** in `schemas.test.ts`, `describe('machine addresses')`:
  - `MachineAddressesSchema.safeParse(['192.0.2.10', '100.64.0.7']).success === true`;
  - `[]`, five addresses, and `['Desk.local', 'desk.local']` each fail, the last with the issue message `Each address only once.`;
  - `PairedMachineSchema.parse({...base, addresses: ['192.0.2.10','100.64.0.7']}).addresses` equals that list, and it parses without `addresses` too;
  - the `machines.update` params schema accepts `{ machineId: 'm1', addresses: ['192.0.2.10'] }` and rejects `{ machineId: 'm1', addresses: [] }`.
- [ ] **Step 2: Run** `corepack pnpm --filter @threadgarden/protocol test`. Expected: the new tests FAIL (`MachineAddressesSchema` not exported).
- [ ] **Step 3: Implement** the exports above and the optional fields.
- [ ] **Step 4: Run** the same command plus `corepack pnpm --filter @threadgarden/protocol typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(protocol): optional addresses on paired machines and machines.update`.

### Task 2: Service: store and `machines.update`

**Files:**
- Modify: `packages/service/src/history/migrations.ts`:
  - append the step `ensureMachineAddresses`;
  - export it;
  - make it idempotent: it adds `extra_addresses TEXT NOT NULL DEFAULT '[]'` to `machines` only when `PRAGMA table_info(machines)` lacks it.
- Modify: `packages/service/src/history/db.ts:~1679`: call `ensureMachineAddresses(raw)` beside `ensureSidebarOrder(raw)`. This covers step-number collisions between branches (see the comment on `ensured`).
- Modify: `packages/service/src/machine/paired-machines.ts`:
  - `Row`, `COLUMNS`, and the insert all carry `extra_addresses`;
  - rows map to `addresses: [address, ...extra]`;
  - `update(id, patch: { name?; address?; addresses?; port? })`: `addresses` replaces the list (`address` = first, `extra` = rest); a lone `address` replaces only the first.
- Modify: `packages/service/src/server/handlers/machines.ts:166-182`:
  - pass `addresses` through to the update;
  - drop the relays when the list (order included) or the port changed.
- Test: `packages/service/test/machine/paired-machines.test.ts`, `packages/service/test/server/machines.test.ts` (or the file that tests `machines.update` today: `grep -rl "machines.update" packages/service/test`).

**Interfaces:**
- Consumes: `MachineAddressesSchema` (Task 1).
- Produces: `StoredMachine.addresses: string[]` (always set, first = `address`); `PairedMachines.update(id, { addresses })`.

- [ ] **Step 1: Write the failing tests:**
  - `paired-machines.test.ts` › "keeps extra addresses after the first": add a machine, then `update(id, { addresses: ['192.0.2.10', '100.64.0.7'] })`. `get(id)` has `address: '192.0.2.10'` and `addresses: ['192.0.2.10', '100.64.0.7']`. `update(id, { address: '192.0.2.11' })` then gives `addresses: ['192.0.2.11', '100.64.0.7']`.
  - "an old database gets the column once": `migrate(db, <steps before>)`, insert a machine with the old columns, `migrate(db)`, run `ensureMachineAddresses(db)` again with no error, and the machine lists `addresses: [its address]`.
  - Handler test › "a new address list restarts the machine's relays": the update with `addresses` calls `relay.drop(machineId, RELAY_CLOSE.unreachable)` once. The same list again doesn't call it. `['100.64.0.7','192.0.2.10']` (reordered) calls it.
  - Handler test › "duplicates are refused": `addresses: ['desk.local', 'Desk.local']` answers `INVALID_PARAMS`.
- [ ] **Step 2: Run** `corepack pnpm vitest run test/machine/paired-machines.test.ts <handler test>` in `packages/service`. Expected: FAIL.
- [ ] **Step 3: Implement** as listed under Files.
- [ ] **Step 4: Run** the same tests, then `corepack pnpm typecheck && corepack pnpm lint` in `packages/service`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(service): store more than one address per paired machine`.

### Task 3: Service: staggered dial

**Files:**
- Modify: `packages/service/src/machine/link.ts`: add `openFirstLink` and `export const ADDRESS_STAGGER_MS = 1_500`.
- Modify: `packages/service/src/server/relay.ts:~100-190`, `packages/service/src/away/deliverer.ts:~92`, `packages/service/src/machine/pairing-client.ts` (`unpair`: takes `addresses: string[]` in place of `address`) and its caller `server/handlers/machines.ts` (`machines.remove`).
- Test: `packages/service/test/machine/link.test.ts`; the existing `test/server/relay.test.ts`, `test/away/deliverer.test.ts` and `test/machine/pairing-client.test.ts` must still pass.

**Interfaces:**
- Consumes: `StoredMachine.addresses` (Task 2).
- Produces:
  ```ts
  export const openFirstLink: (opts: {
    addresses: string[]; port: number; protocol: string; pin?: Pin;
    timeoutMs: number; staggerMs?: number; maxPayload?: number;
  }) => { opened: Promise<{ ws: WebSocket; peer: PeerCertificate; address: string }>; cancel(): void };
  ```
  `opened` rejects with the `LinkError` chosen by the priority in Global Constraints. `cancel()` terminates every attempt, and `opened` then rejects as `unreachable`. Attempt *i+1* starts `staggerMs` after attempt *i*, or at once when *i* fails. Each attempt is `openLink` with the `timeoutMs` left. A loser that opens later is `terminate()`d. The winner's `ws` is handed over open. Callers attach their listeners in the `opened` continuation, which runs before any later I/O event, so no message is missed.

- [ ] **Step 1: Write the failing tests** in `link.test.ts`, `describe('openFirstLink')`, with the existing pinned test listener (`test/machine/fake-machine.ts`) plus a "black hole" `net.Server` that accepts and never answers:
  - "the first address wins when it answers": `[good, blackHole]` resolves with `address === good`, and the black hole sees no connection (it never started, given `staggerMs: 200`);
  - "the next one joins after the stagger": `[blackHole, good]`, `staggerMs: 100`, resolves with `address === good` in under 1000 ms;
  - "a fast failure moves on at once": `[closedPort, good]`, `staggerMs: 5000`, resolves with `good` in under 1000 ms;
  - "refused ends the dial": `[refusingMachine, blackHole]` rejects with `kind === 'refused'`, and the black hole's socket is closed;
  - "pin beats unreachable": `[otherCertificate, closedPort]` rejects with `kind === 'pin'`;
  - "bounded by timeoutMs": `[blackHole, blackHole2]`, `timeoutMs: 600`, `staggerMs: 100` rejects `unreachable` in under 1000 ms (Review Focus 3);
  - "a late loser is closed": two good listeners, `staggerMs: 0`. Exactly one `ws` is returned, and the other listener's connection closes within 500 ms (Review Focus 4).
- [ ] **Step 2: Run** `corepack pnpm vitest run test/machine/link.test.ts`. Expected: FAIL (`openFirstLink` missing).
- [ ] **Step 3: Implement `openFirstLink`** in `link.ts`.
- [ ] **Step 4: Run** `link.test.ts`. Expected: PASS.
- [ ] **Step 5: Switch the callers** (relay, deliverer, `unpair`) to `openFirstLink` with `machine.addresses`. In the relay, move what runs on the remote's `'open'` into the `opened` continuation, and keep what `opened.catch` does today.
- [ ] **Step 6: Run** the whole service suite (`corepack pnpm test`), plus `typecheck` and `lint`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(service): reach a paired machine at the first of its addresses to answer`.

### Task 4: Core: store and `machines.update`

**Files:**
- Modify: `apps/desktop/src-tauri/core/src/store.rs`: `StoredMachine` gets `#[serde(default)] pub extra_addresses: Vec<String>` and `pub fn addresses(&self) -> Vec<String>` (`address` then the extras).
- Modify: `apps/desktop/src-tauri/core/src/machines.rs`:
  - `listed()` adds `"addresses": m.addresses()`;
  - `fn addresses(p: &Value) -> Result<Option<Vec<String>>, MethodError>` validates each with `address()`, requires 1..=4, and rejects duplicates by trimmed lowercase with `"addresses: Each address only once."`;
  - `update()` applies the list as in Task 2. Moved = list or port changed.
- Modify: `apps/desktop/src-tauri/core/tests/contract.rs` requests, so `machines.update` with `addresses` is answered once. Then regenerate the fixtures: `THREADGARDEN_WRITE_FIXTURES=1 cargo test --test contract`.
- Test: unit tests in `store.rs` and `machines.rs` (`mod tests`).

**Interfaces:**
- Produces: `StoredMachine::addresses(&self) -> Vec<String>`.

- [ ] **Step 1: Write the failing tests:**
  - `store.rs` › `an_old_machine_has_one_address`: deserialize a JSON record without `extraAddresses`, and `addresses() == vec![address]`.
  - `machines.rs`:
    - `addresses_are_checked`: `["desk.local", "Desk.local"]` errs, `[]` errs, 5 errs, `["a b"]` errs, `["192.0.2.10","100.64.0.7"]` is ok;
    - `update_replaces_the_list_and_restarts_links`: the listed `addresses` equals the new list and `address` its first. The listing of an unchanged list is equal and doesn't restart (follow how the existing `update` tests observe `moved`).
- [ ] **Step 2: Run** `cargo test -p <core crate name from core/Cargo.toml> --lib`. Expected: FAIL.
- [ ] **Step 3: Implement** as listed under Files.
- [ ] **Step 4: Run** `cargo test` in `apps/desktop/src-tauri/core`, regenerate the contract fixtures, then run `corepack pnpm --filter @threadgarden/protocol test` (`core-contract.test.ts` parses them). Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): store more than one address per paired machine`.

### Task 5: Core: staggered dial

**Files:**
- Modify: `apps/desktop/src-tauri/core/src/lib.rs`: `Timing` gets `pub address_stagger: Duration`, default `Duration::from_millis(1500)`.
- Modify: `apps/desktop/src-tauri/core/src/pairing.rs`:
  - add `open_first_link`;
  - `unpair` takes `addresses: &[String]` in place of `address: &str` (callers: `machines.rs` `give_back` and `remove`; pairing's `give_back` passes the one address it paired with).
- Modify: `apps/desktop/src-tauri/core/src/relay.rs:~185`, `apps/desktop/src-tauri/core/src/alerts.rs:~345`: use `open_first_link(&machine.addresses(), …, self.timing.address_stagger, …)`.
- Test: `apps/desktop/src-tauri/core/tests/pairing.rs` (the dial), with `tests/relay.rs` and `tests/alerts.rs` still passing.

**Interfaces:**
- Consumes: `StoredMachine::addresses()` (Task 4).
- Produces:
  ```rust
  pub async fn open_first_link(
      addresses: &[String], port: u16, protocol: &str, pin: Option<&str>,
      timeout: Duration, stagger: Duration, max_frame: usize,
  ) -> Result<(Link, Peer), LinkError>
  ```
  It has the same rules as Task 3's `openFirstLink`. When the returned future is dropped, every attempt drops (cancel-safe, as the relay's `select!` on `dropped`/`shutdown` needs). The losers' futures are dropped once there's a winner, and a loser that already opened is closed. Suggested shape: a `FuturesUnordered` of attempts, each `sleep(i × stagger)` then `open_link`, plus a `Notify` that lets the next one start early when one fails. Any shape that passes the tests is fine.

- [ ] **Step 1: Write the failing tests** in `tests/pairing.rs`. They mirror Task 3's seven cases, using `tokio::time::pause()` where the existing support allows it, or else small real durations:
  - `first_address_wins`;
  - `next_joins_after_stagger`;
  - `fast_failure_moves_on`;
  - `refused_ends_the_dial`;
  - `pin_beats_unreachable`;
  - `bounded_by_timeout`;
  - `late_loser_is_closed`.
- [ ] **Step 2: Run** `cargo test --test pairing open_first`. Expected: FAIL.
- [ ] **Step 3: Implement `open_first_link`** and the `Timing` field.
- [ ] **Step 4: Run** `cargo test --test pairing`. Expected: PASS.
- [ ] **Step 5: Switch** `relay.rs`, `alerts.rs` and `unpair` to the list.
- [ ] **Step 6: Run** `cargo test`, `cargo clippy --all-targets -- -D warnings` and `cargo fmt --check` in `apps/desktop/src-tauri/core`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(core): reach a paired machine at the first of its addresses to answer`.

### Task 6: Settings → Machines and the docs

**Files:**
- Modify: `apps/desktop/src/lib/state/machines.svelte.ts:~359`: add `setAddresses(id: string, addresses: string[], port?: number): Promise<void>`, calling `machines.update` with `addresses`.
- Modify: `apps/desktop/src/lib/components/MachinesSettings.svelte`:
  - `Draft` gets `extra: string[]`, seeded from `m.addresses?.slice(1) ?? []`.
  - Under Address there's one row per extra address (input plus a remove button labelled "Remove address"), then a button **Also reachable at…** that adds an empty row. The add button is hidden at 4 addresses, and also when `m.addresses` is undefined (Review Focus 5).
  - Hint below the extras: `Tried after the first one: a Tailscale address, say.`
  - Validation: each row uses `MachineAddressSchema`; empty rows are dropped on Save; duplicates show `Each address only once.`
  - Save calls `setAddresses` when the list or the port changed, and `setAddress` is no longer used there.
- Modify: `docs/phone.md`, "Reaching home from outside: Tailscale": pair with either address, then add the other in Settings → Machines under **Also reachable at…**; the phone tries them in order.
- Test: `apps/desktop/tests/settings/machine-addresses.test.ts` (new; follow `phone-access.test.ts` for rendering the settings with a fake API).

**Interfaces:**
- Consumes: `PairedMachine.addresses?` (Task 1), `machines.update` with `addresses` (Tasks 2 and 4).

- [ ] **Step 1: Write the failing tests:**
  - "shows extra addresses and saves the ordered list": a machine with `addresses: ['192.0.2.10','100.64.0.7']` renders `192.0.2.10` in Address and one extra row `100.64.0.7`. Add a row, type `100.64.0.8`, and Save sends `{ addresses: ['192.0.2.10','100.64.0.7','100.64.0.8'] }`. Removing the `100.64.0.7` row, then Save, sends `['192.0.2.10','100.64.0.8']`. An empty added row is dropped.
  - "refuses a duplicate": an extra row `192.0.2.10` beside Address `192.0.2.10` shows `Each address only once.` and sends nothing.
  - "no add button at four, or without addresses from the service": both cases hide the **Also reachable at…** button.
- [ ] **Step 2: Run** `corepack pnpm --filter desktop vitest run tests/settings/machine-addresses.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as listed under Files.
- [ ] **Step 4: Run** `corepack pnpm --filter desktop test`, `typecheck` and `lint`. Expected: PASS.
- [ ] **Step 5: Run the desktop e2e** for machines (`corepack pnpm --filter desktop test:e2e -- e2e/<machines spec>`, found with `grep -l "Add machine" apps/desktop/e2e/*.ts`). Expected: PASS.
- [ ] **Step 6: Commit** `feat(desktop): Also reachable at… for a paired machine` (docs included).
