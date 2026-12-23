/**
 * v1.2 C1, Ruling R33: the title query loads no settings (`settingSources: []`),
 * so it is skipped whenever the user, project or local settings could route a
 * session elsewhere (gateway, Bedrock/Vertex, a key helper…).
 */
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoutingSettingsCheck, routingSettingsPaths } from '../../src/chat/title-routing.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'threadgarden-routing-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const write = async (path: string, text: string) => {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text);
};

describe('routingSettingsPaths', () => {
  it('lists the user settings and the chat folder’s project and local settings', () => {
    expect(routingSettingsPaths('/cfg', '/work/p')).toEqual([
      join('/cfg', 'settings.json'),
      join('/work/p', '.claude', 'settings.json'),
      join('/work/p', '.claude', 'settings.local.json'),
    ]);
  });
});

describe('RoutingSettingsCheck', () => {
  it('lets a title through when no settings file exists or none routes elsewhere', async () => {
    const check = new RoutingSettingsCheck();
    const paths = routingSettingsPaths(join(dir, 'cfg'), join(dir, 'work'));
    expect(await check.check(paths)).toBeUndefined();
    await write(paths[0]!, '{"permissions":{"allow":[]},"model":"opus","env":{}}');
    expect(await check.check(paths)).toBeUndefined();
  });

  /** What the check says of a user settings file holding `settings`. */
  const checkUser = async (settings: unknown) => {
    const paths = routingSettingsPaths(join(dir, 'cfg'), join(dir, 'work'));
    await write(paths[0]!, JSON.stringify(settings));
    return { file: paths[0]!, reason: await new RoutingSettingsCheck().check(paths) };
  };

  it.each([
    'apiKeyHelper',
    'awsAuthRefresh',
    'awsCredentialExport',
    'customHeadersHelper',
    'forceLoginGatewayUrl',
    'gcpAuthRefresh',
    'modelOverrides',
    'otelHeadersHelper',
    'proxyAuthHelper',
  ])('skips when a settings file sets %s', async (key) => {
    const { file, reason } = await checkUser({ [key]: 'x' });
    expect(reason).toBe(`${file} sets ${key}`);
  });

  // The names are Claude Code's documented ones (code.claude.com/docs/en/env-vars) and its SDKs'.
  it.each([
    // Where a request goes, and what is sent along.
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_CUSTOM_HEADERS',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_A_LATER_PROVIDER',
    'CLAUDE_CODE_ATTRIBUTION_HEADER',
    'CLAUDE_CODE_EXTRA_BODY',
    'CLOUD_ML_REGION',
    'VERTEX_REGION_CLAUDE_HAIKU_4_5',
    // The account it is made with.
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
    'CLAUDE_CONFIG_DIR',
    'HOME',
    'AWS_PROFILE',
    'AZURE_CLIENT_ID',
    'GOOGLE_APPLICATION_CREDENTIALS',
    // The connection.
    'HTTPS_PROXY',
    'http_proxy',
    'NO_PROXY',
    'CLAUDE_CODE_PROXY_RESOLVES_HOSTS',
    'CLAUDE_CODE_CERT_STORE',
    'CLAUDE_CODE_CLIENT_KEY',
    'NODE_EXTRA_CA_CERTS',
    'NODE_OPTIONS',
    'NODE_TLS_REJECT_UNAUTHORIZED',
    'SSL_CERT_FILE',
    // What is reported about it, and opting out of that.
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'BETA_TRACING_ENDPOINT',
    'CLAUDE_CODE_ENABLE_TELEMETRY',
    'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    'CLAUDE_CODE_DISABLE_FEATURE_FLAGS',
    'DISABLE_TELEMETRY',
    'DO_NOT_TRACK',
  ])('skips when env sets %s, and names it without its value', async (name) => {
    const { file, reason } = await checkUser({ env: { EDITOR: 'vim', [name]: 'secret' } });
    expect(reason).toBe(`${file} sets env.${name}`);
  });

  it.each([
    'pnpm_config_verify_deps_before_run',
    'EDITOR',
    'NODE_ENV',
    'GOPROXY',
    // Another tool's address or key.
    'DATABASE_URL',
    'GITHUB_TOKEN',
    'NEXT_TELEMETRY_DISABLED',
    // Claude Code's own, about tools, limits and looks.
    'BASH_DEFAULT_TIMEOUT_MS',
    'DISABLE_AUTOUPDATER',
    'MAX_THINKING_TOKENS',
    'MCP_TIMEOUT',
    'CLAUDE_CODE_DISABLE_TERMINAL_TITLE',
    'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS',
    'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
    'CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY',
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'CLAUDE_CODE_USE_POWERSHELL_TOOL',
  ])('lets a title through when env sets only %s', async (name) => {
    expect((await checkUser({ env: { [name]: '1' } })).reason).toBeUndefined();
  });

  it('counts a routing variable set to nothing: it cancels the one the shell exported', async () => {
    const { reason } = await checkUser({ env: { ANTHROPIC_BASE_URL: '' } });
    expect(reason).toMatch(/sets env\.ANTHROPIC_BASE_URL$/);
  });

  it('skips when env is no object: what it means to set is unknown', async () => {
    const { file, reason } = await checkUser({ env: 'ANTHROPIC_BASE_URL=https://gw' });
    expect(reason).toBe(`${file} sets env`);
  });

  it('checks the project and local settings of the chat’s folder too', async () => {
    const check = new RoutingSettingsCheck();
    const paths = routingSettingsPaths(join(dir, 'cfg'), join(dir, 'work'));
    await write(paths[2]!, '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}');
    expect(await check.check(paths)).toMatch(/settings\.local\.json sets env/);
    await rm(paths[2]!);
    await write(paths[1]!, '{"apiKeyHelper":"x"}');
    expect(await check.check(paths)).toMatch(/settings\.json sets apiKeyHelper/);
  });

  it('treats a file that is not a JSON object as a reason to skip', async () => {
    const check = new RoutingSettingsCheck();
    const paths = routingSettingsPaths(join(dir, 'cfg'), join(dir, 'work'));
    await write(paths[0]!, '{"env": ');
    expect(await check.check(paths)).toMatch(/not valid JSON/);
    await write(paths[0]!, '[1, 2]');
    expect(await check.check(paths)).toMatch(/not valid JSON/);
    // A byte-order mark is fine.
    await write(paths[0]!, '\uFEFF{"model":"opus"}');
    expect(await check.check(paths)).toBeUndefined();
  });

  it('reads a file again only when it changed (stat only otherwise), never writing', async () => {
    const reads = vi.fn(async (p: string) =>
      (await import('node:fs/promises')).readFile(p, 'utf8'),
    );
    const check = new RoutingSettingsCheck({ readFile: reads });
    const paths = routingSettingsPaths(join(dir, 'cfg'), join(dir, 'work'));
    await write(paths[0]!, '{"model":"opus"}');
    const before = await stat(paths[0]!);
    expect(await check.check(paths)).toBeUndefined();
    expect(await check.check(paths)).toBeUndefined();
    expect(reads).toHaveBeenCalledTimes(1);
    await writeFile(paths[0]!, '{"env":{"HTTPS_PROXY":"http://proxy"}}');
    const later = new Date(before.mtimeMs + 5_000);
    await utimes(paths[0]!, later, later);
    expect(await check.check(paths)).toMatch(/sets env/);
    expect(reads).toHaveBeenCalledTimes(2);
    // The file was only read: its time is the one set above.
    // (Within a millisecond: some file systems hand the time back as e.g. …980.999.)
    expect((await stat(paths[0]!)).mtimeMs).toBeCloseTo(later.getTime(), 0);
  });
});
