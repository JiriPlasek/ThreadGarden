/**
 * WebSocket client for the local Threadgarden service: request/response by id,
 * typed events, reconnect with backoff and a hook for resync after reconnect
 * (spec §4.5). Protocol version mismatch makes the client `incompatible`.
 */
import {
  YAP_TIMEOUT_MS,
  MAX_REQUEST_BYTES,
  PROTOCOL_VERSION,
  type EventData,
  type EventName,
  type MethodName,
  type Params,
  type Result,
} from '@threadgarden/protocol';

/**
 * `closed`: ended by `close()` or by `onClose` returning 'stop'; `connect` revives it.
 * With `dropGraceMs`, `open` also covers a drop still within its grace.
 */
export type ClientStatus = 'connecting' | 'open' | 'reconnecting' | 'incompatible' | 'closed';

/**
 * Rejection of a request; `code` is a protocol error code or DISCONNECTED /
 * TIMEOUT / INCOMPATIBLE / TOO_LARGE.
 */
export class RequestError extends Error {
  /** Refused before anything went to the service: it never saw the request. */
  readonly unsent: boolean;

  constructor(
    readonly code: string,
    message: string,
    o: { unsent?: boolean } = {},
  ) {
    super(message);
    this.name = 'RequestError';
    this.unsent = o.unsent ?? false;
  }
}

/** What a request to a method machine `name`'s (older) service lacks says. */
export const notSupportedText = (name: string): string =>
  `Not supported on ${name}. Update Threadgarden there.`;

export type ClientOptions = {
  WebSocketImpl?: typeof WebSocket;
  requestTimeoutMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  /** Which `hello` protocol versions to accept; default: exactly ours (a local service). */
  acceptProtocol?: (v: number) => boolean;
  /**
   * Asked with the close code of every socket that closes (not after `close()`);
   * `'stop'` ends the reconnecting until `connect` is called again. Default `'retry'`.
   */
  onClose?: (code: number) => 'retry' | 'stop';
  /**
   * Checked with every `hello` the protocol check accepted, before the client
   * counts as open; false closes it as `close()` does (no retry, no `onClose`).
   */
  acceptHello?: (hello: Result<'hello'>) => boolean;
  /**
   * The name of the machine this client talks to (a paired one). A request
   * for a method its service lacks (`METHOD_NOT_FOUND`, an older version)
   * then fails with `notSupportedText`, the code unchanged.
   */
  machineName?: () => string;
  /**
   * How long an open connection that dropped still counts as `open` while it
   * reconnects (default 0: it is `reconnecting` at once). A link that is back
   * within it changes no status; `onOpen` and `onReconnect` still run, so the
   * state resyncs without first showing the link as gone. Requests meanwhile
   * reject with `DISCONNECTED`, as they do while it is down.
   */
  dropGraceMs?: number;
};

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: RequestError) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** An older page can be read from a chat of gigabytes, on a slow machine. */
const OLDER_TIMEOUT_MS = 180_000;

export class ServiceClient {
  status: ClientStatus = 'connecting';
  /** The last successful `hello` answer (null before the first). */
  hello: Result<'hello'> | null = null;
  /**
   * The last `hello` the service answered, even one whose protocol was refused
   * (`hello` stays empty then): enough to show which version it runs.
   */
  lastHello: Result<'hello'> | null = null;

  private readonly Impl: typeof WebSocket;
  private readonly timeoutMs: number;
  private readonly minMs: number;
  private readonly maxMs: number;
  private readonly acceptProtocol: (v: number) => boolean;
  private readonly onCloseCode: (code: number) => 'retry' | 'stop';
  private readonly acceptHello: (hello: Result<'hello'>) => boolean;
  private readonly machineName: (() => string) | undefined;
  private readonly graceMs: number;
  private ws: WebSocket | null = null;
  /** `hello` succeeded on the current socket: requests go out (`status` may say `open` without it). */
  private ready = false;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private url = '';
  private token = '';
  private nextId = 1;
  private attempt = 0;
  private closed = false;
  private hasBeenOpen = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<(data: never) => void>>();
  private readonly statusListeners = new Set<(s: ClientStatus) => void>();
  private readonly openListeners = new Set<() => void | Promise<void>>();
  private readonly reconnectListeners = new Set<() => void | Promise<void>>();
  private readonly downListeners = new Set<() => void>();
  private firstConnect: { resolve: () => void; reject: (e: Error) => void } | null = null;

  constructor(opts: ClientOptions = {}) {
    this.Impl = opts.WebSocketImpl ?? WebSocket;
    this.timeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.minMs = opts.backoffMinMs ?? 250;
    this.maxMs = opts.backoffMaxMs ?? 5_000;
    this.acceptProtocol = opts.acceptProtocol ?? ((v) => v === PROTOCOL_VERSION);
    this.onCloseCode = opts.onClose ?? (() => 'retry');
    this.acceptHello = opts.acceptHello ?? (() => true);
    this.machineName = opts.machineName;
    this.graceMs = opts.dropGraceMs ?? 0;
  }

