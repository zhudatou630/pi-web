import assert from "node:assert/strict";
import test from "node:test";
import { getSupportedThinkingLevels, fauxProvider } from "@earendil-works/pi-ai";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir, makeJiti } from "./__fixtures__/test-helpers.mjs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const catalogModel = (id, name, reasoning, modalities, context, output, cost) =>
  ({ id, name, reasoning, modalities, limit: { context, output }, cost });

const jiti = makeJiti(import.meta.url);
const { invalidateModelsCache, loadModelsWithCache, withModelRuntimeError, withSafeModelLoadFailure } = await jiti.import("./models-cache.ts");
const { loadModelsWithClientCache, peekModelsClientCache } = await jiti.import("./models-client-cache.ts");

// model-catalog
const {
  builtInThinkingPreset,
  flattenModelsDevCatalog,
  recommendModelFill,
  recommendModelCatalogPreset,
  searchModelCatalog,
} = await jiti.import("./model-catalog.ts");

const catalog = flattenModelsDevCatalog({
  openai: {
    name: "OpenAI",
    models: {
      "gpt-5": catalogModel("gpt-5", "GPT-5", true, { input: ["text", "image", "pdf"], output: ["text"] }, 400_000, 128_000, { input: 1.25, output: 10, cache_read: 0.125 }),
    },
  },
  openrouter: {
    name: "OpenRouter",
    api: "https://openrouter.ai/api/v1",
    models: {
      "openai/gpt-5": {
        id: "openai/gpt-5",
        name: "GPT-5 via OpenRouter",
        limit: { context: 400_000, output: 128_000 },
        cost: { input: 1.3, output: 10.5, cache_write: 2 },
      },
      "missing-price": { id: "missing-price", name: "No Price", limit: { context: 32_000, output: 8_000 } },
    },
  },
});

function priceConsensusCatalog(groups) {
  let providerIndex = 0;
  return flattenModelsDevCatalog(Object.fromEntries(groups.flatMap(({ count, input, output }) => (
    Array.from({ length: count }, () => {
      const providerId = `provider-${providerIndex++}`;
      return [providerId, {
        models: { model: { id: "model", cost: { input, output, cache_read: input / 10, cache_write: input }, } },
      }];
    })
  ))));
}

test("flattens supported models.dev metadata and prices", () => {
  assert.deepEqual(catalog[0], {
    key: "openai/gpt-5",
    providerId: "openai",
    providerName: "OpenAI",
    id: "gpt-5",
    name: "GPT-5",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 400_000,
    maxTokens: 128_000,
    cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: undefined },
  });
  assert.deepEqual(catalog[2].cost, {});
  assert.equal(catalog[2].contextWindow, 32_000);
  assert.equal(catalog.length, 3);
});

test("ranks exact model IDs and provider hints first", () => {
  assert.equal(searchModelCatalog(catalog, "gpt-5", "openai")[0].providerId, "openai");
  assert.equal(searchModelCatalog(catalog, "openai/gpt-5", "openrouter")[0].providerId, "openrouter");
});

test("prefers an exact Pi provider match", () => {
  const recommendation = recommendModelCatalogPreset(
    catalog,
    "openai/gpt-5",
    "openrouter",
    "https://proxy.example.com/v1",
  );
  assert.equal(recommendation.metadataMethod, "provider");
  assert.equal(recommendation.matchedProviderId, "openrouter");
  assert.deepEqual(recommendation.price, {
    status: "reliable",
    method: "provider",
    cost: { input: 1.3, output: 10.5, cacheRead: 0, cacheWrite: 2 },
    providerId: "openrouter",
    providerName: "OpenRouter",
    support: 1,
    total: 1,
  });
});

test("matches canonical and catalog Base URLs by hostname", () => {
  const openai = recommendModelCatalogPreset( catalog, "openai/gpt-5", "custom-provider", "https://api.openai.com/v1");
  assert.equal(openai.metadataMethod, "base-url");
  assert.equal(openai.matchedProviderId, "openai");
  assert.equal(openai.price.status, "reliable");
  assert.equal(openai.price.method, "base-url");
  assert.deepEqual(openai.price.cost, { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0, });

  const openrouter = recommendModelCatalogPreset(
    catalog,
    "openai/gpt-5",
    "custom-provider",
    "https://api.openrouter.ai/api/v1",
  );
  assert.equal(openrouter.matchedProviderId, "openrouter");
  assert.equal(openrouter.price.status, "reliable");
  assert.equal(openrouter.price.cost.input, 1.3);

  const lookalike = recommendModelCatalogPreset(
    catalog,
    "openai/gpt-5",
    "custom-provider",
    "https://openrouter.ai.example.com/v1",
  );
  assert.equal(lookalike.metadataMethod, "consensus");
});

test("uses stable metadata and price consensus with cache modes", () => {
  const shared = (cache_read, cache_write) => catalogModel("shared", "Shared Model", true, { input: ["text", "image"] },
    128_000, 16_000, { input: 2, output: 8, cache_read, cache_write });
  const other = catalogModel("shared", "Other Name", false, { input: ["text"] },
    64_000, 8_000, { input: 3, output: 9, cache_read: 0.4, cache_write: 4 });
  const consensusCatalog = flattenModelsDevCatalog({
    alpha: { models: { shared: shared(0.2, 2) } }, beta: { models: { shared: shared(0.2, 2) } },
    delta: { models: { shared: shared(0.3, 3) } }, gamma: { models: { shared: other } },
  });
  const recommendation = recommendModelCatalogPreset(consensusCatalog, "shared", "custom", "");
  assert.equal(recommendation.metadataMethod, "consensus");
  assert.deepEqual(recommendation.preset, {
    name: "Shared Model",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 128_000,
    maxTokens: 16_000,
    thinkingLevelMap: undefined,
    cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
  });
  assert.deepEqual(recommendation.price, {
    status: "reliable",
    method: "consensus",
    cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
    support: 3,
    total: 4,
  });
});

test("defaults omitted consensus cache prices to zero", () => {
  const recommendation = recommendModelCatalogPreset(
    flattenModelsDevCatalog({
      alpha: { models: { model: { id: "model", cost: { input: 1, output: 2 } } } },
      beta: { models: { model: { id: "model", cost: { input: 1, output: 2 } } } },
      gamma: { models: { model: { id: "model", cost: { input: 1, output: 2 } } } },
    }),
    "model",
    "custom",
    "",
  );

  const expectedCost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
  assert.deepEqual(recommendation.price, {
    status: "reliable",
    method: "consensus",
    cost: expectedCost,
    support: 3,
    total: 3,
  });
  assert.deepEqual(recommendation.preset.cost, expectedCost);
});

test("accepts a unique five-record price plurality below 60 percent", () => {
  const pluralityCatalog = priceConsensusCatalog([
    { count: 5, input: 1, output: 2 },
    { count: 4, input: 3, output: 4 },
    { count: 3, input: 5, output: 6 },
    { count: 2, input: 7, output: 8 },
    { count: 2, input: 9, output: 10 },
    { count: 2, input: 11, output: 12 },
    { count: 2, input: 13, output: 14 },
  ]);

  assert.deepEqual(
    recommendModelCatalogPreset(pluralityCatalog, "model", "custom", "").price,
    {
      status: "reliable", method: "consensus", cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 }, support: 5,
      total: 20,
    },
  );
});

test("still rejects four-record pluralities and five-record ties", () => {
  const fourVotes = recommendModelCatalogPreset(
    priceConsensusCatalog([
      { count: 4, input: 1, output: 2 },
      { count: 3, input: 3, output: 4 },
      { count: 2, input: 5, output: 6 },
      { count: 1, input: 7, output: 8 },
    ]),
    "model",
    "custom",
    "",
  );
  assert.deepEqual(fourVotes.price, { status: "unreliable", reason: "conflict", support: 4, total: 10, });

  const tiedFiveVotes = recommendModelCatalogPreset(
    priceConsensusCatalog([ { count: 5, input: 1, output: 2 }, { count: 5, input: 3, output: 4 }, ]),
    "model",
    "custom",
    "",
  );
  assert.deepEqual(tiedFiveVotes.price, { status: "unreliable", reason: "conflict", support: 5, total: 10, });
});

test("refuses tied or single-record fallback prices", () => {
  const conflictCatalog = flattenModelsDevCatalog({
    a: { models: { model: { id: "model", cost: { input: 1, output: 2 } } } },
    b: { models: { model: { id: "model", cost: { input: 1, output: 2 } } } },
    c: { models: { model: { id: "model", cost: { input: 3, output: 4 } } } },
    d: { models: { model: { id: "model", cost: { input: 3, output: 4 } } } },
  });
  const conflict = recommendModelCatalogPreset(conflictCatalog, "model", "custom", "");
  assert.deepEqual(conflict.price, { status: "unreliable", reason: "conflict", support: 2, total: 4, });
  assert.equal(conflict.preset.cost, undefined);

  const single = recommendModelCatalogPreset(
    flattenModelsDevCatalog({ only: { models: { model: { id: "model", cost: { input: 1, output: 2 } } } }, }),
    "model",
    "custom",
    "",
  );
  assert.equal(single.price.status, "unreliable");
  assert.equal(single.price.reason, "insufficient-support");
});

test("maps models.dev reasoning_options to pi thinking levels", () => {
  const [gpt, deepseek, claude, budgetOnly] = flattenModelsDevCatalog({
    openai: { models: { gpt: { reasoning: true, reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh"] }] } } },
    deepseek: { models: { ds: { reasoning: true, reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }] } } },
    anthropic: { models: { claude: { reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "max"] }] } } },
    other: { models: { budget: { reasoning: true, reasoning_options: [{ type: "budget_tokens", min: 1024 }] } } },
  });
  assert.deepEqual(gpt.thinkingLevelMap, { minimal: null, xhigh: "xhigh", max: null, off: "none" });
  // Off is mapped only to a listed value; toggles or zero budgets may still disable thinking.
  assert.deepEqual(deepseek.thinkingLevelMap, { minimal: null, medium: null, xhigh: null, max: "max" });
  assert.deepEqual(claude.thinkingLevelMap, { minimal: null, xhigh: null, max: "max" });
  assert.equal(budgetOnly.thinkingLevelMap, undefined);
  assert.deepEqual(recommendModelCatalogPreset([gpt], "gpt", "openai").preset.thinkingLevelMap, gpt.thinkingLevelMap);
});

test("takes thinking settings from pi's first-party model on the same API", () => {
  const shipped = [
    { provider: "opencode", id: "claude-x", api: "anthropic-messages", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" }, compat: { forceAdaptiveThinking: true } },
    { provider: "anthropic", id: "claude-x", api: "anthropic-messages", reasoning: true, thinkingLevelMap: { off: null, max: "max" }, compat: { forceAdaptiveThinking: true, supportsStrictTools: true } },
    { provider: "deepseek", id: "ds", api: "openai-completions", reasoning: true, compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true, supportsDeveloperRole: false } },
    { provider: "anthropic", id: "old", api: "anthropic-messages", reasoning: true, compat: { supportsStrictTools: true } },
    { provider: "moonshotai", id: "kimi", api: "openai-completions", reasoning: true, compat: { thinkingFormat: "deepseek" } },
  ];
  assert.deepEqual(builtInThinkingPreset(shipped, "Claude-X", "anthropic-messages"), {
    providerId: "anthropic",
    thinkingLevelMap: { off: null, max: "max" },
    compat: { forceAdaptiveThinking: true },
  });
  assert.deepEqual(builtInThinkingPreset(shipped, "ds", "openai-completions").compat, {
    thinkingFormat: "deepseek",
    requiresReasoningContentOnAssistantMessages: true,
  });
  // pi's defaults are an answer too: no map, no compat.
  assert.deepEqual(builtInThinkingPreset(shipped, "old", "anthropic-messages"), { providerId: "anthropic", thinkingLevelMap: undefined, compat: undefined });
  // Shipped keys are copied as stored, never completed.
  assert.deepEqual(builtInThinkingPreset(shipped, "kimi", "openai-completions").compat, { thinkingFormat: "deepseek" });
  // A definition inside a shipped provider takes that provider's model.
  assert.equal(builtInThinkingPreset(shipped, "claude-x", "anthropic-messages", "opencode").providerId, "opencode");
  assert.equal(builtInThinkingPreset(shipped, "claude-x", "openai-completions"), null);
  assert.equal(builtInThinkingPreset(shipped.slice(0, 1), "claude-x", "anthropic-messages"), null);
});

