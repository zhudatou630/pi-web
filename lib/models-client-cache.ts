export type ModelEntry = {
  id: string;
  name: string;
  provider: string;
  input?: string[];
  modelOrder?: number;
};

export type ModelsResponse = {
  models: Record<string, string>;
  providerNames?: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: { provider: string; modelId: string } | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  rememberedThinkingLevels?: Record<string, string>;
  defaultThinkingLevel?: string;
  modelError?: string;
  modelScopeWarnings?: string[];
  allModelList?: ModelEntry[];
  /** Asked folder was missing and models fell back to its repository root. */
  missingCwd?: string;
};

type CacheEntry = {
  data: ModelsResponse;
  loadedAt: number;
};

type PendingLoad = {
  promise: Promise<ModelsResponse>;
  forced: boolean;
  refreshToken?: number;
};

const MODELS_CLIENT_CACHE_TTL_MS = 60_000;
const MAX_MODELS_CLIENT_CACHE_ENTRIES = 32;
const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, PendingLoad>();

// The last good response also survives a page load, so a reopened session paints model
// names at once instead of flashing raw ids until /api/models answers. It only seeds the
// first render; the TTL check below still fetches fresh data.
// ponytail: one localStorage key per cwd with no eviction; add an LRU if cwds pile up.
const STORAGE_PREFIX = "pi-web:models:";

function readStored(key: string): ModelsResponse | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    return raw ? JSON.parse(raw) as ModelsResponse : undefined;
  } catch {
    return undefined;
  }
}

function writeStored(key: string, data: ModelsResponse): void {
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(data));
  } catch {
    // Storage full or unavailable: the in-memory cache still works.
  }
}

/** Drop in-memory entries so the next load refetches (e.g. after the default model/effort changed). */
export function invalidateModelsClientCache(): void {
  entries.clear();
}

export function peekModelsClientCache(key: string): ModelsResponse | undefined {
  return entries.get(key)?.data ?? (typeof localStorage === "undefined" ? undefined : readStored(key));
}

export function loadModelsWithClientCache(
  key: string,
  loader: () => Promise<ModelsResponse>,
  options: { force?: boolean; refreshToken?: number } = {},
): Promise<ModelsResponse> {
  const cached = entries.get(key);
  if (!options.force && cached && cached.loadedAt + MODELS_CLIENT_CACHE_TTL_MS > Date.now()) {
    return Promise.resolve(cached.data);
  }

  const pending = inFlight.get(key);
  if (
    pending
    && (
      !options.force
      || (pending.forced && pending.refreshToken === options.refreshToken)
    )
  ) return pending.promise;

  const waitForPending = pending
    ? pending.promise.catch(() => undefined)
    : Promise.resolve();
  const promise = waitForPending
    .then(loader)
    .then((data) => {
      if (data.modelError && (data.modelList?.length ?? 0) === 0) {
        const error = new Error(data.modelError);
        if (typeof data.missingCwd === "string" && data.missingCwd) {
          Object.assign(error, { reason: "cwd-missing", cwd: data.missingCwd });
        }
        throw error;
      }
      entries.delete(key);
      entries.set(key, { data, loadedAt: Date.now() });
      if (typeof localStorage !== "undefined") writeStored(key, data);
      while (entries.size > MAX_MODELS_CLIENT_CACHE_ENTRIES) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
      return data;
    })
    .finally(() => {
      if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
    });

  inFlight.set(key, {
    promise,
    forced: options.force === true,
    ...(options.refreshToken !== undefined ? { refreshToken: options.refreshToken } : {}),
  });
  return promise;
}
