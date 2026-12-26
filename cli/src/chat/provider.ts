import { createProvider, type Model as PiModel } from "@earendil-works/pi-ai";
import { stream, streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import type { Model, PluginDefinition } from "@compforge/doctor-plugin";
import type { CommandContext, Profile } from "../command";
import { createModelInferenceFetch, type LlmFetch } from "./inference";
import {
  openModelAccess,
  requireInferenceModel,
  selectModel,
  type SelectedInferenceModel,
} from "../model";
import { resolveTenant } from "../terminal/tenant";
import { useLogger } from "../terminal/log";

export interface LlmConfig {
  provider: "openai" | "deepseek";
  apiKey: string;
  model: string;
  endpoint?: string;
  thinking?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  /** Host-owned transport override, used when credentials and routing stay behind an adapter. */
  fetch?: LlmFetch;
}

interface LocalModel {
  llm: LlmConfig;
  label: string;
  dispose?: () => Promise<void>;
}

function resolveConfiguredLlm(profile: Profile): LlmConfig {
  const llm = profile.llm;
  if (!llm) throw new Error("本地问答需要完整的 llm.provider/api_key/model 配置");
  const missing = ["provider", "api_key", "model"].filter(
    (key) => !llm[key as keyof typeof llm],
  );
  if (missing.length) {
    throw new Error(`本地问答需要完整的 llm.${missing.join("/")} 配置`);
  }
  if (llm.provider !== "openai" && llm.provider !== "deepseek") {
    throw new Error(`本地问答暂不支持 llm.provider=${llm.provider}（支持 openai、deepseek）`);
  }
  return {
    provider: llm.provider,
    apiKey: llm.api_key!,
    model: llm.model!,
    ...(llm.endpoint ? { endpoint: llm.endpoint } : {}),
    ...(llm.thinking !== undefined ? { thinking: llm.thinking } : {}),
    contextWindow: llm.context_window,
    maxTokens: llm.max_tokens,
  };
}

export async function resolveLocalModel(
  config: string | undefined,
  profileName: string,
  profile: Profile,
  plugin?: PluginDefinition,
  commandContext?: CommandContext,
): Promise<LocalModel> {
  if (profile.llm) {
    const llm = resolveConfiguredLlm(profile);
    return { llm, label: `${llm.provider}/${llm.model}` };
  }
  if (!plugin) {
    throw new Error(
      "本地问答未配置 llm，且 Doctor Host 未加载提供模型目录与 inference 能力的 Plugin",
    );
  }
  const access = await openModelAccess({
    plugin,
    commandContext,
    profile: profileName,
    config,
  });
  if (!access) throw new Error("已取消 Doctor chat 模型选择");
  try {
    const tenant = await resolveTenant({
      directory: access.directory,
      profileName,
      commandContext,
      promptTitle: "[chat] 当前启用租户：",
    });
    if (!tenant) throw new Error("已取消租户选择");
    useLogger("chat").info(`tenant: ${tenant.name}（${tenant.id}）`);
    const model = await selectChatModel(
      await access.catalog.query({
        identity: { kind: "tenant_id", value: tenant.id },
        constraints: { type: "llm" },
      }),
      undefined,
      { profileName, tenantId: tenant.id },
    );
    if (!model) throw new Error("已取消模型选择");
    const inference = await access.createInference(model.inference, 60_000);
    useLogger("chat").info(`model: ${model.name}（provider=${model.provider}, id=${model.id}）`);
    return {
      llm: {
        provider: "openai",
        apiKey: "doctor-plugin-inference",
        model: model.inference.model,
        endpoint: model.inference.baseUrl,
        fetch: createModelInferenceFetch(inference),
        contextWindow: parseContextWindow(model.contextLength),
      },
      label: `${model.provider}/${model.name}`,
      dispose: access.dispose,
    };
  } catch (error) {
    await access.dispose();
    throw error;
  }
}

export async function selectChatModel(
  models: readonly Model[],
  prompt?: (models: readonly Model[]) => Promise<Model | undefined>,
  recentScope?: { profileName: string; tenantId: string },
): Promise<SelectedInferenceModel | undefined> {
  const selected = await selectModel({
    models: models.filter((model) => model.type === "llm"),
    ...recentScope,
    ...(prompt ? { interactive: true, prompt } : {}),
  });
  if (!selected) return undefined;
  const model = requireInferenceModel(selected);
  if (model.type !== "llm") throw new Error(`模型 '${model.name}' 不是 chat 可用的 LLM`);
  return model;
}

/** Catalogs commonly express token windows as either a count or a K/M suffix. */
export function parseContextWindow(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(value.trim());
  if (!match) return undefined;
  const tokens = Number(match[1]) * (match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2] ? 1_000 : 1);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

/** Keep authentication and Plugin routing in memory, outside Pi session files. */
export function createModelAccess(llm: LlmConfig) {
  const contextWindow = llm.contextWindow ?? 128_000;
  const maxTokens = llm.maxTokens ?? Math.min(32_000, Math.floor(contextWindow / 4));
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0
    || !Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens >= contextWindow) {
    throw new Error("llm.context_window 和 llm.max_tokens 必须为正整数，且 max_tokens 小于 context_window");
  }
  const deepseek = llm.provider === "deepseek";
  const model: PiModel<"openai-completions"> = {
    id: llm.model, name: llm.model, api: "openai-completions", provider: "doctor",
    baseUrl: llm.endpoint ?? (deepseek ? "https://api.deepseek.com" : "https://api.openai.com/v1"),
    reasoning: !!llm.thinking || deepseek, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens,
    ...(deepseek ? { compat: { supportsStore: false, supportsDeveloperRole: false,
      requiresReasoningContentOnAssistantMessages: true, thinkingFormat: "deepseek" as const } } : {}),
  };
  const provider = createProvider({
    id: model.provider, models: [model],
    auth: { apiKey: { name: "Doctor model access", resolve: async () => ({ auth: { apiKey: llm.apiKey } }) } },
    api: {
      stream: (selected, context, options) => stream(selected as typeof model, context,
        { ...options, fetch: llm.fetch as typeof globalThis.fetch | undefined }),
      streamSimple: (selected, context, options) => streamSimple(selected as typeof model, context,
        { ...options, fetch: llm.fetch as typeof globalThis.fetch | undefined }),
    },
  });
  return { provider, model };
}
