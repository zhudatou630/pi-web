import { THINKING_LEVELS } from "./thinking-levels";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class InvalidProviderEntryError extends Error {
  constructor(readonly provider: string, readonly reason: "empty" | "oauthBaseUrl") {
    super(reason === "oauthBaseUrl"
      ? `Provider ${provider}: baseUrl is required when oauth is set`
      : `Provider ${provider}: specify baseUrl, models, headers, compat, apiKey, authHeader or non-empty modelOverrides, imageModelOverrides or classifierModelOverrides`);
    this.name = "InvalidProviderEntryError";
  }
}

const OVERRIDE_FIELDS = ["modelOverrides", "imageModelOverrides", "classifierModelOverrides"] as const;

/** Whether the entry overrides any built-in model; an empty map overrides nothing. */
function hasModelOverrides(entry: Record<string, unknown>): boolean {
  return OVERRIDE_FIELDS.some((field) => {
    const overrides = entry[field];
    return isRecord(overrides) && Object.keys(overrides).length > 0;
  });
}

/** Catalog-independent rules from the SDK's provider composer. */
export function validateProviderEntries(providers: unknown): void {
  if (!isRecord(providers)) return;
  for (const [id, provider] of Object.entries(providers)) {
    if (!isRecord(provider)) continue;
    if (provider.oauth && !provider.baseUrl) throw new InvalidProviderEntryError(id, "oauthBaseUrl");
    // Blank model rows are removed by the store before the SDK sees them.
    const hasModels = Array.isArray(provider.models) && provider.models.some((model) => (
      !isRecord(model) || typeof model.id !== "string" || model.id.trim().length > 0
    ));
    if (!hasModels && !hasModelOverrides(provider) && !provider.baseUrl && !provider.headers && !provider.compat
      && !provider.apiKey && !provider.oauth && provider.authHeader === undefined) {
      throw new InvalidProviderEntryError(id, "empty");
    }
  }
}

export type SamplingParamsField = "samplingParams" | "samplingParamsByThinkingLevel";

/**
 * pi's schema: `samplingParams` is an object; `samplingParamsByThinkingLevel`
 * maps thinking levels to objects. pi drops the whole models.json otherwise.
 * Unknown level keys are refused too: pi would ignore them, so they are typos.
 */
export function validSamplingParams(field: SamplingParamsField, value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return field === "samplingParams"
    || Object.entries(value).every(([level, params]) => (THINKING_LEVELS as readonly string[]).includes(level) && isRecord(params));
}

export class InvalidSamplingParamsError extends Error {
  constructor(readonly model: string, readonly field: SamplingParamsField) {
    super(field === "samplingParams"
      ? `samplingParams of ${model} must be a JSON object`
      : `samplingParamsByThinkingLevel of ${model} must be a JSON object mapping thinking levels (${THINKING_LEVELS.join(", ")}) to JSON objects`);
    this.name = "InvalidSamplingParamsError";
  }
}

/** First `provider/model` and field whose sampling params pi would refuse. */
export function findInvalidSamplingParams(providers: unknown): { model: string; field: SamplingParamsField } | undefined {
  if (!isRecord(providers)) return;
  for (const [providerId, provider] of Object.entries(providers)) {
    if (!isRecord(provider)) continue;
    const entries: [string, unknown][] = [
      ...(Array.isArray(provider.models) ? provider.models : []).map((model): [string, unknown] => [isRecord(model) ? String(model.id ?? "") : "", model]),
      ...(isRecord(provider.modelOverrides) ? Object.entries(provider.modelOverrides) : []),
    ];
    for (const [id, entry] of entries) {
      if (!isRecord(entry)) continue;
      for (const field of ["samplingParams", "samplingParamsByThinkingLevel"] as const) {
        if (!validSamplingParams(field, entry[field])) return { model: `${providerId}/${id}`, field };
      }
    }
  }
}