  /**
   * Resolves after the next successful `hello`; rejects with `INCOMPATIBLE` on a
   * protocol mismatch. Keeps retrying (status `connecting`) while the service is unreachable.
   * Called again (e.g. after "Restart service"), it drops the current socket and
   * switches to the given service; once connected, `onOpen` and (after an earlier
   * connection) `onReconnect` listeners run so the state resyncs.
   */
  connect = (url: string, token: string): Promise<void> => {
    this.url = url;
    this.token = token;
    this.closed = false;
    this.attempt = 0;
    clearTimeout(this.retryTimer);
    this.endGrace();
    this.ready = false;
    const old = this.ws;
    if (old) {
      this.ws = null;
      old.close();
      this.rejectAll('DISCONNECTED', 'Switching to another service');
    }
    if (this.status !== 'connecting') {
      this.setStatus(this.hasBeenOpen ? 'reconnecting' : 'connecting');
    }
    const earlier = this.firstConnect;
    return new Promise<void>((resolve, reject) => {
      this.firstConnect = {
        resolve: () => {
          earlier?.resolve();
          resolve();
        },
        reject: (e) => {
          earlier?.reject(e);
          reject(e);
        },
      };
      this.open();
    });
  };

  close = (): void => {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.endGrace();
    this.ready = false;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.rejectAll('DISCONNECTED', 'Client closed');
    this.setStatus('closed');
  };

  /**
   * Rejects with `DISCONNECTED` while the socket is down (callers retry; `unsent`
   * when it was down before the request went) and `TIMEOUT` after the request timeout.
   */
  request = <M extends MethodName>(method: M, params: Params<M>): Promise<Result<M>> => {
    if (!this.ready) {
      return Promise.reject(
        new RequestError('DISCONNECTED', 'Not connected to the service', { unsent: true }),
      );
    }
    return this.send(method, params) as Promise<Result<M>>;
  };

  on = <E extends EventName>(event: E, cb: (data: EventData<E>) => void): (() => void) => {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    const fn = cb as (data: never) => void;
    set.add(fn);
    return () => set.delete(fn);
  };

  onStatus = (cb: (s: ClientStatus) => void): (() => void) => {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  };

  /** Called after every reconnect (not the first connect), once `hello` succeeded and requests work again. */
  onReconnect = (cb: () => void | Promise<void>): (() => void) => {
    this.reconnectListeners.add(cb);
    return () => this.reconnectListeners.delete(cb);
  };

  /**
   * Called each time the socket drops or an attempt to open it fails, while the
   * client keeps retrying: not after `close()`, an `onClose` `'stop'` or an
   * incompatible service.
   */
  onDown = (cb: () => void): (() => void) => {
    this.downListeners.add(cb);
    return () => this.downListeners.delete(cb);
  };

  /** Called after every successful `hello`, including the first connect. */
  onOpen = (cb: () => void | Promise<void>): (() => void) => {
    this.openListeners.add(cb);
    return () => this.openListeners.delete(cb);
  };

  private setStatus = (s: ClientStatus): void => {
    if (this.status === s) return;
    this.status = s;
    for (const cb of this.statusListeners) cb(s);
  };

  private endGrace = (): void => {
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
  };