test("Fill answers with models.dev metadata and pi's thinking, or pi's defaults", () => {
  const shipped = [
    { provider: "openai", id: "gpt-5", api: "openai-responses", reasoning: true, thinkingLevelMap: { off: "none" } },
    { provider: "anthropic", id: "plain", api: "anthropic-messages", reasoning: true },
  ];
  const gpt = recommendModelFill(catalog, shipped, { query: "gpt-5", provider: "relay", api: "openai-responses" });
  assert.equal(gpt.preset.contextWindow, 400_000);
  assert.deepEqual([gpt.preset.thinkingLevelMap, gpt.preset.compat], [{ off: "none" }, {}]);
  const plain = recommendModelFill(catalog, shipped, { query: "plain", api: "anthropic-messages" });
  assert.deepEqual([plain.exactMatches, plain.preset.reasoning, plain.preset.thinkingLevelMap], [0, true, null]);
  // Without an API pi's models are not consulted.
  assert.equal(recommendModelFill(catalog, shipped, { query: "gpt-5" }).preset.compat, undefined);
});

// model-discovery
async function modelDiscoveryLoadSubject(path) {
  try {
    return makeJiti(import.meta.url).import(path);
  } catch {
    return import(path);
  }
}

const { buildModelsListUrl, parseDiscoveredModels } = await modelDiscoveryLoadSubject("./model-discovery.ts");
const { inheritedModelFields, inheritedProviderFields, resolveModelDiscoveryAuth } = await modelDiscoveryLoadSubject("./model-discovery-auth.ts");

test("discovery accepts reasoning_levels while retaining alias precedence and off mapping", () => {
  const models = parseDiscoveredModels({ data: [
    { id: "alias", reasoning_levels: ["none", "low", "max"] },
    { id: "both", supported_efforts: ["low"], reasoning_levels: ["high", "max"] },
    { id: "nested", reasoning: { reasoning_levels: ["off", "high"] } },
  ] });
  assert.deepEqual(models[0], { id: "alias", reasoning: true, thinkingLevelMap: { minimal: null, medium: null, high: null, xhigh: null, max: "max", off: "none" } });
  assert.deepEqual(models[1], { id: "both", reasoning: true, thinkingLevelMap: { minimal: null, medium: null, high: null, xhigh: null, max: null } });
  assert.equal(models[2].thinkingLevelMap.off, "off");
});

test("discovery filters both input modality forms and ignores pricing", () => {
  const models = parseDiscoveredModels({ data: [
    { id: "a", modalities: { input: ["TEXT", "image", "text", "video", null] }, input: ["image"], pricing: { input: "0.00001", output: "0.00005" } },
    { id: "b", input: ["image", "audio"] },
    { id: "c", modalities: { input: ["audio"] } },
    { id: "d", input: "text" },
    { id: "e", pricing: { prompt: 1, completion: 2 } },
  ] });
  assert.deepEqual(models, [{ id: "a", input: ["text", "image"] }, { id: "b", input: ["image"] }, { id: "c" }, { id: "d" }, { id: "e" }]);
});

test("reads gateway inputs and supported effort levels, not the default", () => {
  const [gateway, router] = parseDiscoveredModels([
    { id: "gateway", input_modalities: ["image", "audio"], effort: { default_level: "high", supported_levels: ["low", "max"] } },
    { id: "router", architecture: { input_modalities: ["text", "video"] }, effort: { default_level: "high" } },
  ]);
  assert.deepEqual(gateway.input, ["image"]);
  assert.deepEqual(getSupportedThinkingLevels(gateway), ["off", "low", "max"]);
  assert.deepEqual(router, { id: "router", input: ["text"] });
});

