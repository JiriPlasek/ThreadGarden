import { CHAT_THREADS_CAPABILITY } from '@threadgarden/protocol';
import type { Api } from './api';

/** Only the visible list and its bucket counts nest. Copies and other consumers stay flat. */
export const threadListParams = (api: Api): { nest?: true } =>
  api.status === 'open' && api.hello?.machine?.capabilities.includes(CHAT_THREADS_CAPABILITY)
    ? { nest: true }
    : {};
