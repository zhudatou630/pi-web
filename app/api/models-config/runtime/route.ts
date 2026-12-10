import { errorMessage } from "@/lib/errors";
import { jsonError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtInModelRefs, getModelsConfigReadServices, resolveAllowedCwd } from "@/lib/model-config-services";
import type { RuntimeCatalogModel } from "@/lib/model-picker";
import { readModelsConfigResult } from "@/lib/models-config-store";

export const dynamic = "force-dynamic";

function serializeRuntimeModel(model: Model<Api>): RuntimeCatalogModel {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    api: model.api,
    reasoning: model.reasoning,
    ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
    input: model.input,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    cost: {
      input: model.cost?.input,
      output: model.cost?.output,
      cacheRead: model.cost?.cacheRead,
      cacheWrite: model.cost?.cacheWrite,
    },
    ...(model.headers ? { headers: model.headers } : {}),
    ...(model.compat ? { compat: model.compat as Record<string, unknown> } : {}),
    ...(model.samplingParams ? { samplingParams: model.samplingParams } : {}),
    ...(model.samplingParamsByThinkingLevel ? { samplingParamsByThinkingLevel: model.samplingParamsByThinkingLevel as Record<string, Record<string, unknown>> } : {}),
  };
}

export async function GET(req: Request) {
  const requestedCwd = new URL(req.url).searchParams.get("cwd");
  if (!requestedCwd) return jsonError("cwd is required", 400);
  const resolved = await resolveAllowedCwd(requestedCwd);
  if ("error" in resolved) return jsonError(resolved.error, resolved.status);

  try {
    const configRead = readModelsConfigResult();
    const services = await getModelsConfigReadServices(resolved.cwd);
    const [available, shipped] = await Promise.all([services.modelRuntime.getAvailable(), builtInModelRefs()]);
    // Only providers models.json touches can have a definition replace a shipped model.
    const configured = Object.keys((configRead.config.providers ?? {}) as Record<string, unknown>);
    const builtIn = shipped.filter((ref) => configured.includes(ref.slice(0, ref.indexOf("/"))));
    const catalog = available.map((model) => serializeRuntimeModel(model));
    // A models.json that the SDK cannot load disables every provider defined in
    // it without any other visible symptom, so surface both layers' errors.
    const modelError = [configRead.error, services.modelRuntime.getError()].filter(Boolean).join("\n\n");
    return NextResponse.json({
      catalog,
      builtIn,
      ...(modelError ? { modelError } : {}),
    });
  } catch (error) {
    return jsonError(errorMessage(error), 500);
  }
}