test("builds protocol-appropriate model list URLs", () => {
  assert.equal(buildModelsListUrl("https://api.example.com/v1/", "openai-completions").toString(), "https://api.example.com/v1/models");
  assert.equal(buildModelsListUrl("https://api.anthropic.com", "anthropic-messages").toString(), "https://api.anthropic.com/v1/models?limit=1000");
  assert.equal(buildModelsListUrl("https://generativelanguage.googleapis.com", "google-generative-ai").toString(), "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
  assert.equal(buildModelsListUrl("https://api.example.com/custom/models", "openai-responses").toString(), "https://api.example.com/custom/models");
  for (const version of ["v1", "v1beta", "v1alpha", "v1beta1"]) {
    assert.equal(buildModelsListUrl(`https://gw.example.com/${version}`, "google-generative-ai").toString(), `https://gw.example.com/${version}/models?pageSize=1000`);
  }
});

test("parses OpenAI, Anthropic, Google, and string model lists", () => {
  assert.deepEqual(parseDiscoveredModels({ data: [{ id: "gpt-5" }, { id: "claude", display_name: "Claude" }] }), [
    { id: "claude", name: "Claude" },
    { id: "gpt-5" },
  ]);
  assert.deepEqual(parseDiscoveredModels({ models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro" }] }), [
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
  ]);
  assert.deepEqual(parseDiscoveredModels(["zeta", "alpha", "alpha"]), [ { id: "alpha" }, { id: "zeta" }, ]);
});

test("keeps capability metadata a gateway publishes", () => {
  assert.deepEqual(parseDiscoveredModels({
    data: [{
      id: "glm-5.3",
      object: "model",
      context_length: 1000000,
      max_output_tokens: 64000,
      supports_reasoning: true,
      default_effort: "high",
      can_disable_thinking: true,
      supported_efforts: ["low", "high", "max"],
    }],
  }), [{
    id: "glm-5.3",
    reasoning: true,
    // Unadvertised levels are unsupported; max is offered only when mapped.
    thinkingLevelMap: { off: "none", minimal: null, medium: null, xhigh: null, max: "max" },
    contextWindow: 1000000,
    maxTokens: 64000,
  }]);
  assert.deepEqual(parseDiscoveredModels({
    models: [{
      name: "models/gemini-2.5-pro",
      displayName: "Gemini 2.5 Pro",
      inputTokenLimit: 1048576,
      outputTokenLimit: "65536",
      thinking: true,
    }],
  }), [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", reasoning: true, contextWindow: 1048576, maxTokens: 65536 }]);
});

test("ignores junk and ambiguous capability values", () => {
  assert.deepEqual(parseDiscoveredModels({
    data: [
      { id: "junk", context_length: 0, max_output_tokens: "abc", supports_reasoning: "yes", supported_efforts: ["turbo"] },
      // max_tokens means either limit depending on the gateway.
      { id: "ambiguous", max_tokens: 8192, contextWindow: 12.5 },
      { id: "efforts-only", supports_reasoning: true, supported_efforts: ["none", 3] },
      { id: "empty-efforts", reasoning: true, supported_efforts: [] },
    ],
  }), [
    { id: "ambiguous" },
    { id: "efforts-only", reasoning: true, thinkingLevelMap: { off: "none" } },
    { id: "empty-efforts", reasoning: true },
    { id: "junk" },
  ]);
});

test("maps off only when the gateway says whether thinking can be disabled", () => {
  const [cannot, offWord, flagOnly, silent] = parseDiscoveredModels({
    data: [
      { id: "a-cannot", supports_reasoning: true, can_disable_thinking: false, supported_efforts: ["none", "high"] },
      { id: "b-off-word", supported_efforts: ["off", "low", "high"] },
      { id: "c-flag-only", reasoning: true, canDisableThinking: true },
      { id: "d-silent", supports_reasoning: true, supported_efforts: ["low", "medium", "high"] },
    ],
  });
  assert.deepEqual(cannot.thinkingLevelMap, { off: null, minimal: null, low: null, medium: null, xhigh: null, max: null });
  assert.deepEqual(getSupportedThinkingLevels(cannot), ["high"]);
  // An effort list alone marks the model as reasoning.
  assert.equal(offWord.reasoning, true);
  assert.equal(offWord.thinkingLevelMap.off, "off");
  assert.deepEqual(getSupportedThinkingLevels(offWord), ["off", "low", "high"]);
  assert.deepEqual(flagOnly.thinkingLevelMap, { off: "none" });
  assert.equal("off" in silent.thinkingLevelMap, false);
});

test("reads Cursor parameters and nested reasoning effort lists", () => {
  const [cursor, nested, plain, emptyTop] = parseDiscoveredModels({
    items: [
      {
        id: "a-cursor",
        displayName: "A",
        parameters: [
          { id: "context", values: [{ value: "high" }] },
          { id: "reasoning_effort", values: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
        ],
      },
      { id: "b-nested", reasoning: { supportedEfforts: ["none", "medium", "max"] } },
      { id: "c-plain", parameters: [{ id: "context", values: ["1m"] }] },
      // An empty top-level list does not hide the parameter list.
      { id: "d-empty-top", supported_efforts: [], parameters: [{ id: "reasoning_effort", values: ["high"] }] },
    ],
  });
  assert.deepEqual(getSupportedThinkingLevels(emptyTop), ["off", "high"]);
  assert.deepEqual(cursor, {
    id: "a-cursor",
    name: "A",
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: null },
  });
  assert.deepEqual(getSupportedThinkingLevels(cursor), ["off", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(getSupportedThinkingLevels(nested), ["off", "medium", "max"]);
  assert.equal(nested.thinkingLevelMap.off, "none");
  assert.deepEqual(plain, { id: "c-plain" });
});

test("resolves environment-backed headers without an API key", async () => {
  process.env.PI_WEB_DISCOVERY_TEST_TOKEN = "resolved-token";
  try {
    const auth = await resolveModelDiscoveryAuth("pi-web-header-only-test", {
      baseUrl: "https://example.invalid/v1",
      api: "openai-completions",
      headers: { "X-Discovery-Token": "$PI_WEB_DISCOVERY_TEST_TOKEN" },
    });
    assert.equal(auth.apiKey, undefined);
    assert.deepEqual(auth.headers, { "X-Discovery-Token": "resolved-token" });
  } finally {
    delete process.env.PI_WEB_DISCOVERY_TEST_TOKEN;
  }
});

test("sandbox providers inherit an extension-provided endpoint", () => {
  const provider = { modelOverrides: { "gemini-3.8-flash": { name: "Gemini" } } };

  assert.deepEqual(
    inheritedProviderFields(provider, { baseUrl: "https://daily-cloudcode-pa.googleapis.com", api: "antigravity-api", name: "Antigravity" }),
    { baseUrl: "https://daily-cloudcode-pa.googleapis.com", api: "antigravity-api", name: "Antigravity" },
  );
  // Explicit config always wins.
  assert.deepEqual(
    inheritedProviderFields({ ...provider, baseUrl: "https://mine.test/v1" }, { baseUrl: "https://other.test" }),
    {},
  );

  assert.deepEqual(
    inheritedModelFields(
      { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", reasoning: true },
      { api: "antigravity-api", baseUrl: "https://daily-cloudcode-pa.googleapis.com", contextWindow: 1048576, maxTokens: 65536, name: "Gemini 3.8 Flash (Antigravity)" },
    ),
    { api: "antigravity-api", baseUrl: "https://daily-cloudcode-pa.googleapis.com", contextWindow: 1048576, maxTokens: 65536 },
  );
  assert.deepEqual(inheritedModelFields({ id: "x" }, undefined), {});
  const runtime = { baseUrl: "https://saved.invalid/v1", api: "openai-completions", contextWindow: 1000 };
  assert.deepEqual(inheritedModelFields({ id: "x" }, runtime, { baseUrl: "https://draft.invalid", api: "anthropic-messages" }), { contextWindow: 1000 });
  assert.deepEqual(inheritedModelFields({ id: "x", baseUrl: "https://model.invalid" }, runtime, { baseUrl: "https://draft.invalid" }), { api: "openai-completions", contextWindow: 1000 });
});

// model-picker
async function modelPickerLoadSubject() {
  try {
    return jiti.import("./model-picker.ts");
  } catch {
    return import("./model-picker.ts");
  }
}

const {
  appendExactRef,
  describeEnabledModels,
  enabledModelsWriteScope,
  exactRefOf,
  definitionsLost,
  isExactList,
  modelPickerRef,
  patternsToStore,
  removeExactRef,
  removeVisibleModel,
  samePickerPatterns,
  unresolvedPatterns,
} = await modelPickerLoadSubject();

const { resolveVisibleModels } = await jiti.import("./model-scope.ts");

async function resolvedMatches(patterns, refs) {
  const models = refs.map((ref) => {
    const slash = ref.indexOf("/");
    return { provider: ref.slice(0, slash), id: ref.slice(slash + 1), name: ref, reasoning: true };
  });
  const runtime = { getAvailable: async () => models };
  return Object.fromEntries(await Promise.all(patterns.map(async (pattern) => {
    const scope = await resolveVisibleModels(runtime, [pattern]);
    return [pattern, scope.scopedModels.map(({ model, thinkingLevel }) => ({
      ref: modelPickerRef(model.provider, model.id),
      ...(thinkingLevel ? { pin: thinkingLevel } : {}),
    }))];
  })));
}

const paths = { projectWritable: true };

test("builds provider/id refs", () => {
  assert.equal(modelPickerRef("openai-codex", "gpt-6-astra"), "openai-codex/gpt-6-astra");
});

test("missing keys are unset and write to the global file", () => {
  const doc = describeEnabledModels({
    ...paths,
    globalPatterns: undefined,
    globalHasKey: false,
    projectPatterns: undefined,
    projectHasKey: false,
  });
  assert.equal(doc.source, "none");
  assert.deepEqual(doc.patterns, []);
  assert.equal(doc.readOnly, false);
  assert.equal(enabledModelsWriteScope(doc.source), "global");
});

test("a global key is the document, including an empty array", () => {
  const doc = describeEnabledModels({
    ...paths,
    globalPatterns: ["openai-codex/gpt-6-astra", "  "],
    globalHasKey: true,
    projectPatterns: undefined,
    projectHasKey: false,
  });
  assert.equal(doc.source, "global");
  assert.deepEqual(doc.patterns, ["openai-codex/gpt-6-astra"]);
  assert.equal(enabledModelsWriteScope(doc.source), "global");
});

test("a project key wins and stays read-only when the workspace is untrusted", () => {
  const doc = describeEnabledModels({
    ...paths,
    projectWritable: false,
    globalPatterns: ["xai/grok-4.6"],
    globalHasKey: true,
    projectPatterns: ["anthropic/*:high"],
    projectHasKey: true,
  });
  assert.equal(doc.source, "project");
  assert.equal(doc.readOnly, true);
  assert.deepEqual(doc.patterns, ["anthropic/*:high"]);
  // The global layer is not part of the panel's contract: it never reaches the UI.
  assert.equal("inactivePatterns" in doc, false);
  assert.equal(enabledModelsWriteScope(doc.source), "project");
});

test("append keeps existing globs and does not duplicate an exact ref", () => {
  assert.deepEqual(
    appendExactRef(["openai-codex/*", "xai/grok-4.6"], "openai-codex/gpt-6-astra"),
    ["openai-codex/*", "xai/grok-4.6", "openai-codex/gpt-6-astra"],
  );
  assert.deepEqual( appendExactRef(["openai-codex/gpt-6-astra"], "openai-codex/gpt-6-astra"), ["openai-codex/gpt-6-astra"]);
});

test("an empty list deletes the key instead of storing []", () => {
  assert.equal(patternsToStore(["", "  "]), undefined);
  assert.deepEqual(patternsToStore([" openai-codex/gpt-6-astra "]), ["openai-codex/gpt-6-astra"]);
  assert.equal(samePickerPatterns(undefined, []), true);
});

test("exact lines keep a thinking pin and a model id that contains slashes", () => {
  assert.deepEqual(exactRefOf("openai-codex/gpt-5.6-sol:high"), {
    provider: "openai-codex",
    id: "gpt-5.6-sol",
    pin: "high",
    ref: "openai-codex/gpt-5.6-sol",
  });
  assert.equal(exactRefOf("commandcode/deepseek/deepseek-v4.1-flash")?.id, "deepseek/deepseek-v4.1-flash");
  // A glob is a rule, not a model line; the panel never renders it.
  assert.equal(exactRefOf("openai-codex/*"), null);
  // A bare id is exact too: it names one model, just without a provider.
  assert.deepEqual(exactRefOf("gpt-4o"), { id: "gpt-4o", ref: "gpt-4o" });
  assert.deepEqual(exactRefOf("gpt-4o:high"), { id: "gpt-4o", pin: "high", ref: "gpt-4o" });
});

test("removing one model keeps other lines, including globs", async () => {
  const patterns = ["openai-codex/gpt-6-astra", "openai-codex/gpt-5.6-sol:high", "xai/*"];
  const matches = await resolvedMatches(patterns, ["openai-codex/gpt-6-astra", "openai-codex/gpt-5.6-sol", "xai/grok"]);
  assert.deepEqual(removeExactRef(patterns, "openai-codex/gpt-5.6-sol", matches), [ "openai-codex/gpt-6-astra", "xai/*", ]);
});

const visible = ["xai/grok-4.6", "xai/grok-4.7", "anthropic/claude-opus-4-8"];

const remove = async (patterns, ref, pins = {}) => removeVisibleModel({
  patterns, visible, pins, ref, matches: await resolvedMatches(patterns, visible),
});

test("an exact list loses the line, and emptying it is left to the caller to refuse", async () => {
  assert.deepEqual(await remove([...visible], "xai/grok-4.6"), [ "xai/grok-4.7", "anthropic/claude-opus-4-8", ]);
  // Not materialized into the models the caller never chose: an exact list that
  // empties out must be refused, not silently replaced.
  assert.deepEqual(await remove(["xai/grok-4.6"], "xai/grok-4.6"), []);
});

test("a glob is replaced by the models it resolved to, minus one", async () => {
  assert.deepEqual(await remove(["xai/*"], "xai/grok-4.6"), [ "xai/grok-4.7", "anthropic/claude-opus-4-8", ]);
});

test("a provider's models leave in one write, from an exact list or a glob", async () => {
  const xai = ["xai/grok-4.6", "xai/grok-4.7"];
  assert.deepEqual(await remove([...visible], xai), ["anthropic/claude-opus-4-8"]);
  assert.deepEqual(await remove(["xai/*", "anthropic/claude-opus-4-8"], xai), ["anthropic/claude-opus-4-8"]);
  assert.deepEqual(await remove(["xai/*"], xai, { "anthropic/claude-opus-4-8": "high" }), ["anthropic/claude-opus-4-8:high"]);
  assert.deepEqual(await remove(["xai/grok-4.6", "xai/grok-4.7"], xai), [], "emptying is still left to the caller to refuse");
});

test("a bare id line is removable through its canonical ref", async () => {
  // The panel names models canonically; a bare line names the same model, so
  // removing it must not silently match nothing and rewrite the whole list.
  assert.deepEqual(await remove(["grok-4.6"], "xai/grok-4.6"), []);
  // Removing a different model must leave the bare line alone.
  assert.deepEqual(await remove(["grok-4.6", "xai/grok-4.7:high"], "xai/grok-4.7"), [ "grok-4.6", ]);
});

test("removing one ambiguous expansion keeps other providers, pins and list position", async () => {
  const refs = ["a/same-id", "b/same-id", "c/same-id", "before/model", "after/model"];
  for (const suffix of ["", ":high"]) {
    const patterns = ["before/model", `same-id${suffix}`, "after/model:low", "unavailable"];
    const matches = await resolvedMatches(patterns, refs);
    const expected = ["before/model", `b/same-id${suffix}`, `c/same-id${suffix}`, "after/model:low", "unavailable"];
    assert.deepEqual(removeExactRef(patterns, "a/same-id", matches), expected);
    assert.deepEqual(removeVisibleModel({ patterns, visible: refs, pins: {}, matches, ref: "a/same-id" }), expected);
    assert.deepEqual(patterns, ["before/model", `same-id${suffix}`, "after/model:low", "unavailable"]);
  }
});

test("a bare entry alone can lose either provider without emptying the list", async () => {
  const refs = ["a/same-id", "b/same-id"];
  const patterns = ["same-id:high"];
  const matches = await resolvedMatches(patterns, refs);
  for (const [removed, kept] of [["a", "b"], ["b", "a"]]) {
    assert.deepEqual(removeVisibleModel({ patterns, visible: refs, pins: {}, matches, ref: `${removed}/same-id` }), [`${kept}/same-id:high`]);
  }
});

test("removal follows SDK case-insensitive and slash-containing id resolution", async () => {
  const refs = ["a/vendor/same-id", "b/vendor/same-id"];
  const patterns = ["VENDOR/SAME-ID:high", "missing"];
  const matches = await resolvedMatches(patterns, refs);
  assert.deepEqual(removeExactRef(patterns, "a/vendor/same-id", matches), ["b/vendor/same-id:high", "missing"]);
  // A no-match fallback must never turn an unavailable entry into a matching one.
  assert.deepEqual(matches.missing, []);
  assert.deepEqual(removeExactRef(["missing"], "a/vendor/same-id", matches), ["missing"]);
});

test("overlapping bare and qualified entries retain the other provider's per-entry pins", async () => {
  const patterns = ["same-id:low", "a/same-id:high", "b/same-id:off"];
  const matches = await resolvedMatches(patterns, ["a/same-id", "b/same-id"]);
  assert.deepEqual(removeExactRef(patterns, "a/same-id", matches), ["b/same-id:low", "b/same-id:off"]);
});

test("a written-out list keeps the thinking level its rule pinned", async () => {
  assert.deepEqual(
    await remove(["xai/*"], "xai/grok-4.6", { "xai/grok-4.7": "high" }),
    ["xai/grok-4.7:high", "anthropic/claude-opus-4-8"],
  );
});

test("only a nonempty list of exact lines counts as exact", () => {
  assert.equal(isExactList([...visible]), true);
  assert.equal(isExactList(["xai/grok-4.6", "xai/*"]), false);
  // A bare id is exact: it names one model.
  assert.equal(isExactList(["grok-4.6"]), true);
  // An empty list is the "every model" state, not an exact list.
  assert.equal(isExactList([]), false);
});

test("entries that no longer resolve are reported, globs excluded", () => {
  assert.deepEqual(
    unresolvedPatterns({
      patterns: ["xai/grok-4.6", "xai/grok-gone", "xai/*", "grok-4.6", "grok-4.7:high", "grok-gone"],
      visible: ["xai/grok-4.6", "xai/grok-4.7"],
    }),
    // A bare id is dead when no visible model carries that id, and it must stay
    // removable, or the user has to edit settings.json by hand.
    ["xai/grok-gone", "grok-gone"],
  );
});

test("definitions lost is credential-blind, so an outage is not a deletion", () => {
  const before = new Set(["xai/grok-4.6", "openai/gpt-5", "acme/only-mine"]);
  const after = new Set(["xai/grok-4.6", "openai/gpt-5"]);
  assert.deepEqual(
    definitionsLost({ patterns: ["xai/grok-4.6", "acme/only-mine", "gone/model"], before, after }),
    ["acme/only-mine"],
  );
  // A bare pattern states no provider, so it is never attributed to a definition.
  assert.deepEqual( definitionsLost({ patterns: ["acme/only-mine", "only-mine"], before, after }), ["acme/only-mine"]);
});

// model-timing
const { TimingRecorder, foldModelTiming, MODEL_TIMING_TYPE } = await jiti.import("./model-timing.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

function assistant(timestamp, output, stopReason = "stop") {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: "test",
    model: "m",
    usage: { input: 1, output, cacheRead: 0, cacheWrite: 0, totalTokens: 1 + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp,
  };
}

/** Replays one call: request at `at`, events at the given clock times, ending at `end`. */
function call(recorder, clock, message, updates, end) {
  recorder.observe({ type: "message_start", message });
  for (const [time, update] of updates) {
    clock.now = time;
    recorder.observe({ type: "message_update", message, assistantMessageEvent: update });
  }
  clock.now = end;
  recorder.observe({ type: "message_end", message });
}

test("records TTFT from the first non-empty delta, thinking included, and skips failed calls", () => {
  const clock = { now: 0 };
  const recorder = new TimingRecorder(() => clock.now);
  const entries = [];
  const sm = { appendCustomEntry: (customType, data) => { entries.push({ customType, data }); return "x"; } };

  call(recorder, clock, assistant(1_000, 60), [
    [1_100, { type: "text_start" }],
    [1_200, { type: "thinking_delta", delta: "" }],
    [1_800, { type: "thinking_delta", delta: "hm" }],
    [2_000, { type: "text_delta", delta: "ok" }],
  ], 4_800);
  call(recorder, clock, assistant(5_000, 3), [[5_300, { type: "toolcall_start" }]], 5_400);
  call(recorder, clock, assistant(6_000, 0, "aborted"), [[6_100, { type: "text_delta", delta: "x" }]], 6_200);
  call(recorder, clock, assistant(7_000, 0, "error"), [], 7_100);

  recorder.flush(sm);
  recorder.flush(sm); // nothing pending: no second entry
  assert.deepEqual(entries, [{
    customType: MODEL_TIMING_TYPE,
    data: { v: 1, calls: [{ at: 1_000, ttft: 800, gen: 3_000 }, { at: 5_000, ttft: 300, gen: 100 }] },
  }]);
});

test("persisted timing stays out of model context and folds with ratio-of-sums speed", () => {
  const sm = SessionManager.inMemory("/tmp");
  sm.appendMessage({ role: "user", content: "hi", timestamp: 900 });
  sm.appendMessage(assistant(1_000, 60));
  sm.appendMessage(assistant(5_000, 3));
  const recorder = new TimingRecorder();
  recorder.pending = [{ at: 1_000, ttft: 800, gen: 3_000 }, { at: 5_000, ttft: 300, gen: 100 }, { at: 9_999, ttft: 100, gen: 50 }];
  recorder.flush(sm);
  sm.appendMessage({ role: "user", content: "next", timestamp: 10_000 });

  assert.equal(sm.buildSessionContext().messages.length, 4);
  assert.deepEqual(foldModelTiming(sm.getEntries()), {
    calls: 3,
    ttftMs: 1_200,
    // Excluded from speed: the 100 ms burst (below MIN_DECODE_MS) and the call without output tokens.
    genMs: 3_000,
    genTokens: 60,
  });
});

test("ignores malformed timing entries", () => {
  const entries = [
    { type: "custom", customType: MODEL_TIMING_TYPE, data: { v: 2, calls: [{ at: 1, ttft: 1, gen: 1 }] } },
    { type: "custom", customType: MODEL_TIMING_TYPE, data: { v: 1, calls: [{ at: 1, ttft: -1, gen: 1 }, null, { at: 1, ttft: "1", gen: 1 }] } },
  ];
  assert.equal(foldModelTiming(entries).calls, 0);
});

test("reply group: average TTFT and summed speed over its recorded calls", async () => {
  const { turnModelTiming, formatModelTiming } = await jiti.import("./model-timing.ts");
  assert.equal(turnModelTiming([{ usage: { output: 5 } }]), null);
  const timing = turnModelTiming([
    { modelTiming: { at: 1, ttft: 2_000, gen: 500 }, usage: { output: 50 } },
    { modelTiming: { at: 4, ttft: 1_000, gen: 4_000 }, usage: { output: 0 } },
    { usage: { output: 9 } }, // no record (e.g. aborted): ignored
    { modelTiming: { at: 2, ttft: 900, gen: 1_500 }, usage: { output: 150 } },
    { modelTiming: { at: 3, ttft: 100, gen: 5 }, usage: { output: 140 } }, // burst: TTFT only
  ]);
  assert.deepEqual(timing, { calls: 4, ttftMs: 4_000, genMs: 2_000, genTokens: 200 });
  assert.deepEqual(formatModelTiming(timing), { ttft: "1.0s", tps: "100 tok/s", text: "1.0s · 100 tok/s" });
});

test("session reader attaches each call's record, even when the timing entry is past the page", async () => {
  const { buildSessionContext } = await jiti.import("./session-reader.ts");
  const sm = SessionManager.inMemory("/tmp");
  sm.appendMessage({ role: "user", content: "hi", timestamp: 900 });
  const assistantId = sm.appendMessage(assistant(1_000, 60));
  const recorder = new TimingRecorder();
  recorder.pending = [{ at: 1_000, ttft: 800, gen: 3_000 }];
  recorder.flush(sm);
  const entries = sm.getEntries();

  const full = buildSessionContext(entries);
  assert.deepEqual(full.messages.at(-1).modelTiming, { at: 1_000, ttft: 800, gen: 3_000 });
  // An older page ending at the assistant: the timing entry lies outside the slice.
  const page = buildSessionContext(entries, assistantId, { tail: 2 });
  assert.deepEqual(page.messages.at(-1).modelTiming, { at: 1_000, ttft: 800, gen: 3_000 });
});

test("deferred zero-usage toolUse steps roll their decode time into the turn's closing output", async () => {
  const { turnModelTiming } = await jiti.import("./model-timing.ts");
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const sm = SessionManager.inMemory("/tmp");
  sm.appendMessage({ role: "user", content: "go", timestamp: 900 });
  sm.appendMessage({ ...assistant(1_000, 0, "toolUse"), provider: "antigravity", model: "gemini-4-neon", usage: zeroUsage });
  sm.appendMessage({ ...assistant(2_000, 0, "toolUse"), provider: "antigravity", model: "gemini-4-neon", usage: zeroUsage });
  sm.appendMessage({ ...assistant(3_000, 1_500, "stop"), provider: "antigravity", model: "gemini-4-neon" });
  const recorder = new TimingRecorder();
  recorder.pending = [
    { at: 1_000, ttft: 300, gen: 4_000 },
    { at: 2_000, ttft: 400, gen: 5_990 },
    { at: 3_000, ttft: 200, gen: 10 },
  ];
  recorder.flush(sm);
  assert.deepEqual(foldModelTiming(sm.getEntries()), { calls: 3, ttftMs: 900, genMs: 10_000, genTokens: 1_500 });

  const turn = turnModelTiming([
    { provider: "antigravity", model: "gemini-4-neon", stopReason: "toolUse", usage: zeroUsage, modelTiming: { at: 1_000, ttft: 300, gen: 4_000 } },
    { provider: "antigravity", model: "gemini-4-neon", stopReason: "toolUse", usage: zeroUsage, modelTiming: { at: 2_000, ttft: 400, gen: 5_990 } },
    { provider: "antigravity", model: "gemini-4-neon", stopReason: "stop", usage: { input: 100, output: 1_500 }, modelTiming: { at: 3_000, ttft: 200, gen: 10 } },
  ]);
  assert.deepEqual(turn, { calls: 3, ttftMs: 900, genMs: 10_000, genTokens: 1_500 });
});

test("non-antigravity zero toolUse, sibling branches, and carried steer turns do not skew TPS", async () => {
  const { turnModelTiming } = await jiti.import("./model-timing.ts");
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  // 1. Non-antigravity zero-usage toolUse must not transfer decode time to the next call.
  const otherTurn = turnModelTiming([
    { provider: "openai-compat", model: "local", stopReason: "toolUse", usage: zeroUsage, modelTiming: { at: 1, ttft: 200, gen: 4_000 } },
    { provider: "openai-compat", model: "local", stopReason: "stop", usage: { input: 10, output: 100 }, modelTiming: { at: 2, ttft: 100, gen: 1_000 } },
  ]);
  assert.deepEqual(otherTurn, { calls: 2, ttftMs: 300, genMs: 1_000, genTokens: 100 });

  // 2. Sibling branches under the same user node must not leak deferred gen across branches.
  const entries = [
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "hi", timestamp: 900 } },
    // Branch A: unfinished deferred toolUse (4s)
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:01Z", message: { ...assistant(1_000, 0, "toolUse"), provider: "antigravity", model: "gemini-4-neon", usage: zeroUsage } },
    // Branch B: sibling directly under u1, settles in 1s for 100 tokens
    { type: "message", id: "b1", parentId: "u1", timestamp: "2026-01-01T00:00:02Z", message: { ...assistant(2_000, 100, "stop"), provider: "antigravity", model: "gemini-4-neon" } },
    // Steer-carried turn: keeps TTFT, excluded from TPS
    { type: "message", id: "c1", parentId: "b1", timestamp: "2026-01-01T00:00:03Z", message: { ...assistant(3_000, 500, "stop"), provider: "antigravity", model: "gemini-4-neon", usage: { input: 10, output: 500, cacheRead: 0, cacheWrite: 0, carried: true } } },
    { type: "custom", id: "t1", parentId: "c1", timestamp: "2026-01-01T00:00:04Z", customType: MODEL_TIMING_TYPE, data: { v: 1, calls: [
      { at: 1_000, ttft: 200, gen: 4_000 },
      { at: 2_000, ttft: 300, gen: 1_000 },
      { at: 3_000, ttft: 400, gen: 1_000 },
    ] } },
  ];
  assert.deepEqual(foldModelTiming(entries), { calls: 3, ttftMs: 900, genMs: 1_000, genTokens: 100 });
});

// models-cache
function modelsData(id) {
  return {
    models: { [`provider:${id}`]: id },
    modelList: [{ id, name: id, provider: "provider" }],
    defaultModel: null,
    thinkingLevels: {},
    thinkingLevelMaps: {},
  };
}

test("caches model data independently for each cwd", async () => {
  invalidateModelsCache();
  let firstLoads = 0;
  let secondLoads = 0;

  const first = await loadModelsWithCache("/first", async () => {
    firstLoads += 1;
    return modelsData("first");
  });
  await loadModelsWithCache("/second", async () => {
    secondLoads += 1;
    return modelsData("second");
  });
  const firstAgain = await loadModelsWithCache("/first", async () => {
    firstLoads += 1;
    return modelsData("replacement");
  });

  assert.deepEqual(firstAgain, first);
  assert.equal(firstLoads, 1);
  assert.equal(secondLoads, 1);
});

test("shares one loader between concurrent requests for the same cwd", async () => {
  invalidateModelsCache();
  let loads = 0;
  let finishLoad;
  const loader = () => {
    loads += 1;
    return new Promise((resolve) => { finishLoad = resolve; });
  };

  const first = loadModelsWithCache("/shared", loader);
  const second = loadModelsWithCache("/shared", loader);
  await Promise.resolve();

  assert.equal(loads, 1);
  finishLoad(modelsData("shared"));
  assert.deepEqual(await second, await first);
});

test("does not cache a stale load that finishes after invalidation", async () => {
  invalidateModelsCache();
  let finishOldLoad;
  const oldLoad = loadModelsWithCache("/stale", () => new Promise((resolve) => { finishOldLoad = resolve; }));
  await Promise.resolve();

  invalidateModelsCache();
  let freshLoads = 0;
  const fresh = await loadModelsWithCache("/stale", async () => {
    freshLoads += 1;
    return modelsData("fresh");
  });
  finishOldLoad(modelsData("stale"));
  await oldLoad;

  const cached = await loadModelsWithCache("/stale", async () => {
    freshLoads += 1;
    return modelsData("unexpected");
  });
  assert.deepEqual(cached, fresh);
  assert.equal(freshLoads, 1);
});

test("retries after a model load fails", async () => {
  invalidateModelsCache();
  await assert.rejects(loadModelsWithCache("/failed", async () => { throw new Error("load failed"); }), /load failed/);

  let retries = 0;
  const fresh = await loadModelsWithCache("/failed", async () => {
    retries += 1;
    return modelsData("fresh");
  });
  assert.deepEqual(fresh, modelsData("fresh"));
  assert.equal(retries, 1);
});

test("adds runtime errors without discarding available models", () => {
  const data = modelsData("builtin");
  const result = withModelRuntimeError(data, "Invalid models.json schema");

  assert.deepEqual(result, { ...data, modelError: "Invalid models.json schema", });
});

test("uses a safe error for unexpected model load failures", () => {
  const data = {
    ...modelsData("builtin"),
    modelError: "Failed to load /Users/example/.pi/agent/models.json with token secret",
  };
  const result = withSafeModelLoadFailure(data);

  assert.deepEqual(result, {
    ...data,
    modelError: "Model list is temporarily unavailable. Check your configuration and try again.",
  });
});

// models-client-cache
function clientCacheModelsData(id) {
  const { models, modelList } = modelsData(id);
  return { models, modelList, defaultModel: { provider: "provider", modelId: id } };
}

test("shares a fresh model snapshot across chat tabs", async () => {
  let loads = 0;
  const first = await loadModelsWithClientCache("/fresh-project", async () => {
    loads += 1;
    return clientCacheModelsData("first");
  });

  assert.strictEqual(peekModelsClientCache("/fresh-project"), first);
  const second = await loadModelsWithClientCache("/fresh-project", async () => {
    loads += 1;
    return clientCacheModelsData("second");
  });

  assert.strictEqual(second, first);
  assert.equal(loads, 1);
});

test("deduplicates concurrent loads for one cwd", async () => {
  const loaded = Promise.withResolvers();
  let loads = 0;
  const loader = async () => {
    loads += 1;
    return loaded.promise;
  };

  const first = loadModelsWithClientCache("/concurrent-project", loader);
  const second = loadModelsWithClientCache("/concurrent-project", loader);
  await Promise.resolve();

  assert.equal(loads, 1);
  loaded.resolve(clientCacheModelsData("shared"));
  assert.strictEqual(await second, await first);
});

test("keeps a stale snapshot visible while refreshing it", async (t) => {
  let now = 1_000;
  t.mock.method(Date, "now", () => now);
  const stale = await loadModelsWithClientCache("/stale-project", async () => clientCacheModelsData("stale"));

  now += 60_001;
  const refreshed = Promise.withResolvers();
  const loading = loadModelsWithClientCache("/stale-project", async () => refreshed.promise);

  assert.strictEqual(peekModelsClientCache("/stale-project"), stale);
  refreshed.resolve(clientCacheModelsData("fresh"));
  const fresh = await loading;
  assert.strictEqual(peekModelsClientCache("/stale-project"), fresh);
});

test("force refreshes a fresh snapshot without duplicating requests", async () => {
  await loadModelsWithClientCache("/force-project", async () => clientCacheModelsData("old"));
  const refreshed = Promise.withResolvers();
  let loads = 0;
  const loader = async () => {
    loads += 1;
    return refreshed.promise;
  };

  const first = loadModelsWithClientCache("/force-project", loader, { force: true, refreshToken: 1 });
  const second = loadModelsWithClientCache("/force-project", loader, { force: true, refreshToken: 1 });
  await Promise.resolve();
  assert.equal(loads, 1);

  refreshed.resolve(clientCacheModelsData("new"));
  assert.strictEqual(await second, await first);
});

test("queues a forced refresh behind an older ordinary load", async () => {
  const ordinary = Promise.withResolvers();
  const forced = Promise.withResolvers();
  const first = loadModelsWithClientCache("/queued-force-project", async () => ordinary.promise);
  const refresh = loadModelsWithClientCache( "/queued-force-project", async () => forced.promise, { force: true });

  ordinary.resolve(clientCacheModelsData("old"));
  assert.equal((await first).defaultModel.modelId, "old");
  await Promise.resolve();
  assert.equal(peekModelsClientCache("/queued-force-project").defaultModel.modelId, "old");

  forced.resolve(clientCacheModelsData("new"));
  const refreshed = await refresh;
  assert.equal(refreshed.defaultModel.modelId, "new");
  assert.strictEqual(peekModelsClientCache("/queued-force-project"), refreshed);
});

test("queues a newer forced refresh behind an older refresh generation", async () => {
  const firstRefresh = Promise.withResolvers();
  const secondRefresh = Promise.withResolvers();
  const first = loadModelsWithClientCache(
    "/refresh-generations-project",
    async () => firstRefresh.promise,
    { force: true, refreshToken: 1 },
  );
  const second = loadModelsWithClientCache(
    "/refresh-generations-project",
    async () => secondRefresh.promise,
    { force: true, refreshToken: 2 },
  );

  firstRefresh.resolve(clientCacheModelsData("old"));
  assert.equal((await first).defaultModel.modelId, "old");
  secondRefresh.resolve(clientCacheModelsData("new"));

  const refreshed = await second;
  assert.equal(refreshed.defaultModel.modelId, "new");
  assert.strictEqual(peekModelsClientCache("/refresh-generations-project"), refreshed);
});

test("retains the previous snapshot when a refresh fails", async () => {
  const previous = await loadModelsWithClientCache("/failed-project", async () => clientCacheModelsData("old"));
  await assert.rejects(
    loadModelsWithClientCache("/failed-project", async () => { throw new Error("offline"); }, { force: true }),
    /offline/,
  );

  assert.strictEqual(peekModelsClientCache("/failed-project"), previous);
});

test("does not replace a usable snapshot with an empty model error response", async () => {
  const previous = await loadModelsWithClientCache("/model-error-project", async () => clientCacheModelsData("old"));
  await assert.rejects(
    loadModelsWithClientCache("/model-error-project", async () => ({
      models: {},
      modelList: [],
      modelError: "temporarily unavailable",
    }), { force: true }),
    /temporarily unavailable/,
  );

  assert.strictEqual(peekModelsClientCache("/model-error-project"), previous);
});

test("preserves missingCwd on rejected empty model-error responses", async () => {
  const missingCwd = "/repo-worktrees/removed";
  let caught;
  try {
    await loadModelsWithClientCache("/missing-worktree-project", async () => ({
      models: {},
      modelList: [],
      modelError: "temporarily unavailable",
      missingCwd,
    }), { force: true });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.equal(caught.reason, "cwd-missing");
  assert.equal(caught.cwd, missingCwd);
});
test("seeds the first render from the last stored snapshot after a page load", async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, String(value)),
  };
  try {
    // A previous page load stored this snapshot; this module has never loaded the key.
    store.set("pi-web:models:/reloaded-project", JSON.stringify(clientCacheModelsData("stored")));
    assert.deepEqual(peekModelsClientCache("/reloaded-project"), clientCacheModelsData("stored"));

    // It only seeds the render: a load still fetches, and the fresh result is stored.
    let loads = 0;
    const fresh = await loadModelsWithClientCache("/reloaded-project", async () => {
      loads += 1;
      return clientCacheModelsData("fresh");
    });
    assert.equal(loads, 1);
    assert.deepEqual(JSON.parse(store.get("pi-web:models:/reloaded-project")), fresh);
  } finally {
    delete globalThis.localStorage;
  }
});

// models-config-store
const {
  ModelsConfigReadError,
  normalizeModelsConfigCosts,
  readModelsConfig,
  readModelsConfigResult,
  writeModelsConfig,
} = await jiti.import("./models-config-store.ts");
const { buildSessionContext, getSessionEntries } = await jiti.import("./session-reader.ts");

function createTempRoot(t) {
  const root = makeTempDir(t, "pi-web-models-config-");
  return root;
}

const configStoreModelsData = (id) => ({ ...modelsData(id), thinkingLevelPins: {} });

test("adaptive thinking provider defaults and model overrides round-trip through temp models.json", async (t) => {
  const root = createTempRoot(t);
  const path = join(root, "models.json");
  const { setCompatBool } = await jiti.import("../components/models-config-helpers.ts");
  const provider = {
    api: "anthropic-messages",
    baseUrl: "https://models.example.test",
    compat: { forceAdaptiveThinking: true, supportsToolChoice: true },
    models: [{ id: "custom-claude", reasoning: true, compat: { supportsToolChoice: false } }],
  };
  for (const enabled of [false, true]) {
    const model = setCompatBool(provider.models[0], "forceAdaptiveThinking", enabled);
    const config = { providers: { acme: { ...provider, models: [model] } } };
    writeModelsConfig(config, path);
    const saved = readModelsConfig(path);
    assert.deepEqual(saved, config);
    assert.equal(saved.providers.acme.models[0].compat.forceAdaptiveThinking, enabled);
    assert.equal(saved.providers.acme.compat.forceAdaptiveThinking, true);
  }
});

test("per-model URLs round-trip, override only one model, and clear back to inheritance", async (t) => {
  const root = createTempRoot(t);
  const modelsPath = join(root, "models.json");
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { inheritedModelFields } = await jiti.import("./model-discovery-auth.ts");
  const provider = {
    baseUrl: "https://provider.invalid", api: "anthropic-messages",
    models: [
      { id: "one", api: "openai-responses", baseUrl: "https://model.invalid/v1", headers: { "x-example": "keep" } },
      { id: "two" },
    ],
  };
  const options = { authPath: join(root, "auth.json"), modelsPath, modelsStorePath: join(root, "models-store.json"), refreshOnCreate: false };
  writeModelsConfig({ providers: { relay: provider } }, modelsPath);
  assert.deepEqual(readModelsConfig(modelsPath), { providers: { relay: provider } });
  const runtime = await ModelRuntime.create(options);
  assert.equal(runtime.getError(), undefined);
  const saved = runtime.getModel("relay", "one");
  assert.equal(saved.baseUrl, "https://model.invalid/v1");
  assert.equal(runtime.getModel("relay", "two").baseUrl, provider.baseUrl);
  assert.equal(runtime.getModel("relay", "two").api, provider.api);

  delete provider.models[0].baseUrl;
  writeModelsConfig({ providers: { relay: provider } }, modelsPath);
  assert.equal(Object.hasOwn(readModelsConfig(modelsPath).providers.relay.models[0], "baseUrl"), false);
  const reset = await ModelRuntime.create(options);
  assert.equal(reset.getError(), undefined);
  assert.equal(reset.getModel("relay", "one").baseUrl, provider.baseUrl);
  assert.equal(reset.getModel("relay", "one").api, "openai-responses");
  // The connection-test sandbox must agree even while its runtime still has the saved URL.
  const draft = provider.models[0];
  const inherited = inheritedModelFields(draft, saved, provider);
  assert.equal(inherited.baseUrl, undefined);
  writeModelsConfig({ providers: { relay: { ...provider, models: [{ ...draft, ...inherited }] } } }, modelsPath);
  assert.equal((await ModelRuntime.create(options)).getModel("relay", "one").baseUrl, provider.baseUrl);
});

test("saving models.json atomically invalidates the model-list cache", async (t) => {
  const root = createTempRoot(t);
  const modelsPath = join(root, "agent", "models.json");
  const config = {
    providers: {
      acme: { baseUrl: "https://models.example.test/v1", api: "openai-completions", models: [{ id: "acme-2" }] },
    },
  };
  let loads = 0;

  invalidateModelsCache();
  await loadModelsWithCache(root, async () => configStoreModelsData(`load-${++loads}`));
  writeModelsConfig(config, modelsPath);
  const reloaded = await loadModelsWithCache(root, async () => configStoreModelsData(`load-${++loads}`));

  assert.equal(loads, 2);
  assert.equal(reloaded.modelList[0].id, "load-2");
  assert.deepEqual(readModelsConfig(modelsPath), config);
  assert.deepEqual(readdirSync(join(root, "agent")), ["models.json"]);
  if (process.platform !== "win32") {
    assert.equal(statSync(modelsPath).mode & 0o777, 0o600);
  }
});

test("models.json writes fill partial cost groups with zero and remove empty groups", (t) => {
  const root = createTempRoot(t);
  const modelsPath = join(root, "agent", "models.json");
  const config = {
    providers: {
      acme: {
        models: [
          { id: "empty-cost", cost: {} },
          { id: "partial-cost", cost: { input: 1, output: 2, cacheRead: 0.1 } },
          { id: "complete-cost", cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.1 } },
        ],
        modelOverrides: { inherited: { cost: { input: 3 } } },
      },
    },
  };

  const normalized = normalizeModelsConfigCosts(config);
  assert.deepEqual(normalized.providers.acme.models, [
    { id: "empty-cost" },
    { id: "partial-cost", cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 } },
    { id: "complete-cost", cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.1 } },
  ]);
  assert.deepEqual(normalized.providers.acme.modelOverrides, { inherited: { cost: { input: 3 } }, });
  assert.deepEqual(config.providers.acme.models[0], { id: "empty-cost", cost: {} });

  writeModelsConfig(config, modelsPath);
  assert.deepEqual(readModelsConfig(modelsPath), normalized);
});

test("saving models.json drops blank model rows without hiding other schema errors", (t) => {
  const root = createTempRoot(t);
  const modelsPath = join(root, "agent", "models.json");

  writeModelsConfig({
    providers: {
      acme: {
        baseUrl: "https://models.example.test/v1",
        api: "openai-completions",
        models: [
          { id: "working-model", cost: { input: 1 } },
          { id: "" },
          { id: "  " },
          { id: 42 },
          { name: "Missing identifier" },
          null,
        ],
      },
    },
  }, modelsPath);

  assert.deepEqual(readModelsConfig(modelsPath), {
    providers: {
      acme: {
        baseUrl: "https://models.example.test/v1",
        api: "openai-completions",
        models: [
          { id: "working-model", cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } },
          { id: 42 },
          { name: "Missing identifier" },
          null,
        ],
      },
    },
  });
});

