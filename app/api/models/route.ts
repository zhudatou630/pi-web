import { existsSync } from "fs";
import { stat } from "fs/promises";
import { resolve } from "path";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  loadModelsWithCache,
  withModelRuntimeError,
  withSafeModelLoadFailure,
  type ModelsData,
} from "@/lib/models-cache";
import { orderAllModels, orderSelectorModels, resolveVisibleModels, selectInitialModelScope } from "@/lib/model-scope";
import { getAllowedFileRoots, isExistingFilePathAllowed, isMissingFilePathAllowed } from "@/lib/file-access";
import { collectProviderListingInputs, providerDisplayNames } from "@/lib/provider-listing-runtime";
import { isRecord } from "@/lib/model-config-validation";
import { readModelsConfig } from "@/lib/models-config-store";
import { getModelsConfigReadServices } from "@/lib/model-config-services";
import { inferRemovedWorktree } from "@/lib/worktree";

export const dynamic = "force-dynamic";

// pi's DEFAULT_THINKING_LEVEL (not exported by the SDK).
const DEFAULT_THINKING_LEVEL = "medium";

async function loadModels(cwd: string): Promise<ModelsData> {
  const nameMap = new Map<string, string>();
  let modelList: { id: string; name: string; provider: string }[] = [];
  let defaultModel: { provider: string; modelId: string } | null = null;
  const thinkingLevels: Record<string, string[]> = {};
  const thinkingLevelMaps: Record<string, Record<string, string | null>> = {};

  // Same cached read services as the Models settings page: project trust gates a repository's extensions (#236).
  const services = await getModelsConfigReadServices(cwd);
  const definitions = readModelsConfig().providers;
  const providerNames = providerDisplayNames(await collectProviderListingInputs(services.modelRuntime), definitions);
  const definitionOrder = new Map<string, number>();
  if (isRecord(definitions)) {
    for (const [provider, config] of Object.entries(definitions)) {
      if (!isRecord(config) || !Array.isArray(config.models)) continue;
      config.models.forEach((model, index) => {
        if (isRecord(model) && typeof model.id === "string") definitionOrder.set(`${provider}:${model.id}`, index);
      });
    }
  }
  const modelError = services.modelRuntime.getError();
  const settings: SettingsManager = services.settingsManager;
  // `enabledModels` supports globs and fuzzy patterns, so resolve it the same
  // way the CLI does instead of comparing pattern strings literally (#307).
  const scope = await resolveVisibleModels(
    services.modelRuntime,
    settings.getEnabledModels(),
  );
  const { available, thinkingLevelPins, warnings } = scope;
  const entry = (m: (typeof available)[number]) => ({ id: m.id, name: m.name, provider: m.provider, input: m.input, modelOrder: definitionOrder.get(`${m.provider}:${m.id}`) });
  modelList = orderSelectorModels(scope).map(entry);
  // Names and levels cover every model: a session may run one outside the scope.
  for (const m of available) {
    const key = `${m.provider}:${m.id}`;
    nameMap.set(key, m.name);
    thinkingLevels[key] = getSupportedThinkingLevels(m);
    if (m.thinkingLevelMap) thinkingLevelMaps[key] = m.thinkingLevelMap;
  }

  const defaultProvider = settings.getDefaultProvider();
  const defaultModelId = settings.getDefaultModel();
  const initial = selectInitialModelScope(scope, {
    ...(defaultProvider && defaultModelId
      ? { defaultModel: { provider: defaultProvider, modelId: defaultModelId } }
      : {}),
  });
  if (initial.model) {
    defaultModel = { provider: initial.model.provider, modelId: initial.model.id };
  }

  return withModelRuntimeError(
    {
      models: Object.fromEntries(nameMap),
      providerNames,
      modelList,
      defaultModel,
      thinkingLevels,
      thinkingLevelMaps,
      thinkingLevelPins,
      rememberedThinkingLevels: settings.getAllModelThinkingLevels(),
      defaultThinkingLevel: settings.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
      ...(warnings.length > 0 ? { modelScopeWarnings: warnings } : {}),
      // Only while `enabledModels` narrows the list: a session may run a model outside it.
      ...(scope.scopedModels.length > 0 ? { allModelList: orderAllModels(available).map(entry) } : {}),
    },
    modelError,
  );
}

const EMPTY_MODELS: ModelsData = {
  models: {},
  modelList: [],
  defaultModel: null,
  thinkingLevels: {},
  thinkingLevelMaps: {},
  thinkingLevelPins: {},
  defaultThinkingLevel: DEFAULT_THINKING_LEVEL,
};

export async function GET(req: Request) {
  const requestedCwd = new URL(req.url).searchParams.get("cwd") || process.cwd();
  const resolvedRequestedCwd = resolve(requestedCwd);
  const allowedRoots = await getAllowedFileRoots();
  let cwd = resolvedRequestedCwd;

  if (!existsSync(resolvedRequestedCwd)) {
    const fallback = inferRemovedWorktree(resolvedRequestedCwd)?.projectRoot;
    if (fallback && isExistingFilePathAllowed(fallback, allowedRoots) && (await stat(fallback).catch(() => null))?.isDirectory()) {
      cwd = fallback;
    } else if (isMissingFilePathAllowed(resolvedRequestedCwd, allowedRoots)) {
      return Response.json(
        { error: `Directory does not exist: ${resolvedRequestedCwd}`, reason: "cwd-missing", cwd: resolvedRequestedCwd },
        { status: 400 },
      );
    } else {
      return Response.json({ error: "Access denied" }, { status: 403 });
    }
  } else if (!isExistingFilePathAllowed(resolvedRequestedCwd, allowedRoots)) {
    return Response.json({ error: "Access denied" }, { status: 403 });
  }

  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    return Response.json({ error: `Directory does not exist: ${cwd}`, reason: "cwd-missing", cwd }, { status: 400 });
  }
  if (!cwdStat.isDirectory()) {
    return Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 });
  }

  const missing = cwd === resolvedRequestedCwd ? {} : { missingCwd: resolvedRequestedCwd };
  try {
    return Response.json({ ...await loadModelsWithCache(cwd, () => loadModels(cwd)), ...missing });
  } catch {
    return Response.json({ ...withSafeModelLoadFailure(EMPTY_MODELS), ...missing });
  }
}
