import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  LinkError,
  classifyVerifyFailure,
  openFirstLink,
  type Pin,
} from '../../src/machine/link.js';
import { loadOrCreateTlsIdentity, type TlsIdentity } from '../../src/machine/tls.js';
import { startFakeMachine, type FakeMachine } from './fake-machine.js';

describe('classifyVerifyFailure', () => {
  it('takes certificate date errors for a clock problem, not another machine', () => {
    for (const code of ['CERT_NOT_YET_VALID', 'CERT_HAS_EXPIRED']) {
      const err = classifyVerifyFailure(code);
      expect(err).toBeInstanceOf(LinkError);
      expect(err.kind, code).toBe('unreachable');
      // The reason is kept for the log.
      expect(err.message).toContain(code);
    }
  });

  it('takes chain and fingerprint failures for another machine', () => {
    for (const code of [
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'SELF_SIGNED_CERT_IN_CHAIN',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'CERT_SIGNATURE_FAILURE',
      'PIN_MISMATCH',
    ]) {
      expect(classifyVerifyFailure(code).kind, code).toBe('pin');
    }
  });
});

/**
 * `openFirstLink` dials one port at several addresses. Two listeners on the
 * same port: one on IPv4 loopback, one on IPv6 loopback.
 */
const V4 = '127.0.0.1';
const V6 = '::1';