test("an existing session opens after its historical model is removed from config", (t) => {
  const root = createTempRoot(t);
  const sessionPath = join(root, "session.jsonl");
  const modelsPath = join(root, "models.json");
  const records = [
    { type: "session", version: 3, id: "existing-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: root },
    {
      type: "model_change", id: "model-old", parentId: null, provider: "retired-provider", modelId: "retired-model",
      timestamp: "2026-01-01T00:00:01.000Z",
    },
    {
      type: "message", id: "user-1", parentId: "model-old", timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "user", content: "keep this conversation" },
    },
    {
      type: "message", id: "assistant-1", parentId: "user-1", timestamp: "2026-01-01T00:00:03.000Z",
      message: {
        role: "assistant",
        provider: "retired-provider",
        model: "retired-model",
        content: [{ type: "text", text: "still readable" }],
      },
    },
  ];
  writeFileSync(sessionPath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);

  writeModelsConfig({
    providers: {
      "retired-provider": {
        baseUrl: "https://retired.example.test/v1",
        api: "openai-completions",
        models: [{ id: "retired-model" }],
      },
    },
  }, modelsPath);
  const beforeChange = buildSessionContext(getSessionEntries(sessionPath));
  assert.equal(beforeChange.messages[1].content[0].text, "still readable");

  writeModelsConfig({
    providers: {
      replacement: {
        baseUrl: "https://replacement.example.test/v1",
        api: "openai-completions",
        models: [{ id: "replacement-model" }],
      },
    },
  }, modelsPath);

  const afterChange = buildSessionContext(getSessionEntries(sessionPath));
  assert.deepEqual(afterChange.entryIds, ["user-1", "assistant-1"]);
  assert.equal(afterChange.messages[0].content, "keep this conversation");
  assert.equal(afterChange.messages[1].content[0].text, "still readable");
});

