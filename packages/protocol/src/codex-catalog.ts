import { z } from 'zod';

/** Optional, read-only inventory of a live Codex chat. */
export const CODEX_CATALOG_CAPABILITY = 'codex-catalog';
export const CODEX_CATALOG_MAX_ITEMS = 200;
export const CODEX_CATALOG_MAX_NAME = 128;
export const CODEX_CATALOG_MAX_DETAIL = 512;

const kind = z.enum(['mcp', 'plugins', 'apps', 'hooks']);
export type CodexCatalogKind = z.infer<typeof kind>;
export const CodexCatalogParamsSchema = z.strictObject({ sessionId: z.string().min(1), kind });
export const CodexCatalogResultSchema = z.object({
  items: z
    .array(
      z.object({
        name: z.string().min(1).max(CODEX_CATALOG_MAX_NAME),
        detail: z.string().max(CODEX_CATALOG_MAX_DETAIL),
      }),
    )
    .max(CODEX_CATALOG_MAX_ITEMS),
  truncated: z.boolean(),
});
export type CodexCatalogResult = z.infer<typeof CodexCatalogResultSchema>;