  private send = (method: string, params: unknown): Promise<unknown> => {
    const ws = this.ws;
    if (!ws) {
      return Promise.reject(new RequestError('DISCONNECTED', 'Not connected', { unsent: true }));
    }
    const id = this.nextId++;
    const frame = JSON.stringify({ id, method, params });
    // The service closes the connection on an oversized frame, which would lose
    // the message silently: refuse it here instead. (UTF-8 is at most 3 bytes
    // per UTF-16 unit, so only long frames need measuring.)
    const bytes =
      frame.length * 3 > MAX_REQUEST_BYTES ? new TextEncoder().encode(frame).length : frame.length;
    if (bytes > MAX_REQUEST_BYTES) {
      const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
      return Promise.reject(
        new RequestError(
          'TOO_LARGE',
          `This message is too large to send (${mb(bytes)} MB; at most ${mb(MAX_REQUEST_BYTES)} MB). Remove some images and try again.`,
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new RequestError('TIMEOUT', `${method} timed out`));
        },
        method === 'chat.yap'
          ? YAP_TIMEOUT_MS + 10_000
          : method === 'chat.older'
            ? Math.max(this.timeoutMs, OLDER_TIMEOUT_MS)
            : this.timeoutMs,
      );
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(frame);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new RequestError('DISCONNECTED', 'Send failed', { unsent: true }));
      }
    });
  };

  private rejectAll = (code: string, message: string): void => {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new RequestError(code, message));
      this.pending.delete(id);
    }
  };

  private open = (): void => {
    if (this.closed) return;
    let ws: WebSocket;
    try {
      // A pahub service (before v1.3) knows only the old prefix; its `hello`
      // then reports its older protocol, and the UI offers to restart it.
      ws = new this.Impl(this.url, [`threadgarden.${this.token}`, `pahub.${this.token}`]);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    // A machine can broadcast before answering hello, even during a brief
    // drop that still shows as open. Start replay from the pre-drop seq
    // before delivering these events, or a status can skip a missed request.
    const beforeHello: (() => void)[] = [];
    ws.onopen = () => {
      this.send('hello', {
        protocolVersion: PROTOCOL_VERSION,
        client: 'threadgarden-desktop',
      }).then(
        (r) => {
          if (this.ws !== ws) return;
          this.lastHello = r as Result<'hello'>;
          if (!this.acceptProtocol((r as { protocolVersion?: number }).protocolVersion ?? -1)) {
            return this.fail(ws);
          }
          if (!this.acceptHello(r as Result<'hello'>)) {
            this.firstConnect?.reject(new RequestError('DISCONNECTED', 'Refused the service'));
            this.firstConnect = null;
            return this.close();
          }
          this.hello = r as Result<'hello'>;
          this.attempt = 0;
          const reconnect = this.hasBeenOpen;
          this.hasBeenOpen = true;
          this.ready = true;
          // Back within the grace: its status never changed.
          this.endGrace();
          this.setStatus('open');
          this.firstConnect?.resolve();
          this.firstConnect = null;
          for (const cb of this.openListeners) void Promise.resolve(cb()).catch(() => {});
          if (reconnect) {
            for (const cb of this.reconnectListeners) void Promise.resolve(cb()).catch(() => {});
          }
          for (const deliver of beforeHello.splice(0)) deliver();
        },
        (e: unknown) => {
          // A service that refuses our protocol version answers hello with an error.
          if (this.ws !== ws || !(e instanceof RequestError)) return;
          if (e.code === 'DISCONNECTED') return; // onclose schedules the retry
          if (e.code === 'TIMEOUT') return ws.close(); // unresponsive: drop it and retry with backoff
          this.fail(ws);
        },
      );
    };
    ws.onmessage = (e: MessageEvent) => {
      if (this.ws === ws) this.onMessage(String(e.data), beforeHello);
    };
    ws.onclose = (e?: { code?: number }) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.ready = false;
      this.rejectAll('DISCONNECTED', 'Connection to the service dropped');
      if (this.closed) return;
      if (this.onCloseCode(e?.code ?? 1006) === 'stop') {
        this.closed = true;
        this.endGrace();
        this.firstConnect?.reject(new RequestError('DISCONNECTED', 'Connection closed'));
        this.firstConnect = null;
        this.setStatus('closed');
        return;
      }
      if (this.status === 'open' && this.graceMs > 0) {
        // A drop: still `open` while it reconnects, until the grace that began
        // at the drop runs out (a failed retry meanwhile does not extend it).
        this.graceTimer ??= setTimeout(() => {
          this.graceTimer = undefined;
          if (!this.ready) this.setStatus('reconnecting');
        }, this.graceMs);
      } else {
        this.setStatus(this.hasBeenOpen ? 'reconnecting' : 'connecting');
      }
      this.scheduleRetry();
    };
    ws.onerror = () => {};
  };

  private fail = (ws: WebSocket): void => {
    this.closed = true;
    this.endGrace();
    this.ready = false;
    this.ws = null;
    this.setStatus('incompatible');
    ws.close();
    this.rejectAll('DISCONNECTED', 'Incompatible service');
    this.firstConnect?.reject(new RequestError('INCOMPATIBLE', 'Incompatible protocol version'));
    this.firstConnect = null;
  };

  private requestError = ({ code, message }: { code: string; message: string }): RequestError =>
    new RequestError(
      code,
      code === 'METHOD_NOT_FOUND' && this.machineName
        ? notSupportedText(this.machineName())
        : message,
    );

  private scheduleRetry = (): void => {
    const delay = Math.min(this.maxMs, this.minMs * 2 ** this.attempt);
    this.attempt++;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(this.open, delay);
    for (const cb of this.downListeners) cb();
  };

  private onMessage = (raw: string, beforeHello: (() => void)[]): void => {
    let msg: {
      id?: number;
      event?: string;
      data?: unknown;
      result?: unknown;
      error?: { code: string; message: string };
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(this.requestError(msg.error));
      else p.resolve(msg.result);
    } else if (typeof msg.event === 'string') {
      const { event, data } = msg;
      if (
        !this.ready &&
        (event === 'chat.items' || event === 'chat.status' || event === 'chat.tasks')
      ) {
        beforeHello.push(() => this.emit(event, data));
      } else {
        this.emit(event, data);
      }
    }
  };

  private emit(event: string, data: unknown): void {
    for (const cb of this.listeners.get(event) ?? []) cb(data as never);
  }
}