test("models.json keeps the SDK's JSONC tolerance and refuses to overwrite an unreadable file", (t) => {
  const root = createTempRoot(t);
  const agentDir = join(root, "agent");
  const modelsPath = join(agentDir, "models.json");
  mkdirSync(agentDir, { recursive: true });

  // The SDK's ModelConfig.load strips comments and trailing commas; the web
  // reader must agree or a hand-edited file reads as empty and the next save
  // silently replaces every provider with nothing.
  writeFileSync(modelsPath, `{
  // hand-written comment
  "providers": {
    "acme": {
      "baseUrl": "https://models.example.test/v1",
      "api": "openai-completions",
      "models": [{ "id": "acme-1" },],
    },
  },
}`);
  const parsed = readModelsConfigResult(modelsPath);
  assert.equal(parsed.error, undefined);
  assert.deepEqual(parsed.config.providers.acme.models, [{ id: "acme-1" }]);

  // Unparseable content is reported, and saving over it is refused.
  const broken = "{ \"providers\": { \"acme\": ";
  writeFileSync(modelsPath, broken);
  assert.match(readModelsConfigResult(modelsPath).error ?? "", /Failed to read/);
  assert.deepEqual(readModelsConfigResult(modelsPath).config, { providers: {} });
  assert.throws( () => writeModelsConfig({ providers: { replacement: {} } }, modelsPath), ModelsConfigReadError);
  assert.equal(readFileSync(modelsPath, "utf8"), broken);

  // A missing file is an ordinary empty config, not a read failure.
  const missing = join(agentDir, "absent.json");
  assert.deepEqual(readModelsConfigResult(missing), { config: { providers: {} } });
  writeModelsConfig({ providers: {} }, missing);
  assert.deepEqual(readModelsConfig(missing), { providers: {} });
});

