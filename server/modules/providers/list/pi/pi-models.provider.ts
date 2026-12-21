import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';

/**
 * Curated pi catalog shipped as immutable CloudCLI defaults.
 *
 * pi routes by `<providerID>/<modelID>` exactly like OpenCode, but Phase 1 has
 * no `pi models`-style discovery to read a live registry from, so this list is
 * the curated intersection of the providers pi can address: Anthropic, the
 * Z.ai Coding CN gateway, and OpenAI. Every entry declares an empty effort list
 * until pi exposes per-model reasoning levels through its CLI.
 *
 * The default mirrors the frontend fallback in `useChatProviderState` so both
 * layers agree on what a fresh pi session runs with.
 */
export const PI_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'anthropic/claude-sonnet-4-5', label: 'Claude Sonnet 4.5', description: 'Anthropic', effort: { values: [] } },
    { value: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', description: 'Anthropic', effort: { values: [] } },
    { value: 'anthropic/claude-haiku-4-5', label: 'Claude Haiku 4.5', description: 'Anthropic', effort: { values: [] } },
    { value: 'anthropic/claude-haiku-3-5', label: 'Claude Haiku 3.5', description: 'Anthropic', effort: { values: [] } },
    { value: 'anthropic/claude-opus-4-5', label: 'Claude Opus 4.5', description: 'Anthropic', effort: { values: [] } },
    { value: 'anthropic/claude-opus-4-1', label: 'Claude Opus 4.1', description: 'Anthropic', effort: { values: [] } },
    { value: 'zai-coding-cn/glm-5.3', label: 'GLM 5.3', description: 'Z.ai Coding CN', effort: { values: [] } },
    { value: 'zai-coding-cn/glm-5.3-flash', label: 'GLM 5.3 Flash', description: 'Z.ai Coding CN', effort: { values: [] } },
    { value: 'zai-coding-cn/glm-5.2', label: 'GLM 5.2', description: 'Z.ai Coding CN', effort: { values: [] } },
    // pi's catalog has no bare `gpt-5.6` — the 5.6 generation ships as
    // luna/sol/terra tiers (sol is the flagship), so only concrete ids are
    // listed. Verified against the pi 0.85.1 model catalog.
    { value: 'openai/gpt-5.6-sol', label: 'GPT-5.6 Sol', description: 'OpenAI', effort: { values: [] } },
    { value: 'openai/gpt-5.4', label: 'GPT-5.4', description: 'OpenAI', effort: { values: [] } },
    { value: 'openai/gpt-5.4-mini', label: 'GPT-5.4 mini', description: 'OpenAI', effort: { values: [] } },
  ],
  DEFAULT: 'anthropic/claude-sonnet-4',
};

type PiConfiguredModel = { id?: unknown; name?: unknown };
type PiModelsFile = { providers?: Record<string, { models?: PiConfiguredModel[] }> };
type PiSettingsFile = { defaultProvider?: unknown; defaultModel?: unknown };

/** pi's own config folder: `PI_CODING_AGENT_DIR` when set, else `~/.pi/agent`. */
const defaultPiAgentDir = (): string => process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');

const readJsonFile = async <T>(filePath: string): Promise<T | undefined> => {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
};

/**
 * Builds the model catalog from the custom providers in pi's own `models.json`
 * (for example a gateway provider whose models are the only ones its key can
 * reach), each as `<provider>/<model id>` — the form `pi --model` accepts, even
 * when the model id itself contains a slash. The default is pi's own
 * `defaultProvider`/`defaultModel` from `settings.json` when it is listed, else
 * the first model. Returns undefined when no custom models are configured, so
 * the caller falls back to the curated catalog.
 */
export async function readConfiguredPiModels(agentDir: string): Promise<ProviderModelsDefinition | undefined> {
  const modelsFile = await readJsonFile<PiModelsFile>(path.join(agentDir, 'models.json'));
  const options: ProviderModelsDefinition['OPTIONS'] = [];
  for (const [providerId, provider] of Object.entries(modelsFile?.providers ?? {})) {
    for (const model of provider?.models ?? []) {
      if (typeof model?.id !== 'string' || !model.id) {
        continue;
      }
      options.push({
        value: `${providerId}/${model.id}`,
        label: typeof model.name === 'string' && model.name ? model.name : model.id,
        description: providerId,
        effort: { values: [] },
      });
    }
  }
  if (options.length === 0) {
    return undefined;
  }

  const settings = await readJsonFile<PiSettingsFile>(path.join(agentDir, 'settings.json'));
  const settingsDefault = typeof settings?.defaultProvider === 'string' && typeof settings?.defaultModel === 'string'
    ? `${settings.defaultProvider}/${settings.defaultModel}`
    : undefined;
  const DEFAULT = options.some((option) => option.value === settingsDefault) ? settingsDefault! : options[0].value;
  return { OPTIONS: options, DEFAULT };
}

/**
 * Provider registry model adapter for pi: the models pi itself is configured
 * with on this machine (`models.json`), or the curated catalog when it has none.
 * The config is read on every request, so edits to it show without a restart.
 */
export class PiProviderModels implements IProviderModels {
  constructor(private readonly options: { agentDir?: string } = {}) {}

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return (await readConfiguredPiModels(this.options.agentDir ?? defaultPiAgentDir())) ?? PI_PREDEFINED_MODELS;
  }

  async getCurrentActiveModel(_sessionId?: string): Promise<ProviderCurrentActiveModel> {
    // Phase 1: pi's per-session model lives in the JSONL transcript, which the
    // sessions facet already surfaces; the registry answers with the catalog's
    // default instead of reading runtime state.
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
