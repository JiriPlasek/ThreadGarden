# More than one address per machine

Asked 2026-11-27, designed 2026-12-02. Vault: Phone → "More than one address per machine".

## Why

The phone stores one address per machine. The main PC, paired by its Tailscale `100.x` address, can't be reached at home with Tailscale off on the phone. A machine paired by its home address can't be reached away from home unless the Pi happens to route it. The owner wants each machine reachable at home and away without switching Tailscale on and off.

## Goals

- A machine has an ordered list of addresses (e.g. home, then Tailscale). The phone and the desktop reach it at whichever works.
- At home, the home address is used. Away, the phone falls back to the next one within a couple of seconds, not the 10 s link timeout.
- Existing pairings keep working with no action (a list of one).

## Non-goals

- The machine telling devices its addresses (option B). That needs a protocol change. It could ride along with the next protocol bump, with the deferred `/loop` warnings.
- Different ports per address: one port per machine, as today.
- Showing which address is in use (could come later).

## Anti-goals

- Anything that could send a token or a message to the wrong machine. Every dial stays pinned to the machine's certificate.
- A slower connection at home than today.

## Approaches

1. **Strictly in order:** try the next address only after the previous one fails. Simple, but away from home a home address usually hangs until `link_timeout` (10 s), on every screen's connection.
2. **Staggered start (chosen):** dial the first address; if it hasn't connected within a short delay (about 1.5 s), dial the next one too, and so on; the first link to open wins and the others are dropped. The same idea as browsers' "happy eyeballs". At home the home address wins; away, the fallback connects about 1.5 s later.
3. **Remember the last good address:** fast once settled, but a wrong guess costs the full timeout.

Chosen by the owner: 2.

## Design

There are two implementations of paired machines, and both change the same way: the desktop's, in the Node service (`packages/service/src/machine`, `server/relay.ts`, `away/deliverer.ts`, `server/handlers/machines.ts`), and the phone's, in the Rust core (`apps/desktop/src-tauri/core`). The core's contract test (`core/tests/contract.rs` with `packages/protocol/test/fixtures/core-answers/`) keeps their answers alike.

**Storage (both).** The first address stays where it is today (`address`); the others are stored beside it as `extraAddresses` (the service: a new `extra_addresses` JSON column, default `'[]'`; the core: a `#[serde(default)] extra_addresses` field). Old records need no conversion.

**Core (`apps/desktop/src-tauri/core`).**
- The list is `address` followed by `extra_addresses`: at least one, no duplicates, at most 4. A stored record without `extraAddresses` loads as a list of one (tested on an old record).
- One shared dial, e.g. `pairing::open_any(addresses, port, protocol, pin, timeout, max_frame)`, used by the relay (`relay.rs`), the alerts link (`alerts.rs`) and unpairing (`unpair`). It starts address *i+1* when address *i* hasn't connected after the stagger delay, or at once when address *i* fails. The first `Ok` wins and the other attempts are dropped (cancelled). The overall wait is still bounded by `link_timeout` from the first dial.
- When all addresses fail, the error reported is the most telling one: `refused` (4403, revoked) over `mismatch` (4409, another certificate answered) over `unreachable`. A `refused` from an address that did connect to the right certificate ends the dial at once: the machine said no.
- The stagger delay goes in `Timing` (tests set it small), default 1.5 s.
- `machines.update` takes an optional `addresses` (the full ordered list); a lone `address` still replaces only the first. Changing the list ends the machine's relays and alert link, as changing the address does today; they reconnect with the new list.
- The listing returns `addresses` beside `address` (the first). Pairing is unchanged: it pairs with one address, which becomes the list's first.

**Service (`packages/service`).** The same rules, with `openFirstLink` beside `openLink` in `machine/link.ts`, used by the relay, the away deliverer and `unpair`; `machines.update` and the listing as in the core.

**UI (`apps/desktop/src/lib`, shared by the desktop and the phone).**
- Settings → Machines: the **Address** field stays as the first address. Below it, **Also reachable at…** adds a row per extra address, each with a remove button, validated with `MachineAddressSchema`. Save writes the whole list.
- A short hint under the extra rows: "Tried after the first one: a Tailscale address, say."
- `docs/phone.md`, the Tailscale section: pair with either address and add the other under **Also reachable at…**.

**Protocol.** No bump: `machines.*` are local-only methods (an app and its own service or core). `PairedMachineSchema` gets an optional `addresses` and `machines.update` an optional `addresses` param, additive as the stable sidebar order's `sortAt` was. A UI facing a service without them reads `addresses ?? [address]`. `PROTOCOL_VERSION` stays 16.

## Left to the builder

- Exact stagger mechanics in tokio (`FuturesUnordered` with timed starts, or `select!` loops), as long as losers are dropped and the timing is tested with a paused clock.
- Whether reordering addresses gets UI now. Not required: remove and re-add works.
- Wording details, matching the app's short plain style.

## Testing

- Rust: migration of an old record; `open_any` order and stagger (first wins at home; second wins when the first hangs; immediate fallback when the first fails fast; error priority; losers dropped); relay, alerts and unpair use the list.
- UI: adding, removing and validating extra addresses; Save sends the ordered list.
- By hand on the phone: Kreplach with home + Tailscale, at home with Tailscale off, then on mobile data.