test("models.json BOM, empty files, and string-contained commas match the SDK parser", async (t) => {
  const modelsPath = join(createTempRoot(t), "models.json");
  const { importSdkFile } = await jiti.import("./builtin-extensions.ts");
  const sdk = await importSdkFile("utils/json.js");
  for (const secret of ["key,}", "key,]", 'escaped \\"quote,} // not a comment', "line\n,}", "https://example.test/a//b"]) {
    const source = `{"providers":{"acme":{"apiKey":${JSON.stringify(secret)},"models":[{"id":"m",},],},},}`;
    writeFileSync(modelsPath, `\uFEFF// comment\n${source}`);
    const result = readModelsConfigResult(modelsPath);
    assert.equal(result.error, undefined);
    assert.equal(result.config.providers.acme.apiKey, secret);
    assert.deepEqual(result.config, JSON.parse(sdk.stripJsonComments(source)));
  }
  for (const source of ["", "  \n", "\uFEFF", "\uFEFF  \n"]) {
    writeFileSync(modelsPath, source);
    assert.deepEqual(readModelsConfigResult(modelsPath), { config: { providers: {} } });
  }
});

test("saving drops override fields the definition already states", (t) => {
  const root = createTempRoot(t);
  const modelsPath = join(root, "agent", "models.json");

  writeModelsConfig({
    providers: {
      acme: {
        baseUrl: "https://acme.test/v1",
        api: "openai-completions",
        models: [{
          id: "m1",
          name: "From definition",
          contextWindow: 1000,
          cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
          thinkingLevelMap: { minimal: null, low: "low", high: "high" },
        }, { type: "classifier", id: "shared-id", name: "Decision", contextWindow: 1000 }],
        modelOverrides: {
          // Same id, but the definition is another model type (pi 1.11.0).
          "shared-id": { name: "Chat", contextWindow: 2000 },
          // `name`/`contextWindow` are stated by the definition: the panel could
          // never change them while this override won. `input` is stated too.
          m1: {
            name: "Stale override name",
            contextWindow: 2000,
            cost: { input: 99 },
            thinkingLevelMap: { minimal: "minimal", off: "off" },
          },
          // No definition for this id: it is a pure catalog override, untouched.
          "catalog-only": { name: "Catalog", cost: { input: 7 } },
        },
      },
    },
  }, modelsPath);

  const saved = readModelsConfig(modelsPath);
  assert.deepEqual(saved.providers.acme.modelOverrides, {
    // `name`, `contextWindow` and every `cost` rate are stated by the definition,
    // so the stale override fields are gone. `thinkingLevelMap.off` survives
    // because the definition does not mention that level — the SDK merges the
    // level map key by key, so this leaf still applies.
    m1: { thinkingLevelMap: { off: "off" } },
    "shared-id": { name: "Chat", contextWindow: 2000 },
    // Untouched: no definition shadows this id.
    "catalog-only": { name: "Catalog", cost: { input: 7 } },
  });
  // The definition itself is never rewritten.
  assert.equal(saved.providers.acme.models[0].name, "From definition");
  assert.equal(saved.providers.acme.models[0].cost.input, 1);

  // A provider with no overrides at all round-trips untouched.
  const clean = { providers: { beta: { baseUrl: "https://beta.test/v1", api: "openai-completions", models: [{ id: "b1" }] } } };
  writeModelsConfig(clean, modelsPath);
  assert.deepEqual(readModelsConfig(modelsPath), clean);
});

test("writeModelsConfig refuses a non-object samplingParams and round-trips objects", (t) => {
  const path = join(createTempRoot(t), "models.json");
  for (const bad of ["{bad", [1], null, 3]) {
    assert.throws(() => writeModelsConfig({ providers: { p: { models: [{ id: "m", samplingParams: bad }] } } }, path), /samplingParams of p\/m/);
    assert.throws(() => writeModelsConfig({ providers: { p: { modelOverrides: { m: { samplingParams: bad } } } } }, path), /samplingParams of p\/m/);
  }
  const data = { providers: { p: { models: [{ id: "m", samplingParams: { instructions: "x", nested: { a: true } } }], modelOverrides: { o: { samplingParams: { t: 1 } } } } } };
  writeModelsConfig(data, path);
  assert.throws(() => writeModelsConfig({ providers: { p: { models: [{ id: "m", samplingParams: null }] } } }, path), /samplingParams of p\/m/);
  assert.deepEqual(readModelsConfig(path), data);
});

test("writeModelsConfig refuses a samplingParamsByThinkingLevel pi would refuse, round-trips valid ones and drops a cleared key", (t) => {
  const path = join(createTempRoot(t), "models.json");
  for (const bad of ["{bad", [1], null, { off: 0.7 }, { high: [] }, { typo: { top_k: 1 } }]) {
    assert.throws(() => writeModelsConfig({ providers: { p: { models: [{ id: "m", samplingParamsByThinkingLevel: bad }] } } }, path), /samplingParamsByThinkingLevel of p\/m/);
    assert.throws(() => writeModelsConfig({ providers: { p: { modelOverrides: { m: { samplingParamsByThinkingLevel: bad } } } } }, path), /samplingParamsByThinkingLevel of p\/m/);
  }
  const data = { providers: { p: { models: [{ id: "m", samplingParams: { temperature: 1 }, samplingParamsByThinkingLevel: { off: { temperature: 0.7 }, high: { top_k: 20 } } }] } } };
  writeModelsConfig(data, path);
  assert.deepEqual(readModelsConfig(path), data);
  writeModelsConfig({ providers: { p: { models: [{ id: "m", samplingParams: { temperature: 1 }, samplingParamsByThinkingLevel: undefined }] } } }, path);
  assert.deepEqual(readModelsConfig(path), { providers: { p: { models: [{ id: "m", samplingParams: { temperature: 1 } }] } } });

  // Saving keeps per-level override parameters that the definition does not set.
  const layered = {
    providers: {
      p: {
        models: [{ id: "m", samplingParamsByThinkingLevel: { high: { temperature: 0.7 } } }],
        modelOverrides: { m: { samplingParamsByThinkingLevel: { high: { temperature: 0.9, top_p: 0.95 }, low: { top_k: 10 } } } },
      },
    },
  };
  writeModelsConfig(layered, path);
  assert.deepEqual(readModelsConfig(path), {
    providers: {
      p: {
        models: [{ id: "m", samplingParamsByThinkingLevel: { high: { temperature: 0.7 } } }],
        modelOverrides: { m: { samplingParamsByThinkingLevel: { high: { top_p: 0.95 }, low: { top_k: 10 } } } },
      },
    },
  });
});

// model-config-services
const { createModelsConfigServices, getModelsConfigReadServices, shippedModels } = await jiti.import("./model-config-services.ts");
const { loadSkillsWithInstallInfo } = await jiti.import("./skills-service.ts");
const { DefaultResourceLoader, ProjectTrustStore } = await import("@earendil-works/pi-coding-agent");

