/** Isolated title requests follow Codex's own temporary_structured_request.rs (v0.171). */
import type { ModelInfo, OneShotOptions } from './adapter.js';
import { initializeCodex, type CodexConnection, type ConnectCodex } from './codex-client.js';
import { rec, str } from './codex-events.js';
import { codexModel } from './providers.js';

const disabledFeatures = [
  'apps',
  'code_mode',
  'code_mode_only',
  'context_management',
  'current_time_reminder',
  'deferred_executor',
  'enable_fanout',
  'goals',
  'hooks',
  'image_generation',
  'memories',
  'multi_agent',
  'multi_agent_v2',
  'plugins',
  'request_permissions_tool',
  'shell_snapshot',
  'shell_tool',
  'standalone_web_search',
  'token_budget',
  'tool_suggest',
  'unified_exec',
  'view_image',
];

/** Codex's reasoning levels, lowest first. */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
/**
 * How Codex's catalog describes its models for quick, cheap work ("Fast and
 * affordable model for easier tasks", "Cheaper, faster ..."): both a speed and
 * a cost word. The catalog has no flag for it, so the words, or a `mini` in
 * the model's id, are what there is; a catalog without such a model keeps the
 * chat's own.
 */
const FAST_WORD = /\b(fast|faster|fastest|quick|quicker|quickest)\b/i;
const CHEAP_WORD =
  /\b(cheap|cheaper|cheapest|affordable|inexpensive|low[- ]cost|lightweight|easier|simpler)\b/i;
const MINI_ID = /(^|[-_.:/])mini($|[-_.])/i;
const OLDER_MODEL = /\b(legacy|previous generation|deprecated|older)\b/i;

const isFastModel = (m: ModelInfo): boolean =>
  (FAST_WORD.test(m.description) && CHEAP_WORD.test(m.description)) ||
  MINI_ID.test(m.value.replace(/^codex:/, ''));

/** Whether a provider id is OpenAI's own, whose models Codex's catalog lists. */
export const isOpenAiProvider = (provider: string | undefined): boolean =>
  !provider || provider === 'openai';

/**
 * The model and reasoning effort for a quick Codex request (`fast`): the
 * catalog's fast model, the newest first, when the chat uses OpenAI's own
 * provider (another provider's models are not in that catalog); else the
 * chat's model. The effort is the lowest the model offers; none is named when
 * the catalog doesn't say, rather than one the model may refuse. On another
 * provider only the chat's own model, named, is looked up: the catalog's
 * default is OpenAI's, whose levels say nothing of that provider's default.
 */
export const fastCodexChoice = (
  models: ModelInfo[],
  chatModel: string,
  openaiProvider: boolean,
): { model: string; effort?: string } => {
  const fast = openaiProvider ? models.filter(isFastModel) : [];
  const picked = fast.find((m) => !OLDER_MODEL.test(m.description)) ?? fast[0];
  const model = picked?.value ?? chatModel;
  const info =
    picked ??
    models.find((m) => m.value === chatModel) ??
    (openaiProvider && chatModel === 'codex:default' ? models.find((m) => m.isDefault) : undefined);
  const levels = info?.supportedEffortLevels ?? [];
  const effort = EFFORT_ORDER.find((e) => levels.includes(e));
  return { model, ...(effort ? { effort } : {}) };
};

export const codexOneShot = async (
  options: OneShotOptions,
  connect: ConnectCodex,
  modelProvider?: string,
  /** The catalog (`readCodexModels`), for `fast`. */
  models?: (client: CodexConnection) => Promise<ModelInfo[]>,
): Promise<string> => {
  options.signal.throwIfAborted();
  let threadId: string | undefined;
  let answer = '';
  let resolve!: (value: string) => void;
  let reject!: (error: unknown) => void;
  const completed = new Promise<string>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  // An exit or abort may arrive before initialization has finished.
  void completed.catch(() => {});
  const client = connect(
    options.env,
    (message) => {
      if (message.id !== undefined && message.method) {
        client.reject(message.id, 'Tools are disabled for title generation');
        reject(new Error('Codex requested a tool during title generation'));
        return;
      }
      const p = message.params ?? {};
      if (p.threadId && p.threadId !== threadId) return;
      if (message.method === 'item/completed' && rec(p.item).type === 'agentMessage')
        answer = str(rec(p.item).text);
      if (message.method === 'turn/completed') {
        if (rec(p.turn).status !== 'completed') reject(new Error('Codex title generation failed'));
        else resolve(answer);
      }
    },
    reject,
  );
  const abort = () => {
    reject(options.signal.reason);
    client.close();
  };
  options.signal.addEventListener('abort', abort, { once: true });
  try {
    options.signal.throwIfAborted();
    await initializeCodex(client);
    const effective = await client.request('config/read', {
      includeLayers: false,
      cwd: options.cwd,
    });
    if (
      !effective.config ||
      typeof effective.config !== 'object' ||
      Array.isArray(effective.config)
    )
      throw new Error('Codex returned no effective configuration');
    const servers = Object.fromEntries(
      Object.keys(rec(rec(effective.config).mcp_servers)).map((name) => [name, { enabled: false }]),
    );
    const config = {
      ...Object.fromEntries(disabledFeatures.map((feature) => [`features.${feature}`, false])),
      'cloud.skills.enabled': false,
      'skills.include_instructions': false,
      'tools.experimental_request_user_input.enabled': false,
      'tools.update_plan.enabled': false,
      web_search: 'disabled',
      project_doc_max_bytes: 0,
      mcp_servers: servers,
    };
    // A catalog that can't be read leaves the chat's model, at the configuration's effort.
    // A chat without a recorded provider runs on the configuration's.
    const provider = modelProvider ?? (str(rec(effective.config).model_provider) || undefined);
    const choice =
      options.fast && models
        ? fastCodexChoice(
            await models(client).catch(() => []),
            options.model,
            isOpenAiProvider(provider),
          )
        : { model: options.model };
    options.signal.throwIfAborted();
    const result = await client.request('thread/start', {
      cwd: options.cwd,
      ...(codexModel(choice.model) ? { model: codexModel(choice.model) } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      baseInstructions: options.systemPrompt,
      developerInstructions: '',
      approvalPolicy: 'never',
      permissions: ':read-only',
      runtimeWorkspaceRoots: [],
      ephemeral: true,
      threadSource: 'thread_title',
      environments: [],
      dynamicTools: [],
      selectedCapabilityRoots: [],
      config,
    });
    if (rec(result.sandbox).type !== 'readOnly')
      throw new Error('Codex title thread did not start with read-only permissions');
    threadId = str(rec(result.thread).id);
    if (!threadId) throw new Error('Codex returned no title thread id');
    options.signal.throwIfAborted();
    await client.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: options.prompt, text_elements: [] }],
      ...(choice.effort ? { effort: choice.effort } : {}),
      permissions: ':read-only',
      runtimeWorkspaceRoots: [],
    });
    return await completed;
  } finally {
    options.signal.removeEventListener('abort', abort);
    client.close();
  }
};
