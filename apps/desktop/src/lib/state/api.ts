import type { ServiceClient } from '../service/client';

/**
 * The slice of the service client the state modules use (a fake in tests).
 * `hello`: the machine's last hello (its capabilities); absent when not known.
 */
export type Api = Pick<
  ServiceClient,
  'request' | 'on' | 'onReconnect' | 'onOpen' | 'onStatus' | 'status'
> &
  Partial<Pick<ServiceClient, 'hello'>>;

/** Fire-and-forget request whose failure is expected to be retried later (e.g. after reconnect). */
export const quietly = (p: Promise<unknown>): void => {
  p.catch(() => {});
};
