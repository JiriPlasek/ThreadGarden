import {
  CODEX_CATALOG_MAX_DETAIL,
  CODEX_CATALOG_MAX_ITEMS,
  CODEX_CATALOG_MAX_NAME,
  type CodexCatalogKind,
  type CodexCatalogResult,
} from '@threadgarden/protocol';
import type { CodexConnection } from './codex-client.js';
import { rec, str, type Rec } from './codex-events.js';

// Only display names cross the boundary. Descriptions, commands, hook matchers,
// plugin IDs, URLs, paths and diagnostics can all contain private information.
const nameOf = (value: unknown): string => {
  const name = str(value).trim();
  return name.length <= CODEX_CATALOG_MAX_NAME &&
    /^[\p{L}\p{N}_][\p{L}\p{M}\p{N} _.'’()+&-]*$/u.test(name) &&
    !/\b(?:www\.|sk-|gh[pousr]_|github_pat_|bearer |eyJ\w+\.)/i.test(name)
    ? name
    : '';
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const state = (row: Rec) => (row.enabled === true ? 'Enabled' : 'Disabled');
const hookEvents = new Set([
  'preModelRequest',
  'postModelRequest',
  'preToolUse',
  'permissionRequest',
  'postToolUse',
  'preCompact',
  'postCompact',
  'sessionStart',
  'sessionEnd',
  'userPromptSubmit',
  'subagentStart',
  'subagentStop',
  'stop',
  'interrupt',
]);
const hookSources = new Set([
  'system',
  'user',
  'project',
  'mdm',
  'sessionFlags',
  'plugin',
  'cloudRequirements',
  'cloudManagedConfig',
  'legacyManagedConfigFile',
  'legacyManagedConfigMdm',
]);
const trust = new Set(['managed', 'untrusted', 'trusted', 'modified']);
const connection = new Map([
  ['connected', 'Connected'],
  ['starting', 'Starting'],
  ['notStarted', 'Not started'],
  ['authenticationRequired', 'Sign-in required'],
  ['failed', 'Failed'],
  ['cancelled', 'Cancelled'],
  ['disabled', 'Disabled'],
]);

/** Project a live thread's native catalog onto a small, read-only display list. */
export const readCodexCatalog = async (
  client: CodexConnection,
  threadId: string,
  cwd: string,
  kind: CodexCatalogKind,
): Promise<CodexCatalogResult> => {
  const result: CodexCatalogResult = { items: [], truncated: false };
  const add = (name: string, detail: string): boolean => {
    if (!name || result.items.length >= CODEX_CATALOG_MAX_ITEMS) {
      result.truncated = true;
      return result.items.length < CODEX_CATALOG_MAX_ITEMS;
    }
    result.items.push({ name, detail });
    return true;
  };
  if (kind === 'plugins') {
    // plugin/list is scoped by working folder, not thread id.
    const reply = await client.request('plugin/list', { cwds: [cwd], forceRefetch: false });
    for (const market of list(reply.marketplaces)) {
      for (const value of list(rec(market).plugins)) {
        const plugin = rec(value);
        if (plugin.installed !== true) continue;
        const name = nameOf(rec(plugin.interface).displayName) || nameOf(plugin.name);
        if (!add(name, state(plugin))) return result;
      }
    }
    return result;
  }
  if (kind === 'hooks') {
    const reply = await client.request('hooks/list', { threadId });
    for (const entry of list(reply.data)) {
      for (const value of list(rec(entry).hooks)) {
        const hook = rec(value);
        const event = str(hook.eventName);
        const source = str(hook.source);
        const status = str(hook.trustStatus);
        const detail = [state(hook)];
        if (hookSources.has(source)) detail.push(source);
        if (trust.has(status)) detail.push(status);
        if (!add(hookEvents.has(event) ? event : 'Hook', detail.join(' · '))) return result;
      }
    }
    return result;
  }

  const apps = kind === 'apps';
  const seen = new Set<string>();
  let cursor: string | undefined;
  // Bound requests even if every app is inaccessible or a cursor repeats.
  for (let page = 0; page < 5; page++) {
    const scope = { threadId, limit: 100, ...(cursor ? { cursor } : {}) };
    const reply = apps
      ? await client.request('app/list', { ...scope, forceRefetch: false })
      : await client.request('mcpServerStatus/list', { ...scope, detail: 'toolsAndAuthOnly' });
    for (const value of list(reply.data)) {
      const row = rec(value);
      if (apps) {
        if (
          row.isAccessible === true &&
          row.isEnabled === true &&
          !add(nameOf(row.name), 'Enabled')
        )
          return result;
        continue;
      }
      let detail = connection.get(str(row.runtimeStatus)) ?? '';
      const tools = rec(row.tools);
      for (const key of Object.keys(tools)) {
        const name = nameOf(rec(tools[key]).name ?? key);
        if (!name) {
          result.truncated = true;
          continue;
        }
        const next = detail ? detail + ' · ' + name : name;
        if (next.length > CODEX_CATALOG_MAX_DETAIL) {
          result.truncated = true;
          break;
        }
        detail = next;
      }
      if (!add(nameOf(row.name), detail || 'No tools listed')) return result;
    }
    cursor = str(reply.nextCursor);
    if (!cursor) return result;
    if (seen.has(cursor) || result.items.length >= CODEX_CATALOG_MAX_ITEMS) break;
    seen.add(cursor);
  }
  return { ...result, truncated: true };
};
