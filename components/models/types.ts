import type { RuntimeCatalogModel } from "@/lib/model-picker";

export interface OAuthProvider {
  id: string;
  name: string;
  usesCallbackServer: boolean;
  loggedIn: boolean;
  /** Provider also accepts an API key, so it appears in both picker sections. */
  supportsApiKey?: boolean;
}

/** Authenticated outside pi (a local CLI's own login); nothing to configure here. */
export interface AmbientProvider {
  id: string;
  displayName: string;
  label?: string;
  modelCount: number;
}

export interface ApiKeyProvider {
  id: string;
  displayName: string;
  configured: boolean;
  unresolved?: boolean;
  source?: string;
  modelCount: number;
  /** Provider also supports OAuth, so it appears in both picker sections. */
  supportsOAuth?: boolean;
}

export interface ModelEntry {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; tiers?: unknown };
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  /** A string is an unparsed editor draft; save refuses it. */
  samplingParams?: Record<string, unknown> | string;
  samplingParamsByThinkingLevel?: Record<string, unknown> | string;
}

export interface ProviderEntry {
  /** Display name. `providers[id].name`, distinct from the provider id itself. */
  name?: string;
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  models?: ModelEntry[];
  modelOverrides?: Record<string, unknown>;
}

export interface ModelsJson {
  providers?: Record<string, ProviderEntry>;
  error?: string;
}

export const API_OPTIONS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;

export function runtimeToEntry(model: RuntimeCatalogModel): ModelEntry {
  return {
    id: model.id,
    name: model.name,
    api: model.api,
    reasoning: model.reasoning,
    thinkingLevelMap: model.thinkingLevelMap,
    input: model.input,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    cost: model.cost,
    headers: model.headers,
    compat: model.compat,
    samplingParams: model.samplingParams,
    samplingParamsByThinkingLevel: model.samplingParamsByThinkingLevel,
  };
}