// Every file and credential store belongs to this fixture, never ~/.pi.
test("settings read services cache and extension-free skills", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-settings-services-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const other = join(root, "other");
  await Promise.all([mkdir(agentDir), mkdir(cwd), mkdir(other)]);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__settingsFactoryCount = 0;
  const extension = join(agentDir, "slow.mjs");
  await writeFile(extension, `export default async function () {
    globalThis.__settingsFactoryCount++;
    if (globalThis.__settingsFactoryEntered) globalThis.__settingsFactoryEntered();
    if (globalThis.__settingsFactoryHang) await globalThis.__settingsFactoryHang;
    await new Promise(resolve => setTimeout(resolve, 40));
  }`);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: [extension] }));
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    delete globalThis.__piModelsConfigReadServices;
    delete globalThis.__piShippedModelsCache;
    delete globalThis.__settingsFactoryCount;
    delete globalThis.__settingsFactoryHang;
    delete globalThis.__settingsFactoryEntered;
    await rm(root, { recursive: true, force: true });
  });

  await t.test("concurrent requests share one build; warm reads avoid factories", async () => {
    const start = performance.now();
    await createModelsConfigServices(cwd);
    const freshMs = performance.now() - start;
    const count = globalThis.__settingsFactoryCount;
    const [a, b] = await Promise.all([getModelsConfigReadServices(cwd), getModelsConfigReadServices(cwd)]);
    assert.equal(a, b);
    assert.equal(globalThis.__settingsFactoryCount, count + 1);
    const warmStart = performance.now();
    assert.equal(await getModelsConfigReadServices(cwd), a);
    console.log(`service timing: fresh=${freshMs.toFixed(1)}ms warm=${(performance.now() - warmStart).toFixed(1)}ms (one 40ms extension)`);
  });

  await t.test("concurrent getAvailable reads both see newly available auth", async () => {
    const { modelRuntime } = await getModelsConfigReadServices(cwd);
    const faux = fauxProvider({ provider: "concurrent-auth", models: [{ id: "model" }] });
    let authenticated = false;
    faux.provider.auth.apiKey.resolve = async () => {
      await new Promise(resolve => setImmediate(resolve));
      return authenticated ? { auth: {} } : undefined;
    };
    modelRuntime.registerNativeProvider(faux.provider);
    const refs = models => models.filter(model => model.provider === "concurrent-auth").map(model => model.id);
    assert.deepEqual(refs(await modelRuntime.getAvailable()), []);
    authenticated = true;
    const [first, second] = await Promise.all([modelRuntime.getAvailable(), modelRuntime.getAvailable()]);
    assert.deepEqual(refs(first), ["model"]);
    assert.deepEqual(refs(second), ["model"]);
    const rejected = modelRuntime.getAvailable(undefined, { signal: AbortSignal.abort() });
    const next = modelRuntime.getAvailable();
    await assert.rejects(rejected);
    assert.deepEqual(refs(await next), ["model"], "a failed read does not poison the queue");
  });

  await t.test("cwd, agentDir, trust, config files and explicit invalidation separate builds", async () => {
    let a = await getModelsConfigReadServices(cwd);
    assert.notEqual(await getModelsConfigReadServices(other), a);
    for (const file of ["models.json", "auth.json", "models-store.json", "settings.json"]) {
      const path = join(agentDir, file);
      await writeFile(path, file === "settings.json" ? JSON.stringify({ extensions: [extension], enabledModels: ["test/*"] }) : "{}");
      const b = await getModelsConfigReadServices(cwd);
      assert.notEqual(b, a, file);
      a = b;
    }
    invalidateModelsCache();
    const b = await getModelsConfigReadServices(cwd);
    assert.notEqual(b, a);
    await mkdir(join(cwd, ".pi"));
    await writeFile(join(cwd, ".pi", "settings.json"), "{}");
    const untrusted = await getModelsConfigReadServices(cwd);
    new ProjectTrustStore(agentDir).set(cwd, true);
    assert.notEqual(await getModelsConfigReadServices(cwd), untrusted);
    const secondAgent = join(root, "agent2");
    await mkdir(secondAgent);
    process.env.PI_CODING_AGENT_DIR = secondAgent;
    assert.notEqual(await getModelsConfigReadServices(cwd), b);
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  await t.test("LRU is bounded and expired entries rebuild", async () => {
    for (let i = 0; i < 9; i++) {
      const dir = join(root, `cwd-${i}`);
      await mkdir(dir);
      await getModelsConfigReadServices(dir);
    }
    assert.equal(globalThis.__piModelsConfigReadServices.size, 8);
    const a = await getModelsConfigReadServices(cwd);
    for (const entry of globalThis.__piModelsConfigReadServices.values()) entry.expiresAt = 0;
    assert.notEqual(await getModelsConfigReadServices(cwd), a);
  });

  await t.test("timed-out factory is evicted and does not block a later build", async (t) => {
    invalidateModelsCache();
    let release;
    globalThis.__settingsFactoryHang = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { globalThis.__settingsFactoryEntered = resolve; });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = getModelsConfigReadServices(cwd);
    const rejected = assert.rejects(pending, /timed out/);
    await entered;
    t.mock.timers.tick(30_000);
    await rejected;
    t.mock.timers.reset();
    delete globalThis.__settingsFactoryHang;
    delete globalThis.__settingsFactoryEntered;
    release();
    const services = await getModelsConfigReadServices(cwd);
    assert.ok(services.modelRuntime);
  });

  await t.test("invalidation detaches a pending build without poisoning its replacement", async () => {
    invalidateModelsCache();
    let release;
    globalThis.__settingsFactoryHang = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { globalThis.__settingsFactoryEntered = resolve; });
    const pending = getModelsConfigReadServices(cwd);
    await entered;
    invalidateModelsCache();
    delete globalThis.__settingsFactoryHang;
    delete globalThis.__settingsFactoryEntered;
    const replacement = await getModelsConfigReadServices(cwd);
    release();
    assert.notEqual(await pending, replacement);
    assert.equal(await getModelsConfigReadServices(cwd), replacement);
  });

  await t.test("skills skip factories and still list disabled skills", async () => {
    for (const name of ["on", "off"]) {
      const dir = join(agentDir, "skills", name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test skill\n---\nTest\n`);
    }
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: [extension], skills: ["-skills/off/SKILL.md"] }));
    const beforeStart = performance.now();
    await new DefaultResourceLoader({ cwd, agentDir }).reload();
    const beforeMs = performance.now() - beforeStart;
    const count = globalThis.__settingsFactoryCount;
    const afterStart = performance.now();
    const result = await loadSkillsWithInstallInfo(cwd);
    console.log(`skills timing: before=${beforeMs.toFixed(1)}ms after=${(performance.now() - afterStart).toFixed(1)}ms (one 40ms extension)`);
    assert.equal(globalThis.__settingsFactoryCount, count);
    assert.equal(result.skills.find(skill => skill.name === "on")?.enabled, true);
    assert.equal(result.skills.find(skill => skill.name === "off")?.enabled, false);
  });

  await t.test("shippedModels caches warm reads and invalidates when models-store.json changes", async () => {
    const first = await shippedModels();
    const second = await shippedModels();
    assert.equal(first, second);
    await writeFile(join(agentDir, "models-store.json"), "{}");
    const third = await shippedModels();
    assert.notEqual(third, first);
  });
});

// model-config-validation
const { InvalidProviderEntryError, validateProviderEntries } = await jiti.import("./model-config-validation.ts");

test("provider validation agrees with the SDK's catalog-independent composition rules", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-provider-validation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cases = [
    [{ api: "openai-completions" }, "empty"],
    [{}, "empty"],
    [{ name: "Display only", models: [], modelOverrides: {} }, "empty"],
    [{ oauth: "radius" }, "oauthBaseUrl"],
    [{ modelOverrides: { m: { contextWindow: 1000 } } }, null],
    [{ imageModelOverrides: { "any/image": { name: "Image" } } }, null],
    [{ classifierModelOverrides: { "any-decision": { name: "Decision" } } }, null],
    [{ imageModelOverrides: {}, classifierModelOverrides: {} }, "empty"],
    [{ headers: {} }, null],
    [{ compat: {} }, null],
    [{ apiKey: "TEST_ONLY_KEY" }, null],
    [{ authHeader: false }, null],
    [{ oauth: "radius", baseUrl: "https://example.test" }, null],
    [{ baseUrl: "https://example.test", api: "openai-completions", models: [{ id: "m" }] }, null],
  ];
  for (const [entry, reason] of cases) {
    const providers = { valid: { headers: {} }, relay: entry };
    if (reason) {
      assert.throws(() => validateProviderEntries(providers), (error) => (
        error instanceof InvalidProviderEntryError && error.provider === "relay" && error.reason === reason
      ));
    } else validateProviderEntries(providers);
    const modelsPath = join(dir, "models.json");
    await writeFile(modelsPath, JSON.stringify({ providers }));
    const runtime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"), modelsPath, modelsStorePath: join(dir, "models-store.json"), refreshOnCreate: false,
    });
    if (reason) assert.match(runtime.getError() ?? "", /Provider.*relay/);
    else assert.equal(runtime.getError(), undefined);
  }
  assert.throws(() => validateProviderEntries({ relay: { models: [{ id: " " }] } }), /Provider relay/);
});

// model-picker-route
const { allPatternsUnmatched, normalizePatterns} = await jiti.import("./model-picker.ts");

test("unmatched rules use SDK semantics, including nested IDs, pins and a signed-out provider", async () => {
  const patterns = ["openai/**:high", "gateway/*", "gateway/**", "gateway/**:high", "missing-*"];
  const available = [{ provider: "gateway", id: "vendor/opus", name: "Opus", reasoning: true }];
  const snapshot = { getAvailable: async () => available };
  const matches = Object.fromEntries(await Promise.all(patterns.map(async pattern => {
    const scope = await resolveVisibleModels(snapshot, [pattern]);
    return [pattern, scope.scopedModels.map(({ model }) => ({ ref: `${model.provider}/${model.id}` }))];
  })));
  assert.deepEqual(unresolvedPatterns({ patterns, visible: ["gateway/vendor/opus"], matches }), ["openai/**:high", "gateway/*", "missing-*"]);
  assert.equal(allPatternsUnmatched({ "openai/**:high": [] }), true, "the final signed-out rule can be removed");
  assert.equal(allPatternsUnmatched(matches), false, "a still-matching scope cannot be emptied");
  assert.deepEqual((await resolveVisibleModels(snapshot, [patterns[0]])).visible, available, "fallback must not turn an unmatched rule into a match");
});

/**
 * The route is the only writer of `enabledModels`, so its decisions are worth
 * testing directly rather than through the panel that calls it.
 */
test("an empty pattern list deletes the key rather than storing an empty array", () => {
  assert.equal(patternsToStore([]), undefined);
  assert.equal(patternsToStore(["  ", ""]), undefined);
  assert.deepEqual(patternsToStore([" xai/grok-4.7 "]), ["xai/grok-4.7"]);
});

test("the write goes to the file that owns the key", () => {
  // A project-level key must be written back to the project, or the override
  // would be silently promoted to global on the next edit.
  assert.equal(enabledModelsWriteScope("project"), "project");
  assert.equal(enabledModelsWriteScope("global"), "global");
  assert.equal(enabledModelsWriteScope("none"), "global");
});

test("an unchanged write is detected so the route can skip it", () => {
  assert.equal(samePickerPatterns(["a", "b"], ["a", "b"]), true);
  assert.equal(samePickerPatterns([" a ", "b"], ["a", "b"]), true);
  assert.equal(samePickerPatterns(undefined, []), true);
  assert.equal(samePickerPatterns(["a"], ["a", "b"]), false);
  // Order is part of the stored document.
  assert.equal(samePickerPatterns(["b", "a"], ["a", "b"]), false);
});

test("an untrusted project is read-only and reports the scope it would write", () => {
  const doc = describeEnabledModels({
    globalPatterns: undefined,
    globalHasKey: false,
    projectPatterns: ["anthropic/*"],
    projectHasKey: true,
    projectWritable: false,
  });
  assert.equal(doc.source, "project");
  assert.equal(doc.readOnly, true);
  assert.equal(enabledModelsWriteScope(doc.source), "project");
  // Normalizing a stored list must not invent entries.
  assert.deepEqual(normalizePatterns(["anthropic/*"]), ["anthropic/*"]);
});

// model-scope
async function modelScopeLoadSubject() {
  try {
    return jiti.import("./model-scope.ts");
  } catch {
    return import("./model-scope.ts");
  }
}

const { orderSelectorModels, resolveVisibleModels: modelScopeResolveVisibleModels, selectInitialModelScope } = await modelScopeLoadSubject();

const mkModel = (provider, id, name) => ({ id, provider, name });
const MODELS = [
  mkModel("anthropic", "claude-opus-5", "Claude Opus 5"),
  mkModel("anthropic", "claude-sonnet-5", "Claude Sonnet 5"),
  mkModel("anthropic", "claude-sonnet-4-6", "Claude Sonnet 4.6"),
  mkModel("acme-gateway", "claude-opus-4-8", "Claude Opus 4.8 (Acme)"),
  mkModel("acme-gateway", "claude-sonnet-5", "Claude Sonnet 5 (Acme)"),
  mkModel("acme-gateway-openai", "gpt-5.6-sol", "GPT-5.6 (Acme)"),
];

const runtime = { getAvailable: async () => MODELS };

const refs = (result) => result.visible.map((m) => `${m.provider}/${m.id}`);

test("returns every available model when no patterns are configured", async () => {
  for (const patterns of [undefined, [], ["", "   "]]) {
    const result = await modelScopeResolveVisibleModels(runtime, patterns);
    assert.deepEqual(refs(result), MODELS.map((m) => `${m.provider}/${m.id}`));
    assert.deepEqual(result.scopedModels, []);
    assert.deepEqual(result.warnings, []);
  }
});

test("forwards the startup deadline signal to availability checks with and without a scope", async () => {
  const { signal } = new AbortController();
  const cancellableRuntime = { getAvailable: async (provider, options) => {
    assert.equal(provider, undefined);
    assert.equal(options.signal, signal);
    return MODELS;
  } };
  for (const patterns of [undefined, ["anthropic/*"]]) {
    assert.ok((await modelScopeResolveVisibleModels(cancellableRuntime, patterns, signal)).visible.length > 0);
  }
});

test("expands provider globs alongside exact references (#307)", async () => {
  const result = await modelScopeResolveVisibleModels(runtime, [
    "anthropic/claude-sonnet-5",
    "anthropic/claude-opus-5",
    "acme-gateway/*",
    "acme-gateway-openai/*",
  ]);

  assert.deepEqual(refs(result).sort(), [
    "acme-gateway-openai/gpt-5.6-sol",
    "acme-gateway/claude-opus-4-8",
    "acme-gateway/claude-sonnet-5",
    "anthropic/claude-opus-5",
    "anthropic/claude-sonnet-5",
  ]);
  assert.deepEqual(result.warnings, []);
});

test("matches bare model id globs across providers without duplicates", async () => {
  const result = await modelScopeResolveVisibleModels(runtime, ["*sonnet*"]);

  assert.deepEqual(refs(result).sort(), [
    "acme-gateway/claude-sonnet-5",
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-sonnet-5",
  ]);
});

test("an ambiguous bare exact model id enables every provider's match and is reported", async () => {
  // pi 1.3: `enabledModels` adds the model for each provider that offers it and warns.
  const result = await modelScopeResolveVisibleModels(runtime, ["claude-sonnet-5", "anthropic/claude-opus-5"]);
  assert.deepEqual(result.ambiguous, ["claude-sonnet-5"]);
  assert.deepEqual(refs(result).sort(), [
    "acme-gateway/claude-sonnet-5",
    "anthropic/claude-opus-5",
    "anthropic/claude-sonnet-5",
  ]);
  assert.deepEqual(result.warnings, []);
});

test("accepts provider-qualified and unique bare exact model ids", async () => {
  const qualified = await modelScopeResolveVisibleModels(runtime, ["acme-gateway/claude-sonnet-5"]);
  assert.deepEqual(refs(qualified), ["acme-gateway/claude-sonnet-5"]);

  const unique = await modelScopeResolveVisibleModels(runtime, ["gpt-5.6-sol"]);
  assert.deepEqual(refs(unique), ["acme-gateway-openai/gpt-5.6-sol"]);
});

test("reports an ambiguous bare exact model id with a thinking suffix", async () => {
  const result = await modelScopeResolveVisibleModels(runtime, ["claude-sonnet-5:high"]);
  assert.deepEqual(result.ambiguous, ["claude-sonnet-5:high"]);
  assert.deepEqual(refs(result).sort(), ["acme-gateway/claude-sonnet-5", "anthropic/claude-sonnet-5"]);
  assert.deepEqual(result.thinkingLevelPins, { "acme-gateway/claude-sonnet-5": "high", "anthropic/claude-sonnet-5": "high"});
});

test("keeps thinking-level suffixes out of the matched reference and reports them as pins", async () => {
  const pinned = await modelScopeResolveVisibleModels(runtime, ["anthropic/*:high"]);
  assert.deepEqual(refs(pinned).sort(), [
    "anthropic/claude-opus-5",
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-sonnet-5",
  ]);
  assert.deepEqual(pinned.thinkingLevelPins, {
    "anthropic/claude-opus-5": "high",
    "anthropic/claude-sonnet-5": "high",
    "anthropic/claude-sonnet-4-6": "high",
  });

  const single = await modelScopeResolveVisibleModels(runtime, ["acme-gateway/claude-opus-4-8:low"]);
  assert.deepEqual(refs(single), ["acme-gateway/claude-opus-4-8"]);
  assert.deepEqual(single.thinkingLevelPins, { "acme-gateway/claude-opus-4-8": "low" });
});

test("leaves models without a pinned thinking level unpinned", async () => {
  const result = await modelScopeResolveVisibleModels(runtime, ["anthropic/claude-opus-5:high", "acme-gateway/*"]);

  assert.deepEqual(result.thinkingLevelPins, { "anthropic/claude-opus-5": "high" });
});

test("keeps models that matched and stays quiet about leftover unmatched globs", async () => {
  const result = await modelScopeResolveVisibleModels(runtime, [
    "anthropic/claude-opus-5",
    "retired-provider/old-model-*",
    "ghost-gateway/*",
  ]);

  assert.deepEqual(refs(result), ["anthropic/claude-opus-5"]);
  assert.deepEqual(result.warnings, []);
});

test("keeps unmatched exact and malformed glob warnings when another model matches", async () => {
  const result = await modelScopeResolveVisibleModels(runtime, [
    "anthropic/claude-opus-5",
    "typo-model",
    "ghost-gateway/*:bogus",
  ]);

  assert.deepEqual(refs(result), ["anthropic/claude-opus-5"]);
  assert.deepEqual(result.warnings, [
    'No models match pattern "typo-model"',
    'No models match pattern "ghost-gateway/*:bogus"',
  ]);
});

test("falls back to all available models when nothing matches at all", async () => {
  const result = await modelScopeResolveVisibleModels(runtime, ["ghost-gateway/*"]);

  assert.deepEqual(refs(result), MODELS.map((m) => `${m.provider}/${m.id}`));
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.scopedModels, []);
  assert.deepEqual(result.thinkingLevelPins, {});
});

test("selects the saved scoped default and applies its thinking pin", async () => {
  const scope = await modelScopeResolveVisibleModels(runtime, [ "anthropic/claude-opus-5:high", "acme-gateway/*:low", ]);
  const initial = selectInitialModelScope(scope, { defaultModel: { provider: "acme-gateway", modelId: "claude-sonnet-5" }});

  assert.equal(`${initial.model.provider}/${initial.model.id}`, "acme-gateway/claude-sonnet-5");
  assert.equal(initial.thinkingLevel, "low");
  assert.equal(initial.scopedModels.length, 3);
});

test("uses the saved default without creating a synthetic scope when unconfigured", async () => {
  const scope = await modelScopeResolveVisibleModels(runtime, undefined);
  const initial = selectInitialModelScope(scope, {
    defaultModel: { provider: "acme-gateway-openai", modelId: "gpt-5.6-sol" },
  });

  assert.equal(`${initial.model.provider}/${initial.model.id}`, "acme-gateway-openai/gpt-5.6-sol");
  assert.equal(initial.thinkingLevel, undefined);
  assert.deepEqual(initial.scopedModels, []);
});

test("uses resolver order when the saved default is outside the enabled scope", async () => {
  const scope = await modelScopeResolveVisibleModels(runtime, [
    "anthropic/claude-opus-5:high",
    "anthropic/claude-sonnet-5:low",
  ]);
  const initial = selectInitialModelScope(scope, {
    defaultModel: { provider: "acme-gateway-openai", modelId: "gpt-5.6-sol" },
  });

  assert.equal(`${initial.model.provider}/${initial.model.id}`, "anthropic/claude-opus-5");
  assert.equal(initial.thinkingLevel, "high");
});

test("applies a requested scoped model pin unless thinking was explicitly overridden", async () => {
  const scope = await modelScopeResolveVisibleModels(runtime, ["anthropic/*:high"]);
  const requestedModel = { provider: "anthropic", modelId: "claude-sonnet-5" };

  assert.equal( selectInitialModelScope(scope, { requestedModel }).thinkingLevel, "high");
  assert.equal( selectInitialModelScope(scope, { requestedModel, thinkingLevel: "low" }).thinkingLevel, "low");
  assert.equal( selectInitialModelScope(scope, { requestedModel, thinkingLevel: "off" }).thinkingLevel, "off");
});

test("an explicit model may lie outside the enabled scope, as pi's --model; an unavailable one is refused", async () => {
  const scope = await modelScopeResolveVisibleModels(runtime, ["anthropic/*:high"]);
  assert.deepEqual(scope.available.map((m) => m.id), MODELS.map((m) => m.id));

  const outside = selectInitialModelScope(scope, {
    requestedModel: { provider: "acme-gateway", modelId: "claude-sonnet-5" },
  });
  assert.equal(`${outside.model.provider}/${outside.model.id}`, "acme-gateway/claude-sonnet-5");
  assert.equal(outside.thinkingLevel, undefined, "the scope's :high pin is not the outside model's");
  assert.equal(outside.scopedModels.length, 3, "the scope itself is unchanged");

  assert.throws(
    () => selectInitialModelScope(scope, { requestedModel: { provider: "acme-gateway", modelId: "missing" } }),
    /Model is not available: acme-gateway\/missing/,
  );
});

test("orders the selector like pi's /model, keeping models.json order", async () => {
  // Registry order: a models.json provider lists its models in file order.
  const registry = [
    mkModel("zz-gateway", "zeta-flagship", "Zeta Flagship"), mkModel("zz-gateway", "alpha-cheap", "Alpha Cheap"),
    mkModel("acme", "gpt-5.6-sol", "GPT-5.6"), mkModel("acme", "deepseek-v4", "DeepSeek V4"),
  ];
  const registryRuntime = { getAvailable: async () => registry };
  const ordered = (scope) => orderSelectorModels(scope).map((m) => `${m.provider}/${m.id}`);

  // Unscoped: grouped by provider id, never sorted by name.
  assert.deepEqual(ordered(await modelScopeResolveVisibleModels(registryRuntime, undefined)), [
    "acme/gpt-5.6-sol",
    "acme/deepseek-v4",
    "zz-gateway/zeta-flagship",
    "zz-gateway/alpha-cheap",
  ]);
  // A scope keeps the enabledModels order.
  assert.deepEqual(
    ordered(await modelScopeResolveVisibleModels(registryRuntime, ["zz-gateway/alpha-cheap", "acme/*", "zeta-flagship"])),
    ["zz-gateway/alpha-cheap", "acme/gpt-5.6-sol", "acme/deepseek-v4", "zz-gateway/zeta-flagship"],
  );
});
