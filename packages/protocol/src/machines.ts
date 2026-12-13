import { z } from 'zod';

/**
 * The protocol versions a desktop accepts from a remote service: its own, one
 * older and one newer. A local service must match exactly.
 */
export const REMOTE_PROTOCOL_RANGE = { min: 16, max: 18 } as const;

export const acceptsRemoteProtocol = (v: number): boolean =>
  Number.isInteger(v) && v >= REMOTE_PROTOCOL_RANGE.min && v <= REMOTE_PROTOCOL_RANGE.max;

/**
 * What every service can do for a remote desktop, and says in its `hello`.
 * `power` is not here: a headless service adds it to its own `hello` at runtime.
 */
export const CAPABILITIES = ['remote', 'projects', 'move'] as const;

export const MachineInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.enum(['win32', 'darwin', 'linux']),
  headless: z.boolean(),
  home: z.string(),
  capabilities: z.array(z.string()),
  /**
   * `wsl`: a worker running in WSL on a Windows PC (its platform stays `linux`).
   * Absent everywhere else, and from machines that predate it.
   */
  host: z.enum(['wsl']).optional(),
  /**
   * The CPU architecture (`x64`, `arm64`), so a card can say why a machine can't
   * update itself. Absent from machines that predate it.
   */
  arch: z.string().optional(),
  /**
   * The Linux distribution's name (`Ubuntu`), for the Machines page. Absent
   * elsewhere, and from machines that predate it.
   */
  distro: z.string().max(64).optional().catch(undefined),
});
export type MachineInfo = z.infer<typeof MachineInfoSchema>;

/** A desktop paired with this (headless) service. The token is never part of it. */
export const DeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  lastSeen: z.number().nullable(),
});
export type Device = z.infer<typeof DeviceSchema>;

/**
 * A machine this one pairs with and connects to (through the relay). Its
 * certificate is pinned by `fingerprint`; the device token is never part of it.
 * `unlocked`: the service holds the token now (in memory: the UI hands it over
 * from the keychain with `machines.unlock` after every service start).
 */
export const PairedMachineSchema = z.object({
  id: z.string(),
  name: z.string(),
  address: z.string(),
  port: z.number(),
  fingerprint: z.string(),
  addedAt: z.number(),
  unlocked: z.boolean(),
  /**
   * Every address the machine is known by, the one in `address` first. Absent
   * from machines that predate it: then `address` is the only one.
   */
  addresses: z.array(z.string()).optional(),
});
export type PairedMachine = z.infer<typeof PairedMachineSchema>;

/** Where a paired machine's listener is: an IP address or a host name (`ubuntu-pc.local`). */
/** The port a machine listens on for paired devices unless told otherwise. */
export const REMOTE_PORT = 47380;
/** The WebSocket subprotocol of a device being paired (only `hello`, `pair.proof`, `pair.claim`). */
export const PAIR_PROTOCOL = 'threadgarden-pair';
/** A paired device's subprotocol: this prefix, then its token. */
export const DEVICE_PROTOCOL_PREFIX = 'threadgarden-device.';

export const MachineAddressSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9._:-]+$/, 'An IP address or a host name');
/** How many addresses a paired machine may keep. */
export const MAX_MACHINE_ADDRESSES = 4;
/** One to `MAX_MACHINE_ADDRESSES` addresses, none twice (ignoring case and spaces). */
export const MachineAddressesSchema = z
  .array(MachineAddressSchema)
  .min(1)
  .max(MAX_MACHINE_ADDRESSES)
  .refine((list) => new Set(list.map((a) => a.trim().toLowerCase())).size === list.length, {
    message: 'Each address only once.',
  });
export const MachinePortSchema = z.number().int().min(1).max(65535);
/** A device token: 32 random bytes as hex. */
export const DeviceTokenSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Let my phone connect: whether this desktop listens for paired devices, as a
 * headless machine always does, and where (`addresses` and `port` are where
 * it listens now; none while it doesn't). Local only: kept in a table of its
 * own, never in the settings a paired device may change.
 */
export const PhoneAccessSchema = z.object({
  enabled: z.boolean(),
  addresses: z.array(z.string()),
  port: z.number(),
});
export type PhoneAccess = z.infer<typeof PhoneAccessSchema>;

/**
 * How the local relay (`/relay?machine=<id>`) closes the UI's socket:
 * `locked` the machine is unknown or its token was not handed over;
 * `mismatch` a different certificate answered at the address (nothing was
 * sent to it); `refused` the machine refused the token (revoked);
 * `unreachable` the machine could not be reached or the link dropped (retry).
 */
export const RELAY_CLOSE = {
  locked: 4404,
  mismatch: 4409,
  refused: 4403,
  unreachable: 4502,
} as const;