const listen = (server: Server | HttpsServer, port: number, host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
const closeServer = (server: Server | HttpsServer): Promise<void> =>
  new Promise((resolve) => server.close(() => resolve()));

/** A port free on both loopbacks right now. */
const freePort = async (): Promise<number> => {
  for (;;) {
    const a = createServer();
    const b = createServer();
    const port = await listen(a, 0, V4);
    const free = await listen(b, port, V6).then(
      () => true,
      () => false,
    );
    await closeServer(a);
    if (free) await closeServer(b);
    if (free) return port;
  }
};

/** Accepts connections and never says a word. */
type BlackHole = { connections(): number; closed(): number; connected: Promise<void> };

describe('openFirstLink', () => {
  let dir: string;
  /** The machine's certificate, pinned. */
  let wobble: TlsIdentity;
  let pin: Pin;
  let port: number;
  const cleanup: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tg-first-link-'));
    wobble = await loadOrCreateTlsIdentity(await mkdtemp(join(dir, 'wobble-')), 'wobble');
    pin = { certPem: wobble.certPem, fingerprint: wobble.fingerprint256 };
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    port = await freePort();
  });
  afterEach(async () => {
    // Last in, first out: the dials before the listeners they reached.
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  const good = async (host: string): Promise<FakeMachine> => {
    const m = await startFakeMachine(dir, () => {}, { tls: wobble, host, port });
    cleanup.push(() => m.close());
    return m;
  };
  const otherCertificate = async (host: string): Promise<FakeMachine> => {
    const m = await startFakeMachine(dir, () => {}, { host, port });
    cleanup.push(() => m.close());
    return m;
  };
  const blackHole = async (host: string): Promise<BlackHole> => {
    const sockets = new Set<Socket>();
    let connections = 0;
    let closed = 0;
    let connected!: () => void;
    const whenConnected = new Promise<void>((resolve) => (connected = resolve));
    const server = createServer((s) => {
      connections++;
      sockets.add(s);
      s.resume();
      s.on('error', () => {});
      s.on('close', () => closed++);
      connected();
    });
    await listen(server, port, host);
    cleanup.push(() => {
      for (const s of sockets) s.destroy();
      return closeServer(server);
    });
    return { connections: () => connections, closed: () => closed, connected: whenConnected };
  };
  /** Answers the upgrade 403 with the pinned certificate, once `before` has settled. */
  const refusingMachine = async (host: string, before: Promise<unknown>): Promise<void> => {
    const server = createHttpsServer({ key: wobble.keyPem, cert: wobble.certPem });
    server.on('tlsClientError', () => {});
    server.on('upgrade', (_req, socket: Socket) => {
      void before.then(() =>
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'),
      );
    });
    await listen(server, port, host);
    cleanup.push(() => {
      server.closeAllConnections();
      return closeServer(server);
    });
  };
  /** Takes the connection and hangs up at once: a failure that comes fast. */
  const hangsUp = async (host: string): Promise<void> => {
    const server = createServer((s) => s.destroy());
    await listen(server, port, host);
    cleanup.push(() => closeServer(server));
  };

  const dial = (addresses: string[], o: { timeoutMs?: number; staggerMs?: number } = {}) => {
    const link = openFirstLink({
      addresses,
      port,
      protocol: 'threadgarden-device.test',
      pin,
      timeoutMs: o.timeoutMs ?? 2_000,
      staggerMs: o.staggerMs ?? 100,
    });
    cleanup.push(async () => {
      link.cancel();
      const won = await link.opened.catch(() => null);
      won?.ws.terminate();
    });
    return link;
  };

  it('the first address wins when it answers', async () => {
    await good(V4);
    const hole = await blackHole(V6);
    const { ws, peer, address } = await dial([V4, V6], { staggerMs: 1_000 }).opened;
    expect(address).toBe(V4);
    expect(peer.fingerprint).toBe(wobble.fingerprint256);
    expect(ws.readyState).toBe(ws.OPEN);
    // Past the stagger: the second address was never tried.
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    expect(hole.connections()).toBe(0);
  });

  it('the next one joins after the stagger', async () => {
    const hole = await blackHole(V4);
    await good(V6);
    const started = Date.now();
    const { address } = await dial([V4, V6], { staggerMs: 100 }).opened;
    expect(address).toBe(V6);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    // The losing attempt is let go.
    expect(hole.connections()).toBe(1);
    await expect.poll(() => hole.closed(), { timeout: 500 }).toBe(1);
  });

  it('a fast failure moves on at once', async () => {
    await hangsUp(V4);
    await good(V6);
    const started = Date.now();
    const { address } = await dial([V4, V6], { staggerMs: 5_000 }).opened;
    expect(address).toBe(V6);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('an address no URL can carry is skipped at once', async () => {
    await good(V4);
    const started = Date.now();
    const { address } = await dial(['a/b', V4], { staggerMs: 5_000 }).opened;
    expect(address).toBe(V4);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('refused ends the dial', async () => {
    const hole = await blackHole(V6);
    // Refused only once the black hole's attempt is under way.
    await refusingMachine(V4, hole.connected);
    const started = Date.now();
    const err: unknown = await dial([V4, V6], { staggerMs: 0, timeoutMs: 5_000 }).opened.catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LinkError);
    expect(err).toMatchObject({ kind: 'refused', status: 403 });
    expect(Date.now() - started).toBeLessThan(2_000);
    // The other attempt is cancelled.
    await expect.poll(() => hole.closed(), { timeout: 500 }).toBe(1);
  });

  it('pin beats unreachable, in either order', async () => {
    // V6 hangs up at once: a failure that comes fast, without a refused connect.
    await hangsUp(V6);
    const impostor = await otherCertificate(V4);
    await expect(dial([V4, V6], { staggerMs: 0 }).opened).rejects.toMatchObject({ kind: 'pin' });
    await expect(dial([V6, V4], { staggerMs: 0 }).opened).rejects.toMatchObject({ kind: 'pin' });
    // The token never went to the other certificate.
    expect(impostor.upgradeRequests()).toEqual([]);
  });

  it('is bounded by timeoutMs from the first start', async () => {
    const holes = [await blackHole(V4), await blackHole(V6)];
    const started = Date.now();
    const err: unknown = await dial([V4, V6], { timeoutMs: 600, staggerMs: 100 }).opened.catch(
      (e: unknown) => e,
    );
    const took = Date.now() - started;
    expect(err).toBeInstanceOf(LinkError);
    expect(err).toMatchObject({ kind: 'unreachable' });
    expect(took).toBeGreaterThanOrEqual(550);
    expect(took).toBeLessThan(1_000);
    for (const hole of holes) {
      expect(hole.connections()).toBe(1);
      await expect.poll(() => hole.closed(), { timeout: 500 }).toBe(1);
    }
  });

  it('a late loser is closed', async () => {
    const machines: Record<string, FakeMachine> = { [V4]: await good(V4), [V6]: await good(V6) };
    const { ws, address } = await dial([V4, V6], { staggerMs: 0 }).opened;
    const winner = machines[address]!;
    const loser = machines[address === V4 ? V6 : V4]!;
    expect(ws.readyState).toBe(ws.OPEN);
    // Whatever stage the other attempt reached, it is closed, and the winner stays up.
    await expect.poll(() => loser.connections() - loser.disconnections(), { timeout: 500 }).toBe(0);
    expect(loser.closed()).toBe(loser.upgradeRequests().length);
    expect(winner.connections() - winner.disconnections()).toBe(1);
    expect(ws.readyState).toBe(ws.OPEN);
  });

  it('cancel lets every attempt go and rejects unreachable', async () => {
    const holes = [await blackHole(V4), await blackHole(V6)];
    const link = dial([V4, V6], { staggerMs: 0, timeoutMs: 5_000 });
    await Promise.all(holes.map((h) => h.connected));
    link.cancel();
    const err: unknown = await link.opened.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinkError);
    expect(err).toMatchObject({ kind: 'unreachable' });
    for (const hole of holes) await expect.poll(() => hole.closed(), { timeout: 500 }).toBe(1);
  });

  it('rejects unreachable when there is no address at all', async () => {
    await expect(dial([]).opened).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('hands over the frames that came with the handshake', async () => {
    // A listener that writes its first frame together with the 101: the
    // caller attaching in the `opened` continuation still gets it.
    const server = createHttpsServer({ key: wobble.keyPem, cert: wobble.certPem });
    server.on('upgrade', (req, socket: Socket) => {
      const accept = createHash('sha1')
        .update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        Buffer.concat([
          Buffer.from(
            'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
              `Sec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: threadgarden-device.test\r\n\r\n`,
          ),
          Buffer.from([0x81, 5]),
          Buffer.from('hello'),
        ]),
      );
    });
    await listen(server, port, V4);
    cleanup.push(() => {
      server.closeAllConnections();
      return closeServer(server);
    });
    const { ws } = await dial([V4]).opened;
    const first = await new Promise<string>((resolve) =>
      ws.once('message', (data) => resolve(String(data))),
    );
    expect(first).toBe('hello');
  });
});
