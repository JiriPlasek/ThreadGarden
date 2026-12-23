/**
 * v1.2 C1, Ruling R33: the title query runs with `settingSources: []` (no
 * settings files, hooks or CLAUDE.md), while the user's sessions load the
 * user, project and local settings. Those settings can route requests:
 * variables of an `env` block (a gateway's `ANTHROPIC_BASE_URL`, Bedrock/Vertex
 * switches, proxies) or credential helpers. When any of them is set, a title
 * query could go around the provider the user chose, so it is not sent at all.
 * Any other variable (a package manager's setting, a timeout) changes nothing
 * about the query and does not stop it. Topics and Yap follow the same check.
 *
 * The files are only read (never written); a file is read again only when
 * its modification time or size changed. A missing file routes nothing; a
 * file that cannot be read as a JSON object counts as routing (skip).
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** Settings keys that can change where or how a session's requests go (`env`: `ROUTING_ENV`). */
const ROUTING_KEYS = [
  'apiKeyHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'customHeadersHelper',
  'forceLoginGatewayUrl',
  'gcpAuthRefresh',
  'modelOverrides',
  'otelHeadersHelper',
  'proxyAuthHelper',
] as const;

/**
 * The variables of an `env` block that can do the same. By family, so a later
 * name in one counts too. Claude Code has hundreds of its own, most of them
 * about tools, limits and looks: there, a word of the name decides.
 */
const ROUTING_ENV: readonly RegExp[] = [
  // Where a request goes, and what is sent along.
  /^(ANTHROPIC|CLOUD_ML|VERTEX)_\w+$/i,
  /^CLAUDE_CODE_USE_(?!POWERSHELL_TOOL$)\w+$/i,
  /^CLAUDE_(\w+_)?(BEDROCK|BODIES|BODY|FOUNDRY|GATEWAY|HEADERS?|MANTLE|PROVIDER|URL|VERTEX)(_\w+)?$/i,
  // The account it is made with, and where its sign-in is kept.
  /^(AWS|AZURE|CLOUDSDK|GCLOUD|GCP|GOOGLE)_\w+$/i,
  /^CLAUDE_(\w+_)?(ACCOUNT|AUTH|AWS|CREDENTIALS?|CREDS?|GOOGLE|KEY|OAUTH|ORGANIZATION|TOKEN)(_\w+)?$/i,
  /^(CLAUDE_(\w+_)?CONFIG_DIR|HOME|USERPROFILE)$/i,
  // The connection.
  /^(\w+_)?PROXY$/i,
  /^CLAUDE_(\w+_)?(CERT|MTLS|PROXY)(_\w+)?$/i,
  /^(NODE_(EXTRA_CA_CERTS|OPTIONS|TLS_\w+|USE_\w+)|SSL_CERT_(DIR|FILE))$/i,
  // What is reported about it, and opting out of that.
  /^OTEL_\w+$/i,
  /^CLAUDE_(\w+_)?(FEATURE_FLAGS|OTEL|TELEMETRY|TRAFFIC)(_\w+)?$/i,
  /^(BETA_TRACING_ENDPOINT|DISABLE_(ERROR_REPORTING|GROWTHBOOK|TELEMETRY)|DO_NOT_TRACK)$/i,
  /^ENABLE_(BETA_TRACING|ENHANCED_TELEMETRY)_\w+$/i,
];

/** The settings files a session in `cwd` loads: user, project, local. */
export const routingSettingsPaths = (claudeConfigDir: string, cwd: string): string[] => [
  join(claudeConfigDir, 'settings.json'),
  join(cwd, '.claude', 'settings.json'),
  join(cwd, '.claude', 'settings.local.json'),
];

type FsDeps = {
  stat: (path: string) => Promise<{ mtimeMs: number; size: number }>;
  readFile: (path: string) => Promise<string>;
};

const nodeFs: FsDeps = {
  stat: (p) => stat(p),
  readFile: (p) => readFile(p, 'utf8'),
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A value that sets something: not absent, null, '' or an empty object. */
const isSet = (v: unknown): boolean =>
  v !== undefined && v !== null && v !== '' && !(isRecord(v) && Object.keys(v).length === 0);

/** The setting that can route requests, by the name it has in the file; never its value. */
const routingSetting = (json: Record<string, unknown>): string | undefined => {
  const key = ROUTING_KEYS.find((k) => isSet(json[k]));
  if (key !== undefined) return key;
  if (!isRecord(json.env)) return isSet(json.env) ? 'env' : undefined;
  // One set to '' counts: it cancels what the shell exported, and the query would still follow that.
  const name = Object.keys(json.env).find((n) => ROUTING_ENV.some((r) => r.test(n)));
  return name === undefined ? undefined : `env.${name}`;
};

const missing = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

export class RoutingSettingsCheck {
  private readonly fs: FsDeps;
  /** Per file: its `mtime:size` when last read, and what it said. */
  private readonly cache = new Map<string, { key: string; reason: string | undefined }>();

  constructor(fs: Partial<FsDeps> = {}) {
    this.fs = { ...nodeFs, ...fs };
  }

  /** Why a title query could route differently from the sessions, else undefined. */
  async check(paths: readonly string[]): Promise<string | undefined> {
    for (const p of paths) {
      const reason = await this.one(p);
      if (reason) return reason;
    }
    return undefined;
  }

  private async one(path: string): Promise<string | undefined> {
    let st: { mtimeMs: number; size: number };
    try {
      st = await this.fs.stat(path);
    } catch (err) {
      if (missing(err)) return undefined;
      return `${path} could not be read`;
    }
    const key = `${st.mtimeMs}:${st.size}`;
    const hit = this.cache.get(path);
    if (hit?.key === key) return hit.reason;
    let reason: string | undefined;
    try {
      const json: unknown = JSON.parse((await this.fs.readFile(path)).replace(/^\uFEFF/, ''));
      if (!isRecord(json)) throw new Error('not an object');
      const setting = routingSetting(json);
      reason = setting === undefined ? undefined : `${path} sets ${setting}`;
    } catch {
      reason = `${path} is not valid JSON settings`;
    }
    this.cache.set(path, { key, reason });
    return reason;
  }
}
